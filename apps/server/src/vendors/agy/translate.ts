/**
 * agy's ACP updates (`session/update`) as tiny's turn events. Text and thinking chunks build the assistant message;
 * a tool call adds a block to it; the call's result ends the message (`toolUse`) and follows it; the prompt's answer
 * ends the turn. Recorded streams in `fixtures/` replay through this in tests.
 */

import type { McpToolDetails } from "@tiny/core/protocol";
import { mcpToolName } from "../../mcp/naming.ts";
import {
	type AssistantMessageData,
	emptyUsage,
	type TextBlock,
	type ThinkingBlock,
	type ToolCallBlock,
	type ToolResultMessageData,
	type TurnEvent,
	type UsageData,
} from "../types.ts";
import { isChatServer, mcpCallKey } from "./mcp.ts";

/** What tiny reads of an ACP `session/update`. */
export type AcpUpdate = {
	sessionUpdate: string;
	content?: unknown;
	toolCallId?: string;
	name?: string;
	title?: string;
	kind?: string;
	status?: string;
	rawInput?: unknown;
	args?: unknown;
	rawOutput?: unknown;
	/** `usage_update`: tokens in the context now, and the context window. */
	used?: number;
	size?: number;
};

/** The answer to `session/prompt`. */
export type AcpPromptResult = {
	stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | string;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cachedReadTokens?: number;
		cachedWriteTokens?: number;
		totalTokens?: number;
	};
};

/** Longest tool result text kept in the transcript. */
const MAX_RESULT_TEXT = 100_000;

export type { ToolCallBlock };

export class AgyTranslator {
	#message: AssistantMessageData | undefined;
	/** Tool calls of the current message still waiting for their result, by id. */
	readonly #open = new Map<string, ToolCallBlock>();
	readonly #sent: Map<string, ToolCallBlock>;
	/** Calls of tiny.yaml's MCP servers, by step ID: their key, to find what their result shows. */
	readonly #mcpCalls = new Map<string, string>();

	/** Usage of prompts that a later one replaced (a message sent mid-turn), added to the turn's. */
	#earlier: UsageData = emptyUsage();

	/** `details`: what tiny's MCP endpoint recorded for a call (its app's view), taken once. */
	constructor(
		readonly model: string,
		readonly details: (key: string) => McpToolDetails | undefined = () => undefined,
		/** Tool calls whose message was already sent, waiting for their result; some come in a later turn. */
		sent = new Map<string, ToolCallBlock>(),
	) {
		this.#sent = sent;
	}

	/** A tool call waits for its result, and agy for the call. */
	get calling(): boolean {
		return [...this.#open.values(), ...this.#sent.values()].some(
			(call) => !runsOn(call) && call.name !== "ask_question",
		);
	}

	/** The last thing agy did was to write text. */
	get said(): boolean {
		return this.#message?.content.at(-1)?.type === "text";
	}

	/** The user answered an `ask_question` step: agy itself reports no result for it. */
	answered(id: string, text: string): TurnEvent[] {
		return this.#result({
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status: "completed",
			content: [{ type: "content", content: { type: "text", text } }],
		});
	}

	/** A message sent mid-turn goes in now: end the message being written, so the user's comes after it. */
	cut(): TurnEvent[] {
		if (!this.#message || this.#message.content.length === 0) return [];
		return this.#send(this.#open.size > 0 ? "toolUse" : "stop");
	}

	/** A prompt that a later one replaced ended: keep its usage for the turn. */
	absorb(result: AcpPromptResult): void {
		const usage = usageOf(result.usage);
		const sum = this.#earlier;
		sum.input += usage.input;
		sum.output += usage.output;
		sum.cacheRead += usage.cacheRead;
		sum.cacheWrite += usage.cacheWrite;
		sum.totalTokens += usage.totalTokens;
	}

	push(update: AcpUpdate): TurnEvent[] {
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				const text = textOf(update.content);
				if (!text) return [];
				const events = this.#closeIfCalled();
				const message = this.#current();
				const thinking = update.sessionUpdate === "agent_thought_chunk";
				const last = message.content.at(-1);
				if (thinking && last?.type === "thinking") last.thinking += text;
				else if (!thinking && last?.type === "text") last.text += text;
				else
					message.content.push(
						thinking
							? ({ type: "thinking", thinking: text } satisfies ThinkingBlock)
							: ({ type: "text", text } satisfies TextBlock),
					);
				return [...events, { type: "partial", message: copy(message) }];
			}
			case "tool_call": {
				const id = update.toolCallId;
				if (!id || this.#open.has(id) || this.#sent.has(id)) return this.#result(update);
				const call = toolCall(id, update);
				const key = mcpKey(update);
				if (key) this.#mcpCalls.set(id, key);
				this.#current().content.push(call);
				this.#open.set(id, call);
				// Its arguments are complete: the step runs.
				return [
					{ type: "partial", message: { ...copy(this.#current()), stopReason: "toolUse" } },
					...this.#result(update),
				];
			}
			case "tool_call_update":
				return this.#result(update);
			case "usage_update":
				// What fills the context now: a total only, agy gives no breakdown. 0 before the turn's first request.
				return update.used && update.size
					? [{ type: "context", context: { total: update.used, window: update.size, rows: [], at: Date.now() } }]
					: [];
			default:
				// session_info_update, available_commands_update, plan, ...: nothing to record.
				return [];
		}
	}

	/** The turn ended with `result`: send what is left, then `done`. */
	finish(result: AcpPromptResult): TurnEvent[] {
		this.absorb(result);
		const usage = this.#earlier;
		const events: TurnEvent[] = [];
		const message = this.#message;
		if (message && message.content.length > 0) {
			message.stopReason =
				result.stopReason === "cancelled" ? "aborted" : result.stopReason === "max_tokens" ? "length" : "stop";
			events.push({ type: "assistant", message: copy(message) });
		}
		this.#message = undefined;
		for (const [id, call] of this.#open) this.#sent.set(id, call);
		this.#open.clear();
		for (const [id, call] of this.#sent) if (!runsOn(call)) this.#sent.delete(id);
		const error =
			result.stopReason === "refusal"
				? "agy refused to go on"
				: result.stopReason === "max_turn_requests"
					? "agy stopped: too many steps in one turn"
					: undefined;
		events.push({ type: "done", usage, ...(error ? { error } : {}) });
		return events;
	}

	/** A finished tool call: send its message first if it is still open, then the result. */
	#result(update: AcpUpdate): TurnEvent[] {
		const id = update.toolCallId;
		if (!id || (update.status !== "completed" && update.status !== "failed")) return [];
		const events: TurnEvent[] = [];
		let call = this.#sent.get(id);
		if (!call && this.#open.has(id)) {
			events.push(...this.#send("toolUse"));
			call = this.#sent.get(id);
		}
		if (!call) return events;
		this.#sent.delete(id);
		const key = this.#mcpCalls.get(id);
		this.#mcpCalls.delete(id);
		const details = key ? this.details(key) : undefined;
		const result: ToolResultMessageData = {
			role: "toolResult",
			toolCallId: id,
			toolName: call.name,
			content: resultContent(update),
			isError: update.status === "failed",
			timestamp: Date.now(),
			...(details ? { details } : {}),
		};
		events.push({ type: "toolResult", message: result });
		return events;
	}

	/** Text after tool calls starts a new message: send the one with the calls first. */
	#closeIfCalled(): TurnEvent[] {
		return this.#open.size > 0 ? this.#send("toolUse") : [];
	}

	#send(stopReason: AssistantMessageData["stopReason"]): TurnEvent[] {
		const message = this.#message;
		if (!message) return [];
		message.stopReason = stopReason;
		for (const [id, call] of this.#open) this.#sent.set(id, call);
		this.#open.clear();
		this.#message = undefined;
		return [{ type: "assistant", message: copy(message) }];
	}

	#current(): AssistantMessageData {
		this.#message ??= {
			role: "assistant",
			content: [],
			api: "acp",
			provider: "agy",
			model: this.model,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		return this.#message;
	}
}

/** A step that goes on beside agy's turns: a daemon (a dev server), or a schedule. */
export function runsOn(call: ToolCallBlock): boolean {
	return call.name === "schedule" || (call.name === "run_command" && call.arguments.IsDaemon === true);
}

/**
 * A step as a tool call. agy reports calls of MCP tools as its own `call_mcp_tool` step: show the MCP tool itself,
 * named as the other engines name it: `mcp__<server>__<tool>`, and the chat's own tools (the custom UI's) by their
 * name (`ui_addImage`).
 */
export function toolCall(id: string, update: AcpUpdate): ToolCallBlock {
	const args = asObject(update.rawInput ?? update.args);
	if (update.name === "call_mcp_tool" && typeof args.ToolName === "string") {
		const server = typeof args.ServerName === "string" ? args.ServerName : "";
		const name = !server || isChatServer(server) ? args.ToolName : mcpToolName(server, args.ToolName);
		return { type: "toolCall", id, name, arguments: asObject(args.Arguments) };
	}
	return { type: "toolCall", id, name: update.name ?? update.title ?? update.kind ?? "tool", arguments: args };
}

/** The key of a call of one of tiny.yaml's MCP servers (see `mcpCallKey`). */
function mcpKey(update: AcpUpdate): string | undefined {
	const args = asObject(update.rawInput ?? update.args);
	const server = args.ServerName;
	if (update.name !== "call_mcp_tool" || typeof server !== "string" || isChatServer(server)) return undefined;
	return typeof args.ToolName === "string" ? mcpCallKey(server, args.ToolName, asObject(args.Arguments)) : undefined;
}

function textOf(content: unknown): string {
	const block = content as { type?: string; text?: unknown } | undefined;
	return block?.type === "text" && typeof block.text === "string" ? block.text : "";
}

function asObject(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function resultContent(update: AcpUpdate): ToolResultMessageData["content"] {
	const blocks: ToolResultMessageData["content"] = [];
	for (const item of Array.isArray(update.content) ? update.content : []) {
		const { type, content, path } = item as { type?: string; content?: Record<string, unknown>; path?: string };
		if (type === "content" && content?.type === "text" && typeof content.text === "string") {
			blocks.push({ type: "text", text: content.text.slice(0, MAX_RESULT_TEXT) });
		} else if (type === "content" && content?.type === "image" && typeof content.data === "string") {
			blocks.push({ type: "image", data: content.data, mimeType: String(content.mimeType ?? "image/png") });
		} else if (type === "diff" && path) {
			blocks.push({ type: "text", text: `Changed ${path}` });
		}
	}
	if (blocks.length === 0 && update.rawOutput !== undefined) {
		const text = typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput);
		blocks.push({ type: "text", text: text.slice(0, MAX_RESULT_TEXT) });
	}
	return blocks;
}

function usageOf(usage: AcpPromptResult["usage"]): UsageData {
	const result = emptyUsage();
	if (!usage) return result;
	result.input = usage.inputTokens ?? 0;
	result.output = usage.outputTokens ?? 0;
	result.cacheRead = usage.cachedReadTokens ?? 0;
	result.cacheWrite = usage.cachedWriteTokens ?? 0;
	result.totalTokens = usage.totalTokens ?? result.input + result.output + result.cacheRead + result.cacheWrite;
	return result;
}

function copy<T>(value: T): T {
	return structuredClone(value);
}
