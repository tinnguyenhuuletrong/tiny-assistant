/**
 * Engine turns as pi-durable tasks. A session run by an engine other than `pi` (Claude Code, ...) has no pi-durable
 * generation: each message the user sends becomes one `tiny.agent.turn` task owned by the session's conversation.
 *
 * - `wait`: a message sent while a turn runs queues behind it (the task waits on the previous turn's task). Sent to
 *   steer, it goes into the running turn instead, if the engine takes messages mid-turn (`MidTurn` below).
 * - `start`: one commit places the user message in the transcript and marks the turn running.
 * - `run`: runs the engine and records what it reports as it comes: finished assistant messages and tool results as
 *   entries (in pi-ai's message shapes, so display, search, and metrics need nothing new), the message being written
 *   as live state in the `tiny.agent` document (deferred commits, at most every 100 ms), spend in the same document.
 *
 * What survives a crash: every finished message and tool result (each one is committed before the next is read), and
 * the engine's own session handle, so the next turn resumes the engine's context. A turn the daemon died during is
 * not run again, because its tools may already have changed files. If its engine can (`Engine.continues`), the same
 * task goes on once: the engine session is told what was cut off (`continue.ts`). Else, or when that is cut off too, it
 * ends `interrupted`, and the next message continues the engine session where it stopped. Stop aborts the task, which
 * stops the engine's turn and keeps what was being written, marked aborted.
 *
 * An engine whose CLI stays open may begin a turn by itself, when its background work has news: that is a turn here
 * too, without a user message (`selfStarted`).
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineDoc,
	defineEntry,
	defineExtension,
	defineTask,
	type Extension,
	type RunningTask,
	type Task as DurableTask,
	type TaskRuntime,
} from "@earendil-works/pi-durable";
import {
	AGENT_DOC,
	AGENT_ENTRY_KINDS,
	type AgentLiveData,
	type AgentNoticeData,
	type AgentSubagent,
	type AppContext,
	type SteerInput,
	type ThinkingLevel,
} from "@tiny/core/protocol";
import { type Attachment, type PreparedAttachment, userContent, userEntryData } from "./attachments.ts";
import { withAppContext } from "./mcp/app-context.ts";
import type { McpConnection } from "./mcp/connection.ts";
import type { EngineRegistry } from "./vendors/index.ts";
import {
	type AssistantMessageData,
	type ChatTool,
	emptyUsage,
	Inbox,
	type Steering,
	type SteerMessage,
	type ToolResultMessageData,
	type UsageData,
} from "./vendors/types.ts";

/**
 * The inbox of each session's running turn, if its engine steers. A message is saved in the document (`steering`)
 * before it goes in here, and leaves it in the commit that puts it in the transcript, or behind the turn that ended
 * without it. So one that a restart kept from the engine runs after the answer that goes on.
 */
export type MidTurn = Map<number, Inbox<SteerInput>>;

/** When turns may run, and how one that was cut off goes on. */
export type Restarts = {
	/** Settles when a turn may begin: not while tiny may still go back to an older version, or is about to restart. */
	mayRun(sessionId: number, selfStarted: boolean): Promise<void>;
	/** The engine works on this chat's turn from now on. Call what it returns when that is over. */
	running(sessionId: number): () => void;
	/** How the turn that began at `since` goes on; a string says why it may not. */
	resume(sessionId: number, since: number, input: { prompt: string; selfStarted: boolean }): Promise<Resumed | string>;
};
/** `repeat`: the message goes out again, with its files. Otherwise `prompt` is tiny's own. */
export type Resumed = { prompt: string; repeat: boolean };

const ALWAYS: Restarts = {
	mayRun: async () => {},
	running: () => () => {},
	resume: async () => INTERRUPTED,
};
const INTERRUPTED = "tiny stopped during this turn. Send a message to continue where the engine left off.";

export const AgentDoc = defineDoc<AgentLiveData>({
	kind: AGENT_DOC,
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => newAgentData(""),
	checkpointWhen: () => false,
});

export function newAgentData(engine: string): AgentLiveData {
	return {
		engine,
		resume: null,
		run: null,
		queue: [],
		message: null,
		retry: null,
		failure: null,
		usage: { models: {} },
		costSeen: 0,
		requests: [],
	};
}

export const AgentUser = defineEntry(AGENT_ENTRY_KINDS.user);
export const AgentAssistant = defineEntry(AGENT_ENTRY_KINDS.assistant);
export const AgentToolResult = defineEntry(AGENT_ENTRY_KINDS.toolResult);
export const AgentNotice = defineEntry<AgentNoticeData>(AGENT_ENTRY_KINDS.notice);
export const AgentSubagentEntry = defineEntry<AgentSubagent>(AGENT_ENTRY_KINDS.subagent);

/** What a turn needs to know about its session, read when the turn starts (so model changes apply to the next turn). */
export type AgentSession = { engine: string; model: string | null; thinking: ThinkingLevel | null; cwd: string | null };

type TurnInput = {
	prompt: string;
	after: number | null;
	attachments?: Attachment[];
	apps?: AppContext[];
	/** The engine began this turn by itself: there is no message of the user. */
	selfStarted?: true;
};

/** Prepare a turn's attachments for its session's engine (what it takes natively, images resized). */
export type PrepareAttachments = (
	sessionId: number,
	attachments: readonly Attachment[],
) => Promise<PreparedAttachment[]>;
type TurnState = { phase: "wait" } | { phase: "start" } | { phase: "run" };
export type AgentTaskDef = DurableTask<TurnInput, TurnState, JsonValue, object>;
type Runtime = TaskRuntime<TurnInput, TurnState, JsonValue, object>;
type Tx = Parameters<Parameters<Runtime["commit"]>[0]>[0];
type Task = RunningTask<TurnInput, TurnState, JsonValue>;

/** How often the message being written is committed while it streams. */
const PARTIAL_INTERVAL_MS = 100;

type Outcome = { status: "completed" } | { status: "failed"; reason: string; detail?: string } | { status: "aborted" };

function asModel(message: AssistantMessageData | ToolResultMessageData | Record<string, unknown>): never {
	return [message] as never;
}

function addUsage(doc: AgentLiveData, key: string, usage: UsageData): void {
	const current = (doc.usage.models[key] ?? emptyUsage()) as unknown as UsageData;
	doc.usage.models[key] = {
		input: current.input + usage.input,
		output: current.output + usage.output,
		cacheRead: current.cacheRead + usage.cacheRead,
		cacheWrite: current.cacheWrite + usage.cacheWrite,
		totalTokens: current.totalTokens + usage.totalTokens,
		cost: {
			input: current.cost.input + usage.cost.input,
			output: current.cost.output + usage.cost.output,
			cacheRead: current.cost.cacheRead + usage.cost.cacheRead,
			cacheWrite: current.cost.cacheWrite + usage.cost.cacheWrite,
			total: current.cost.total + usage.cost.total,
		},
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Settles as `work` does, or rejects once `signal` is aborted. */
function abortable(work: Promise<void>, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/** Put a message behind the turns that run and wait. One that is there already (the same `requestId`) is ignored. */
export async function queueTurn(
	tx: Pick<Tx, "createTask">,
	doc: AgentLiveData,
	definition: AgentTaskDef,
	requestId: string,
	{ prompt, attachments, apps, selfStarted }: Omit<SteerInput, "id"> & { selfStarted?: boolean },
): Promise<void> {
	if (doc.requests.includes(requestId)) return;
	doc.requests = [...doc.requests.slice(-49), requestId];
	const input: TurnInput = {
		prompt,
		after: doc.queue.at(-1) ?? doc.run?.taskId ?? null,
		...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
		...(apps.length > 0 ? { apps: [...apps] } : {}),
		...(selfStarted ? { selfStarted: true as const } : {}),
	};
	const taskId = await tx.createTask(definition, input, { ownership: { kind: "conversation" } });
	// Queued until its `start` phase takes it off, so a message sent right after this one waits for it.
	doc.queue.push(Number(taskId));
}

export function createAgentTask(
	engines: EngineRegistry,
	sessionOf: (sessionId: number) => AgentSession | undefined,
	prepare: PrepareAttachments,
	/** What a chat switched: its MCP servers that are on, and its project's instructions file. */
	switches: (sessionId: number) => Promise<{ mcp: readonly McpConnection[]; projectFiles: boolean }>,
	/** tiny's own tools for a chat (the custom UI's), given to the engine as MCP tools. */
	chatTools: (sessionId: number) => readonly ChatTool[] = () => [],
	/** What tiny recorded of a chat, as text for an engine that lost its own session; `all`: also the turn that runs. */
	history: (sessionId: number, all: boolean) => Promise<string> = async () => "",
	midTurn: MidTurn = new Map(),
	restarts: Restarts = ALWAYS,
) {
	/** Go on with a turn the daemon stopped in the middle of, once. Undefined: it ended instead. */
	const resumeTurn = async (task: Task, runtime: Runtime, context: Context): Promise<Resumed | undefined> => {
		const { conversationId } = runtime;
		const sessionId = Number(conversationId);
		const interrupted = async (detail: string) => {
			await finish(task, runtime, context, { status: "failed", reason: "interrupted", detail });
			return undefined;
		};
		const engine = engines.get(sessionOf(sessionId)?.engine ?? "");
		if (!engine?.continues || (await runtime.memo<boolean>("continued", context)) !== undefined)
			return interrupted(INTERRUPTED);
		const since = (await runtime.snapshot(AgentDoc, conversationId, context))?.run?.startedAt ?? 0;
		// What it was writing becomes an entry first: it may hold the tool calls that were cut off.
		await runtime.commit(async (tx) => {
			const doc = await tx.doc(AgentDoc, conversationId);
			const partial = doc.message as unknown as AssistantMessageData | null;
			if (partial && partial.content.length > 0)
				await tx.appendEntry(conversationId, {
					kind: AgentAssistant.kind,
					model: asModel({ ...partial, stopReason: "aborted" }),
				});
			doc.message = null;
			doc.retry = null;
			return undefined;
		}, context);
		const { prompt, selfStarted = false } = task.input;
		const resumed = await restarts.resume(sessionId, since, { prompt, selfStarted });
		if (typeof resumed === "string") return interrupted(resumed);
		await runtime.memo("continued", true, context);
		await runtime.commit(async (tx) => {
			// Calls from before this moment do not run any more.
			const doc = await tx.doc(AgentDoc, conversationId);
			if (doc.run) doc.run.startedAt = runtime.now();
			await tx.appendEntry(conversationId, {
				kind: AgentNotice.kind,
				data: { level: "info", text: `tiny restarted during this answer: ${engine.name} goes on by itself` },
			});
			return undefined;
		}, context);
		return resumed;
	};

	/** End the turn. A failed or stopped turn keeps the message it was writing, marked as such. */
	const finish = async (task: Task, runtime: Runtime, context: Context, outcome: Outcome) => {
		const taskId = Number(task.id);
		await runtime.commit(async (tx) => {
			const doc = await tx.doc(AgentDoc, runtime.conversationId);
			doc.queue = doc.queue.filter((id) => id !== taskId);
			if (doc.run?.taskId === taskId) {
				const partial = doc.message as unknown as AssistantMessageData | null;
				if (partial && partial.content.length > 0 && outcome.status !== "completed") {
					await tx.appendEntry(runtime.conversationId, {
						kind: AgentAssistant.kind,
						model: asModel({
							...partial,
							stopReason: outcome.status === "aborted" ? "aborted" : "error",
							...(outcome.status === "failed" && outcome.detail ? { errorMessage: outcome.detail } : {}),
						}),
					});
				}
				// Sent mid-turn but never part of it: they run next, unless the turn was stopped.
				const unsent = doc.steering ?? [];
				delete doc.steering;
				if (outcome.status !== "aborted")
					for (const { id, ...message } of unsent) await queueTurn(tx, doc, definition, id, message);
				doc.run = null;
				doc.message = null;
				doc.retry = null;
				doc.failure =
					outcome.status === "completed"
						? null
						: outcome.status === "aborted"
							? { reason: "aborted" }
							: { reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) };
			}
			if (outcome.status === "completed") return { status: "terminal", outcome: { status: "completed", result: null } };
			if (outcome.status === "aborted") return { status: "terminal", outcome: { status: "aborted" } };
			return {
				status: "terminal",
				outcome: { status: "failed", error: { message: outcome.detail ?? outcome.reason } },
			};
		}, context);
	};

	const run = async (task: Task, runtime: Runtime, context: Context) => {
		const conversationId = runtime.conversationId;
		const sessionId = Number(conversationId);
		await abortable(restarts.mayRun(sessionId, task.input.selfStarted === true), runtime.signal);
		const ended = restarts.running(sessionId);
		try {
			let resumed: Resumed | undefined;
			if ((await runtime.memo<boolean>("launched", context)) !== undefined) {
				// The daemon stopped mid-turn. The engine may already have changed files, so don't run the prompt again.
				resumed = await resumeTurn(task, runtime, context);
				if (!resumed) return;
			} else await runtime.memo("launched", true, context);
			await runEngine(task, runtime, context, resumed);
		} finally {
			ended();
		}
	};

	const runEngine = async (task: Task, runtime: Runtime, context: Context, resumed: Resumed | undefined) => {
		const conversationId = runtime.conversationId;
		const sessionId = Number(conversationId);

		const session = sessionOf(sessionId);
		const engine = session ? engines.get(session.engine) : undefined;
		if (!session || !engine) {
			await finish(task, runtime, context, {
				status: "failed",
				reason: "no_model",
				detail: `The ${session?.engine ?? "session's"} engine is not available on this daemon`,
			});
			return;
		}
		const state = await runtime.snapshot(AgentDoc, conversationId, context);
		let resume = state?.resume ?? null;
		const slash = session.model?.indexOf("/") ?? -1;
		const model = session.model && slash > 0 ? session.model.slice(slash + 1) : session.model;

		// The finished assistant message not committed yet: held until the next event, so the turn's usage can go on the
		// last one. While held it is shown as the live message.
		let held: AssistantMessageData | null = null;
		let partial: AssistantMessageData | null = null;
		let disarm: (() => void) | undefined;
		let flushing: Promise<void> = Promise.resolve();

		const commitPartial = () => {
			disarm = undefined;
			const message = partial ?? held;
			flushing = flushing
				.then(() =>
					runtime.commit(
						async (tx) => {
							const doc = await tx.doc(AgentDoc, conversationId);
							doc.message = message as unknown as AgentLiveData["message"];
							if (doc.retry) doc.retry = null;
							return undefined;
						},
						context,
						{ persistence: { kind: "deferred" } },
					),
				)
				.catch(() => {
					// Refused after Stop; the abort handler records the turn.
				});
		};
		const schedule = () => {
			disarm ??= runtime.setTimer(commitPartial, PARTIAL_INTERVAL_MS);
		};
		const settlePartials = async () => {
			disarm?.();
			disarm = undefined;
			await flushing;
		};

		/** Commit the held message (and more in the same commit). */
		const commitHeld = async (more?: (tx: Tx) => Promise<void>) => {
			await settlePartials();
			const message = held;
			held = null;
			partial = null;
			await runtime.commit(async (tx) => {
				const doc = await tx.doc(AgentDoc, conversationId);
				if (message) {
					await tx.appendEntry(conversationId, { kind: AgentAssistant.kind, model: asModel(message) });
					if (doc.run) doc.run.turns++;
				}
				doc.message = null;
				await more?.(tx);
				return undefined;
			}, context);
		};

		// Messages sent mid-turn: the engine takes them from `steering`; `taken` keeps them for the transcript.
		const inbox = new Inbox<SteerInput>();
		if (engine.steer) midTurn.set(sessionId, inbox);
		else inbox.close();
		const taken = new Map<string, { input: SteerInput; prepared: Awaited<ReturnType<PrepareAttachments>> }>();
		const steering: Steering = {
			async next(): Promise<SteerMessage | null> {
				const input = await inbox.next();
				if (!input) return null;
				const prepared = await prepare(sessionId, input.attachments);
				taken.set(input.id, { input, prepared });
				return { id: input.id, prompt: withAppContext(input.prompt, input.apps), attachments: prepared };
			},
			close() {
				inbox.close();
			},
		};

		try {
			// tiny's own message to go on is not the user's: their files and their apps' context went out before.
			const own = resumed !== undefined && !resumed.repeat;
			const files = await prepare(sessionId, task.input.attachments ?? []);
			const on = await switches(sessionId);
			for await (const event of engine.run({
				prompt: withAppContext(resumed?.prompt ?? task.input.prompt, own ? [] : (task.input.apps ?? [])),
				attachments: own ? [] : files,
				...(own ? { earlierAttachments: files } : {}),
				sessionId,
				cwd: session.cwd ?? undefined,
				model,
				thinking: session.thinking,
				resume,
				mcp: on.mcp.filter((server) => server.modelTools().length > 0),
				projectFiles: on.projectFiles,
				...(state?.chrome !== undefined ? { chrome: state.chrome } : {}),
				tools: chatTools(sessionId),
				signal: runtime.signal,
				...(task.input.selfStarted && !resumed ? { selfStarted: true } : {}),
				history: () => history(sessionId, own),
				steering,
			})) {
				switch (event.type) {
					case "session": {
						if (event.id === resume) break;
						const fresh = resume === null;
						resume = event.id;
						await runtime.commit(async (tx) => {
							const doc = await tx.doc(AgentDoc, conversationId);
							doc.resume = event.id;
							// A new engine session counts its cost from zero.
							if (!fresh) doc.costSeen = 0;
							return undefined;
						}, context);
						break;
					}
					case "partial":
						// A partial after a finished message belongs to the next one (the engine reports a message finished only
						// when it moves on): commit the held one, so it stays on screen.
						if (held) await commitHeld();
						partial = event.message;
						schedule();
						break;
					case "assistant":
						if (held) await commitHeld();
						held = event.message;
						partial = null;
						schedule();
						break;
					case "toolResult":
						await commitHeld(async (tx) => {
							await tx.appendEntry(conversationId, { kind: AgentToolResult.kind, model: asModel(event.message) });
						});
						break;
					case "retry":
						await runtime.commit(
							async (tx) => {
								(await tx.doc(AgentDoc, conversationId)).retry = { at: event.at, error: event.error };
								return undefined;
							},
							context,
							{ persistence: { kind: "deferred" } },
						);
						break;
					case "steered": {
						const message = taken.get(event.id);
						if (!message) break;
						taken.delete(event.id);
						const { input, prepared } = message;
						await commitHeld(async (tx) => {
							const doc = await tx.doc(AgentDoc, conversationId);
							doc.steering = doc.steering?.filter(({ id }) => id !== input.id) ?? [];
							await tx.appendEntry(conversationId, {
								kind: AgentUser.kind,
								model: asModel({
									role: "user",
									content: userContent(withAppContext(input.prompt, input.apps), prepared) as never,
									timestamp: runtime.now(),
								}),
								...(input.attachments.length > 0 || input.apps.length > 0
									? { data: userEntryData(input.prompt, input.attachments, input.apps) }
									: {}),
							});
						});
						break;
					}
					case "context":
						await runtime.commit(async (tx) => {
							(await tx.doc(AgentDoc, conversationId)).context = event.context;
							return undefined;
						}, context);
						break;
					case "notice":
						await runtime.commit(async (tx) => {
							await tx.appendEntry(conversationId, {
								kind: AgentNotice.kind,
								data: { level: event.level, text: event.text },
							});
							return undefined;
						}, context);
						break;
					case "done": {
						await settlePartials();
						const usage = event.usage ?? emptyUsage();
						const last = held;
						await runtime.commit(async (tx) => {
							const doc = await tx.doc(AgentDoc, conversationId);
							let cost = 0;
							const total = event.cumulativeCost;
							// A zeroed total (a crash or startup-error result) says nothing: keep the running total, or the next
							// turn would count the whole session again. A lower nonzero total is a new baseline (`/clear`).
							if (total !== undefined && total > 0) {
								cost = total >= doc.costSeen ? total - doc.costSeen : total;
								doc.costSeen = total;
							}
							const turnUsage: UsageData = { ...usage, cost: { ...usage.cost, total: cost } };
							if (last) {
								last.usage = turnUsage;
								await tx.appendEntry(conversationId, { kind: AgentAssistant.kind, model: asModel(last) });
								if (doc.run) doc.run.turns++;
								doc.message = null;
							}
							addUsage(
								doc,
								last ? `${last.provider}/${last.model}` : `${session.engine}/${model ?? "default"}`,
								turnUsage,
							);
							return undefined;
						}, context);
						held = null;
						steering.close();
						await finish(
							task,
							runtime,
							context,
							event.error ? { status: "failed", reason: "model_error", detail: event.error } : { status: "completed" },
						);
						return;
					}
				}
			}
			// The engine ended without saying so: keep what it wrote.
			if (held) await commitHeld();
			steering.close();
			await finish(task, runtime, context, { status: "completed" });
		} catch (error) {
			if (runtime.signal.aborted) throw error; // the abort handler records the turn
			await settlePartials().catch(() => undefined);
			if (held) await commitHeld().catch(() => undefined);
			steering.close();
			await finish(task, runtime, context, { status: "failed", reason: "model_error", detail: messageOf(error) });
		} finally {
			steering.close();
			if (midTurn.get(sessionId) === inbox) midTurn.delete(sessionId);
		}
	};

	const definition = defineTask<TurnInput, TurnState, JsonValue>({
		name: "tiny.agent.turn",
		version: 1,
		initial: (input) => (input.after === null ? { phase: "start" } : { phase: "wait" }),
		phases: {
			wait: async (task, runtime, context) => {
				await runtime.commit(async (tx) => {
					const previous = task.input.after === null ? undefined : await tx.task(task.input.after as never);
					if (previous && previous.state.status !== "terminal") {
						return {
							status: "waiting",
							on: [previous.id],
							policy: "allSettled",
							checkpoint: { phase: "start" },
						};
					}
					return { status: "running", checkpoint: { phase: "start" } };
				}, context);
			},
			start: async (task, runtime, context) => {
				const taskId = Number(task.id);
				const { attachments = [], apps = [] } = task.input;
				const prepared = await prepare(Number(runtime.conversationId), attachments);
				await runtime.commit(async (tx) => {
					const doc = await tx.doc(AgentDoc, runtime.conversationId);
					doc.queue = doc.queue.filter((id) => id !== taskId);
					doc.run = { taskId, startedAt: runtime.now(), turns: 0 };
					doc.message = null;
					doc.retry = null;
					doc.failure = null;
					if (task.input.selfStarted) return { status: "running", checkpoint: { phase: "run" } };
					await tx.appendEntry(runtime.conversationId, {
						kind: AgentUser.kind,
						model: asModel({
							role: "user",
							content: userContent(withAppContext(task.input.prompt, apps), prepared) as never,
							timestamp: runtime.now(),
						}),
						...(attachments.length > 0 || apps.length > 0
							? { data: userEntryData(task.input.prompt, attachments, apps) }
							: {}),
					});
					return { status: "running", checkpoint: { phase: "run" } };
				}, context);
			},
			run,
		},
		abort: (task, runtime, context) => finish(task, runtime, context, { status: "aborted" }),
	});
	return definition;
}

export function createAgentExtension(task: AgentTaskDef): Extension {
	return defineExtension({ name: "tiny-agents", tasks: [task] });
}

/** Re-root a document watch's Chord ops under `docs[AGENT_DOC]` of a conversation view. */
export function agentDocOps(ops: readonly (readonly unknown[])[]): unknown[][] {
	const root = ["docs", AGENT_DOC];
	return ops.map((op) => {
		const [kind, ...rest] = op as [string, ...unknown[]];
		if (kind === "r") return ["s", root, rest[0]];
		const [path, ...args] = rest as [readonly (string | number)[], ...unknown[]];
		return [kind, [...root, ...path], ...args];
	});
}
