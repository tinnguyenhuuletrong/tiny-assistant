/** Claude Code's stream as tiny's turn events. Recorded streams in `fixtures/` replay through this in tests. */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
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

/** Longest tool result text kept in the transcript; Claude Code already bounds what the model sees. */
const MAX_RESULT_TEXT = 100_000;

type Block = TextBlock | ThinkingBlock | ToolCallBlock;
type RawBlock = { type: string; [key: string]: unknown };

/**
 * Turns Claude Code's stream into turn events. Claude Code sends one `assistant` message per finished content block
 * (blocks of one API response share `message.id`), raw stream events for the block being written, `user` messages with
 * the tool results, and a `result` at the end. Subagent traffic (`parent_tool_use_id` set) is left to `work.ts`: the
 * subagent's report comes back as its tool call's result.
 */
export class ClaudeTranslator {
	#pending: { id: string; message: AssistantMessageData } | null = null;
	#streaming: Block | null = null;
	#json = "";
	readonly #toolNames = new Map<string, string>();
	#model = "claude";

	constructor(readonly firstTurn: boolean) {}

	push(message: SDKMessage): TurnEvent[] {
		const events: TurnEvent[] = [];
		const raw = message as unknown as Record<string, unknown>;
		if (raw.parent_tool_use_id) return events;
		switch (message.type) {
			case "system": {
				if (message.subtype === "init") {
					this.#model = message.model || this.#model;
					events.push({ type: "session", id: message.session_id });
					const notice = initNotice(message, this.firstTurn);
					if (notice) events.push(notice);
				} else if (message.subtype === "api_retry") {
					events.push({ type: "retry", at: Date.now() + message.retry_delay_ms, error: String(message.error) });
				} else if (message.subtype === "compact_boundary") {
					const meta = message.compact_metadata;
					events.push({
						type: "notice",
						level: "info",
						text: `Claude Code compacted its context (${meta.pre_tokens}${meta.post_tokens ? ` → ${meta.post_tokens}` : ""} tokens)`,
					});
				}
				return events;
			}
			case "stream_event": {
				const event = message.event as unknown as Record<string, unknown>;
				if (event.type === "message_start") {
					const started = event.message as { id: string; model?: string };
					if (this.#pending && this.#pending.id !== started.id) events.push(...this.flush());
					this.#ensure(started.id, started.model);
				} else if (event.type === "content_block_start") {
					this.#streaming = convertBlock(event.content_block as RawBlock);
					this.#json = "";
				} else if (event.type === "content_block_delta" && this.#streaming) {
					const delta = event.delta as Record<string, unknown>;
					const block = this.#streaming;
					if (delta.type === "text_delta" && block.type === "text") block.text += String(delta.text ?? "");
					else if (delta.type === "thinking_delta" && block.type === "thinking")
						block.thinking += String(delta.thinking ?? "");
					else if (delta.type === "input_json_delta" && block.type === "toolCall") {
						this.#json += String(delta.partial_json ?? "");
						const parsed = parsePartialJson(this.#json);
						if (parsed) block.arguments = parsed;
					} else return events;
				} else return events;
				const partial = this.#snapshot();
				if (partial) events.push({ type: "partial", message: partial });
				return events;
			}
			case "assistant": {
				const id = message.message.id;
				if (this.#pending && this.#pending.id !== id) events.push(...this.flush());
				const pending = this.#ensure(id, message.message.model);
				for (const raw of message.message.content as unknown as RawBlock[]) {
					const block = convertBlock(raw);
					if (!block) continue;
					if (block.type === "toolCall") this.#toolNames.set(block.id, block.name);
					pending.message.content.push(block);
				}
				if (message.error) pending.message.errorMessage = String(message.error);
				this.#streaming = null;
				const partial = this.#snapshot();
				if (partial) events.push({ type: "partial", message: partial });
				return events;
			}
			case "user": {
				const content = message.message.content;
				if (!Array.isArray(content)) return events;
				const results = (content as unknown as RawBlock[]).filter((block) => block.type === "tool_result");
				if (results.length === 0) return events;
				events.push(...this.flush());
				for (const block of results) {
					const toolCallId = String(block.tool_use_id);
					events.push({
						type: "toolResult",
						message: {
							role: "toolResult",
							toolCallId,
							toolName: this.#toolNames.get(toolCallId) ?? "tool",
							content: convertResultContent(block.content),
							isError: Boolean(block.is_error),
							timestamp: Date.now(),
						},
					});
				}
				return events;
			}
			case "result": {
				const usage = convertUsage(message.usage as unknown as Record<string, number | undefined>);
				const error = message.is_error
					? ("errors" in message && message.errors.length > 0
							? message.errors.join("; ")
							: "result" in message
								? message.result
								: message.subtype) || "Claude Code reported an error"
					: undefined;
				if (this.#pending && error) this.#pending.message.errorMessage ??= error;
				events.push(...this.flush());
				events.push({
					type: "done",
					usage,
					cumulativeCost: message.total_cost_usd,
					...(error ? { error } : {}),
				});
				return events;
			}
			default:
				return events;
		}
	}

	/** Emit the assistant message in progress as finished. */
	flush(): TurnEvent[] {
		const pending = this.#pending;
		this.#pending = null;
		this.#streaming = null;
		if (!pending || pending.message.content.length === 0) return [];
		const message = pending.message;
		message.stopReason = message.errorMessage
			? "error"
			: message.content.some((block) => block.type === "toolCall")
				? "toolUse"
				: "stop";
		return [{ type: "assistant", message }];
	}

	#ensure(id: string, model: string | undefined): { id: string; message: AssistantMessageData } {
		if (model) this.#model = model;
		if (!this.#pending) {
			this.#pending = {
				id,
				message: {
					role: "assistant",
					content: [],
					api: "claude-code-native",
					provider: "claude-code",
					model: this.#model,
					usage: emptyUsage(),
					stopReason: "stop",
					timestamp: Date.now(),
				},
			};
		}
		return this.#pending;
	}

	#snapshot(): AssistantMessageData | null {
		if (!this.#pending) return null;
		const content = this.#streaming
			? [...this.#pending.message.content, { ...this.#streaming }]
			: [...this.#pending.message.content];
		if (content.length === 0) return null;
		return { ...this.#pending.message, content };
	}
}

function convertBlock(block: RawBlock | undefined): Block | null {
	if (!block) return null;
	switch (block.type) {
		case "text":
			return { type: "text", text: String(block.text ?? "") };
		case "thinking":
			return {
				type: "thinking",
				thinking: String(block.thinking ?? ""),
				...(block.signature ? { thinkingSignature: String(block.signature) } : {}),
			};
		case "redacted_thinking":
			return { type: "thinking", thinking: "", redacted: true };
		case "tool_use":
		case "server_tool_use":
		case "mcp_tool_use":
			return {
				type: "toolCall",
				id: String(block.id),
				name: String(block.name),
				arguments: (block.input as Record<string, unknown>) ?? {},
			};
		default:
			return null;
	}
}

function convertResultContent(content: unknown): ToolResultMessageData["content"] {
	if (typeof content === "string") return [{ type: "text", text: clip(content) }];
	if (!Array.isArray(content)) return [];
	const out: ToolResultMessageData["content"] = [];
	for (const block of content as RawBlock[]) {
		if (block.type === "text") out.push({ type: "text", text: clip(String(block.text ?? "")) });
		else if (block.type === "image") {
			const source = block.source as { type?: string; media_type?: string; data?: string } | undefined;
			if (source?.type === "base64" && source.data)
				out.push({ type: "image", data: source.data, mimeType: source.media_type ?? "image/png" });
		}
	}
	return out;
}

function clip(text: string): string {
	return text.length > MAX_RESULT_TEXT ? `${text.slice(0, MAX_RESULT_TEXT)}\n…(truncated)` : text;
}

function convertUsage(usage: Record<string, number | undefined> | undefined): UsageData {
	const result = emptyUsage();
	if (!usage) return result;
	result.input = usage.input_tokens ?? 0;
	result.output = usage.output_tokens ?? 0;
	result.cacheRead = usage.cache_read_input_tokens ?? 0;
	result.cacheWrite = usage.cache_creation_input_tokens ?? 0;
	result.totalTokens = result.input + result.output + result.cacheRead + result.cacheWrite;
	return result;
}

/** Arguments of a tool call still streaming in: the JSON so far, closed, if that parses. */
function parsePartialJson(text: string): Record<string, unknown> | undefined {
	for (const suffix of ["", '"}', "}", '"]}', "]}"]) {
		try {
			const value = JSON.parse(text + suffix);
			if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
		} catch {}
	}
	return undefined;
}

/**
 * What Claude Code loaded, shown on a session's first turn, and on later turns only when an MCP server failed.
 * Connected servers are named; the rest are counted by status (connectors still connecting or needing a login are
 * normal and not a warning).
 */
function initNotice(message: Extract<SDKMessage, { type: "system"; subtype: "init" }>, firstTurn: boolean) {
	const failed = (message.mcp_servers ?? []).filter((server) => server.status === "failed");
	if (!firstTurn && failed.length === 0) return undefined;
	const connected = (message.mcp_servers ?? [])
		.filter((server) => server.status === "connected")
		.map((server) => server.name);
	const others = new Map<string, number>();
	for (const server of message.mcp_servers ?? []) {
		if (server.status === "connected" || server.status === "failed") continue;
		others.set(server.status, (others.get(server.status) ?? 0) + 1);
	}
	const shown = connected.slice(0, 6);
	const mcp = [
		...(shown.length > 0
			? [`${shown.join(", ")}${connected.length > shown.length ? ` +${connected.length - shown.length}` : ""}`]
			: []),
		...(failed.length > 0 ? [`failed: ${failed.map((server) => server.name).join(", ")}`] : []),
		...[...others].map(([status, count]) => `${count} ${status}`),
	];
	const parts = [
		`Claude Code ${message.claude_code_version}`,
		message.model,
		message.permissionMode,
		`${(message.tools ?? []).length} tools`,
		mcp.length > 0 ? `MCP: ${mcp.join("; ")}` : "no MCP servers",
		`${(message.skills ?? []).length} skills`,
		...((message.plugins ?? []).length > 0 ? [`${(message.plugins ?? []).length} plugins`] : []),
	];
	return {
		type: "notice" as const,
		level: failed.length > 0 ? ("warn" as const) : ("info" as const),
		text: parts.join(" · "),
	};
}
