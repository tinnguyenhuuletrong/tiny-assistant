import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, type FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import type { Config } from "../src/config.ts";
import type { McpTiming } from "../src/mcp/connection.ts";
import type { LocalMcpServer } from "../src/mcp/local-server.ts";
import { AssistantService } from "../src/service.ts";
import type { Updater } from "../src/update/updater.ts";
import type { Engine } from "../src/vendors/types.ts";

export type Fixture = {
	root: string;
	config: Config;
	faux: FauxProviderHandle;
	/** `engines` replaces the configured engines (none by default, so tests never start a real CLI). */
	open(options?: {
		engines?: Engine[];
		mcpTiming?: Partial<McpTiming>;
		updater?: Updater;
		idle?: boolean;
	}): Promise<AssistantService>;
	cleanup(): void;
};

/** A temp data dir, assistant dir, and project folder, with a scripted model instead of a real provider. */
export function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "tiny-test-"));
	for (const dir of ["data", "assistant/tools", "assistant/workflows", "project"])
		mkdirSync(join(root, dir), { recursive: true });
	const config: Config = {
		host: "127.0.0.1",
		port: 0,
		sandboxPort: 0,
		publicUrl: undefined,
		dataDir: join(root, "data"),
		assistantDir: join(root, "assistant"),
		webDir: undefined,
		ui: undefined,
		providers: [],
		defaultModel: undefined,
		maxUploadBytes: 5 * 1024 * 1024,
		engines: [],
		cliIdleMs: 60_000,
		agy: { command: "agy" },
		claude: {
			command: "claude",
			permissionMode: "bypassPermissions",
			chrome: undefined,
			useApiKey: false,
			otel: undefined,
		},
		fsRoots: [root],
		clientMetadataUrl: "https://tiny.example/client.json",
		mcpServers: {},
		secretNames: [],
		masterKey: undefined,
		token: undefined,
		allowedLogins: [],
		allowedHosts: [],
		allowedOrigins: [],
		allowAnyNetwork: false,
		limits: { dailyUsd: undefined },
	};
	const faux = fauxProvider();
	return {
		root,
		config,
		faux,
		async open(options = {}) {
			const models = createModels();
			models.setProvider(faux.provider);
			return AssistantService.open(config, { models, ...options, engines: options.engines ?? [] });
		},
		cleanup() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export async function until<T>(
	what: string,
	check: () => T | undefined | false | Promise<T | undefined | false>,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await Bun.sleep(25);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/** Ask an MCP server that lives in tiny, as Claude Code does. */
export function asker(server: LocalMcpServer) {
	let id = 0;
	return async (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
		const answer = await server.ask({ jsonrpc: "2.0", id: ++id, method, params });
		if (!answer || answer.id !== id || answer.error) throw new Error(answer?.error?.message ?? "no answer");
		return answer.result as Record<string, unknown>;
	};
}
