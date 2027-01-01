// What `claude` does beside its answer, read from its frames (`vendors/claude-code/work.ts`).
import { expect, test } from "bun:test";
import type { AgentSubagent } from "@tiny/core/protocol";
import { ClaudeWork } from "../src/vendors/claude-code/work.ts";

function open() {
	const told = new Map<string, AgentSubagent>();
	const work = new ClaudeWork({ changed() {}, subagent: (subagent) => void told.set(subagent.callId, subagent) });
	const system = (subtype: string, task_id: string, more: object) =>
		work.receive({ type: "system", subtype, task_id, ...more });
	const start = (id: string, is_backgrounded: boolean) =>
		system("task_started", id, {
			tool_use_id: `call_${id}`,
			description: id,
			task_type: "local_agent",
			is_backgrounded,
		});
	const calls = (parent: string, id: string, name = "Agent") =>
		work.receive({
			type: "assistant",
			parent_tool_use_id: parent,
			message: { content: [{ type: "tool_use", id, name, input: {} }] },
		});
	return { work, told, system, start, calls };
}

test("a subagent that a background subagent waits for outlives the turn", () => {
	const { work, told, system, start, calls } = open();
	start("outer", true);
	calls("call_outer", "call_inner");
	start("inner", false);
	calls("call_inner", "call_innermost");
	start("innermost", false);
	start("waited-for", false);
	expect(work.list.map(({ id, foreground }) => [id, foreground ?? false])).toEqual([
		["outer", false],
		["inner", false],
		["innermost", false],
		["waited-for", true],
	]);

	work.endTurn();
	expect(work.list.map(({ id }) => id)).toEqual(["outer", "inner", "innermost"]);
	expect(told.get("call_waited-for")?.status).toBe("stopped");

	calls("call_inner", "toolu_1", "Read");
	system("task_notification", "inner", { status: "completed", summary: "Found it" });
	expect(told.get("call_inner")).toMatchObject({
		status: "done",
		steps: [{ id: "call_innermost" }, { id: "toolu_1" }],
	});
});

test("what a process still writes after its end starts nothing", () => {
	const { work, told, start } = open();
	work.end();
	start("late", true);
	expect(work.list).toEqual([]);
	expect(told.size).toBe(0);
});
