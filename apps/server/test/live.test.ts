// Claude Code kept open between turns, with a fake `claude` (./fake-claude.ts), through the Agent SDK and without it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { buildDisplay, type ToolState } from "@tiny/core";
import { AgentDoc } from "../src/agent.ts";
import type { AssistantService } from "../src/service.ts";
import { createClaudeCodeEngine } from "../src/vendors/claude-code/index.ts";
import { Leftovers } from "../src/vendors/leftovers.ts";
import { type Engine, type EngineEvents, Inbox, type TurnInput } from "../src/vendors/types.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

let fx: Fixture;
let service: AssistantService | undefined;
let engine: Engine;
let log: string;

beforeEach(() => {
	fx = fixture();
	log = join(fx.root, "claude.log");
	const command = join(fx.root, "claude");
	writeFileSync(command, `#!/bin/sh\nexec bun ${join(import.meta.dir, "fake-claude.ts")} "$@"\n`);
	chmodSync(command, 0o755);
	process.env.FAKE_CLAUDE_LOG = log;
});

afterEach(async () => {
	await service?.close();
	service = undefined;
	engine.close?.();
	fx.cleanup();
	delete process.env.FAKE_CLAUDE_LOG;
});

type Logged = { started?: number; args?: string[]; type?: string; request?: Record<string, unknown> };
const logged = (): Logged[] =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
const started = () => logged().filter((line) => line.started);
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const running = () => join(fx.root, "running");
const claude = (driver: "sdk" | "cli", idleMs = 60_000) =>
	createClaudeCodeEngine({
		command: join(fx.root, "claude"),
		driver,
		idleMs,
		runningDir: running(),
		permissionMode: "default",
		setup: "minimal",
		chrome: undefined,
		useApiKey: false,
		secretNames: [],
	});

async function open(driver: "sdk" | "cli", idleMs?: number): Promise<AssistantService> {
	engine = claude(driver, idleMs);
	service = await fx.open({ engines: [engine] });
	return service;
}

const doc = (id: number) => service!.harness.snapshot(AgentDoc, id as never, BACKGROUND);
const idle = (id: number) =>
	until("the turn to end", async () => {
		const now = await doc(id);
		return now?.run === null && now.queue.length === 0 && now.resume !== null && now;
	});

async function transcript(id: number): Promise<string[]> {
	const { items } = await service!.entries(id, undefined, 50);
	return items.flatMap((entry) => {
		const notice = (entry as { data?: { text?: string } }).data?.text;
		const content = (entry.model?.[0] as { content?: string | { text?: string }[] } | undefined)?.content;
		const text = typeof content === "string" ? content : content?.map((block) => block.text ?? "").join("");
		return [text ?? notice ?? ""];
	});
}
/** A tool call as the chat shows it. */
async function subagentCall(id: number, callId: string): Promise<ToolState | undefined> {
	const { items } = await service!.entries(id, undefined, 50);
	const shown = buildDisplay([...items].reverse(), { "tiny.agent": await doc(id) } as never);
	const parts = shown.flatMap((item) => (item.type === "assistant" ? item.parts : []));
	return parts.flatMap((part) => (part.type === "tool" ? [part.tool] : [])).find((tool) => tool.callId === callId);
}
const says = (id: number, text: string) =>
	until(text, async () => (await transcript(id)).some((line) => line.includes(text)));

const tool = (name: string) => ({
	name,
	description: name,
	inputSchema: { type: "object", properties: {} },
	call: async () => ({ text: "pong", isError: false }),
});
function turnInput(prompt: string, more: Partial<TurnInput> = {}): TurnInput {
	const inbox = new Inbox<never>();
	return {
		prompt,
		attachments: [],
		sessionId: 1,
		cwd: join(fx.root, "project"),
		model: null,
		thinking: null,
		resume: null,
		mcp: [],
		tools: [tool("ui_ping")],
		signal: new AbortController().signal,
		history: async () => "",
		steering: { next: () => inbox.next(), close: () => void inbox.close() },
		...more,
	};
}

for (const driver of ["sdk", "cli"] as const) {
	describe(`Claude Code kept open (${driver})`, () => {
		test("one process for the chat's turns; its background work ends, and Claude goes on by itself", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "serve until told" });
			await until("the background work", async () => (await doc(id))?.background?.[0]?.text === "bun run dev");
			writeFileSync(`${log}.end`, "");
			await says(id, "It is done");
			expect((await idle(id)).background).toEqual([]);
			await service!.send(id, "hello", "followUp", "r2");
			await says(id, "You said: hello");
			await idle(id);
			expect(started()).toHaveLength(1);
			const lines = await transcript(id);
			expect(lines).toContain("Claude Code went on by itself: the command ended");
			expect(lines).toContain("Claude Code went on by itself: the command ended");
			expect(lines.filter((line) => line === "")).toEqual([]);
		});

		test("a subagent's steps show while it works, and stay with its call", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "explore" });
			const work = await until("the subagent", async () => (await doc(id))?.background?.find((item) => item.step));
			expect(work).toMatchObject({ id: "x1", type: "agent", agent: "Explore", foreground: true, callId: "toolu_x" });
			expect(work).toMatchObject({ text: "Look around", step: "Reading cart/load.ts", steps: 2, tokens: 1200 });
			const live = await until("its steps in the chat", async () => (await subagentCall(id, "toolu_x"))?.steps);
			expect(live.map(({ name, status }) => [name, status])).toEqual([
				["Grep", "done"],
				["Read", "running"],
			]);
			const now = await idle(id);
			expect(now.background).toEqual([]);
			expect(now.subagents).toEqual({});
			const call = await subagentCall(id, "toolu_x");
			expect(call).toMatchObject({ status: "done", report: "One query per item." });
			expect(call?.output).toContain("[Subagent hand-back]");
			expect(call?.steps?.map(({ output }) => output)).toEqual([
				"cart/load.ts:12",
				"for (const item of cart) await load(item);",
			]);
		});

		test("a subagent's steps that come as the turn ends are there once", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "late" });
			await idle(id);
			const call = await until("its end", async () => {
				const now = await subagentCall(id, "toolu_l");
				return now?.report && now;
			});
			expect(call).toMatchObject({ status: "done", report: "Looked." });
			expect(call.steps?.map(({ callId, status }) => [callId, status])).toEqual([["toolu_l1", "done"]]);
			expect((await doc(id))?.background).toEqual([]);
			expect((await doc(id))?.subagents).toEqual({});
		});

		test("a subagent that goes to the background says so in the chat", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "move" });
			await until("its step", async () => (await doc(id))?.subagents?.toolu_m?.steps.length === 1);
			expect((await subagentCall(id, "toolu_m"))?.report).toBeUndefined();
			await idle(id);
			expect(await subagentCall(id, "toolu_m")).toMatchObject({ status: "running", report: "" });
		});

		test("one piece of work is stopped by itself, also during a turn", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "team" });
			await until("its steps", async () => (await doc(id))?.subagents?.toolu_t?.steps.length === 2);
			await idle(id);
			expect((await subagentCall(id, "toolu_t"))?.status).toBe("running");
			await service!.send(id, "wait", "followUp", "r2");
			await until("the turn", async () => JSON.stringify((await doc(id))?.message ?? null).includes("Working"));

			await service!.stopWork(id, "t1");
			const left = await until("one to be left", async () => {
				const work = (await doc(id))?.background;
				return work?.length === 1 && work;
			});
			expect(left[0]).toMatchObject({ id: "d1", type: "command", text: "Start the dev server" });
			const call = await subagentCall(id, "toolu_t");
			expect(call).toMatchObject({ status: "stopped", report: "" });
			expect(call?.steps?.map(({ status }) => status)).toEqual(["done", "stopped"]);
			expect((await doc(id))?.run).not.toBeNull();

			await service!.stopWork(id, "d1");
			await says(id, "Stopped in the background: Start the dev server");
			await expect(service!.stopWork(id, "d1")).rejects.toThrow("not running any more");
			await service!.abort(id);
			await idle(id);
			expect(started()).toHaveLength(1);
		});

		test("its question reaches the user, and the answer goes back", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "ask" });
			const question = await until("the question", async () => (await doc(id))?.question);
			expect(question).toMatchObject({ title: "Claude has a question", questions: [{ question: "Which color?" }] });
			expect(service!.session(id)?.waitingForInput).toBe(true);
			await expect(service!.answerQuestion(id, "another", { "Which color?": "Red" })).rejects.toThrow("no longer");
			await service!.answerQuestion(id, question.id, { "Which color?": "Blue" });
			await says(id, '"answers":{"Which color?":"Blue"}');
			expect((await idle(id)).question).toBeNull();
			expect(service!.session(id)?.waitingForInput).toBe(false);
		});

		test("Stop ends the turn, not the process or its background work; stopping that ends both", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "keep" });
			await idle(id);
			await service!.send(id, "wait", "followUp", "r2");
			await says(id, "Started");
			await until("the turn", async () => JSON.stringify((await doc(id))?.message ?? null).includes("Working"));
			await service!.abort(id);
			expect((await idle(id)).background).toHaveLength(1);
			await service!.send(id, "still here", "followUp", "r3");
			await says(id, "You said: still here");
			await idle(id);
			expect(started()).toHaveLength(1);

			await service!.stopBackground(id);
			await says(id, "Stopped in the background: bun run dev");
			expect((await doc(id))?.background).toEqual([]);
			await until("the process to end", () => !alive(started()[0]!.started!));
			const { resume } = await idle(id);
			await service!.send(id, "back again", "followUp", "r4");
			await says(id, "You said: back again");
			expect(started()[1]!.args!.join(" ")).toMatch(new RegExp(`--resume[= ]${resume}`));
		});

		test("Stop as the answer comes in ends nothing else: the process, its background work, the next message", async () => {
			engine = claude(driver);
			const lost: unknown[] = [];
			const work: string[] = [];
			engine.connect!({
				turnStarted() {},
				background: (_, list) => work.splice(0, work.length, ...list.map((item) => item.text)),
				lost: (_, list) => lost.push(list),
				ask: () => Promise.reject(new Error("no")),
			});
			await Array.fromAsync(engine.run(turnInput("keep")));
			const stop = new AbortController();
			const stopped = (async () => {
				for await (const event of engine.run(turnInput("hello", { resume: "any", signal: stop.signal }))) {
					// The result is in by now, and not read yet.
					if (event.type === "partial") await Bun.sleep(150).then(() => stop.abort(new Error("stopped")));
				}
			})();
			await expect(stopped).rejects.toThrow("stopped");
			const next = JSON.stringify(await Array.fromAsync(engine.run(turnInput("go on", { resume: "any" }))));
			expect(next).toContain("You said: go on");
			expect(started()).toHaveLength(1);
			expect(work).toEqual(["bun run dev"]);
			expect(lost).toEqual([]);
		});

		test("a process that dies by itself leaves a note of its background work", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "keep" });
			await until("the background work", async () => (await doc(id))?.background?.length);
			await idle(id);
			process.kill(started()[0]!.started!, "SIGKILL");
			await says(id, "The chat's CLI ended, and with it in the background: bun run dev");
			await until("no background work", async () => (await doc(id))?.background?.length === 0);
			await service!.send(id, "hello", "followUp", "r2");
			await says(id, "You said: hello");
		});

		test("a session Claude Code lost starts anew with the messages tiny saved", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "remember me" });
			await idle(id);
			engine.release!(id);
			const conversation = await service!.harness.conversation(id as never, BACKGROUND);
			await conversation!.commit(async (tx) => {
				(await tx.doc(AgentDoc, conversation!.id)).resume = "forgotten";
			}, BACKGROUND);
			await service!.send(id, "who am I?", "followUp", "r2");
			await says(id, "started a new one from the messages tiny saved");
			await says(id, "You said: <earlier_conversation>");
			const answer = (await transcript(id)).at(-1)!;
			expect(answer).toContain("User: remember me\nYou: You said: remember me");
			expect(answer).toEndWith("who am I?");
		});

		test("an answer cut off by a restart goes on by itself, in the same session", async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "stuck" });
			await until("the command", async () => JSON.stringify(await doc(id)).includes("make everything"));
			const session = (await doc(id))!.resume!;
			await service!.close();
			// Claude would take an interrupt for the user's wish to stop.
			expect(logged().some(({ request }) => request?.subtype === "interrupt")).toBe(false);
			await open(driver);
			await says(id, "You said: [This is from tiny");
			expect((await idle(id)).failure).toBeNull();
			expect((await transcript(id)).join()).toContain('- Bash {"command":"make everything"}');
			expect(started()[1]!.args!.join(" ")).toContain(session);
		});

		test("tiny's tools, a new model and thinking level reach the open process", async () => {
			engine = claude(driver);
			const run = async (turn: TurnInput) => JSON.stringify(await Array.fromAsync(engine.run(turn)));
			expect(await run(turnInput("tool"))).toContain("pong");
			const next = { resume: "any", model: "opus", thinking: "high", tools: [tool("ui_ping"), tool("ui_new")] };
			expect(await run(turnInput("tool", next as Partial<TurnInput>))).toContain("pong");
			expect(started()).toHaveLength(1);
			const requests = logged().flatMap(({ type, request }) =>
				type === "control_request" && request ? [request] : [],
			);
			expect(requests).toContainEqual(expect.objectContaining({ subtype: "set_model", model: "opus" }));
			expect(requests).toContainEqual(
				expect.objectContaining({ subtype: "apply_flag_settings", settings: { effortLevel: "high" } }),
			);
			const given = requests.filter(({ subtype }) => subtype === "mcp_set_servers").map(({ servers }) => servers);
			expect(given.map((servers) => Object.keys(servers as object))).toEqual([[], ["tiny"]]);
		});
	});
}

test("an idle process ends after a while, one with background work stays", async () => {
	await open("cli", 100);
	const chat = await service!.createSession({ engine: "claude-code", text: "hi" });
	await idle(chat.id);
	await until("the idle process to end", () => !alive(started()[0]!.started!));
	const busy = await service!.createSession({ engine: "claude-code", text: "keep" });
	await idle(busy.id);
	await Bun.sleep(400);
	expect(alive(started()[1]!.started!)).toBe(true);
});

test("after a restart the chat says what ended in the background, and goes on", async () => {
	await open("cli");
	const { id } = await service!.createSession({ engine: "claude-code", text: "keep" });
	await until("the background work", async () => (await doc(id))?.background?.length);
	await idle(id);
	await service!.close();
	await until("the process to end", () => !alive(started()[0]!.started!));
	await open("cli");
	await says(id, "tiny restarted, which ended in the background: bun run dev");
	expect((await doc(id))?.background).toEqual([]);
	await service!.send(id, "hello", "followUp", "r2");
	await says(id, "You said: hello");
});

test("after a restart a subagent's steps are still there, stopped", async () => {
	await open("cli");
	const { id } = await service!.createSession({ engine: "claude-code", text: "team" });
	await until("its steps", async () => (await doc(id))?.subagents?.toolu_t?.steps.length === 2);
	await idle(id);
	await service!.close();
	await open("cli");
	await says(id, "tiny restarted, which ended in the background: Check other carts; Start the dev server");
	expect((await doc(id))?.subagents).toEqual({});
	expect((await subagentCall(id, "toolu_t"))?.steps?.map(({ status }) => status)).toEqual(["done", "stopped"]);
});

test("a question asked between turns stays through the next turn, until it is answered", async () => {
	let events: EngineEvents | undefined;
	engine = {
		id: "claude-code",
		name: "Fake",
		note: "",
		media: { inline: [] },
		availability: () => ({ available: true }),
		connect: (connected) => {
			events = connected;
		},
		async *run() {
			yield { type: "session", id: "s" };
			yield { type: "done" };
		},
	};
	service = await fx.open({ engines: [engine] });
	const { id } = await service.createSession({ engine: "claude-code", text: "hi" });
	await idle(id);
	const question = { title: "Allow this step?", questions: [{ question: "Allow?", options: [{ label: "Allow" }] }] };
	const answer = events!.ask(id, question, new AbortController().signal);
	const shown = await until("the question", async () => (await doc(id))?.question);
	await service.send(id, "another message", "followUp", "r2");
	expect((await idle(id)).question?.id).toBe(shown.id);
	await service.answerQuestion(id, shown.id, { "Allow?": "Allow" });
	expect(await answer).toEqual({ "Allow?": "Allow" });
	await until("no question", async () => (await doc(id))?.question === null);
});

describe("CLIs that outlive tiny", () => {
	/** A tiny that starts `sleep`, as either driver notes its CLI, and is killed outright. */
	async function crashed(): Promise<number> {
		const script = join(fx.root, "crash.ts");
		writeFileSync(
			script,
			`import { Leftovers } from ${JSON.stringify(join(import.meta.dir, "../src/vendors/leftovers.ts"))};
const child = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] });
new Leftovers(${JSON.stringify(running())}).add(child.pid, child.exited);
console.log(child.pid);
process.kill(process.pid, "SIGKILL");`,
		);
		const tiny = Bun.spawn(["bun", script], { stdout: "pipe" });
		const pid = Number(await new Response(tiny.stdout).text());
		await tiny.exited;
		expect(alive(pid)).toBe(true);
		return pid;
	}

	test("the next tiny ends them before its chats go on", async () => {
		const pid = await crashed();
		await open("cli");
		expect(alive(pid)).toBe(false);
		expect(readdirSync(running())).toEqual([]);
	});

	test("a process that only has the id of one, or whose tiny still runs, is left alone", async () => {
		const pid = await crashed();
		const note = join(running(), String(pid));
		writeFileSync(note, JSON.stringify({ ...JSON.parse(readFileSync(note, "utf8")), started: 0 }));
		const own = Bun.spawn(["sleep", "60"]);
		const leftovers = new Leftovers(running());
		leftovers.add(own.pid, own.exited);
		expect(await leftovers.end()).toBe(0);
		expect([alive(pid), alive(own.pid)]).toEqual([true, true]);
		process.kill(pid);
		own.kill();
		await own.exited;
		expect(readdirSync(running())).toEqual([]);
	});

	for (const driver of ["sdk", "cli"] as const) {
		test(`a chat's claude is noted while it runs (${driver})`, async () => {
			await open(driver);
			const { id } = await service!.createSession({ engine: "claude-code", text: "hi" });
			await idle(id);
			expect(readdirSync(running())).toEqual([String(started()[0]!.started)]);
			engine.release!(id);
			await until("the note to go", () => readdirSync(running()).length === 0);
		});
	}
});
