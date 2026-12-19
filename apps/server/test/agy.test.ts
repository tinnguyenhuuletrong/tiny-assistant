// agy as an engine, against a fake `agy acp` (./fake-agy.ts) and agy's own recorded stream: no real agy runs here.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { AGENT_ENTRY_KINDS } from "@tiny/core";
import { AgentDoc } from "../src/agent.ts";
import type { AssistantService } from "../src/service.ts";
import { createAgyEngine } from "../src/vendors/agy/index.ts";
import { type AcpPromptResult, type AcpUpdate, AgyTranslator } from "../src/vendors/agy/translate.ts";
import type { TurnEvent } from "../src/vendors/types.ts";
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
		const kinds = events.filter((event) => event.type !== "partial").map((event) => event.type);
		expect(kinds).toEqual(["assistant", "toolResult", "assistant", "done"]);
		const [call, output, answer, done] = events.filter((event) => event.type !== "partial");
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
	const engine = createAgyEngine({
		command: join(fx.root, "agy"),
		chatsDir: join(fx.root, "data/agy"),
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
	test("offers agy's own models; a turn is recorded; the next one loads agy's session, without its replayed history", async () => {
		await open();
		const agy = service!.state().engines.find((engine) => engine.id === "agy");
		expect(agy?.models?.[0]).toMatchObject({ provider: "agy", id: "gemini-4-neon-high" });
		const session = await service!.createSession({ engine: "agy", text: "echo" });
		expect(session.model).toBe("agy/gemini-4-neon-high");
		const doc = await finished(session.id);
		const { items } = await service!.entries(session.id, undefined, 50);
		expect(items.map((entry) => entry.kind)).toEqual([
			AGENT_ENTRY_KINDS.user,
			AGENT_ENTRY_KINDS.assistant,
			AGENT_ENTRY_KINDS.toolResult,
			AGENT_ENTRY_KINDS.assistant,
		]);
		// A plain chat works in its own folder, outside the assistant folder.
		expect(existsSync(join(fx.root, "data/agy", String(session.id)))).toBe(true);
		// The live list from agy replaces the known one.
		expect(
			service!
				.state()
				.engines.find((engine) => engine.id === "agy")
				?.models?.map((model) => model.id),
		).toEqual(["fake-model"]);

		await service!.send(session.id, "hello again", "followUp", "r2");
		await until("the second answer", async () => (await texts(session.id)).includes("You said: hello again"));
		expect(sent().find((message) => message.method === "session/load")?.params?.sessionId).toBe(doc.resume);
		expect(await texts(session.id)).not.toContain("OLD HISTORY");
		expect(sent().find((message) => message.method === "session/set_model")?.params?.modelId).toBe(
			"gemini-4-neon-high",
		);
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
		await until("the answer", async () => (await texts(session.id)).includes("You said: still there?"));
		const { items } = await service!.entries(session.id, undefined, 50);
		expect(JSON.stringify(items)).toContain("agy could not load its session");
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

		const mcp = sent().find((message) => message.method === "session/new")?.params?.mcpServers as {
			name: string;
			url: string;
			headers: { name: string; value: string }[];
		}[];
		expect(mcp[0]?.name).toBe(`tiny-${agyChat.id}`);
		expect(mcp[0]?.url).toStartWith("http://127.0.0.1:");
		expect(mcp[0]?.headers[0]?.value).toMatch(/^Bearer [0-9a-f]{48}$/);

		// You move the note; agy, which has not seen that, writes: refused with the board.
		await service!.act(agyChat.id, "moveNote", { id: "a", x: 500, y: 500 });
		const call = { server: `tiny-${agyChat.id}`, tool: "ui_moveNote", args: { id: "a", x: 0, y: 0 } };
		await service!.send(agyChat.id, `call ${JSON.stringify([call, call])}`, "followUp", "r2");
		await until("both replies", async () => (await texts(agyChat.id)).some((text) => text.includes(" | ")));
		const [first, second] = (await texts(agyChat.id)).at(-1)!.split(" | ");
		expect(first).toContain("error: Refused: the user changed the UI");
		expect(second).toBe("done");
		// Each turn has its own token, and the first one's no longer works.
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
});
