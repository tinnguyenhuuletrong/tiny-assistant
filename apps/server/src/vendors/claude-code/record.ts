/**
 * Records real Claude Code turns as fixtures, for the tests to replay (no model in `bun test`). Run it when Claude Code
 * changes: `bun apps/server/src/vendors/claude-code/record.ts`. It uses your Claude login and a small model.
 *
 *   echo-turn.jsonl    a Bash call and the answer
 *   steer-turn.jsonl   a message sent while a Bash call runs: it goes into the running turn
 *
 * Each line is `{ "in": <user message sent> }` or `{ "out": <SDK message> }`, in order. Paths, ids of the account,
 * and the like are replaced, so the files can be committed.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Inbox, type SteerMessage, type TurnEvent } from "../types.ts";
import { createClaudeCodeEngine } from "./index.ts";

const MODEL = "claude-haiku-5-5";
const folder = realpathSync(mkdtempSync(join(tmpdir(), "tiny-record-")));

async function record(name: string, prompt: string, steer?: { after: (event: TurnEvent) => boolean; text: string }) {
	const lines: unknown[] = [];
	const recording: typeof query = (params) => {
		const input = params.prompt as AsyncIterable<SDKUserMessage>;
		const logged = (async function* () {
			for await (const message of input) {
				lines.push({ in: message });
				yield message;
			}
		})();
		const turn = query({ ...params, prompt: logged });
		const out = (async function* () {
			for await (const message of turn) {
				lines.push({ out: message });
				yield message;
			}
		})();
		return Object.assign(out, { close: () => turn.close(), mcpServerStatus: () => turn.mcpServerStatus() }) as never;
	};
	const engine = createClaudeCodeEngine({
		command: "claude",
		driver: "sdk",
		idleMs: 0,
		permissionMode: "bypassPermissions",
		setup: "minimal",
		chrome: false,
		useApiKey: false,
		secretNames: [],
		query: recording,
	});
	const inbox = new Inbox<SteerMessage>();
	let steered = false;
	for await (const event of engine.run({
		prompt,
		attachments: [],
		sessionId: 1,
		cwd: folder,
		model: MODEL,
		thinking: null,
		resume: null,
		mcp: [],
		tools: [],
		signal: new AbortController().signal,
		history: async () => "",
		steering: { next: () => inbox.next(), close: () => void inbox.close() },
	})) {
		console.log(
			name,
			event.type,
			event.type === "assistant" ? JSON.stringify(event.message.content).slice(0, 120) : "",
		);
		if (steer && !steered && steer.after(event)) {
			steered = true;
			inbox.push({ id: randomUUID(), prompt: steer.text, attachments: [] });
		}
	}
	writeFileSync(join(import.meta.dir, "fixtures", `${name}.jsonl`), `${lines.map(clean).join("\n")}\n`);
}

/** The line as JSON, without what is personal: paths, the account, the machine. */
function clean(line: unknown): string {
	let text = JSON.stringify(line, (key, value) =>
		[
			"apiKeySource",
			"account",
			"email",
			"organization",
			"memory_paths",
			"plugins",
			"skills",
			"agents",
			"slash_commands",
			"terminal_slash_commands",
			"messaging_socket_path",
		].includes(key)
			? undefined
			: key === "mcp_servers" && Array.isArray(value)
				? value.filter((server: { source?: string }) => server.source !== "claudeai")
				: value,
	);
	for (const [secret, stand] of [
		[folder, "/project"],
		[homedir(), "/home/user"],
		[userInfo().username, "user"],
	] as const) {
		text = text.split(secret).join(stand);
	}
	return text;
}

try {
	await record("echo-turn", "Run `echo tiny-fixture` with Bash, then reply with exactly: OK");
	await record("steer-turn", "Run `sleep 8 && echo first` with Bash, then reply with what it printed.", {
		after: (event) => event.type === "partial" && event.message.content.some((block) => block.type === "toolCall"),
		text: "Also run `echo second` with Bash, and reply with both outputs.",
	});
} finally {
	rmSync(folder, { recursive: true, force: true });
}
