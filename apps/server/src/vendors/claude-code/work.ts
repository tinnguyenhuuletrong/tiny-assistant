/**
 * What one chat's `claude` does beside its answer, read from its frames: the subagents, with the steps they take, and
 * the commands that run in the background.
 *
 * `background_tasks_changed` is the full list of what goes on in the background. `task_*` frames say how each task goes,
 * also of a subagent the turn waits for, which that list leaves out. A subagent's own messages come with
 * `parent_tool_use_id`: the tool call that started it.
 */
import type { AgentBackground, AgentStep, AgentSubagent } from "@tiny/core/protocol";

/** Of a subagent's steps only the last ones are kept, and only the start of their arguments and results. */
const MAX_STEPS = 100;
/** How many go at once, so a long run does not rewrite the list with every step. */
const DROP_STEPS = 20;
const MAX_ARG = 1000;
const MAX_OUTPUT = 2000;
const MAX_REPORT = 8000;

type Frame = Record<string, unknown> & { type: string; subtype?: string };
type Task = { work: AgentBackground; background: boolean };

export type WorkEvents = {
	changed(): void;
	/** A subagent took a step, or ended (its status is then no longer `running`). */
	subagent(subagent: AgentSubagent): void;
};

export class ClaudeWork {
	readonly #events: WorkEvents;
	readonly #tasks = new Map<string, Task>();
	readonly #subagents = new Map<string, AgentSubagent>();

	constructor(events: WorkEvents) {
		this.#events = events;
	}

	/** Subagents, and commands in the background. A command the turn waits for is in the chat already. */
	get list(): AgentBackground[] {
		return [...this.#tasks.values()]
			.filter(({ work, background }) => background || work.type === "agent")
			.map(({ work, background }) => (background ? work : { ...work, foreground: true }));
	}

	receive(frame: Frame): void {
		if (frame.type === "system") this.#system(frame);
		else if (typeof frame.parent_tool_use_id === "string") this.#step(frame.parent_tool_use_id, frame);
	}

	/** The turn is over, and with it what it waited for. */
	endTurn(): void {
		let changed = false;
		for (const [id, { work, background }] of this.#tasks) {
			if (background) continue;
			this.#tasks.delete(id);
			if (work.type !== "agent") continue;
			changed = true;
			this.#finish(work.callId, "stopped");
		}
		if (changed) this.#events.changed();
	}

	/** The process is gone. */
	end(): void {
		this.#tasks.clear();
		for (const callId of [...this.#subagents.keys()]) this.#finish(callId, "stopped");
	}

	#system(frame: Frame): void {
		switch (frame.subtype) {
			case "background_tasks_changed": {
				const listed = (frame.tasks as Frame[]).filter((task) => !task.ambient);
				const ids = new Set(listed.map((task) => String(task.task_id)));
				for (const [id, task] of this.#tasks) if (task.background && !ids.has(id)) this.#tasks.delete(id);
				for (const task of listed) this.#note(task, true);
				this.#markBackground();
				break;
			}
			case "task_started": {
				if (frame.ambient || frame.skip_transcript) return;
				const { work } = this.#note(frame, frame.is_backgrounded === true);
				if (work.type === "agent" && work.callId)
					this.#subagents.set(work.callId, { callId: work.callId, status: "running", steps: [] });
				this.#markBackground();
				break;
			}
			case "task_progress": {
				const task = this.#tasks.get(String(frame.task_id));
				if (!task) return;
				const usage = frame.usage as { tool_uses?: number; total_tokens?: number } | undefined;
				task.work = {
					...task.work,
					...(frame.description ? { step: String(frame.description) } : {}),
					...(usage?.tool_uses ? { steps: usage.tool_uses } : {}),
					...(usage?.total_tokens ? { tokens: usage.total_tokens } : {}),
				};
				break;
			}
			case "task_notification": {
				const task = this.#tasks.get(String(frame.task_id));
				this.#tasks.delete(String(frame.task_id));
				const callId = task?.work.callId ?? (frame.tool_use_id ? String(frame.tool_use_id) : undefined);
				const status = frame.status === "failed" ? "error" : frame.status === "stopped" ? "stopped" : "done";
				// The turn that waited for it has the report as its tool call's result.
				const background = task?.background !== false;
				if (background && status === "done") this.#finish(callId, status, String(frame.summary ?? ""));
				else this.#finish(callId, status);
				break;
			}
			default:
				return;
		}
		this.#events.changed();
	}

	/** Add a task, or what a frame says about one that is known. */
	#note(frame: Frame, background: boolean): Task {
		const id = String(frame.task_id);
		const known = this.#tasks.get(id);
		const type = typeOf(frame.task_type);
		const work: AgentBackground = {
			startedAt: Date.now(),
			...known?.work,
			id,
			kind: "task",
			text: String(frame.description || frame.task_type || "task"),
			...(type ? { type } : {}),
			...(frame.tool_use_id ? { callId: String(frame.tool_use_id) } : {}),
			...(frame.subagent_type ? { agent: String(frame.subagent_type) } : {}),
			...(typeof frame.start_time === "number" ? { startedAt: frame.start_time } : {}),
			stoppable: true,
		};
		const task = { work, background: background || (known?.background ?? false) };
		this.#tasks.set(id, task);
		return task;
	}

	/** A subagent may also go to the background while it runs. */
	#markBackground(): void {
		for (const { work, background } of this.#tasks.values()) {
			const subagent = this.#subagents.get(work.callId ?? "");
			if (background && subagent && !subagent.background) this.#tell({ ...subagent, background: true });
		}
	}

	/** A message of a subagent: the tools it calls, and their results. */
	#step(callId: string, frame: Frame): void {
		const subagent = this.#subagents.get(callId);
		const content = (frame.message as { content?: unknown } | undefined)?.content;
		if (!subagent || !Array.isArray(content)) return;
		let steps = subagent.steps;
		for (const block of content as Frame[]) {
			if (block.type === "tool_use") {
				const args = shortArgs(block.input);
				steps = [...steps, { id: String(block.id), name: String(block.name), args, status: "running", output: "" }];
			} else if (block.type === "tool_result")
				steps = steps.map((step) =>
					step.id === block.tool_use_id
						? { ...step, status: block.is_error ? "error" : "done", output: resultText(block.content) }
						: step,
				);
		}
		if (steps === subagent.steps) return;
		let dropped = subagent.dropped ?? 0;
		if (steps.length > MAX_STEPS) {
			steps = steps.slice(DROP_STEPS);
			dropped += DROP_STEPS;
		}
		this.#tell({ ...subagent, steps, ...(dropped ? { dropped } : {}) });
	}

	#finish(callId: string | undefined, status: AgentStep["status"], report = ""): void {
		const subagent = callId ? this.#subagents.get(callId) : undefined;
		if (!subagent) return;
		const steps = subagent.steps.map((step) =>
			step.status === "running" ? { ...step, status: "stopped" as const } : step,
		);
		this.#tell({ ...subagent, steps, status, ...(report ? { report: clip(report, MAX_REPORT) } : {}) });
		this.#subagents.delete(subagent.callId);
	}

	#tell(subagent: AgentSubagent): void {
		this.#subagents.set(subagent.callId, subagent);
		this.#events.subagent(subagent);
	}
}

function typeOf(taskType: unknown): AgentBackground["type"] {
	const type = String(taskType ?? "");
	return type.includes("agent") ? "agent" : /bash|shell/.test(type) ? "command" : undefined;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function shortArgs(input: unknown): AgentStep["args"] {
	if (!input || typeof input !== "object") return {};
	return Object.fromEntries(
		Object.entries(input).map(([name, value]) => {
			if (typeof value === "string") return [name, clip(value, MAX_ARG)];
			const json = JSON.stringify(value) ?? "";
			return [name, json.length > MAX_ARG ? clip(json, MAX_ARG) : value];
		}),
	);
}

function resultText(content: unknown): string {
	const text = Array.isArray(content)
		? content.map((block) => (block?.type === "text" ? String(block.text) : `[${block?.type}]`)).join("\n")
		: String(content ?? "");
	return clip(text, MAX_OUTPUT);
}
