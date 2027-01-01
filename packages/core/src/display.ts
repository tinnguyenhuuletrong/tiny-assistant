/**
 * Turns a pi-durable conversation view into a flat list of display items, shared by the web UI and the TUI so both
 * show exactly the same thing. Pure functions over JSON: safe in browsers.
 */
import {
	AGENT_DOC,
	AGENT_ENTRY_KINDS,
	type AgentBackground,
	type AgentLiveData,
	type AgentNoticeData,
	type AgentQuestion,
	type AgentSubagent,
	type AppContext,
	type AttachmentInfo,
	type ConversationViewValue,
	ENTRY_KINDS,
	type UserEntryData,
	type ViewEntry,
	type WorkflowAskData,
	type WorkflowFinishedData,
	type WorkflowLogData,
	type WorkflowRollbackData,
	type WorkflowStartedData,
	type WorkflowStepData,
} from "./protocol.ts";

export type ToolState = {
	callId: string;
	name: string;
	args: Record<string, unknown>;
	/** The model is still writing `args`. */
	writing?: boolean;
	/** `stopped`: it has no result and will not get one (the turn was stopped, or its background work ended). */
	status: "pending" | "running" | "parked" | "done" | "error" | "stopped";
	/** Result text (done) or live output (running). */
	output: string;
	details?: unknown;
	/** What the subagent it started has done, and its report when `output` does not have it (empty: none yet). */
	steps?: ToolState[];
	dropped?: number;
	report?: string;
};

/** The web app's address of a chat, after the daemon's own; with a call: at that tool call. */
export function chatHash(sessionId: number, callId?: string): string {
	return `#/s/${sessionId}${callId ? `/c/${encodeURIComponent(callId).replaceAll("%3A", ":")}` : ""}`;
}

/** The chat, and the tool call in it, that an address of `chatHash` names. */
export function parseChatHash(hash: string): { id: number; callId?: string } | undefined {
	const match = /^#\/s\/(\d+)(?:\/c\/([^/]+))?/.exec(hash);
	if (!match) return undefined;
	try {
		return { id: Number(match[1]), ...(match[2] ? { callId: decodeURIComponent(match[2]) } : {}) };
	} catch {
		return { id: Number(match[1]) };
	}
}

export type AssistantPart =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string; redacted?: boolean }
	| { type: "tool"; tool: ToolState };

export type UsageInfo = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
};

export type WorkflowStepStatus = WorkflowStepData["status"];

/** One workflow run, folded from its entries: what a diagram of the run needs. */
export type WorkflowRun = {
	runId: number;
	name: string;
	input: unknown;
	/** `waiting` while a question is open; `rolling_back` from the rollback entry until the run finishes. */
	phase: "running" | "waiting" | "rolling_back" | "completed" | "failed" | "aborted";
	/** Steps in the order they started, each with its latest status. `name` is what to show; `key` identifies it. */
	steps: { key: string; name: string; status: WorkflowStepStatus; summary?: string }[];
	/** The question the run is waiting on, if any. */
	question: WorkflowAskData | null;
	logs: { text: string; level: "info" | "warn" | "error" }[];
	rollbackReason: string | null;
	result?: unknown;
	error?: string;
	/** Steps undone by the rollback, newest first. */
	rolledBack: string[];
};

export type DisplayItem =
	| {
			type: "user";
			key: string;
			entryId: number;
			/** What the user typed (without the attachment notes the model also sees). */
			text: string;
			/** Images inline in the message, for messages without `attachments` (older ones, workflow prompts). */
			images: { mimeType: string; data: string }[];
			/** Files the user attached; show them from `AssistantClient.uploadUrl(id)`. */
			attachments: AttachmentInfo[];
			/** What apps in the chat told the model with this message. */
			apps: AppContext[];
	  }
	| {
			type: "assistant";
			key: string;
			entryId: number | null;
			parts: AssistantPart[];
			model: string | null;
			streaming: boolean;
			error: string | null;
			stopReason: string | null;
			usage: UsageInfo | null;
	  }
	| { type: "compaction"; key: string; entryId: number; summary: string }
	| { type: "reset"; key: string; entryId: number; handoff: string | null }
	| { type: "workflow"; key: string; entryId: number; event: WorkflowEvent }
	/** A whole run, shown where it started and updated as its entries arrive. */
	| { type: "workflow-run"; key: string; entryId: number; run: WorkflowRun }
	/** `resumable`: a run ended without an answer, and a message continues it. Otherwise just something to know. */
	| { type: "notice"; key: string; level: "info" | "warn" | "error"; text: string; resumable: boolean };

export type WorkflowEvent =
	| ({ kind: "started" } & WorkflowStartedData)
	| ({ kind: "step" } & WorkflowStepData)
	| ({ kind: "log" } & WorkflowLogData)
	| ({ kind: "finished" } & WorkflowFinishedData);

export type LiveSummary = {
	busy: boolean;
	/** The model is generating (as opposed to running tools). */
	generating: boolean;
	retry: { at: number; error: string } | null;
	compacting: boolean;
	queued: number;
	failure: { reason: string; detail: string | null } | null;
	turns: number;
	/** A vendor CLI's work that goes on between turns. */
	background: AgentBackground[];
	/** What a vendor CLI waits for the user to answer. */
	question: AgentQuestion | null;
};

type Msg = { role?: string; content?: unknown; [key: string]: unknown };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			part && typeof part === "object" && (part as Msg).type === "text" ? String((part as Msg).text) : "",
		)
		.join("");
}

function imagesOf(content: unknown): { mimeType: string; data: string }[] {
	if (!Array.isArray(content)) return [];
	return content
		.filter((part) => part && typeof part === "object" && (part as Msg).type === "image")
		.map((part) => ({ mimeType: String((part as Msg).mimeType), data: String((part as Msg).data) }));
}

function usageOf(message: Msg): UsageInfo | null {
	const usage = message.usage as Record<string, unknown> | undefined;
	if (!usage) return null;
	const cost = usage.cost as Record<string, number> | undefined;
	return {
		input: Number(usage.input ?? 0),
		output: Number(usage.output ?? 0),
		cacheRead: Number(usage.cacheRead ?? 0),
		cacheWrite: Number(usage.cacheWrite ?? 0),
		cost: Number(cost?.total ?? 0),
	};
}

/** Until a message with a tool call is finished, its stop reason is missing, "pending" (pi-ai), or "stop" (Claude Code). */
const isFinished = (message: Msg) => ![undefined, "pending", "stop"].includes(message.stopReason as string | undefined);

function assistantParts(message: Msg, results: Map<string, ToolState>, streaming = false): AssistantPart[] {
	const parts: AssistantPart[] = [];
	const content = Array.isArray(message.content) ? (message.content as Msg[]) : [];
	for (const block of content) {
		if (block.type === "text") {
			const text = String(block.text ?? "");
			if (text.length > 0) parts.push({ type: "text", text });
		} else if (block.type === "thinking") {
			const text = String(block.thinking ?? "");
			if (text.length > 0 || block.redacted) parts.push({ type: "thinking", text, redacted: Boolean(block.redacted) });
		} else if (block.type === "toolCall") {
			const callId = String(block.id);
			const tool = results.get(callId) ?? {
				callId,
				name: String(block.name),
				args: (block.arguments as Record<string, unknown>) ?? {},
				status: "pending" as const,
				output: "",
			};
			tool.args = (block.arguments as Record<string, unknown>) ?? tool.args;
			// Blocks are written one after the other.
			tool.writing = streaming && !isFinished(message) && block === content[content.length - 1];
			results.set(callId, tool);
			parts.push({ type: "tool", tool });
		}
	}
	return parts;
}

/**
 * A message with a tool call keeps its key when it is finished and gets its entry, so clients keep what they show of it:
 * an app would otherwise start over.
 */
function messageKey(message: Msg, otherwise: string): string {
	const content = Array.isArray(message.content) ? (message.content as Msg[]) : [];
	const call = content.find((block) => block.type === "toolCall");
	return call ? `call:${String(call.id)}` : otherwise;
}

/** Entry kinds that are bookkeeping only. */
const HIDDEN = new Set<string>(["pi.system", AGENT_ENTRY_KINDS.subagent]);

/**
 * Build display items from the entries a client holds (the view's window plus any earlier pages it loaded) and the
 * view's live documents.
 */
export function buildDisplay(entries: readonly ViewEntry[], docs: ConversationViewValue["docs"]): DisplayItem[] {
	const items: DisplayItem[] = [];
	const tools = new Map<string, ToolState>();
	const runs = new Map<number, WorkflowRun>();
	/**
	 * The run an entry belongs to. When its `started` entry is outside the loaded window (a long run), the card starts
	 * here instead, so steps, logs, and an open question still show.
	 */
	const runFor = (runId: number, entryId: number, name?: string): WorkflowRun => {
		let run = runs.get(runId);
		if (!run) {
			run = {
				runId,
				name: name ?? "workflow",
				input: undefined,
				phase: "running",
				steps: [],
				question: null,
				logs: [],
				rollbackReason: null,
				rolledBack: [],
			};
			runs.set(runId, run);
			items.push({ type: "workflow-run", key: `run${runId}`, entryId, run });
		}
		return run;
	};

	// Tool results first, so calls render with their results attached wherever they are.
	for (const entry of entries) {
		if (entry.kind !== "pi.tool-result" && entry.kind !== AGENT_ENTRY_KINDS.toolResult) continue;
		const message = entry.model?.[0] as Msg | undefined;
		if (!message) continue;
		const callId = String(message.toolCallId);
		tools.set(callId, {
			callId,
			name: String(message.toolName),
			args: {},
			status: message.isError ? "error" : "done",
			output: textOf(message.content),
			details: (entry.data as Record<string, unknown> | undefined)?.details ?? message.details,
		});
	}

	for (const entry of entries) {
		if (HIDDEN.has(entry.kind) || entry.kind === "pi.tool-result" || entry.kind === AGENT_ENTRY_KINDS.toolResult)
			continue;
		const key = `e${entry.id}`;
		const message = entry.model?.[0] as Msg | undefined;
		switch (entry.kind) {
			case AGENT_ENTRY_KINDS.notice: {
				const data = entry.data as AgentNoticeData;
				items.push({ type: "notice", key, level: data.level, text: data.text, resumable: false });
				break;
			}
			case AGENT_ENTRY_KINDS.assistant:
			case "pi.assistant": {
				if (!message) break;
				items.push({
					type: "assistant",
					key: messageKey(message, key),
					entryId: entry.id,
					parts: assistantParts(message, tools),
					model: message.model ? String(message.model) : null,
					streaming: false,
					error: message.errorMessage ? String(message.errorMessage) : null,
					stopReason: message.stopReason ? String(message.stopReason) : null,
					usage: usageOf(message),
				});
				break;
			}
			case "pi.compaction": {
				const data = entry.data as { summary?: string } | undefined;
				items.push({ type: "compaction", key, entryId: entry.id, summary: data?.summary ?? textOf(message?.content) });
				break;
			}
			case "pi.reset": {
				items.push({ type: "reset", key, entryId: entry.id, handoff: message ? textOf(message.content) : null });
				break;
			}
			case ENTRY_KINDS.workflowStarted: {
				const data = entry.data as WorkflowStartedData;
				const run: WorkflowRun = {
					runId: data.runId,
					name: data.name,
					input: data.input,
					phase: "running",
					steps: [],
					question: null,
					logs: [],
					rollbackReason: null,
					rolledBack: [],
				};
				runs.set(data.runId, run);
				items.push({ type: "workflow-run", key, entryId: entry.id, run });
				break;
			}
			case ENTRY_KINDS.workflowStep: {
				const data = entry.data as WorkflowStepData;
				const run = runFor(data.runId, entry.id);
				const step = run.steps.find((candidate) => candidate.key === data.step);
				if (step) {
					step.status = data.status;
					step.summary = data.summary;
				} else {
					run.steps.push({ key: data.step, name: data.title ?? data.step, status: data.status, summary: data.summary });
				}
				// An answered (or expired) question closes.
				if (run.question?.key === data.step && data.status !== "waiting") {
					run.question = null;
					if (run.phase === "waiting") run.phase = "running";
				}
				break;
			}
			case ENTRY_KINDS.workflowAsk: {
				const data = entry.data as WorkflowAskData;
				const run = runFor(data.runId, entry.id);
				if (run.phase === "running" || run.phase === "waiting") {
					run.question = data;
					run.phase = "waiting";
				}
				break;
			}
			case ENTRY_KINDS.workflowLog: {
				const data = entry.data as WorkflowLogData;
				runFor(data.runId, entry.id).logs.push({ text: data.text, level: data.level });
				break;
			}
			case ENTRY_KINDS.workflowRollback: {
				const data = entry.data as WorkflowRollbackData;
				const run = runFor(data.runId, entry.id);
				run.question = null;
				run.phase = "rolling_back";
				run.rollbackReason = data.reason;
				break;
			}
			case ENTRY_KINDS.workflowFinished: {
				const data = entry.data as WorkflowFinishedData;
				const run = runs.get(data.runId);
				if (run) {
					run.question = null;
					run.phase = data.status;
					run.result = data.result;
					run.error = data.error;
					run.rolledBack = data.rolledBack ?? [];
					// Nothing is still running once the run ended: close steps that were cut off.
					for (const step of run.steps) {
						if (step.status === "running" || step.status === "undoing") {
							step.status = "failed";
							step.summary ??= data.status === "aborted" ? "stopped" : "did not finish";
						} else if (step.status === "waiting") {
							step.status = "failed";
							step.summary = "not answered";
						}
					}
				}
				// Repeat the outcome at the end only when other messages (agent turns) came in between.
				const previous = items[items.length - 1];
				if (!(previous?.type === "workflow-run" && previous.run.runId === data.runId)) {
					items.push({ type: "workflow", key, entryId: entry.id, event: { kind: "finished", ...data } });
				}
				break;
			}
			default: {
				// pi.user, and inputs submitted with a custom entry kind: anything carrying a user message.
				if (message?.role === "user") {
					const data = entry.data as Partial<UserEntryData> | undefined;
					const attachments = Array.isArray(data?.attachments) ? data.attachments : [];
					items.push({
						type: "user",
						key,
						entryId: entry.id,
						text: typeof data?.text === "string" ? data.text : textOf(message.content),
						images: attachments.length > 0 ? [] : imagesOf(message.content),
						attachments,
						apps: Array.isArray(data?.apps) ? data.apps : [],
					});
				}
			}
		}
	}

	// Live state: running tool output and the streamed partial answer.
	const live = (docs["pi.live"] ?? {}) as Record<string, unknown>;
	const slots = (live.tools as Record<string, unknown>[] | undefined) ?? [];
	for (const slot of slots) {
		const callId = String(slot.callId);
		const tool = tools.get(callId);
		if (!tool || tool.status === "done" || tool.status === "error") continue;
		const status = String(slot.status);
		tool.status = status === "sleeping" || status === "waiting" ? "parked" : status === "done" ? "done" : "running";
		tool.output = String(slot.output ?? "");
		if (slot.details !== undefined) tool.details = slot.details;
	}
	const generation = live.generation as { message?: Msg; retry?: { at: number; error: string } } | undefined;
	if (generation?.message) {
		items.push({
			type: "assistant",
			key: messageKey(generation.message, "live"),
			entryId: null,
			parts: assistantParts(generation.message, tools, true),
			model: generation.message.model ? String(generation.message.model) : null,
			streaming: true,
			error: null,
			stopReason: null,
			usage: null,
		});
	}
	const failure = live.runFailure as { reason: string; detail?: string } | undefined;
	if (failure && !live.run) {
		items.push({
			type: "notice",
			key: "failure",
			level: failure.reason === "aborted" ? "warn" : "error",
			text: failureText(failure.reason, failure.detail),
			resumable: true,
		});
	}

	// An engine session (Claude Code, ...): its turn in progress lives in the agent document instead.
	const agent = docs[AGENT_DOC] as AgentLiveData | undefined;
	if (agent) {
		if (agent.message) {
			const message = agent.message as Msg;
			items.push({
				type: "assistant",
				key: messageKey(message, "live"),
				entryId: null,
				parts: assistantParts(message, tools, true),
				model: message.model ? String(message.model) : null,
				streaming: true,
				error: null,
				stopReason: null,
				usage: null,
			});
		}
		// While a turn runs, its calls without a result are running.
		if (agent.run) {
			const lastUser = entries.findLastIndex((entry) => entry.kind === AGENT_ENTRY_KINDS.user);
			const messages: { model?: readonly unknown[] }[] = [
				...entries,
				...(agent.message ? [{ model: [agent.message] }] : []),
			];
			for (const [index, entry] of messages.entries()) {
				const message = entry.model?.[0] as Msg | undefined;
				if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
				// By time: the turn may have begun by itself, or have a message of the user in its middle.
				const ofTurn = message.timestamp ? Number(message.timestamp) >= agent.run.startedAt : index > lastUser;
				if (!ofTurn) continue;
				for (const block of message.content as Msg[]) {
					const tool = block.type === "toolCall" ? tools.get(String(block.id)) : undefined;
					if (tool?.status === "pending" && !tool.writing) tool.status = "running";
				}
			}
		}
		// The other calls without one go on in the background (agy's daemons and schedules), or were stopped.
		const background = new Set((agent.background ?? []).map((work) => work.id));
		const started = new Set((agent.background ?? []).flatMap((work) => work.callId ?? []));
		for (const tool of tools.values()) {
			if (tool.status === "pending" && !tool.writing) tool.status = background.has(tool.callId) ? "running" : "stopped";
			// Its result says only that it began.
			if (tool.status === "done" && started.has(tool.callId)) tool.status = "running";
		}
		addSubagents(tools, entries, agent);
		if (agent.failure && !agent.run && agent.queue.length === 0) {
			items.push({
				type: "notice",
				key: "failure",
				level: agent.failure.reason === "aborted" ? "warn" : "error",
				text: failureText(agent.failure.reason, agent.failure.detail),
				resumable: true,
			});
		}
	}
	return items;
}

/** Put what subagents did at the tool calls that started them, also where a subagent started another. */
function addSubagents(tools: Map<string, ToolState>, entries: readonly ViewEntry[], agent: AgentLiveData): void {
	const subagents = new Map<string, AgentSubagent>();
	for (const entry of entries) {
		if (entry.kind !== AGENT_ENTRY_KINDS.subagent) continue;
		const subagent = entry.data as AgentSubagent;
		subagents.set(subagent.callId, subagent);
	}
	for (const subagent of Object.values(agent.subagents ?? {})) subagents.set(subagent.callId, subagent);
	const fill = (tool: ToolState) => {
		const subagent = subagents.get(tool.callId);
		if (!subagent) return;
		subagents.delete(tool.callId);
		tool.steps = subagent.steps.map(({ id, ...step }) => ({ callId: id, ...step }));
		if (subagent.dropped) tool.dropped = subagent.dropped;
		if (subagent.background || subagent.report) tool.report = subagent.report ?? "";
		if (tool.status !== "running" && subagent.status !== "done") tool.status = subagent.status;
		for (const step of tool.steps) fill(step);
	};
	for (const tool of tools.values()) fill(tool);
}

/** A time span for people: "45 s", "12 min", "2 h 5 min". */
export function durationText(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

export function failureText(reason: string, detail?: string | null): string {
	const labels: Record<string, string> = {
		aborted: "Stopped",
		model_error: "Model error",
		no_model: "No model available",
		interrupted: "Interrupted",
		restart_limit: "Gave up after repeated crashes",
		turn_limit: "Reached the turn limit",
		nothing_to_answer: "Nothing to answer",
		faulted: "Run faulted",
		orphaned: "Run orphaned",
		reset: "Context reset",
	};
	const label = labels[reason] ?? reason;
	return detail ? `${label}: ${detail}` : label;
}

export function summarizeLive(docs: ConversationViewValue["docs"]): LiveSummary {
	const agent = docs[AGENT_DOC] as AgentLiveData | undefined;
	if (agent) {
		// A turn sits in the queue until it starts, so a queued one keeps the session busy.
		const busy = agent.run !== null || agent.queue.length > 0;
		return {
			busy,
			generating: agent.message !== null,
			retry: agent.retry,
			compacting: false,
			queued: Math.max(0, agent.queue.length - (agent.run ? 0 : 1)),
			failure: agent.failure && !busy ? { reason: agent.failure.reason, detail: agent.failure.detail ?? null } : null,
			turns: agent.run?.turns ?? 0,
			background: agent.background ?? [],
			question: agent.question ?? null,
		};
	}
	const live = (docs["pi.live"] ?? {}) as Record<string, unknown>;
	const run = live.run as { turns?: number } | undefined;
	const generation = live.generation as { retry?: { at: number; error: string } } | undefined;
	const inbox = (docs["pi.inbox"] ?? {}) as { items?: unknown[] };
	const failure = live.runFailure as { reason: string; detail?: string } | undefined;
	return {
		busy: run !== undefined,
		generating: generation !== undefined,
		retry: generation?.retry ?? null,
		compacting: Array.isArray(live.compactions) && live.compactions.length > 0,
		queued: Array.isArray(inbox.items) ? inbox.items.length : 0,
		failure: failure && !run ? { reason: failure.reason, detail: failure.detail ?? null } : null,
		turns: run?.turns ?? 0,
		background: [],
		question: null,
	};
}

/** Total spend of a session, from its `pi.usage` document. */
export function sessionUsage(docs: ConversationViewValue["docs"]): UsageInfo {
	const usage = (docs["pi.usage"] ?? {}) as { models?: Record<string, Record<string, unknown>> };
	const agent = docs[AGENT_DOC] as AgentLiveData | undefined;
	const total: UsageInfo = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const value of [...Object.values(usage.models ?? {}), ...Object.values(agent?.usage.models ?? {})]) {
		const u = usageOf({ usage: value });
		if (!u) continue;
		total.input += u.input;
		total.output += u.output;
		total.cacheRead += u.cacheRead;
		total.cacheWrite += u.cacheWrite;
		total.cost += u.cost;
	}
	return total;
}

/** A one-line summary of a tool call's arguments for headers. */
export function toolSummary(tool: ToolState): string {
	const args = tool.args;
	const pick = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : undefined);
	const value =
		pick("command") ??
		pick("path") ??
		pick("file_path") ??
		pick("pattern") ??
		pick("query") ??
		pick("url") ??
		pick("description");
	if (value !== undefined) return value.split("\n")[0]!.slice(0, 160);
	const json = JSON.stringify(args);
	return json === "{}" ? "" : json.slice(0, 160);
}

/** The models an engine can run, from the daemon's model list. */
export function modelsForEngine<M extends { provider: string; id: string; name?: string }>(
	engine: { modelProviders?: string[]; models?: readonly M[] } | undefined,
	models: readonly M[],
): M[] {
	if (engine?.models) return [...engine.models];
	const providers = engine?.modelProviders;
	return sortModels(providers ? models.filter((model) => providers.includes(model.provider)) : models);
}

/** A model's name as a family and a version: "Claude Opus 5.5" is ["Claude Opus", [5, 5]]. */
function family(name: string): [string, number[]] {
	const match = /^(.*?)[\s-]*(\d+(?:\.\d+)*)$/.exec(name.trim());
	return match ? [match[1] ?? "", (match[2] ?? "").split(".").map(Number)] : [name, []];
}

/**
 * The order pickers show models in: by provider (as listed), the provider's default first, then families by name, each
 * newest first ("Claude Fable 5.2", "Claude Fable 5.1", ..., "Claude Haiku 5.5", ...).
 */
export function sortModels<M extends { provider: string; id: string; name?: string }>(models: readonly M[]): M[] {
	const providers = [...new Set(models.map((model) => model.provider))];
	const rank = (model: M) => (model.id === "default" ? 0 : 1);
	return [...models].sort((a, b) => {
		const byProvider = providers.indexOf(a.provider) - providers.indexOf(b.provider);
		if (byProvider !== 0 || rank(a) !== rank(b)) return byProvider || rank(a) - rank(b);
		const [familyA, versionA] = family(a.name || a.id);
		const [familyB, versionB] = family(b.name || b.id);
		if (familyA !== familyB) return familyA.localeCompare(familyB);
		for (let i = 0; i < Math.max(versionA.length, versionB.length); i++) {
			const difference = (versionB[i] ?? 0) - (versionA[i] ?? 0);
			if (difference !== 0) return difference;
		}
		return 0;
	});
}

/**
 * What a new chat preselects: the remembered engine when it can run, else the first engine that can; and the model
 * last used with it, else the daemon's default model when that engine runs it, else its first model.
 */
export function pickEngineDefaults<
	E extends { id: string; available: boolean; modelProviders?: string[]; models?: readonly M[] },
	M extends { provider: string; id: string },
>(
	engines: readonly E[],
	models: readonly M[],
	defaults: { model: string | null; engine: string; engineModels: Record<string, string> },
	chosenEngine?: string | null,
): { engine: E | undefined; model: string | null } {
	const usable = (id: string | null | undefined) =>
		id ? engines.find((engine) => engine.id === id && engine.available) : undefined;
	const engine = usable(chosenEngine) ?? usable(defaults.engine) ?? engines.find((candidate) => candidate.available);
	const keys = modelsForEngine(engine, models).map((model) => `${model.provider}/${model.id}`);
	const remembered = engine ? defaults.engineModels[engine.id] : undefined;
	const model =
		(remembered && keys.includes(remembered) ? remembered : undefined) ??
		(defaults.model && keys.includes(defaults.model) ? defaults.model : undefined) ??
		keys[0] ??
		null;
	return { engine, model };
}

/**
 * A chat's MCP servers, each on or off. A chat switches a server off by leaving its extension (`mcp:<name>`) out of
 * its `pi.agent` document, which is in the view: the Tiny loop then never offers its tools, and vendor CLIs never get
 * the server.
 */
export function chatConnectors<S extends { name: string }>(
	docs: ConversationViewValue["docs"] | undefined,
	servers: readonly S[],
): { server: S; on: boolean }[] {
	const extensions = (docs?.["pi.agent"] as { extensions?: unknown } | undefined)?.extensions;
	const removed =
		extensions && typeof extensions === "object" && !Array.isArray(extensions)
			? ((extensions as { remove?: string[] }).remove ?? [])
			: [];
	return servers.map((server) => ({ server, on: !removed.includes(`mcp:${server.name}`) }));
}

/** Claude in Chrome in a Claude Code chat: what the chat set, else its engine's default. */
export function chatChrome(docs: ConversationViewValue["docs"] | undefined, engine?: { chrome?: boolean }): boolean {
	return (docs?.[AGENT_DOC] as AgentLiveData | undefined)?.chrome ?? engine?.chrome ?? false;
}

/**
 * How a model provider is named to people. `claude-code` runs Claude models on your Claude subscription (through the
 * `claude` CLI, in tiny's own loop or as the Claude Code engine): "Claude (subscription)", not to be confused with the
 * Claude Code engine itself.
 */
export function providerName(provider: string): string {
	return PROVIDER_NAMES[provider] ?? provider;
}

const PROVIDER_NAMES: Record<string, string> = {
	"claude-code": "Claude (subscription)",
	agy: "agy (Google subscription)",
	anthropic: "Anthropic API",
	openai: "OpenAI API",
	google: "Google API",
	openrouter: "OpenRouter",
};

/** A workflow's schedule for people: "0 8 * * 1-5 · next Mon 08:00". */
export function scheduleText(schedule: { cron: string; next?: number } | undefined): string | undefined {
	if (!schedule) return undefined;
	if (!schedule.next) return `${schedule.cron} · never runs`;
	const next = new Date(schedule.next);
	const day = next.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
	const time = next.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
	return `${schedule.cron} · next ${day} ${time}`;
}
