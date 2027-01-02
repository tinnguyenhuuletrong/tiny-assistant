// Messages sent while a vendor CLI's turn runs (steering): Claude Code replayed from recorded sessions
// (vendors/claude-code/fixtures), and the turn task that writes them into the transcript or runs them next.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { AgentDoc } from "../src/agent.ts";
import type { AssistantService } from "../src/service.ts";
import type { RunClaude } from "../src/vendors/claude-code/cli.ts";
import { createClaudeCodeEngine } from "../src/vendors/claude-code/index.ts";
import type { ClaudeUserMessage } from "../src/vendors/claude-code/wire.ts";
import {
	type AssistantMessageData,
	emptyUsage,
	type Engine,
	Inbox,
	type SteerMessage,
	type TurnEvent,
	type TurnInput,
} from "../src/vendors/types.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

const FIXTURES = join(import.meta.dir, "../src/vendors/claude-code/fixtures");
type Line = { in?: ClaudeUserMessage; out?: Record<string, unknown> };
const recorded = (name: string): Line[] =>
	readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

/**
 * Claude Code as recorded: each `in` line waits for the engine's next user message, and the uuids of the recording
 * become the ones the engine sent.
 */
function replay(lines: Line[]): RunClaude {
	return (params) => {
		const input = params.prompt[Symbol.asyncIterator]();
		const uuids = new Map<string, string>();
		const out = (async function* () {
			for (const line of lines) {
				if (line.in) {
					const next = await input.next();
					if (next.done) throw new Error("the engine sent fewer messages than the recording");
					uuids.set(String(line.in.uuid), String(next.value.uuid));
					continue;
				}
				let text = JSON.stringify(line.out);
				for (const [from, to] of uuids) text = text.split(from).join(to);
				yield JSON.parse(text);
			}
		})();
		return Object.assign(out, { close: () => {}, mcpServerStatus: async () => [] }) as never;
	};
}

function claude(lines: Line[]) {
	return createClaudeCodeEngine({
		idleMs: 60_000,
		command: process.execPath, // any executable: the replay never starts it
		permissionMode: "bypassPermissions",
		setup: "minimal",
		chrome: false,
		useApiKey: false,
		secretNames: [],
		query: replay(lines),
	});
}

function turnInput(prompt: string, inbox: Inbox<SteerMessage>): TurnInput {
	return {
		prompt,
		attachments: [],
		sessionId: 1,
		cwd: "/project",
		model: null,
		thinking: null,
		resume: null,
		mcp: [],
		tools: [],
		history: async () => "",
		signal: new AbortController().signal,
		steering: { next: () => inbox.next(), close: () => void inbox.close() },
	};
}

async function collect(events: AsyncIterable<TurnEvent>): Promise<TurnEvent[]> {
	const list: TurnEvent[] = [];
	for await (const event of events) list.push(event);
	return list;
}

const texts = (events: TurnEvent[]) =>
	events.flatMap((event) =>
		event.type === "assistant"
			? event.message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
			: event.type === "toolResult"
				? event.message.content.flatMap((block) => (block.type === "text" ? [`result: ${block.text.trim()}`] : []))
				: event.type === "steered"
					? [`steered: ${event.id}`]
					: [],
	);

describe("Claude Code, recorded", () => {
	test("a turn: the Bash call, its output, the answer, one done", async () => {
		const inbox = new Inbox<SteerMessage>();
		const events = await collect(claude(recorded("echo-turn")).run(turnInput("echo", inbox)));
		expect(texts(events)).toEqual(["result: tiny-fixture", "OK"]);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
		expect(events.find((event) => event.type === "done")).toMatchObject({ usage: { output: expect.any(Number) } });
	});

	test("a message sent mid-turn goes into the running turn, after the call it came during", async () => {
		const inbox = new Inbox<SteerMessage>();
		inbox.push({ id: "11111111-1111-4111-8111-111111111111", prompt: "also echo second", attachments: [] });
		const events = await collect(claude(recorded("steer-turn")).run(turnInput("sleep", inbox)));
		const shown = texts(events);
		expect(shown.slice(0, 3)).toEqual([
			"result: first",
			"steered: 11111111-1111-4111-8111-111111111111",
			"result: second",
		]);
		expect(shown.at(-1)).toContain("second");
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
	});

	test("a message that came after the answer: the turn goes on until it is answered", async () => {
		const lines = recorded("echo-turn");
		const result = lines.findIndex((line) => line.out?.type === "result");
		const firstUuid = String(lines[0]!.in!.uuid);
		const late = "22222222-2222-4222-8222-222222222222";
		const answer = (text: string, id: string) => ({
			out: {
				type: "assistant",
				parent_tool_use_id: null,
				user_message_uuids: [firstUuid, late],
				message: { id, model: "claude-haiku-5-5", content: [{ type: "text", text }] },
			},
		});
		const script: Line[] = [
			...lines.slice(0, result),
			{ in: { uuid: late } as never }, // sent while Claude Code was writing its answer
			lines[result]!, // the result answers the first message only
			answer("And the late one.", "msg_late"),
			{ out: { ...lines[result]!.out, user_message_uuids: [firstUuid, late] } },
		];
		const inbox = new Inbox<SteerMessage>();
		inbox.push({ id: late, prompt: "one more thing", attachments: [] });
		const events = await collect(claude(script).run(turnInput("echo", inbox)));
		expect(texts(events)).toEqual(["result: tiny-fixture", "OK", `steered: ${late}`, "And the late one."]);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
	});
});

let fx: Fixture;
let service: AssistantService | undefined;

afterEach(async () => {
	await service?.close();
	service = undefined;
	fx?.cleanup();
});

function assistant(text: string): AssistantMessageData {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "fake",
		provider: "fake",
		model: "fake-1",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** An engine that takes messages mid-turn: it answers each one, and the turn ends when `release` is called. */
function steerable(options: { takes: boolean }) {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const prompts: string[] = [];
	const engine: Engine = {
		id: "fake",
		name: "Fake",
		note: "",
		modelProviders: ["faux"],
		media: { inline: [] },
		steer: true,
		availability: () => ({ available: true }),
		async *run(input) {
			prompts.push(input.prompt);
			yield { type: "assistant", message: assistant(`answer to ${input.prompt}`) };
			if (options.takes) {
				const queue: TurnEvent[] = [];
				let wake: (() => void) | undefined;
				void (async () => {
					for (;;) {
						const message = await input.steering.next();
						if (!message) return;
						queue.push(
							{ type: "steered", id: message.id },
							{ type: "assistant", message: assistant(`answer to ${message.prompt}`) },
						);
						wake?.();
					}
				})();
				let open = true;
				void gate.then(() => {
					open = false;
					wake?.();
				});
				while (open || queue.length > 0) {
					while (queue.length > 0) yield queue.shift()!;
					if (open) await new Promise<void>((resolve) => (wake = resolve));
				}
			} else await gate;
			input.steering.close();
			yield { type: "done" };
		},
	};
	return { engine, release, prompts };
}

async function transcript(id: number): Promise<string[]> {
	const { items } = await service!.entries(id, undefined, 50);
	return items.map((entry) => {
		const message = entry.model?.[0] as { role: string; content: unknown };
		const text =
			typeof message.content === "string" ? message.content : (message.content as { text: string }[])[0]!.text;
		return `${message.role}: ${text}`;
	});
}

const idle = async (id: number) => {
	const doc = await service!.harness.snapshot(AgentDoc, id as never, BACKGROUND);
	return doc?.run === null && doc.queue.length === 0;
};

describe("steering a vendor chat", () => {
	test("a steer message goes into the running turn, in the transcript where the engine took it", async () => {
		fx = fixture();
		const { engine, release, prompts } = steerable({ takes: true });
		service = await fx.open({ engines: [engine] });
		expect(service.state().engines.find((info) => info.id === "fake")?.steer).toBe(true);
		const session = await service.createSession({ engine: "fake", text: "one" });
		await until("the turn to start", () => prompts.length === 1);
		await service.send(session.id, "two", "steer", "r2");
		await until("two in the transcript", async () => (await transcript(session.id)).includes("user: two"));
		release();
		await until("idle", () => idle(session.id));
		expect(prompts).toEqual(["one"]); // one turn
		expect(await transcript(session.id)).toEqual([
			"user: one",
			"assistant: answer to one",
			"user: two",
			"assistant: answer to two",
		]);
	});

	test("a steer message the engine never took runs as the next turn; a follow-up always does", async () => {
		fx = fixture();
		const { engine, release, prompts } = steerable({ takes: false });
		service = await fx.open({ engines: [engine] });
		const session = await service.createSession({ engine: "fake", text: "one" });
		await until("the turn to start", () => prompts.length === 1);
		await service.send(session.id, "two", "steer", "r2");
		release();
		await until("both turns", async () => prompts.length === 2 && (await idle(session.id)));
		expect(prompts).toEqual(["one", "two"]);
		await service.send(session.id, "three", "steer", "r3"); // nothing runs: an ordinary turn
		await until("three", async () => prompts.length === 3 && (await idle(session.id)));
		expect(await transcript(session.id)).toEqual([
			"user: one",
			"assistant: answer to one",
			"user: two",
			"assistant: answer to two",
			"user: three",
			"assistant: answer to three",
		]);
	});
});
