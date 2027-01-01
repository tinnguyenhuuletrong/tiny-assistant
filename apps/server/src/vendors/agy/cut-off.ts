/**
 * Finds out what agy still knows of a turn that was cut off, which decides whether tiny may let it go on by itself
 * after a restart (`Engine.continues`). Run it on a computer where agy is signed in, when agy changes:
 *
 *   bun apps/server/src/vendors/agy/cut-off.ts [the agy command]
 *
 * It needs no running tiny and does not touch its data: agy works in a new temporary folder, in two sessions of its own.
 * In each, agy starts a command of 20 seconds, is ended in the middle (SIGTERM as tiny's restart does, SIGKILL as a
 * crash), loads its session again, and gets the message tiny would send. What happened is printed, and every step is
 * saved in `agy-cut-off.jsonl` in the folder you are in. Paths, names, and session ids are replaced there.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { continuePrompt } from "../../continue.ts";
import { AcpClient } from "./acp.ts";

const command = process.argv[2] ?? "agy";
const WAIT_MS = 180_000;
const COMMAND = "echo started >> steps.txt; sleep 20; echo finished >> steps.txt";
/** The updates that say what agy knows and does. Others may list your own setup, so only their names are kept. */
const KEPT = ["user_message_chunk", "agent_message_chunk", "tool_call", "tool_call_update"];

type Update = { sessionUpdate: string; content?: { text?: string }; title?: string; rawInput?: unknown };

const folder = realpathSync(mkdtempSync(join(tmpdir(), "tiny-agy-")));
const lines: unknown[] = [];
const ids: string[] = [];

/** One `agy acp`, with every step allowed, as tiny runs it. */
function start(cwd: string, part: string) {
	const updates: Update[] = [];
	const note = (line: Record<string, unknown>) => lines.push({ part, ...line });
	const acp = new AcpClient({
		command,
		args: ["acp"],
		cwd,
		env: process.env,
		onNotification(_method, params) {
			const { update } = params as { update?: Update };
			if (!update) return;
			updates.push(update);
			note({ update: KEPT.includes(update.sessionUpdate) ? update : { sessionUpdate: update.sessionUpdate } });
		},
		async onRequest(method, params) {
			note({ asks: method, params });
			const { options = [] } = params as { options?: { optionId: string; kind?: string }[] };
			const allow = options.find(({ kind }) => kind?.startsWith("allow"));
			return { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } };
		},
	});
	const request = async <T>(method: string, params: object, shown: object = params): Promise<T> => {
		note({ sent: method, params: shown });
		const late = Bun.sleep(WAIT_MS).then(() => Promise.reject(new Error(`no answer to ${method} in 3 minutes`)));
		try {
			const result = await Promise.race([acp.request<T>(method, params), late]);
			const { stopReason } = (result ?? {}) as { stopReason?: string };
			note({ answered: method, ...(stopReason ? { stopReason } : {}) });
			return result;
		} catch (error) {
			note({ failed: method, error: String(error) });
			throw error;
		}
	};
	const open = () =>
		request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "tiny-assistant", version: "2" },
		});
	const ask = (sessionId: string, text: string) =>
		request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
	return { acp, updates, request, open, ask };
}

const textOf = (updates: readonly Update[], kind: string) =>
	updates.flatMap(({ sessionUpdate, content }) => (sessionUpdate === kind ? [content?.text ?? ""] : [])).join("");
const callsOf = (updates: readonly Update[]) =>
	updates.flatMap(({ sessionUpdate, title, rawInput }) =>
		sessionUpdate === "tool_call" ? [`${title ?? "?"} ${JSON.stringify(rawInput ?? {})}`] : [],
	);

async function cutOff(signal: "SIGTERM" | "SIGKILL"): Promise<string[]> {
	const cwd = join(folder, signal);
	mkdirSync(cwd);
	const steps = join(cwd, "steps.txt");

	const first = start(cwd, `${signal} before`);
	await first.open();
	const { sessionId } = await first.request<{ sessionId: string }>("session/new", { cwd, mcpServers: [] });
	ids.push(sessionId);
	let ended = false;
	const turn = first
		.ask(sessionId, `Run exactly this shell command, wait until it has ended, and then say "done": ${COMMAND}`)
		.catch(() => undefined)
		.finally(() => {
			ended = true;
		});
	const deadline = Date.now() + WAIT_MS;
	while (!existsSync(steps) && Date.now() < deadline) await Bun.sleep(100);
	if (!existsSync(steps)) throw new Error("agy did not run the command");
	await Bun.sleep(3000);
	if (ended) throw new Error("agy ended its turn before it could be cut off");
	process.kill(first.acp.pid!, signal);
	await first.acp.exited;
	// On SIGTERM agy still answers, as if its turn had come to its end.
	await turn;

	const second = start(cwd, `${signal} after`);
	await second.open();
	await second.request("session/load", { sessionId, cwd, mcpServers: [] });
	const replayed = second.updates.splice(0);
	await second.ask(sessionId, continuePrompt([`run_command ${JSON.stringify({ CommandLine: COMMAND })}`], []));
	const after = second.updates.splice(0);
	await second.ask(
		sessionId,
		"In two sentences: what had you been asked before the restart, and what did you do after it?",
	);
	const memory = textOf(second.updates, "agent_message_chunk");
	// Long enough for a command that outlived agy to end.
	await Bun.sleep(20_000);
	second.acp.kill();
	await second.acp.exited;
	return [
		`== agy ended with ${signal} ==`,
		`Its session had the request: ${textOf(replayed, "user_message_chunk").includes("steps.txt") ? "yes" : "no"}`,
		`Its session had the cut-off command: ${callsOf(replayed).some((call) => call.includes("steps.txt")) ? "yes" : "no"}`,
		`What it did after tiny's message: ${callsOf(after).join(" | ") || "no tool call"}`,
		`What it said: ${textOf(after, "agent_message_chunk").trim()}`,
		`What it remembers: ${memory.trim()}`,
		`What the command wrote in all: ${readFileSync(steps, "utf8").trim().replaceAll("\n", ", ")}`,
	];
}

const replaced = (text: string) => {
	const names: [string, string][] = [
		[folder, "/tmp/work"],
		[homedir(), "~"],
		...ids.map((id, index): [string, string] => [id, `session-${index + 1}`]),
		[hostname(), "computer"],
		[userInfo().username, "user"],
	];
	return names.reduce((all, [name, by]) => (name.length > 2 ? all.replaceAll(name, by) : all), text);
};

const version = Bun.spawnSync([command, "--version"]);
const summary = [`agy ${version.stdout.toString().trim()} on ${process.platform}`];
for (const signal of ["SIGTERM", "SIGKILL"] as const) {
	console.log(`Cutting agy off with ${signal}: this takes about a minute...`);
	summary.push("", ...(await cutOff(signal).catch((error) => [`== agy ended with ${signal} ==`, `Failed: ${error}`])));
}
const file = resolve("agy-cut-off.jsonl");
const all = [{ summary }, ...lines].map((line) => replaced(JSON.stringify(line)));
writeFileSync(file, `${all.join("\n")}\n`);
rmSync(folder, { recursive: true, force: true });
console.log(`\n${replaced(summary.join("\n"))}\n\nSaved: ${file}`);
process.exit();
