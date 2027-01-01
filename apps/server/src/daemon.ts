/**
 * tiny-assistant daemon: one process owns the durable harness and the database; the web app and TUI clients connect
 * to it over HTTP + WebSocket. `main.ts` starts it; `make dev` runs it alone, without updates.
 */
import { resolve } from "node:path";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import type { FromDaemon, ToDaemon } from "./main.ts";
import { startServer } from "./server.ts";
import { AssistantService } from "./service.ts";
import { enableDaemonTelemetry } from "./telemetry.ts";
import { checkVersion } from "./update/check.ts";
import { Updater } from "./update/updater.ts";

function readConfig(): Config {
	try {
		return loadConfig();
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		console.error(`[tiny] ${error.message}`);
		process.exit(1);
	}
}

const config = readConfig();
if (process.argv[2] === "--check") {
	await checkVersion(config, resolve(process.argv[3]!));
	process.exit(0);
}

let service: AssistantService | undefined;
let server: ReturnType<typeof startServer> | undefined;
let stopping = false;

const supervised = typeof process.send === "function";
const tell = (message: FromDaemon) => process.send?.(message);
const go = Promise.withResolvers<void>();

if (config.providers.includes("claude-code")) enableDaemonTelemetry(config.claude.otel, process.env);
const updater = new Updater({
	root: resolve(import.meta.dir, "../../.."),
	config,
	...(supervised ? { requestSwitch: (update) => tell({ t: "switch", update }) } : {}),
});
if (supervised) {
	process.on("message", (message: ToDaemon) => {
		if (message.t === "go") go.resolve();
		else if (message.t === "settled") updater.settle();
		else if (message.t === "ping") tell({ t: "pong" });
	});
	// main.ts was killed: a second tiny may start any moment, so this one ends, also while it still opens.
	process.on("disconnect", () => void shutdown("main.ts ended"));
}

service = await AssistantService.open(config, { idle: true, updater });
server = startServer(service);

console.log(`[tiny] listening on http://${server.hostname}:${server.port}`);
console.log(`[tiny] data: ${config.dataDir}`);
console.log(`[tiny] assistant folder: ${config.assistantDir}`);
if (config.host === "127.0.0.1") {
	console.log("[tiny] loopback only. For your tailnet: `make tailscale-serve` (HTTPS) or `server.host: 0.0.0.0`");
}

async function shutdown(reason: string): Promise<void> {
	if (stopping) {
		// Ctrl+C again; a SIGTERM comes along with the first one, from main.ts.
		if (reason === "SIGINT") process.exit(1);
		return;
	}
	stopping = true;
	console.log(`[tiny] ${reason}: shutting down`);
	server?.stop(true);
	// Work in flight stays pending in storage and resumes on the next start.
	await Promise.race([service?.close(), Bun.sleep(5000)]);
	process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

if (supervised) {
	tell({ t: "ready" });
	await go.promise;
}
await service.begin();
