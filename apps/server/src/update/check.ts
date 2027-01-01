/**
 * `daemon.ts --check <folder>`: does this version run with the user's settings, code and data? It starts as usual, but
 * on a copy of the database in `<folder>`, on a port of its own, and without working: no chat, workflow, schedule or
 * MCP server starts. What it finds goes to `<folder>/report.json`; a problem ends it with an error.
 */
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { schemaVersion } from "../db.ts";
import { startServer } from "../server.ts";
import { AssistantService } from "../service.ts";
import { DATABASE } from "./switch.ts";

export type CheckReport = {
	/** The version of tiny's own tables, before and after this version opened them. */
	database: { from: number; to: number };
	/** The user's tools, workflows and UI that this version cannot load. */
	failed: string[];
	/** Chats it read, of the latest. */
	chats: number;
};

const CHATS = 20;

export async function checkVersion(config: Config, folder: string): Promise<void> {
	const source = join(config.dataDir, DATABASE);
	const copy = join(folder, DATABASE);
	if (existsSync(source)) {
		const live = new Database(source, { readonly: true });
		live.exec("PRAGMA busy_timeout = 5000");
		// A whole copy, also while tiny writes.
		live.query("VACUUM INTO ?").run(copy);
		live.close();
	}
	const from = existsSync(copy) ? schemaVersion(copy) : 0;

	const service = await AssistantService.open(
		{ ...config, dataDir: folder, host: "127.0.0.1", port: 0, sandboxPort: 0 },
		{ idle: true },
	);
	const server = startServer(service);
	const ask = async (path: string) => {
		const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
			headers: config.token ? { authorization: `Bearer ${config.token}` } : {},
		});
		if (!response.ok) throw new Error(`${path} answers ${response.status}: ${await response.text()}`);
		return response;
	};
	await ask("/api/state");
	const page = await ask("/");
	if (!page.headers.get("content-type")?.includes("text/html")) throw new Error("the web app is not there");
	const sessions = service.sessions().slice(0, CHATS);
	for (const { id } of sessions) await ask(`/api/sessions/${id}/entries?limit=20`);

	const report: CheckReport = {
		database: { from, to: schemaVersion(copy) },
		failed: service.failedCode(),
		chats: sessions.length,
	};
	writeFileSync(join(folder, "report.json"), JSON.stringify(report));
	server.stop(true);
	await service.close();
}
