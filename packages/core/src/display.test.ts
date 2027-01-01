import { describe, expect, test } from "bun:test";
import { buildDisplay, chatHash, parseChatHash, summarizeLive, toolSummary } from "./display.ts";
import type { ViewEntry } from "./protocol.ts";

const user = (id: number, text: string): ViewEntry => ({
	id,
	conversationId: 1,
	kind: "pi.user",
	model: [{ role: "user", content: text, timestamp: 1 }],
});

describe("buildDisplay", () => {
	test("attaches tool results to their calls and hides system entries", () => {
		const entries: ViewEntry[] = [
			{ id: 1, conversationId: 1, kind: "pi.system", model: [] },
			user(2, "list files"),
			{
				id: 3,
				conversationId: 1,
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						model: "m",
						content: [
							{ type: "thinking", thinking: "let me look" },
							{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
						],
						usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
					},
				],
			},
			{
				id: 4,
				conversationId: 1,
				kind: "pi.tool-result",
				model: [{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a\nb" }] }],
			},
			{
				id: 5,
				conversationId: 1,
				kind: "pi.assistant",
				model: [{ role: "assistant", content: [{ type: "text", text: "Two files." }] }],
			},
		];
		const items = buildDisplay(entries, {});
		expect(items.map((item) => item.type)).toEqual(["user", "assistant", "assistant"]);
		const call = items[1]!;
		if (call.type !== "assistant") throw new Error("expected assistant");
		expect(call.parts[0]).toEqual({ type: "thinking", text: "let me look", redacted: false });
		const tool = call.parts[1];
		if (tool?.type !== "tool") throw new Error("expected tool");
		expect(tool.tool.status).toBe("done");
		expect(tool.tool.output).toBe("a\nb");
		expect(toolSummary(tool.tool)).toBe("ls");
		expect(call.usage?.cost).toBe(0.01);
	});

	test("a message with a tool call keeps its key from its first words to its entry", () => {
		const call = (args: object) => ({ type: "toolCall", id: "c1", name: "draw", arguments: args });
		const live = (content: object[], stopReason?: string) => {
			const message = { role: "assistant", content, ...(stopReason ? { stopReason } : {}) };
			return buildDisplay([user(1, "draw")], { "pi.live": { generation: { message } } } as never).at(-1)!;
		};
		const states = [
			live([call({ a: 1 })]),
			live([call({ a: 1 })], "pending"),
			live([call({ a: 1 })], "stop"),
			live([call({ a: 1 }), { type: "text", text: "and" }], "pending"),
			live([call({ a: 1, b: 2 })], "toolUse"),
		];
		const model = [{ role: "assistant", content: [call({ a: 1, b: 2 })], stopReason: "toolUse" }];
		const entry = { id: 2, conversationId: 1, kind: "pi.assistant", model };
		const finished = buildDisplay([user(1, "draw"), entry], {}).at(-1)!;
		states.push(finished);
		expect(new Set(states.map((item) => item.key))).toEqual(new Set(["call:c1"]));
		const isWriting = states.map((item) =>
			item.type === "assistant" && item.parts[0]?.type === "tool" ? item.parts[0].tool.writing : undefined,
		);
		expect(isWriting).toEqual([true, true, true, false, false, false]);
	});

	test("shows the streamed partial answer and running tool output from pi.live", () => {
		const entries: ViewEntry[] = [
			user(1, "go"),
			{
				id: 2,
				conversationId: 1,
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "make" } }],
					},
				],
			},
		];
		const docs = {
			"pi.live": {
				run: { taskId: 9, inputs: [1], turns: 1 },
				tools: [{ callId: "c1", name: "bash", status: "running", output: "compiling…" }],
				generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Partial" }] } },
			},
			"pi.inbox": { items: [{}, {}] },
		};
		const items = buildDisplay(entries, docs);
		const running = items[1];
		if (running?.type !== "assistant" || running.parts[0]?.type !== "tool") throw new Error("expected tool");
		expect(running.parts[0].tool.status).toBe("running");
		expect(running.parts[0].tool.output).toBe("compiling…");
		const live = items[2];
		expect(live?.type === "assistant" && live.streaming).toBe(true);
		expect(summarizeLive(docs)).toMatchObject({ busy: true, generating: true, queued: 2, turns: 1 });
	});

	test("reports why the last run failed once it is over", () => {
		const items = buildDisplay([user(1, "hi")], {
			"pi.live": { runFailure: { reason: "model_error", detail: "429" } },
		});
		expect(items.at(-1)).toMatchObject({ type: "notice", level: "error", text: "Model error: 429" });
	});

	test("folds a workflow run's entries into one live run item", () => {
		const wf = (id: number, kind: string, data: unknown): ViewEntry => ({ id, conversationId: 1, kind, data });
		const entries: ViewEntry[] = [
			wf(1, "tiny.workflow.started", { runId: 7, name: "checkout", input: { amount: 90 } }),
			wf(2, "tiny.workflow.step", { runId: 7, step: "charge visa", status: "running" }),
			wf(3, "tiny.workflow.step", { runId: 7, step: "charge visa", status: "done" }),
			wf(4, "tiny.workflow.log", { runId: 7, text: "Charged 45 to visa", level: "info" }),
			wf(5, "tiny.workflow.step", { runId: 7, step: "charge amex", status: "running" }),
			wf(6, "tiny.workflow.step", { runId: 7, step: "charge amex", status: "failed", summary: "declined" }),
			wf(7, "tiny.workflow.rollback", { runId: 7, reason: "declined" }),
			wf(8, "tiny.workflow.step", { runId: 7, step: "charge visa", status: "undoing" }),
		];
		const live = buildDisplay(entries, {});
		expect(live).toHaveLength(1);
		const card = live[0];
		if (card?.type !== "workflow-run") throw new Error("expected a run card");
		expect(card.run.phase).toBe("rolling_back");
		expect(card.run.steps).toEqual([
			{ key: "charge visa", name: "charge visa", status: "undoing", summary: undefined },
			{ key: "charge amex", name: "charge amex", status: "failed", summary: "declined" },
		]);
		expect(card.run.logs).toHaveLength(1);

		const done = buildDisplay(
			[
				...entries,
				wf(9, "tiny.workflow.step", { runId: 7, step: "charge visa", status: "undone" }),
				wf(10, "tiny.workflow.finished", {
					runId: 7,
					name: "checkout",
					status: "failed",
					error: "declined",
					rolledBack: ["charge visa"],
				}),
			],
			{},
		);
		// The card shows the outcome; no extra "finished" line right after it.
		expect(done).toHaveLength(1);
		if (done[0]?.type !== "workflow-run") throw new Error("expected a run card");
		expect(done[0].run).toMatchObject({ phase: "failed", error: "declined", rolledBack: ["charge visa"] });
	});

	test("a question puts the run in the waiting phase until it is answered", () => {
		const wf = (id: number, kind: string, data: unknown): ViewEntry => ({ id, conversationId: 1, kind, data });
		const entries: ViewEntry[] = [
			wf(1, "tiny.workflow.started", { runId: 3, name: "approval", input: {} }),
			wf(2, "tiny.workflow.ask", { runId: 3, key: "ask-1", question: "Approve?", choices: ["Yes", "No"] }),
			wf(3, "tiny.workflow.step", { runId: 3, step: "ask-1", title: "Approve?", status: "waiting" }),
		];
		const waiting = buildDisplay(entries, {})[0];
		if (waiting?.type !== "workflow-run") throw new Error("expected a run card");
		expect(waiting.run.phase).toBe("waiting");
		expect(waiting.run.question).toMatchObject({ key: "ask-1", choices: ["Yes", "No"] });
		expect(waiting.run.steps[0]).toMatchObject({ key: "ask-1", name: "Approve?", status: "waiting" });

		const answered = buildDisplay(
			[
				...entries,
				wf(4, "tiny.workflow.step", { runId: 3, step: "ask-1", title: "Approve?", status: "done", summary: "→ Yes" }),
			],
			{},
		)[0];
		if (answered?.type !== "workflow-run") throw new Error("expected a run card");
		expect(answered.run.phase).toBe("running");
		expect(answered.run.question).toBeNull();
	});

	test("a run whose start is outside the loaded window still shows its steps and question", () => {
		const wf = (id: number, kind: string, data: unknown): ViewEntry => ({ id, conversationId: 1, kind, data });
		const items = buildDisplay(
			[
				wf(40, "tiny.workflow.step", { runId: 9, step: "draft", status: "done" }),
				wf(41, "tiny.workflow.ask", { runId: 9, key: "review-1", question: "Publish?", choices: ["Yes", "No"] }),
			],
			{},
		);
		const card = items[0];
		if (card?.type !== "workflow-run") throw new Error("expected a run card");
		expect(card.run.question?.key).toBe("review-1");
		expect(card.run.steps.map((step) => step.key)).toEqual(["draft"]);
	});

	test("steps cut off by the end of a run stop looking live", () => {
		const wf = (id: number, kind: string, data: unknown): ViewEntry => ({ id, conversationId: 1, kind, data });
		const items = buildDisplay(
			[
				wf(1, "tiny.workflow.started", { runId: 5, name: "w", input: {} }),
				wf(2, "tiny.workflow.step", { runId: 5, step: "slow", status: "running" }),
				wf(3, "tiny.workflow.step", { runId: 5, step: "ask-1", title: "Go?", status: "waiting" }),
				wf(4, "tiny.workflow.finished", { runId: 5, name: "w", status: "aborted" }),
			],
			{},
		);
		const card = items[0];
		if (card?.type !== "workflow-run") throw new Error("expected a run card");
		expect(card.run.steps.map((step) => [step.status, step.summary])).toEqual([
			["failed", "stopped"],
			["failed", "not answered"],
		]);
	});
});

test("what subagents did is at the calls that started them, also inside another subagent", () => {
	const call = (id: string) => ({ type: "toolCall", id, name: "Agent", arguments: { description: id } });
	const step = (id: string, name: string, status: string) => ({ id, name, args: {}, status, output: "" });
	const entries = [
		{
			id: 1,
			kind: "tiny.agent.assistant",
			model: [{ role: "assistant", content: [call("a")], stopReason: "toolUse" }],
		},
		{ id: 2, kind: "tiny.agent.tool-result", model: [{ role: "toolResult", toolCallId: "a", content: "Launched" }] },
		{
			id: 3,
			kind: "tiny.agent.subagent",
			data: { callId: "b", status: "done", steps: [step("c", "Read", "done")], background: true, report: "Found it" },
		},
	];
	const agent = {
		engine: "claude-code",
		run: null,
		queue: [],
		message: null,
		background: [{ id: "t", kind: "task", text: "a", callId: "a" }],
		subagents: { a: { callId: "a", status: "running", steps: [step("b", "Agent", "done")], dropped: 20 } },
	};
	const items = buildDisplay(entries as never, { "tiny.agent": agent } as never);
	expect(items).toHaveLength(1);
	const part = items[0]?.type === "assistant" ? items[0].parts[0] : undefined;
	expect(part).toMatchObject({
		type: "tool",
		tool: {
			status: "running",
			dropped: 20,
			steps: [{ callId: "b", name: "Agent", report: "Found it", steps: [{ callId: "c", name: "Read" }] }],
		},
	});
});

test("addresses of chats and of tool calls in them", () => {
	expect(chatHash(7)).toBe("#/s/7");
	expect(parseChatHash("#/s/7")).toEqual({ id: 7 });
	for (const callId of ["toolu_01", "tool:1:x", "a/b c%"])
		expect(parseChatHash(chatHash(7, callId))).toEqual({ id: 7, callId });
	expect(parseChatHash("#/s/7/c/%")).toEqual({ id: 7 });
	expect(parseChatHash("#/")).toBeUndefined();
});
