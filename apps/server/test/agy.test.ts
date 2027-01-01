// agy as an engine, against a fake `agy acp` (./fake-agy.ts) and agy's own recorded stream: no real agy runs here.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { AGENT_DOC, AGENT_ENTRY_KINDS, buildDisplay, type McpToolDetails } from "@tiny/core";
import { AgentDoc } from "../src/agent.ts";
import type { AssistantService } from "../src/service.ts";
import { createAgyEngine, groupModels, variantFor } from "../src/vendors/agy/index.ts";
import { type AcpPromptResult, type AcpUpdate, AgyTranslator } from "../src/vendors/agy/translate.ts";
import type { Engine, TurnEvent } from "../src/vendors/types.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

const RECORDED = readFileSync(join(import.meta.dir, "../src/vendors/agy/fixtures/echo-turn.jsonl"), "utf8")
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line));

describe("agy's stream", () => {
	test("the recorded turn: a shell step, its output, the answer, and the turn's usage", () => {
		const translator = new AgyTranslator("gemini-4-neon-high");
		const events: TurnEvent[] = [];
		for (const message of RECORDED) {
			if (message.method === "session/update") events.push(...translator.push(message.params.update as AcpUpdate));
		}
		const result = RECORDED.find((message) => message.result?.stopReason).result as AcpPromptResult;
		events.push(...translator.finish(result));
		// What fills agy's context: a total and the window, no breakdown.
		const contexts = events.filter((event) => event.type === "context");
		expect(contexts.at(-1)?.type === "context" && contexts.at(-1)).toMatchObject({
			context: { total: 11598, window: 1048576, rows: [] },
		});
		const shown = events.filter((event) => event.type !== "partial" && event.type !== "context");
		const kinds = shown.map((event) => event.type);
		expect(kinds).toEqual(["assistant", "toolResult", "assistant", "done"]);
		const [call, output, answer, done] = shown;
		expect(call?.type === "assistant" && call.message.content[0]).toMatchObject({
			type: "toolCall",
			name: "run_command",
			arguments: { CommandLine: "echo tiny-fixture" },
		});
		expect(call?.type === "assistant" && call.message.stopReason).toBe("toolUse");
		expect(output?.type === "toolResult" && output.message.content[0]).toMatchObject({ type: "text" });
		expect(output?.type === "toolResult" && JSON.stringify(output.message.content)).toContain("tiny-fixture");
		expect(answer?.type === "assistant" && answer.message.content).toEqual([{ type: "text", text: "OK" }]);
		expect(done?.type === "done" && done.usage).toMatchObject({ input: 13796, output: 93, cacheRead: 9263 });
	});

	test("agy's call_mcp_tool step shows as the MCP tool it calls", () => {
		const translator = new AgyTranslator("m");
		const rawInput = { ServerName: "tiny-2", ToolName: "ui_addNote", Arguments: { id: "a" } };
		translator.push({
			sessionUpdate: "tool_call",
			toolCallId: "t",
			name: "call_mcp_tool",
			status: "in_progress",
			rawInput,
		});
		const [message] = translator.push({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
		expect(message?.type === "assistant" && message.message.content[0]).toEqual({
			type: "toolCall",
			id: "t",
			name: "ui_addNote",
			arguments: { id: "a" },
		});
	});

	test("thinking, a failed step, and a stopped turn", () => {
		const translator = new AgyTranslator("m");
		const events = [
			...translator.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } }),
			...translator.push({ sessionUpdate: "tool_call", toolCallId: "a", name: "read", status: "in_progress" }),
			...translator.push({
				sessionUpdate: "tool_call_update",
				toolCallId: "a",
				status: "failed",
				rawOutput: "no file",
			}),
			...translator.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Sorry" } }),
			...translator.finish({ stopReason: "cancelled" }),
		].filter((event) => event.type !== "partial");
		expect(events.map((event) => event.type)).toEqual(["assistant", "toolResult", "assistant", "done"]);
		expect(events[0]?.type === "assistant" && events[0].message.content[0]).toEqual({
			type: "thinking",
			thinking: "Hmm",
		});
		expect(events[1]?.type === "toolResult" && events[1].message).toMatchObject({
			isError: true,
			content: [{ text: "no file" }],
		});
		expect(events[2]?.type === "assistant" && events[2].message.stopReason).toBe("aborted");
	});
});

let fx: Fixture;
let service: AssistantService | undefined;
let engine: Engine;
let log: string;

beforeEach(() => {
	fx = fixture();
	log = join(fx.root, "agy.log");
	const command = join(fx.root, "agy");
	writeFileSync(command, `#!/bin/sh\nexec bun ${join(import.meta.dir, "fake-agy.ts")} "$@"\n`);
	chmodSync(command, 0o755);
	process.env.FAKE_AGY_LOG = log;
});

afterEach(async () => {
	await service?.close();
	service = undefined;
	fx.cleanup();
	delete process.env.FAKE_AGY_LOG;
	delete process.env.FAKE_AGY_SLOW_INIT;
	delete process.env.TINY_TEST_SECRET;
});

async function open(secretNames: string[] = []): Promise<AssistantService> {
	engine = createAgyEngine({
		command: join(fx.root, "agy"),
		chatsDir: join(fx.root, "data/agy"),
		idleMs: 60_000,
		quietMs: 300,
		secretNames,
	});
	service = await fx.open({ engines: [engine] });
	return service;
}

const sent = () =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> })
		: [];

async function finished(id: number) {
	return until("the turn to end", async () => {
		const doc = await service!.harness.snapshot(AgentDoc, id as never, BACKGROUND);
		return doc?.run === null && doc.resume !== null && doc;
	});
}

async function texts(id: number): Promise<string[]> {
	const { items } = await service!.entries(id, undefined, 50);
	return items.flatMap((entry) => {
		const content = (entry.model?.[0] as { content?: unknown })?.content;
		if (typeof content === "string") return [content];
		return (Array.isArray(content) ? content : [])
			.filter((block: { type: string }) => block.type === "text")
			.map((block: { text?: string }) => block.text ?? "");
	});
}

describe("agy chats", () => {
	test("lists each agy model once; the thinking level picks the variant nearest it", () => {
		const models = groupModels([
			{ modelId: "gemini-4-hydrogen-high", name: "Gemini Hydrogen (High)" },
			{ modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
			{ modelId: "gemini-4-hydrogen-xhigh", name: "Gemini Hydrogen (XHigh)" },
			{ modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
			{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
		]);
		expect(models).toEqual([
			{ id: "gemini-4-hydrogen", name: "Gemini Hydrogen", efforts: ["low", "high", "xhigh"] },
			{ id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["medium"] },
			{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
		]);
		expect(variantFor(models, "gemini-4-hydrogen", "xhigh")).toBe("gemini-4-hydrogen-xhigh");
		expect(variantFor(models, "gemini-4-hydrogen", "off")).toBe("gemini-4-hydrogen-low");
		expect(variantFor(models, "gemini-4-hydrogen", "medium")).toBe("gemini-4-hydrogen-low"); // between two: the lower
		expect(variantFor(models, "gemini-4-carbon", "xhigh")).toBe("gemini-4-carbon-medium");
		expect(variantFor(models, "gemini-pro-orchestrator-neon", "high")).toBe("gemini-pro-orchestrator-neon");
		expect(variantFor(models, "gemini-4-hydrogen-high", "low")).toBe("gemini-4-hydrogen-high"); // a chat from before
	});

	test("offers agy's own models; a turn is recorded; a new process loads agy's session, without its replayed history", async () => {
		await open();
		// At start tiny asks agy for its models: one entry per model, its effort variants behind the thinking level.
		const agyModels = () =>
			service!
				.state()
				.engines.find((engine) => engine.id === "agy")
				?.models?.map((model) => `${model.id}:${model.name}:${model.reasoning}`);
		await until("agy's own list", async () => agyModels()?.[0] === "fake-model:Fake Model:true");
		expect(agyModels()).toEqual(["fake-model:Fake Model:true", "fake-solo:Fake Solo:false"]);
		const session = await service!.createSession({ engine: "agy", text: "echo", thinking: "high" });
		expect(session.model).toBe("agy/fake-model");
		const doc = await finished(session.id);
		// agy reports a total only: tiny counts the messages, and the rest is agy's own.
		const report = await service!.contextReport(session.id);
		expect(report).toMatchObject({ source: "engine", total: 11598, window: 1048576 });
		expect(report.rows.map((row) => row.label)).toEqual(["The engine's own instructions and tools", "Messages"]);
		expect(report.rows.reduce((sum, row) => sum + row.tokens, 0)).toBe(11598);
		const { items } = await service!.entries(session.id, undefined, 50);
		expect(items.map((entry) => entry.kind)).toEqual([
			AGENT_ENTRY_KINDS.user,
			AGENT_ENTRY_KINDS.assistant,
			AGENT_ENTRY_KINDS.toolResult,
			AGENT_ENTRY_KINDS.assistant,
		]);
		// A plain chat works in its own folder, outside the assistant folder.
		expect(existsSync(join(fx.root, "data/agy", String(session.id)))).toBe(true);
		engine.release!(session.id);
		await service!.send(session.id, "hello again", "followUp", "r2");
		await until("the second answer", async () => (await texts(session.id)).includes("You said: hello again"));
		expect(sent().find((message) => message.method === "session/load")?.params?.sessionId).toBe(doc.resume);
		expect(await texts(session.id)).not.toContain("OLD HISTORY");
		// The chat's thinking level picks agy's variant of the model.
		expect(sent().find((message) => message.method === "session/set_model")?.params?.modelId).toBe("fake-model-high");
	});

	test("a session agy forgot starts a new one, with a notice", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "hi" });
		await finished(session.id);
		await service!.harness.conversation(session.id as never, BACKGROUND).then((conversation) =>
			conversation!.commit(async (tx) => {
				(await tx.doc(AgentDoc, conversation!.id)).resume = "forgotten";
			}, BACKGROUND),
		);
		await service!.send(session.id, "still there?", "followUp", "r2");
		const answer = await until("the answer", async () =>
			(await texts(session.id)).find((text) => text.startsWith("You said: <earlier")),
		);
		expect(answer).toContain("User: hi\nYou: You said: hi");
		expect(answer).toEndWith("still there?");
		const { items } = await service!.entries(session.id, undefined, 50);
		expect(JSON.stringify(items)).toContain("agy could not load its session");
	});

	test("one process for the chat's turns; the daemon it leaves running shows until it is stopped", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "serve" });
		const doc = await finished(session.id);
		expect(doc.background).toMatchObject([{ id: "serve_1", kind: "task", text: "bun run dev" }]);
		await service!.send(session.id, "hello", "followUp", "r2");
		await until("the answer", async () => (await texts(session.id)).includes("You said: hello"));
		await finished(session.id);
		const opened = sent().filter(
			(message) => message.method === "session/new" && /\/\d+$/.test(String(message.params?.cwd)),
		);
		expect(opened).toHaveLength(1);
		expect(sent().some((message) => message.method === "session/load")).toBe(false);

		await service!.stopBackground(session.id);
		const { items } = await service!.entries(session.id, undefined, 50);
		expect(JSON.stringify(items)).toContain("Stopped in the background: bun run dev");
		expect((await finished(session.id)).background).toMatchObject([]);
	});

	test("agy's question goes to the user, and the answer back to agy", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "ask permission" });
		const question = await until("the question", async () => {
			const doc = await service!.harness.snapshot(AgentDoc, session.id as never, BACKGROUND);
			return doc?.question;
		});
		expect(question).toMatchObject({
			questions: [{ question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }],
		});
		expect(service!.session(session.id)?.waitingForInput).toBe(true);
		await service!.answerQuestion(session.id, question!.id, { "Which color?": "Blue" });
		expect((await finished(session.id)).question).toBeNull();
		expect((await texts(session.id)).at(-1)).toContain('"optionId":"b"');
	});

	test("Stop while agy asks withdraws the question and keeps the process", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "ask permission" });
		const snapshot = () => service!.harness.snapshot(AgentDoc, session.id as never, BACKGROUND);
		const question = await until("the question", async () => (await snapshot())?.question);
		await service!.abort(session.id);
		await until("no question", async () => (await snapshot())?.question === null);
		await expect(service!.answerQuestion(session.id, question.id, { "Which color?": "Blue" })).rejects.toThrow();
		await service!.send(session.id, "hello", "followUp", "r2");
		await until("the answer", async () => (await texts(session.id)).includes("You said: hello"));
		expect(sent().some((message) => message.method === "session/load")).toBe(false);
	});

	const live = async (id: number) => (await service!.harness.snapshot(AgentDoc, id as never, BACKGROUND))!;
	const entriesOf = async (id: number) => JSON.stringify((await service!.entries(id, undefined, 50)).items);

	test("a daemon that ends leaves the list, its step gets its result, and agy's news is a turn of its own", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "serve briefly" });
		await until("agy's own turn", async () => (await texts(session.id)).includes("The server ended"));
		expect((await finished(session.id)).background).toMatchObject([]);
		expect(await texts(session.id)).toEqual(["serve briefly", "Started", "bye", "The server ended"]);
		expect(await entriesOf(session.id)).toContain("agy went on by itself");
	});

	test("after a restart the chat says that agy's daemon ended", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "serve" });
		await finished(session.id);
		await service!.close();
		await open();
		await until("the notice", async () =>
			(await entriesOf(session.id)).includes("tiny restarted, which ended in the background: bun run dev"),
		);
	});

	test("an answer cut off by a restart goes on by itself, in the same session", async () => {
		await open();
		const { id } = await service!.createSession({ engine: "agy", text: "run" });
		const agent = () => service!.harness.snapshot(AgentDoc, id as never, BACKGROUND);
		await until("the command", async () => JSON.stringify(await agent()).includes("sleep 60"));
		await service!.close();
		await open();
		const doc = await finished(id);
		expect(doc.failure).toBeNull();
		expect(await entriesOf(id)).toContain("tiny restarted during this answer: agy goes on by itself");
		const answer = (await texts(id)).at(-1)!;
		expect(answer).toContain("You said: [This is from tiny");
		expect(answer).toContain('- run_command {"CommandLine":"sleep 60"}');
		const methods = sent().map(({ method }) => method);
		expect(methods).not.toContain("session/cancel");
		expect(sent().find(({ method }) => method === "session/load")?.params?.sessionId).toBe(doc.resume);
	});

	test("a timer does not keep the turn open: it shows as a schedule until it has fired", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "timer" });
		const doc = await finished(session.id);
		expect(doc.background).toMatchObject([{ id: "schedule_1", kind: "schedule", text: "Reply WAKE (in 1 s)" }]);
		expect(await texts(session.id)).toEqual(["timer", "OK"]);
		await until("the timer", async () => (await texts(session.id)).includes("WAKE"));
		const after = await finished(session.id);
		expect(after.background).toMatchObject([]);
		// The prompt ended with the timer: its usage counts.
		expect(JSON.stringify(after.usage)).toContain('"input":7');
	});

	test("a recurring schedule: each time is a turn of its own, and a message goes through", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "cron" });
		expect((await finished(session.id)).background).toMatchObject([
			{ id: "schedule_1", kind: "schedule", text: "Reply TICK (* * * * *)" },
		]);
		const ticks = async () => (await texts(session.id)).filter((text) => text === "TICK").length;
		await until("two ticks", async () => (await ticks()) >= 2);
		await service!.send(session.id, "hello", "followUp", "r2");
		await until("the answer", async () => (await texts(session.id)).includes("You said: hello"));
		await finished(session.id);
	});

	test("agy's question step goes to the user; the answer is its result and the next prompt, in the same turn", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "ask" });
		const question = await until("the question", async () => (await live(session.id)).question);
		expect(question.questions).toEqual([
			{ question: "Which color?", options: [{ label: "(Recommended) Red" }, { label: "Blue" }] },
		]);
		expect(service!.session(session.id)?.waitingForInput).toBe(true);
		await service!.answerQuestion(session.id, question.id, { "Which color?": "Blue" });
		expect((await finished(session.id)).question).toBeNull();
		expect(await texts(session.id)).toEqual(["ask", "Which color?\n- [1] Red\n- [2] Blue", "Blue", "PICKED Blue"]);
	});

	test("a message instead of an answer withdraws agy's question", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "ask" });
		await until("the question", async () => (await live(session.id)).question);
		await service!.send(session.id, "Green", "steer", "r2");
		expect((await finished(session.id)).question).toBeNull();
		expect((await texts(session.id)).slice(-2)).toEqual(["Green", "PICKED Green"]);
		expect(sent().filter((message) => message.method === "session/prompt")).toHaveLength(2);
	});

	test("Stop while agy's question step waits: no card, and its daemon goes on", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "serve" });
		await finished(session.id);
		await service!.send(session.id, "ask", "followUp", "r2");
		await until("the question", async () => (await live(session.id)).question);
		await service!.abort(session.id);
		const doc = await until("no question", async () => {
			const now = await live(session.id);
			return now.question === null && now.run === null && now;
		});
		expect(doc.background).toHaveLength(1);
		expect(sent().some((message) => message.method === "session/cancel")).toBe(false);
	});

	test("Stop keeps the command it interrupts, and says which background work it ended", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "serve" });
		await finished(session.id);
		const steps = async () => {
			const { items } = await service!.entries(session.id, undefined, 50);
			return buildDisplay(items, { [AGENT_DOC]: (await live(session.id)) as never })
				.flatMap((item) => (item.type === "assistant" ? item.parts : []))
				.flatMap((part) => (part.type === "tool" ? [[part.tool.callId, part.tool.status]] : []));
		};
		// The daemon's step has no result yet, but it runs.
		expect(await steps()).toEqual([["serve_1", "running"]]);
		await service!.send(session.id, "run", "followUp", "r2");
		await until("the command", async () =>
			(await steps()).some(([id, status]) => id === "run_1" && status === "running"),
		);
		await service!.abort(session.id);
		await until("the notice", async () =>
			(await entriesOf(session.id)).includes("Stopped in the background: bun run dev"),
		);
		await until("the empty list", async () => (await live(session.id)).background?.length === 0);
		expect(await steps()).toEqual([
			["serve_1", "stopped"],
			["run_1", "stopped"],
		]);
	});

	test("agy gets none of .env", async () => {
		process.env.TINY_TEST_SECRET = "not for agy";
		await open(["TINY_TEST_SECRET"]);
		const session = await service!.createSession({ engine: "agy", text: "hi" });
		await finished(session.id);
		expect(sent().find((message) => message.method === "_start")?.params).toEqual({ secret: null });
	});

	test("Stop before the prompt went out: agy never gets it", async () => {
		process.env.FAKE_AGY_SLOW_INIT = "1";
		await open();
		const session = await service!.createSession({ engine: "agy", text: "hi" });
		await until("agy to start", () => sent().some((message) => message.method === "initialize"));
		await service!.abort(session.id);
		await until("idle", () => service!.session(session.id)?.busy === false);
		await Bun.sleep(700);
		expect(sent().some((message) => message.method === "session/prompt")).toBe(false);
	});

	test("a message sent mid-turn goes into agy's running turn, as one more prompt", async () => {
		await open();
		expect(service!.state().engines.find((engine) => engine.id === "agy")?.steer).toBe(true);
		const session = await service!.createSession({ engine: "agy", text: "wait" });
		await until("agy to be writing", async () => {
			const doc = await service!.harness.snapshot(AgentDoc, session.id as never, BACKGROUND);
			return JSON.stringify(doc?.message ?? null).includes("Working");
		});
		await service!.send(session.id, "also this", "steer", "r2");
		await finished(session.id);
		expect(sent().filter((message) => message.method === "session/prompt")).toHaveLength(2);
		expect(await texts(session.id)).toEqual(["wait", "Working", "also this", "You said: also this"]);
	});

	test("Stop cancels agy's turn", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "wait" });
		await until("the turn to start", () => sent().some((message) => message.method === "session/prompt"));
		await service!.abort(session.id);
		await until("the cancel", () => sent().some((message) => message.method === "session/cancel"));
		await until("idle", () => service!.session(session.id)?.busy === false);
	});
});

describe("the custom UI in agy chats", () => {
	beforeEach(() => {
		cpSync(join(import.meta.dir, "../../../examples/canvas/canvas"), join(fx.config.assistantDir, "canvas"), {
			recursive: true,
		});
		fx.config.ui = "canvas";
	});

	test("the Context view lists the custom UI's tools tiny gives agy", async () => {
		await open();
		const session = await service!.createSession({ engine: "agy", text: "echo" });
		await finished(session.id);
		const row = (await service!.contextReport(session.id)).rows.find((entry) => entry.label === "Custom UI tools");
		expect(row?.tools?.map((tool) => tool.name)).toEqual([
			"ui_read",
			"ui_addNote",
			"ui_addImage",
			"ui_editNote",
			"ui_moveNote",
			"ui_removeNote",
		]);
		expect(row?.tools?.[1]?.description).toContain("note");
		expect(row?.tokens).toBeGreaterThan(0);
	});

	test("agy gets the ui_* tools on a loopback endpoint with its own token, and its writes follow push without pull", async () => {
		await open();
		const agyChat = await service!.createSession({ engine: "agy" });
		const add = { server: `tiny-${agyChat.id}`, tool: "ui_addNote", args: { id: "a", text: "from agy", x: 1, y: 1 } };
		await service!.send(agyChat.id, `call ${JSON.stringify([add])}`, "followUp", "r1");
		await finished(agyChat.id);
		expect((await texts(agyChat.id)).at(-1)).toBe("done");
		const { value, stop } = await service!.follow(agyChat.id, () => {});
		stop();
		expect((value.docs["ui.board"] as { notes: Record<string, { text: string }> }).notes.a?.text).toBe("from agy");

		// The chat's own session (tiny's model check at start opens one with no servers).
		const opened = sent().find((message) => message.method === "session/new" && message.params?.mcpServers?.length > 0);
		const mcp = opened?.params?.mcpServers as {
			name: string;
			url: string;
			headers: { name: string; value: string }[];
		}[];
		expect(mcp[0]?.name).toBe(`tiny-${agyChat.id}`);
		expect(mcp[0]?.url).toStartWith("http://127.0.0.1:");
		expect(mcp[0]?.headers[0]?.value).toMatch(/^Bearer [0-9a-f]{48}$/);

		// You move the note; agy, which has not seen that, moves it too: refused until it has read the board.
		await service!.act(agyChat.id, "moveNote", { id: "a", x: 500, y: 500 });
		const call = { server: `tiny-${agyChat.id}`, tool: "ui_moveNote", args: { id: "a", x: 0, y: 0 } };
		const read = { ...call, tool: "ui_read", args: {} };
		await service!.send(agyChat.id, `call ${JSON.stringify([call, call, read, call])}`, "followUp", "r2");
		await until("the replies", async () => (await texts(agyChat.id)).some((text) => text.includes(" | ")));
		const replies = (await texts(agyChat.id)).at(-1)!.split(" | ");
		expect(replies[0]).toContain("error: Refused, nothing was changed");
		expect(replies[1]).toBe(replies[0]!);
		expect(replies[3]).toBe("done");
		// Each process has its own token, and an ended one's no longer works.
		engine.release!(agyChat.id);
		await service!.send(agyChat.id, "hello", "followUp", "r3");
		await until("the third answer", async () => (await texts(agyChat.id)).includes("You said: hello"));
		const loaded = sent().find((message) => message.method === "session/load")?.params?.mcpServers as typeof mcp;
		expect(loaded[0]?.headers[0]?.value).toMatch(/^Bearer [0-9a-f]{48}$/);
		expect(loaded[0]?.headers[0]?.value).not.toBe(mcp[0]?.headers[0]?.value);
		const response = await fetch(mcp[0]!.url, {
			method: "POST",
			headers: { authorization: mcp[0]!.headers[0]!.value },
			body: "{}",
		}).catch(() => undefined);
		expect(response?.status ?? 0).not.toBe(200);
	});

	test("an image from agy: a real image is copied in and shown; anything else is refused", async () => {
		writeFileSync(
			join(fx.config.assistantDir, "canvas/state.ts"),
			`import { action, defineUI, doc, file, obj, str } from "tiny-assistant/define";
export default defineUI({
	docs: { board: doc({ version: 1, initial: () => ({ images: {} as Record<string, string> }) }) },
	actions: { addImage: action({ args: obj({ id: str(), image: file() }), model: "Place an image.", run: ({ board }, a) => { board.images[a.id] = a.image; } }) },
});`,
		);
		const png = join(fx.root, "pic.png");
		writeFileSync(
			png,
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			),
		);
		writeFileSync(join(fx.root, ".env"), "SECRET=1");
		await open();
		const agyChat = await service!.createSession({ engine: "agy" });
		const server = `tiny-${agyChat.id}`;
		await service!.send(
			agyChat.id,
			`call ${JSON.stringify([
				{ server, tool: "ui_read", args: {} },
				{ server, tool: "ui_addImage", args: { id: "pic", image: png } },
				{ server, tool: "ui_addImage", args: { id: "env", image: join(fx.root, ".env") } },
				{ server, tool: "ui_addImage", args: { id: "rel", image: "pic.png" } },
			])}`,
			"followUp",
			"r1",
		);
		await finished(agyChat.id);
		const replies = (await texts(agyChat.id)).at(-1)!.split(" | ");
		expect(replies[1]).toBe("done");
		expect(replies[2]).toContain("is not a PNG, JPEG, WebP, or GIF image");
		expect(replies[3]).toContain("Expected an absolute path");
		const { value, stop } = await service!.follow(agyChat.id, () => {});
		stop();
		const images = (value.docs["ui.board"] as { images: Record<string, string> }).images;
		expect(Object.keys(images)).toEqual(["pic"]);
		expect(images.pic).toMatch(/^\/ui-files\/[0-9a-f]{64}\.png$/);
		expect(existsSync(join(fx.config.dataDir, images.pic!.slice(1)))).toBe(true);
		// The view may only pass files the assistant already has.
		await expect(service!.act(agyChat.id, "addImage", { id: "x", image: png })).rejects.toThrow(
			"Expected a file of the assistant",
		);
		await service!.act(agyChat.id, "addImage", { id: "again", image: images.pic });
	});

	test("an MCP app shows for agy's call as for the other engines: the call is named mcp__<server>__<tool>, its result holds the view", async () => {
		const mcp = startFakeMcp();
		try {
			fx.config.mcpServers = { fake: { kind: "http", url: mcp.url } };
			await open();
			await until("the MCP server", () => service!.mcp.get("fake")?.info().state === "ready");
			const call = [{ server: "fake", tool: "echo", args: { text: "pear" } }];
			const session = await service!.createSession({ engine: "agy", text: `call ${JSON.stringify(call)}` });
			await finished(session.id);
			const { items } = await service!.entries(session.id, undefined, 50);
			const data = items.map((entry) => (entry as { model?: Record<string, unknown>[] }).model?.[0]);
			const step = data.flatMap((message) => (message?.content as { type: string; name?: string }[] | undefined) ?? []);
			expect(step.find((block) => block.type === "toolCall")?.name).toBe("mcp__fake__echo");
			const result = data.find((message) => message?.role === "toolResult");
			const details = result?.details as McpToolDetails | undefined;
			expect(details?.mcp).toEqual({ server: "fake", tool: "echo", view: expect.any(String) });
			// The model hears that the user sees it, as with the other engines.
			expect(JSON.stringify(result?.content)).toContain("The web app shows this result");
			// agy lists the server's tools by name: that is what its row and switch count, not their schemas.
			const report = await service!.contextReport(session.id);
			const names = report.switches.find((entry) => entry.name === "fake")?.tokens ?? 0;
			expect(names).toBeGreaterThan(0);
			expect(names).toBeLessThan(40);
		} finally {
			await mcp.stop();
		}
	});
});
