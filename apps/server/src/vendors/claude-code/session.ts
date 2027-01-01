/**
 * One chat's `claude`, kept open between turns, as it is in a terminal: its background commands, subagents, and
 * wakeups go on after an answer, and it may start a turn by itself when one of them has news.
 *
 * Input is streamed. Each message has a uuid and a result lists the uuids it answered, so a turn of tiny goes on until
 * its message, and every one sent meanwhile (steering), is answered. Only this file and `translate.ts` know the wire
 * format. What runs the CLI is the Agent SDK's `query`, or `cli.ts` without the SDK.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type {
	CanUseTool,
	McpSdkServerConfigWithInstance,
	Options,
	PermissionResult,
	SDKMessage,
	SDKUserMessage,
	StopHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import { isImage } from "@tiny/core/media";
import type {
	AgentBackground,
	AgentQuestion,
	AgentSubagent,
	EngineContext,
	McpToolDetails,
	ThinkingLevel,
} from "@tiny/core/protocol";
import { promptWithAttachments } from "../../attachments.ts";
import {
	CHAT_TOOLS_SERVER,
	createChatToolsBridge,
	createMcpBridge,
	type DuplicateServer,
	duplicateServers,
	duplicateWarning,
} from "../../mcp/bridge.ts";
import type { LiveCli } from "../live.ts";
import { emptyUsage, sumUsage, type TurnEvent, type TurnInput } from "../types.ts";
import type { ClaudeQuery, RunClaude } from "./cli.ts";
import { ClaudeTranslator } from "./translate.ts";
import { ClaudeWork } from "./work.ts";

/** How long a stopped turn may take to end before its process is ended instead. */
const STOP_MS = 5000;

const EFFORT = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } as const;

/** What tiny reads of a frame beyond the SDK's types. */
type Frame = Record<string, unknown> & { type: string; subtype?: string };

/** A subagent's summary is its whole report, which its card shows. */
function firstLine(summary: unknown): string | undefined {
	const line = String(summary ?? "")
		.trim()
		.split("\n")[0]!;
	return line.length > 120 ? `${line.slice(0, 120)}…` : line || undefined;
}

export type ClaudeSessionEvents = {
	/** Claude Code began a turn nobody asked for. */
	turnStarted(): void;
	/** Its background work, or whether it is busy, changed. */
	changed(): void;
	/** It ended although nobody asked it to, and with it this work. */
	lost(work: AgentBackground[]): void;
	/** A subagent took a step, or ended. */
	subagent(subagent: AgentSubagent): void;
	ask(question: Omit<AgentQuestion, "id">, signal: AbortSignal): Promise<Record<string, string>>;
};

/** The options that only a new process can take: a change of one starts another, resuming the session. */
function launchKey(input: TurnInput, chrome: boolean | undefined): string {
	return JSON.stringify([input.cwd, input.projectFiles !== false, input.chrome ?? chrome]);
}

export class ClaudeSession implements LiveCli {
	readonly #query: ClaudeQuery;
	readonly #launched: string;
	readonly #events: ClaudeSessionEvents;
	readonly #cutOff: () => boolean;
	readonly #chrome: boolean | undefined;
	readonly #guarded: boolean;
	readonly #stderr: string[] = [];
	/** What tiny's MCP bridges recorded for a call (an app's view), until its result comes. */
	readonly #details = new Map<string, McpToolDetails>();
	readonly #directories = new Set<string>();

	#input: SDKUserMessage[] = [];
	#inputWaiting: (() => void) | undefined;
	#frames: SDKMessage[] = [];
	#frameWaiting: (() => void) | undefined;
	#failure: unknown;
	#open = true;
	/** Aborted with the process: what it asked wants no answer then. */
	readonly #gone = new AbortController();

	/** Claude Code is in a turn: between an `init` and its `result`. */
	#working = false;
	/** It has begun a first turn. */
	#started = false;
	#turnRunning = false;
	/** Claude Code runs a turn of its own that no tiny turn reads yet. */
	#selfStarted = false;
	/** Why it did, as far as its frames said. */
	#reason: string | undefined;
	/** A stopped turn is ending: its frames are dropped. */
	#stopping: Promise<void> | undefined;
	#stopped: (() => void) | undefined;
	#tagsMessages = false;

	readonly #work: ClaudeWork;
	#schedules: AgentBackground[] = [];

	#model: string | undefined;
	#thinking: ThinkingLevel | null;
	#mcpKey: string;

	constructor(
		run: RunClaude,
		/** What does not depend on the turn: the executable, environment, settings, and permissions. */
		base: Options,
		input: TurnInput,
		options: {
			chrome: boolean | undefined;
			/** tiny stops, which ends the turn: nobody asked Claude Code to stop it. */
			cutOff: () => boolean;
			events: ClaudeSessionEvents;
		},
	) {
		this.#cutOff = options.cutOff;
		this.#events = options.events;
		this.#work = new ClaudeWork(options.events);
		this.#chrome = options.chrome;
		this.#launched = launchKey(input, options.chrome);
		this.#model = modelOf(input);
		this.#thinking = input.thinking;
		this.#mcpKey = mcpKey(input);
		this.#guarded = base.permissionMode !== "bypassPermissions";
		for (const { path } of [...input.attachments, ...(input.earlierAttachments ?? [])])
			this.#directories.add(dirname(path));
		const chrome = input.chrome ?? options.chrome;
		this.#query = run({
			prompt: this.#messages(),
			options: {
				...base,
				cwd: input.cwd ?? homedir(),
				extraArgs: chrome === undefined ? {} : { [chrome ? "chrome" : "no-chrome"]: null },
				// Attached files live in tiny's data folder: let Claude Code's tools reach them in any permission mode.
				...(this.#directories.size > 0 ? { additionalDirectories: [...this.#directories] } : {}),
				mcpServers: this.#servers(input),
				includePartialMessages: true,
				...(input.resume ? { resume: input.resume } : {}),
				...(this.#model ? { model: this.#model } : {}),
				...(input.thinking === "off"
					? { thinking: { type: "disabled" } as const }
					: input.thinking
						? { effort: EFFORT[input.thinking] }
						: {}),
				canUseTool: this.#canUseTool,
				hooks: {
					Stop: [
						{
							hooks: [
								async (stop) => {
									this.#setSchedules((stop as StopHookInput).session_crons ?? []);
									return {};
								},
							],
						},
					],
				},
				stderr: (data) => {
					this.#stderr.push(data);
					if (this.#stderr.length > 50) this.#stderr.shift();
				},
			},
		});
		void this.#read();
	}

	get open(): boolean {
		return this.#open;
	}

	get exited(): Promise<unknown> {
		return this.#query.exited ?? Promise.resolve();
	}

	get busy(): boolean {
		return this.#turnRunning || this.#selfStarted || this.#stopping !== undefined || this.background.length > 0;
	}

	get background(): AgentBackground[] {
		return this.#open ? [...this.#work.list, ...this.#schedules] : [];
	}

	/** Stop one subagent or command; the turn goes on. False: it is not running. */
	async stopWork(id: string): Promise<boolean> {
		if (!this.background.some((work) => work.id === id && work.stoppable)) return false;
		await this.#query.stopTask(id);
		return true;
	}

	/** False: this turn needs another process (its folder, Chrome, or the project's files changed). */
	fits(input: TurnInput): boolean {
		return launchKey(input, this.#chrome) === this.#launched;
	}

	close(): void {
		if (!this.#open) return;
		this.#work.end();
		this.#schedules = [];
		this.#kill();
	}

	#kill(): void {
		this.#query.close();
		this.#end();
	}

	/** Settles once a stopped turn has ended, or the process with it. */
	get stopping(): Promise<void> | undefined {
		return this.#stopping;
	}

	/** Run one turn of tiny: the message, or (`selfStarted`) the turn Claude Code began by itself. */
	async *turn(input: TurnInput, warned: Set<string>): AsyncGenerator<TurnEvent> {
		await this.#stopping;
		this.#turnRunning = true;
		this.#events.changed();
		let finished = false;
		const onAbort = () => this.#frameWaiting?.();
		input.signal.addEventListener("abort", onAbort, { once: true });
		try {
			if (input.selfStarted) {
				// A turn of the user that ran meanwhile has already read it.
				if (!this.#selfStarted) {
					finished = true;
					yield { type: "done" };
					return;
				}
				yield {
					type: "notice",
					level: "info",
					text: `Claude Code went on by itself: ${this.#reason ?? "it had news"}`,
				};
			} else await this.#apply(input);
			this.#selfStarted = false;
			for await (const event of this.#run(input, warned)) {
				finished = event.type === "done";
				yield event;
			}
		} finally {
			input.signal.removeEventListener("abort", onAbort);
			input.steering.close();
			if (!finished && this.#open) {
				if (this.#cutOff()) this.close();
				else this.#stop();
			}
			this.#turnRunning = false;
			if (finished) this.#work.endTurn();
			// What came after the turn's end was not part of it.
			for (const frame of this.#frames.splice(0)) this.#route(frame);
			this.#events.changed();
		}
	}

	async *#run(input: TurnInput, warned: Set<string>): AsyncGenerator<TurnEvent> {
		let over = false;
		const unanswered = new Set<string>();
		const seen = new Set<string>();
		const steered: string[] = [];
		const answered = new Set<string>();
		const send = (prompt: string, attachments: TurnInput["attachments"], uuid: string) => {
			unanswered.add(uuid);
			this.#send(userMessage(prompt, attachments, uuid));
		};
		if (!input.selfStarted) send(input.prompt, input.attachments, randomUUID());
		const steering = (async () => {
			for (let message = await input.steering.next(); message; message = await input.steering.next()) {
				// Too late for this turn: tiny runs it as the next one.
				if (over || input.signal.aborted) return;
				steered.push(message.id);
				send(message.prompt, message.attachments, message.id);
			}
		})();
		/** The steered messages Claude Code has taken in, in the order sent, each told once. */
		const announce = (taken: (id: string) => boolean): TurnEvent[] => {
			const now = steered.filter(taken);
			for (const id of now) steered.splice(steered.indexOf(id), 1);
			return now.map((id) => ({ type: "steered", id }));
		};

		const translator = new ClaudeTranslator(input.resume === null);
		const duplicates: DuplicateServer[] = [];
		/** Usage of results that did not end the turn. */
		let usage = emptyUsage();
		/** Claude Code is between an `init` and its `result`, and the last such result. */
		let working = false;
		let ended: Extract<TurnEvent, { type: "done" }> | undefined;
		const finish = async function* (this: ClaudeSession): AsyncGenerator<TurnEvent, boolean> {
			// What fills its context now.
			const context = await contextOf(this.#query);
			if (context) yield { type: "context", context };
			// No more messages; one Claude Code already has makes the turn go on.
			input.steering.close();
			await Promise.race([steering, Bun.sleep(2000)]);
			if (unanswered.size > 0 || !ended) return false;
			over = true;
			yield* announce(() => true);
			yield { ...ended, usage };
			return true;
		}.bind(this);
		for (;;) {
			const message = await this.#next(input.signal);
			if (!message) break;
			const frame = message as unknown as Frame;
			if (frame.type === "system" && frame.subtype === "init") this.#findDuplicates(input, duplicates);
			for (const duplicate of duplicates.splice(0)) {
				const key = `${input.sessionId}:${duplicate.source}:${duplicate.theirs}`;
				if (warned.has(key)) continue;
				warned.add(key);
				yield { type: "notice", level: "warn", text: duplicateWarning(duplicate) };
			}
			for (const uuid of taggedWith(frame)) seen.add(uuid);
			if (frame.type === "system" && frame.subtype === "init") working = true;
			if (frame.type === "command_lifecycle" && (frame.state === "completed" || frame.state === "cancelled")) {
				answered.add(String(frame.command_uuid));
				// A result may not list what it answered: then this is the sign that the turn is over.
				if (!working && ended && unanswered.delete(String(frame.command_uuid)) && unanswered.size === 0) {
					if (yield* finish()) return;
				}
			}
			yield* announce((id) => seen.has(id));
			for (const event of translator.push(message)) {
				if (event.type === "toolResult") {
					const details = this.#details.get(event.message.toolCallId);
					this.#details.delete(event.message.toolCallId);
					if (details) event.message.details = details;
				}
				if (event.type !== "done") {
					yield event;
					continue;
				}
				usage = sumUsage(usage, event.usage ?? emptyUsage());
				working = false;
				ended = event;
				this.#settle(frame, unanswered, seen);
				for (const uuid of answered) unanswered.delete(uuid);
				if (unanswered.size > 0) continue;
				if (yield* finish()) return;
			}
		}
		for (const event of translator.flush()) yield event;
		throw new Error(this.#explain());
	}

	/** Which messages a result answered: the ones it lists, or all when this Claude Code does not list them. */
	#settle(result: Frame, unanswered: Set<string>, seen: Set<string>): void {
		const origin = (result.origin as { kind?: string } | undefined)?.kind;
		if (!this.#tagsMessages && origin !== "task-notification") unanswered.clear();
		for (const uuid of seen) unanswered.delete(uuid);
	}

	#explain(): string {
		const said = this.#failure instanceof Error ? this.#failure.message : this.#failure && String(this.#failure);
		const tail = this.#stderr.join("").trim().split("\n").slice(-5).join("\n");
		return [said || "Claude Code ended without a result", tail].filter(Boolean).join("\n");
	}

	// ---- input ----

	async *#messages(): AsyncGenerator<SDKUserMessage> {
		while (this.#open) {
			while (this.#input.length > 0) yield this.#input.shift()!;
			await new Promise<void>((resolve) => {
				this.#inputWaiting = resolve;
			});
		}
	}

	#send(message: SDKUserMessage): void {
		this.#input.push(message);
		this.#inputWaiting?.();
	}

	/** Bring the open process to this turn's model, thinking level, MCP servers, and attached folders. */
	async #apply(input: TurnInput): Promise<void> {
		const model = modelOf(input);
		if (model !== this.#model) {
			await this.#query.setModel(model);
			this.#model = model;
		}
		if (input.thinking !== this.#thinking) {
			const off = input.thinking === "off";
			if (off || this.#thinking === "off") await this.#query.setMaxThinkingTokens(off ? 0 : null);
			const effort = input.thinking && input.thinking !== "off" ? EFFORT[input.thinking] : null;
			await this.#query.applyFlagSettings({ effortLevel: effort });
			this.#thinking = input.thinking;
		}
		const servers = mcpKey(input);
		if (servers !== this.#mcpKey) {
			// Claude Code keeps the tools of a server it already has: take them all away first.
			await this.#query.setMcpServers({});
			await this.#query.setMcpServers(this.#servers(input));
			this.#mcpKey = servers;
		}
		const before = this.#directories.size;
		for (const attachment of input.attachments) this.#directories.add(dirname(attachment.path));
		if (this.#guarded && this.#directories.size > before)
			await this.#query.applyFlagSettings({ permissions: { additionalDirectories: [...this.#directories] } });
	}

	#servers(input: TurnInput): Record<string, McpSdkServerConfigWithInstance> {
		const onResult = (toolCallId: string, details: McpToolDetails) => void this.#details.set(toolCallId, details);
		return {
			...Object.fromEntries(input.mcp.map((server) => [server.name, createMcpBridge(server, onResult)])),
			...(input.tools.length > 0 ? { [CHAT_TOOLS_SERVER]: createChatToolsBridge(input.tools) } : {}),
		};
	}

	// ---- output ----

	async #read(): Promise<void> {
		try {
			for await (const message of this.#query) this.#receive(message);
		} catch (error) {
			this.#failure = error;
		}
		this.#end();
	}

	#end(): void {
		if (!this.#open) return;
		const work = this.background.filter((item) => !item.foreground);
		this.#work.end();
		this.#open = false;
		this.#selfStarted = false;
		this.#gone.abort();
		this.#inputWaiting?.();
		this.#frameWaiting?.();
		this.#stopped?.();
		this.#events.changed();
		if (work.length > 0) this.#events.lost(work);
	}

	#receive(message: SDKMessage): void {
		this.#work.receive(message as unknown as Frame);
		this.#route(message);
	}

	/** Hand a frame to the turn it belongs to. One that no turn took comes here again when the turn is over. */
	#route(message: SDKMessage): void {
		const frame = message as unknown as Frame;
		if (taggedWith(frame).length > 0) this.#tagsMessages = true;
		if (frame.type === "system" && frame.subtype === "init") this.#working = this.#started = true;
		if (frame.type === "result") this.#working = false;
		if (this.#stopping) {
			if (frame.type === "result") this.#stopped?.();
			return;
		}
		if (this.#turnRunning || this.#selfStarted) {
			this.#frames.push(message);
			this.#frameWaiting?.();
			return;
		}
		if (frame.type === "system" && frame.subtype === "task_notification") this.#reason = firstLine(frame.summary);
		if (frame.type === "command_lifecycle" && frame.wakeup_source) this.#reason = "a wakeup it had set came due";
		// Every turn begins with `init`, so this one is Claude Code's own.
		if (frame.type === "system" && frame.subtype === "init") {
			this.#selfStarted = true;
			this.#frames.push(message);
			this.#events.turnStarted();
		}
	}

	/** The next frame of the turn; undefined once the process is gone. */
	async #next(signal: AbortSignal): Promise<SDKMessage | undefined> {
		for (;;) {
			signal.throwIfAborted();
			const message = this.#frames.shift();
			if (message || !this.#open) return message;
			await new Promise<void>((resolve) => {
				this.#frameWaiting = resolve;
			});
		}
	}

	/**
	 * Stop the turn that runs, as Esc does in a terminal: its background work goes on. Messages it has queued would run
	 * next, so it is interrupted until none is left. One that does not end in time loses its process.
	 */
	#stop(): void {
		this.#frames = [];
		this.#input = [];
		// Still starting: the interrupt could overtake the message. Nothing is lost with the process yet.
		if (!this.#started) {
			this.close();
			return;
		}
		const ended = new Promise<void>((resolve) => {
			this.#stopped = resolve;
		});
		const interrupt = async () => {
			while (this.#open && ((await this.#query.interrupt())?.still_queued.length ?? 0) > 0) await Bun.sleep(50);
			// Its frames come before its answer: let them in, then see whether there is a turn left to end.
			await Bun.sleep(0);
			if (this.#working) await ended;
			return true;
		};
		this.#stopping = Promise.race([interrupt().catch(() => false), Bun.sleep(STOP_MS).then(() => false)]).then(
			(stopped) => {
				this.#stopping = undefined;
				this.#stopped = undefined;
				this.#work.endTurn();
				if (!stopped && this.#open) this.#kill();
				this.#events.changed();
			},
		);
	}

	// ---- background work ----

	#setSchedules(crons: NonNullable<StopHookInput["session_crons"]>): void {
		this.#schedules = crons.map((cron) => ({
			id: cron.id,
			kind: "schedule",
			text: `${cron.recurring ? `${cron.schedule}: ` : ""}${cron.prompt.slice(0, 200)}`,
		}));
		this.#events.changed();
	}

	#findDuplicates(input: TurnInput, found: DuplicateServer[]): void {
		if (input.mcp.length === 0) return;
		const ours = input.mcp.map(({ name, server, catalog }) => ({
			name,
			server,
			tools: catalog.tools.map((tool) => tool.name),
		}));
		// Asked without waiting for the answer, which comes within the turn and only adds a warning.
		this.#query.mcpServerStatus().then(
			(loaded) => void found.push(...duplicateServers(ours, loaded)),
			() => {},
		);
	}

	// ---- questions ----

	/** Claude Code asks the user: its own questions, a plan to approve, or a step its permission mode does not allow. */
	readonly #canUseTool: CanUseTool = async (tool, args, { signal, title, description }): Promise<PermissionResult> => {
		const ask = (question: Omit<AgentQuestion, "id">) =>
			this.#events.ask(question, AbortSignal.any([signal, this.#gone.signal]));
		if (tool === "AskUserQuestion") {
			const questions = args.questions as AgentQuestion["questions"];
			const answers = await ask({ title: "Claude has a question", questions });
			return { behavior: "allow", updatedInput: { ...args, answers } };
		}
		const plan = tool === "ExitPlanMode";
		const question = plan ? "Go ahead with this plan?" : "Allow this step?";
		const yes = plan ? "Go ahead" : "Allow";
		const no = plan ? "Keep planning" : "Deny";
		const answers = await ask({
			title: plan ? "Claude has a plan" : (title ?? `Claude wants to use ${tool}`),
			detail: plan ? String(args.plan ?? "") : [description, stepText(args)].filter(Boolean).join("\n\n"),
			questions: [{ question, options: [{ label: yes }, { label: no }] }],
		});
		const answer = answers[question];
		if (answer === yes) return { behavior: "allow", updatedInput: args };
		return {
			behavior: "deny",
			message: answer && answer !== no ? `The user answered: ${answer}` : plan ? "Keep planning." : "The user said no.",
		};
	};
}

/** A step's arguments as the user sees them when asked: a command as it is, anything else as JSON. */
function stepText(args: Record<string, unknown>): string {
	const text = typeof args.command === "string" ? args.command : JSON.stringify(args, null, 2);
	return `\`\`\`\n${text.slice(0, 4000)}\n\`\`\``;
}

function modelOf(input: TurnInput): string | undefined {
	return input.model && input.model !== "default" ? input.model : undefined;
}

/** What the MCP servers given to Claude Code offer: they are given again when it changes. */
function mcpKey(input: TurnInput): string {
	return JSON.stringify([
		input.mcp.map((server) => [server.name, server.catalog.instructions, server.modelTools()]),
		input.tools.map(({ name, description, inputSchema }) => [name, description, inputSchema]),
	]);
}

function taggedWith(frame: Frame): string[] {
	return Array.isArray(frame.user_message_uuids) ? frame.user_message_uuids.map(String) : [];
}

/** A message as content blocks: the text (with every file's path), then images and PDFs as Claude takes them. */
function userMessage(prompt: string, attachments: TurnInput["attachments"], uuid: string): SDKUserMessage {
	const content: unknown[] = [{ type: "text", text: promptWithAttachments(prompt, attachments) }];
	for (const attachment of attachments) {
		const inline = attachment.inline;
		if (!inline) continue;
		if (isImage(inline.mimeType)) {
			content.push({ type: "image", source: { type: "base64", media_type: inline.mimeType, data: inline.data } });
		} else if (inline.mimeType === "application/pdf") {
			content.push({
				type: "document",
				title: attachment.name,
				source: { type: "base64", media_type: "application/pdf", data: inline.data },
			});
		}
	}
	return {
		type: "user",
		message: { role: "user", content: content as SDKUserMessage["message"]["content"] },
		parent_tool_use_id: null,
		origin: { kind: "human" },
		uuid: uuid as SDKUserMessage["uuid"] & string,
	};
}

/** Claude Code's own `/context` rows, in short: what uses the window. Nothing when it cannot say in time. */
async function contextOf(turn: Partial<ClaudeQuery>): Promise<EngineContext | undefined> {
	if (!turn.getContextUsage) return undefined;
	try {
		const usage = await Promise.race([turn.getContextUsage({ detail: "summary" }), Bun.sleep(3000)]);
		if (!usage) return undefined;
		const rows = usage.categories
			.filter((row) => row.kind === "used" && row.tokens > 0)
			.map((row) => ({ label: row.name, tokens: row.tokens }));
		return { total: usage.totalTokens, window: usage.rawMaxTokens, rows, at: Date.now() };
	} catch {
		return undefined;
	}
}
