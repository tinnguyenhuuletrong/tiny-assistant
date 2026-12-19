/**
 * Claude Code as an engine, through the Claude Agent SDK. Each turn runs the `claude` CLI on the PATH, in the session's
 * project folder. `setup: minimal` (the default) gives it its own prompt and tools, the project's CLAUDE.md and
 * settings, and only tiny's MCP servers; `full` adds your user settings (skills, plugins, hooks, MCP servers), as
 * `claude` starts there. Permissions are bypassed by default. Claude Code keeps its own session (resumed by id on every
 * turn); tiny records the turn into the pi-durable session.
 *
 * Input is streamed: the message, then any sent mid-turn (steering), each with a uuid. A result lists the uuids it
 * answered, so the turn goes on until every message sent is answered. Recorded sessions in `fixtures/` (made by
 * `record.ts`) replay in the tests. Notes: `NOTES.md`.
 *
 * Unlike the `claude-code` model provider (pi-claude-code), which uses Claude Code only to reach the model, here Claude
 * Code runs the whole turn: its own tools, its own context management.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import {
	type EffortLevel,
	type Options,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { isImage } from "@tiny/core/media";
import type { AccountInfo, EngineContext, McpToolDetails, ThinkingLevel } from "@tiny/core/protocol";
import { INLINE_IMAGE_TYPES, promptWithAttachments } from "../../attachments.ts";
import type { ClaudeTelemetry } from "../../config.ts";
import {
	CHAT_TOOLS_SERVER,
	createChatToolsBridge,
	createMcpBridge,
	type DuplicateServer,
	duplicateServers,
	duplicateWarning,
} from "../../mcp/bridge.ts";
import { claudeCodeEnv } from "../../mcp/env.ts";
import { telemetryEnv } from "../../telemetry.ts";
import {
	type AssistantMessageData,
	type Engine,
	emptyUsage,
	runStatus,
	type TextBlock,
	type ThinkingBlock,
	type ToolCallBlock,
	type ToolResultMessageData,
	type TurnEvent,
	type TurnInput,
	type UsageData,
} from "../types.ts";

export type ClaudeCodeEngineOptions = {
	/** The `claude` executable: a name on the PATH or a path. */
	command: string;
	/** Claude Code's permission mode; `bypassPermissions` is what `claude --dangerously-skip-permissions` does. */
	permissionMode: NonNullable<Options["permissionMode"]>;
	/** `minimal`: the project's settings only. `full`: your user settings too (skills, plugins, hooks, MCP servers). */
	setup: "minimal" | "full";
	/** Runs Claude Code; tests pass one that replays a recorded session (`fixtures/`). */
	query?: typeof query;
	/** Claude in Chrome: true `--chrome`, false `--no-chrome`, undefined whatever your settings say. */
	chrome: boolean | undefined;
	/** Keep `ANTHROPIC_API_KEY` for the CLI (API billing). Off: it uses your Claude login, like pi-claude-code. */
	useApiKey: boolean;
	/** Where Claude Code sends its OpenTelemetry metrics, events, and traces; undefined: nowhere. */
	otel?: ClaudeTelemetry | undefined;
	/** Variables of the daemon that Claude Code gets only if it reads them itself (its login, say). */
	secretNames: readonly string[];
};

/** Longest tool result text kept in the transcript; Claude Code already bounds what the model sees. */
const MAX_RESULT_TEXT = 100_000;

const EFFORT: Record<Exclude<ThinkingLevel, "off">, EffortLevel> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
};

function resolveCommand(command: string): string | undefined {
	if (command.includes("/")) return existsSync(command) ? command : undefined;
	return Bun.which(command) ?? undefined;
}

export function createClaudeCodeEngine(options: ClaudeCodeEngineOptions): Engine {
	const permissions =
		options.permissionMode === "bypassPermissions" ? "full permissions" : `permission mode ${options.permissionMode}`;
	/** Duplicate servers already reported, by session, so a chat says it once per daemon run. */
	const warned = new Set<string>();
	return {
		id: "claude-code",
		name: "Claude Code",
		note: `Runs Claude Code itself in the project: ${options.setup === "full" ? "set up like `claude` there, with your skills, plugins, hooks, MCP servers, and CLAUDE.md" : "its own prompt and tools, the project's CLAUDE.md and settings"}, tiny's MCP servers${options.chrome === true ? ", Claude in Chrome" : ""}, with ${permissions}. Its turns are recorded in this session${options.otel ? `, and its OpenTelemetry metrics, events, and traces go to ${options.otel.endpoint}` : ""}.`,
		modelProviders: ["claude-code"],
		steer: true,
		chrome: options.chrome === true,
		// Claude takes images and PDFs as content; anything else reaches it as a path its Read and Bash tools can open.
		media: { inline: [...INLINE_IMAGE_TYPES, "application/pdf"] },
		availability() {
			if (resolveCommand(options.command)) return { available: true };
			return {
				available: false,
				reason: `\`${options.command}\` is not on the PATH. Install Claude Code and run \`claude auth login\`.`,
			};
		},
		account: () => account(options),
		run: (input) => runTurn(options, input, warned),
	};
}

async function* runTurn(
	options: ClaudeCodeEngineOptions,
	input: TurnInput,
	warned: Set<string>,
): AsyncGenerator<TurnEvent> {
	const executable = resolveCommand(options.command);
	if (!executable) throw new Error(`\`${options.command}\` is not on the PATH`);
	const abortController = new AbortController();
	const stop = () => abortController.abort();
	if (input.signal.aborted) stop();
	input.signal.addEventListener("abort", stop, { once: true });

	const env: Record<string, string | undefined> = {
		...claudeCodeEnv(options.secretNames),
		CLAUDE_AGENT_SDK_CLIENT_APP: "tiny-assistant",
	};
	if (!options.useApiKey) delete env.ANTHROPIC_API_KEY;
	if (options.otel) {
		// Each turn is its own `claude` process whose counters start at zero and are often exported once, at exit: a
		// fresh `service.instance.id` makes every turn its own series, so its last value is exactly that turn's usage.
		const tags = {
			"service.instance.id": randomUUID(),
			"tiny.engine": "claude-code",
			"tiny.session.id": String(input.sessionId),
			"tiny.project": input.cwd,
		};
		Object.assign(env, telemetryEnv(options.otel, env, tags));
	}
	const extraArgs: Record<string, string | null> = {};
	const chrome = input.chrome ?? options.chrome;
	if (chrome === true) extraArgs.chrome = null;
	if (chrome === false) extraArgs["no-chrome"] = null;
	const stderr: string[] = [];
	const details = new Map<string, McpToolDetails>();
	const onResult = (toolCallId: string, value: McpToolDetails) => void details.set(toolCallId, value);

	// Streaming input: the message, then any sent mid-turn, each tagged so the results say which ones they answered.
	const sent: string[] = [];
	const consumed = new Set<string>();
	const announced = new Set<string>();
	let tagged = false;
	let steeringEnded!: () => void;
	const steeringDone = new Promise<void>((resolve) => {
		steeringEnded = resolve;
	});
	async function* messages(): AsyncGenerator<SDKUserMessage> {
		try {
			yield userMessage(input.prompt, input.attachments, randomUUID());
			for (;;) {
				const message = await input.steering.next();
				if (!message) return;
				sent.push(message.id);
				yield userMessage(message.prompt, message.attachments, message.id);
			}
		} finally {
			steeringEnded();
		}
	}
	/** Mid-turn messages that a frame says the turn has taken in, in the order sent. */
	const steered = (frame: Record<string, unknown>): TurnEvent[] => {
		const uuids = frame.user_message_uuids;
		if (!Array.isArray(uuids)) return [];
		tagged = true;
		for (const uuid of uuids) consumed.add(String(uuid));
		return announce(sent.filter((id) => consumed.has(id)));
	};
	const announce = (ids: string[]): TurnEvent[] =>
		ids
			.filter((id) => !announced.has(id))
			.map((id) => {
				announced.add(id);
				return { type: "steered", id } as const;
			});

	/** Usage of results that did not end the turn: a message sent mid-turn came too late for them. */
	let earlier = emptyUsage();

	const turn = (options.query ?? query)({
		prompt: messages(),
		options: {
			abortController,
			cwd: input.cwd ?? homedir(),
			// Attached files live in tiny's data folder: let Claude Code's tools reach them in any permission mode.
			...(input.attachments.length > 0
				? { additionalDirectories: [...new Set(input.attachments.map((attachment) => dirname(attachment.path)))] }
				: {}),
			pathToClaudeCodeExecutable: executable,
			env,
			extraArgs,
			// Minimal: the project's settings, and only tiny's MCP servers (none of the account's or the plugins').
			// The project's files (CLAUDE.md, .claude/) come with "project" and "local"; a chat can switch them off.
			settingSources: [
				...(options.setup === "full" ? (["user"] as const) : []),
				...(input.projectFiles === false ? [] : (["project", "local"] as const)),
			],
			...(options.setup === "minimal" ? { strictMcpConfig: true } : {}),
			...(input.mcp.length > 0 || input.tools.length > 0
				? {
						mcpServers: {
							...Object.fromEntries(input.mcp.map((server) => [server.name, createMcpBridge(server, onResult)])),
							...(input.tools.length > 0 ? { [CHAT_TOOLS_SERVER]: createChatToolsBridge(input.tools) } : {}),
						},
					}
				: {}),
			systemPrompt: { type: "preset", preset: "claude_code" },
			tools: { type: "preset", preset: "claude_code" },
			permissionMode: options.permissionMode,
			allowDangerouslySkipPermissions: options.permissionMode === "bypassPermissions",
			includePartialMessages: true,
			...(input.resume ? { resume: input.resume } : {}),
			...(input.model && input.model !== "default" ? { model: input.model } : {}),
			...(input.thinking === "off"
				? { thinking: { type: "disabled" } as const }
				: input.thinking
					? { effort: EFFORT[input.thinking] }
					: {}),
			stderr: (data) => {
				stderr.push(data);
				if (stderr.length > 50) stderr.shift();
			},
		},
	});

	const translator = new ClaudeTranslator(input.resume === null);
	let finished = false;
	let duplicates: DuplicateServer[] = [];
	try {
		for await (const message of turn) {
			if (message.type === "system" && message.subtype === "init" && input.mcp.length > 0) {
				// Asked without waiting for the answer, which comes within the turn and only adds a warning.
				turn.mcpServerStatus().then(
					(loaded) => {
						duplicates = duplicateServers(
							input.mcp.map(({ name, server, catalog }) => ({
								name,
								server,
								tools: catalog.tools.map((tool) => tool.name),
							})),
							loaded,
						);
					},
					() => {},
				);
			}
			for (const duplicate of duplicates.splice(0)) {
				const key = `${input.sessionId}:${duplicate.source}:${duplicate.theirs}`;
				if (warned.has(key)) continue;
				warned.add(key);
				yield { type: "notice", level: "warn", text: duplicateWarning(duplicate) };
			}
			yield* steered(message as unknown as Record<string, unknown>);
			for (const event of translator.push(message)) {
				if (event.type === "done") {
					// What fills its context now, while it still listens.
					const report = await contextOf(turn);
					if (report) yield { type: "context", context: report };
					// No more mid-turn messages; any that the CLI has but did not answer yet make it go on.
					input.steering.close();
					await Promise.race([steeringDone, Bun.sleep(2000)]);
					if (tagged && sent.some((id) => !consumed.has(id))) {
						earlier = sumUsage(earlier, event.usage ?? emptyUsage());
						continue;
					}
					yield* announce(sent);
					finished = true;
					yield { ...event, usage: sumUsage(earlier, event.usage ?? emptyUsage()) };
					continue;
				}
				if (event.type === "toolResult") {
					const known = details.get(event.message.toolCallId);
					if (known) event.message.details = known;
				}
				yield event;
			}
			if (finished) break;
		}
	} catch (error) {
		if (input.signal.aborted) throw error;
		const tail = stderr.join("").trim().split("\n").slice(-5).join("\n");
		throw new Error(`${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail}` : ""}`);
	} finally {
		input.signal.removeEventListener("abort", stop);
		input.steering.close();
		// Streaming input keeps the CLI waiting for more: end it.
		turn.close();
	}
	if (!finished) {
		for (const event of translator.flush()) yield event;
		const tail = stderr.join("").trim().split("\n").slice(-5).join("\n");
		yield { type: "done", error: `Claude Code ended without a result${tail ? `: ${tail}` : ""}` };
	}
}

function sumUsage(a: UsageData, b: UsageData): UsageData {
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

type Block = TextBlock | ThinkingBlock | ToolCallBlock;
type RawBlock = { type: string; [key: string]: unknown };

/**
 * Turns Claude Code's stream into turn events. Claude Code sends one `assistant` message per finished content block
 * (blocks of one API response share `message.id`), raw stream events for the block being written, `user` messages with
 * the tool results, and a `result` at the end. Subagent traffic (`parent_tool_use_id` set) is left out: the subagent's
 * report comes back as its tool call's result.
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

/** What `claude auth status` says: the login Claude Code chats run on. */
async function account(options: ClaudeCodeEngineOptions): Promise<AccountInfo> {
	const signIn = "claude auth login";
	const executable = resolveCommand(options.command);
	if (!executable) return { signedIn: false, details: [], signIn, error: `\`${options.command}\` is not on the PATH` };
	const env = { ...claudeCodeEnv(options.secretNames), ...(options.useApiKey ? {} : { ANTHROPIC_API_KEY: undefined }) };
	const { out, err } = await runStatus(executable, ["auth", "status", "--json"], env);
	let status: Record<string, unknown>;
	try {
		status = JSON.parse(out);
	} catch {
		return { signedIn: false, details: [], signIn, error: err || "`claude auth status` said nothing tiny can read" };
	}
	const text = (key: string) => (typeof status[key] === "string" && status[key] ? String(status[key]) : undefined);
	const details: AccountInfo["details"] = [];
	const method = text("authMethod");
	if (method) details.push({ label: "Signed in with", value: method === "claude.ai" ? "Claude account" : method });
	const org = text("orgName");
	if (org) details.push({ label: "Organization", value: org });
	const expires = text("loginExpiresAt");
	if (expires) details.push({ label: "Login until", value: expires.slice(0, 10) });
	const who = text("email");
	const plan = text("subscriptionType");
	return {
		signedIn: status.loggedIn === true,
		...(who ? { who } : {}),
		...(plan ? { plan } : {}),
		details,
		signIn,
	};
}

/** Claude Code's own `/context` rows, in short: what uses the window. Nothing when it cannot say in time. */
async function contextOf(turn: { getContextUsage?: Query["getContextUsage"] }): Promise<EngineContext | undefined> {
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
