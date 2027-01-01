/**
 * Engines: what runs a session's turns.
 *
 * `pi` is tiny's own loop (pi-durable runs the model and every tool call). Every other engine is a vendor CLI: an AI
 * provider's own coding agent (Claude Code, agy) that runs a whole turn itself, in the project folder, with its own
 * tools, skills, and settings. They change without notice, so each lives in its own module here, and only that module
 * speaks its wire format. The engine turns that agent's output into the events below; the
 * durable turn task (`../agent.ts`) writes them into the session as entries and live state, so the web app, the TUI,
 * search, and metrics see an engine session exactly like a pi session.
 *
 * To add one: implement `Engine` in a module next to this one and list it in `./index.ts`.
 */
import type {
	AccountInfo,
	AgentBackground,
	AgentQuestion,
	AgentSubagent,
	EngineContext,
	ModelInfo,
	ThinkingLevel,
} from "@tiny/core/protocol";

/** Runs a CLI's status command: its output, or why it failed. Ten seconds at most. */
export async function runStatus(
	command: string,
	args: string[],
	env: Record<string, string | undefined>,
): Promise<{ ok: boolean; out: string; err: string }> {
	try {
		const child = Bun.spawn([command, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: "/" });
		const timer = setTimeout(() => child.kill(), 10_000);
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		clearTimeout(timer);
		return { ok: code === 0, out, err: err.trim() || (code === 0 ? "" : out.trim() || `exited with ${code}`) };
	} catch (error) {
		return { ok: false, out: "", err: error instanceof Error ? error.message : String(error) };
	}
}

import type { PreparedAttachment } from "../attachments.ts";
import type { McpConnection } from "../mcp/connection.ts";

export type { PreparedAttachment } from "../attachments.ts";

/** pi-ai's message shapes, as JSON: what the entries' `model` field holds. */
export type TextBlock = { type: "text"; text: string };
export type ThinkingBlock = { type: "thinking"; thinking: string; thinkingSignature?: string; redacted?: boolean };
export type ToolCallBlock = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export type UsageData = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

export type AssistantMessageData = {
	role: "assistant";
	content: (TextBlock | ThinkingBlock | ToolCallBlock)[];
	api: string;
	provider: string;
	model: string;
	usage: UsageData;
	stopReason: "stop" | "length" | "toolUse" | "error" | "aborted";
	errorMessage?: string;
	timestamp: number;
};

export type ToolResultMessageData = {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextBlock | { type: "image"; data: string; mimeType: string })[];
	isError: boolean;
	details?: unknown;
	timestamp: number;
};

export type TurnInput = {
	/** What the user typed. */
	prompt: string;
	/**
	 * Files attached to the message, prepared for this engine's `media`: `inline` set on the ones to give the model as
	 * content, `text` on small text files. Build the message with `promptWithAttachments(prompt, attachments)` (which
	 * lists every file's path, so tools can open the rest) and add the `inline` ones as content blocks.
	 */
	attachments: PreparedAttachment[];
	/** Files the engine already has the message of, from before a restart: its tools must still reach them. */
	earlierAttachments?: PreparedAttachment[];
	/** tiny's session id, for engines that tag what they report (telemetry) with it. */
	sessionId: number;
	/** The session's project folder; absent for a plain chat. */
	cwd: string | undefined;
	/** The model id without its provider (`claude-opus-5-5`), or null for the engine's own default. */
	model: string | null;
	thinking: ThinkingLevel | null;
	/** The engine session to continue, as reported by an earlier `session` event; null starts a new one. */
	resume: string | null;
	/** The MCP servers of tiny.yaml whose tools are known. Calls wait for a server that is not connected yet. */
	mcp: readonly McpConnection[];
	/** Claude in Chrome, as the chat set it; absent: the engine's setting. */
	chrome?: boolean;
	/** False: the chat switched the project's instructions files (CLAUDE.md, AGENTS.md) off. */
	projectFiles?: boolean;
	/** tiny's own tools for this chat (the custom UI's `ui_*`): give them to the model as MCP tools of a server "tiny". */
	tools: readonly ChatTool[];
	/** Aborted when the user stops the turn or the daemon shuts down. The engine stops the turn, not its background work. */
	signal: AbortSignal;
	/** The engine started this turn itself (`EngineEvents.turnStarted`): there is no prompt, only what it says. */
	selfStarted?: boolean;
	/** tiny's own record of the chat, for an engine whose session to `resume` is gone. Empty for a chat just begun. */
	history(): Promise<string>;
	/**
	 * Messages the user sends while the turn runs, for an engine that takes them (`steer`). Report each with a `steered`
	 * event once it is part of the turn, and `close()` before deciding the turn is over: what comes after runs as the
	 * next turn.
	 */
	steering: Steering;
};

/** A message sent mid-turn. `id` is unique; an engine that tags messages (Claude Code's uuid) may use it. */
export type SteerMessage = { id: string; prompt: string; attachments: PreparedAttachment[] };

export interface Steering {
	/** The next message sent mid-turn, as soon as there is one; null once closed. */
	next(): Promise<SteerMessage | null>;
	/** Take no more. Messages already handed out by `next()` stay the engine's to deliver. */
	close(): void;
}

/** Messages sent mid-turn, waiting for the engine. `close()` gives back what it never took. */
export class Inbox<T extends { id: string }> {
	readonly #items: T[] = [];
	#waiting: ((item: T | null) => void) | undefined;
	#closed = false;

	get closed(): boolean {
		return this.#closed;
	}

	/** False once closed: the caller runs the message as the next turn instead. */
	push(item: T): boolean {
		if (this.#closed) return false;
		const waiting = this.#waiting;
		this.#waiting = undefined;
		if (waiting) waiting(item);
		else this.#items.push(item);
		return true;
	}

	next(): Promise<T | null> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		if (this.#closed) return Promise.resolve(null);
		return new Promise((resolve) => {
			this.#waiting = resolve;
		});
	}

	/** Close, and give back what was never taken. */
	close(): T[] {
		this.#closed = true;
		this.#waiting?.(null);
		this.#waiting = undefined;
		return this.#items.splice(0);
	}
}

/** For engines without steering, and tests: never a message. */
export const NO_STEERING: Steering = { next: () => new Promise(() => {}), close: () => {} };

export type TurnEvent =
	/** The engine's session handle, for `resume` on the next turn. Report it as early as possible. */
	| { type: "session"; id: string }
	/**
	 * The assistant message as it is being written: every block so far, the last one possibly incomplete. Sent often;
	 * the task throttles what it stores.
	 */
	| { type: "partial"; message: AssistantMessageData }
	/** A finished assistant message. Its tool calls are followed by their `toolResult`s. */
	| { type: "assistant"; message: AssistantMessageData }
	| { type: "toolResult"; message: ToolResultMessage }
	/** The engine is retrying a failed model request at `at`. */
	| { type: "retry"; at: number; error: string }
	/** A message sent mid-turn (`steering`) is now part of the turn: it goes into the transcript here. */
	| { type: "steered"; id: string }
	/** What fills the engine's context now, as the engine reports it. */
	| { type: "context"; context: EngineContext }
	/** Worth showing, but not a message: loaded MCP servers, a compaction, a warning. */
	| { type: "notice"; level: "info" | "warn" | "error"; text: string }
	/**
	 * The turn ended. `usage` is the turn's total, added to its last assistant message. `error` means it ended without
	 * an answer. An engine that reports cost as a running total for its session (Claude Code does) sets
	 * `cumulativeCost`; the turn's cost is then its increase since the previous turn.
	 */
	| { type: "done"; usage?: UsageData; cumulativeCost?: number; error?: string };

export type ToolResultMessage = ToolResultMessageData;

/** A tool tiny gives a vendor CLI for one chat. `call` never throws: a failure is a result with `isError`. */
export type ChatTool = {
	name: string;
	description: string;
	/** JSON Schema of the arguments, an object. */
	inputSchema: Record<string, unknown>;
	call(args: unknown): Promise<{ text: string; isError: boolean }>;
};

/**
 * What an engine that keeps its CLI open tells tiny outside of turns. tiny connects it once, before the first turn.
 */
export interface EngineEvents {
	/** The CLI began a turn by itself (background work finished, a wakeup came due): run one with `selfStarted`. */
	turnStarted(sessionId: number): void;
	/** All the work that goes on beside a chat's answer now; empty: none. */
	background(sessionId: number, work: AgentBackground[]): void;
	/** The CLI ended although nobody asked it to, and with it this background work. */
	lost(sessionId: number, work: AgentBackground[]): void;
	/** Stopping a turn ended this background work too. */
	stopped(sessionId: number, work: AgentBackground[]): void;
	/** What a subagent has done so far; the last one says how it ended. */
	subagent(sessionId: number, subagent: AgentSubagent): void;
	/** Ask the user, and wait for the answer: each question's text and what they chose or typed. Rejects when aborted. */
	ask(sessionId: number, question: Omit<AgentQuestion, "id">, signal: AbortSignal): Promise<Record<string, string>>;
}

/** Until tiny connects an engine: nobody listens. */
export const NO_EVENTS: EngineEvents = {
	turnStarted() {},
	background() {},
	lost() {},
	stopped() {},
	subagent() {},
	ask: () => Promise.reject(new Error("Nobody can answer here")),
};

export interface Engine {
	readonly id: string;
	readonly name: string;
	/** Shown under the engine in the pickers. */
	readonly note: string;
	/** Model providers whose models this engine can run; absent: all. */
	readonly modelProviders?: string[];
	/** Takes messages mid-turn, through `TurnInput.steering`. Without it they wait for the next turn. */
	readonly steer?: boolean;
	/**
	 * Resumed after its process was ended in the middle of a turn, it knows what it did until then, so tiny lets it go on
	 * by itself after a restart. Say so only after seeing it with the real CLI.
	 */
	readonly continues?: boolean;
	/** The account its CLI is signed in to. */
	account?(): Promise<AccountInfo>;
	/** Has Claude in Chrome, on by default when true; each chat may switch it (`TurnInput.chrome`). */
	readonly chrome?: boolean;
	/** The engine's own models, when it brings them (agy): the only ones its chats can pick. */
	models?(): ModelInfo[];
	/** Ask the CLI for its current models (at start, in the background); true when the list changed. */
	refreshModels?(): Promise<boolean>;
	/**
	 * File types the engine gives the model natively (`image/*`, `application/pdf`, `video/*`, ...). Every other file
	 * still reaches it, as a path. `maxFileBytes` defaults to the daemon's upload limit.
	 */
	readonly media: { inline: string[]; maxFileBytes?: number };
	/** Whether the engine can run here, and why not. Cheap: called whenever clients load state. */
	availability(): { available: boolean; reason?: string };
	/** Run one turn. Events end with `done`; throwing ends the turn as failed with the error's message. */
	run(input: TurnInput): AsyncIterable<TurnEvent>;
	/** For an engine that keeps its CLI open between turns. */
	connect?(events: EngineEvents): void;
	/** Stop one piece of a chat's work, if it is `stoppable`; the turn goes on. False: it does not run. */
	stopWork?(sessionId: number, workId: string): Promise<boolean>;
	/** End a chat's CLI, and with it its background work. */
	release?(sessionId: number): void;
	/** End the CLIs that outlived an earlier daemon; returns how many. */
	endLeftovers?(): Promise<number>;
	/**
	 * The daemon is about to stop: a turn aborted from now on is cut off, not stopped by the user. The CLI must not be told
	 * to stop it, or it would take that for the user's wish when it goes on.
	 */
	stopping?(): void;
	/** End every CLI: the daemon is stopping. */
	close?(): void;
}

export function emptyUsage(): UsageData {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function sumUsage(a: UsageData, b: UsageData): UsageData {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}
