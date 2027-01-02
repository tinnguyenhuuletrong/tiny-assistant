/**
 * Runs Claude Code: the plain `claude -p` with JSON lines on stdin and stdout, as the Claude Agent SDK does. Beside the
 * messages there are control requests both ways: tiny's (interrupt, change the model) and Claude Code's (may I use this
 * tool, the Stop hook, a call of an MCP server that lives in tiny).
 */
import { randomUUID } from "node:crypto";
import type { JsonRpcMessage, LocalMcpServer } from "../../mcp/local-server.ts";
import type {
	ClaudeContextUsage,
	ClaudeFlagSettings,
	ClaudeMcpStatus,
	ClaudeMessage,
	ClaudeOptions,
	ClaudeUserMessage,
	StopHookInput,
} from "./wire.ts";

/** A running Claude Code: its messages, and what tiny can ask of it. */
export type ClaudeQuery = AsyncIterable<ClaudeMessage> & {
	interrupt(): Promise<{ still_queued: string[] } | undefined>;
	setModel(model?: string): Promise<void>;
	setMaxThinkingTokens(tokens: number | null): Promise<void>;
	applyFlagSettings(settings: ClaudeFlagSettings): Promise<void>;
	setMcpServers(servers: LocalMcpServer[]): Promise<void>;
	mcpServerStatus(): Promise<ClaudeMcpStatus[]>;
	getContextUsage(options?: { detail?: "summary" | "full" }): Promise<ClaudeContextUsage>;
	stopTask(taskId: string): Promise<void>;
	close(): void;
	/** Settles once the process is gone. */
	exited?: Promise<unknown>;
};

export type RunClaude = (params: {
	prompt: AsyncIterable<ClaudeUserMessage>;
	options: ClaudeOptions;
	/** Told the process id, and when it is gone. */
	started?: ((pid: number, exited: Promise<unknown>) => void) | undefined;
}) => ClaudeQuery;

type Reply = { resolve(value: unknown): void; reject(error: Error): void };
type ControlRequest = { request_id: string; request: Record<string, unknown> & { subtype: string } };
type ControlResponse = { response: { request_id: string; subtype: string; response?: unknown; error?: string } };

/** How long `claude` may take to end itself before it is killed. */
const EXIT_MS = 5000;
const STOP_HOOK = "stop";

export const runCli: RunClaude = ({ prompt, options, started }) => new CliQuery(prompt, options, started);

export function cliFlags(options: ClaudeOptions): string[] {
	return [
		"-p",
		"--input-format=stream-json",
		"--output-format=stream-json",
		"--verbose",
		"--include-partial-messages",
		"--permission-prompt-tool=stdio",
		`--permission-mode=${options.permissionMode}`,
		...(options.permissionMode === "bypassPermissions" ? ["--allow-dangerously-skip-permissions"] : []),
		`--setting-sources=${options.settingSources.join(",")}`,
		...(options.strictMcpConfig ? ["--strict-mcp-config"] : []),
		...(options.chrome === undefined ? [] : [options.chrome ? "--chrome" : "--no-chrome"]),
		...(options.model ? [`--model=${options.model}`] : []),
		...(options.effort ? [`--effort=${options.effort}`] : []),
		...(options.thinkingOff ? ["--thinking=disabled"] : []),
		...(options.resume ? [`--resume=${options.resume}`] : []),
		...(options.additionalDirectories ?? []).map((directory) => `--add-dir=${directory}`),
	];
}

class CliQuery implements ClaudeQuery {
	readonly #options: ClaudeOptions;
	readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly #replies = new Map<string, Reply>();
	readonly #asked = new Map<string, AbortController>();
	#servers: Map<string, LocalMcpServer>;
	#closed = false;

	constructor(
		prompt: AsyncIterable<ClaudeUserMessage>,
		options: ClaudeOptions,
		started?: (pid: number, exited: Promise<unknown>) => void,
	) {
		this.#options = options;
		this.#servers = named(options.mcpServers ?? []);
		this.#child = Bun.spawn([options.command, ...cliFlags(options)], {
			cwd: options.cwd,
			env: options.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			// Ctrl+C in tiny's terminal would reach it too, and count as you stopping its turn. tiny ends it instead.
			detached: true,
		});
		started?.(this.#child.pid, this.#child.exited);
		void this.#readErrors();
		void this.#start(prompt).catch(() => {
			// The process is gone: reading its output says why.
		});
	}

	get exited(): Promise<unknown> {
		return this.#child.exited;
	}

	async #start(prompt: AsyncIterable<ClaudeUserMessage>): Promise<void> {
		const hooks = { Stop: [{ hookCallbackIds: [STOP_HOOK] }] };
		await this.#request("initialize", { hooks, sdkMcpServers: [...this.#servers.keys()] });
		for await (const message of prompt) this.#write(message);
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<ClaudeMessage> {
		try {
			for await (const line of lines(this.#child.stdout)) {
				const message = parse(line);
				if (!message) continue;
				if (message.type === "control_response") this.#settle(message as unknown as ControlResponse);
				else if (message.type === "control_request") void this.#answer(message as unknown as ControlRequest);
				else if (message.type === "control_cancel_request") this.#asked.get(String(message.request_id))?.abort();
				else if (message.type !== "keep_alive") yield message as unknown as ClaudeMessage;
			}
			const code = await this.#child.exited;
			if (code !== 0 && !this.#closed) throw new Error(`Claude Code exited with code ${code}`);
		} finally {
			this.#end();
		}
	}

	// ---- tiny's requests ----

	interrupt(): Promise<{ still_queued: string[] } | undefined> {
		return this.#request("interrupt");
	}

	async setModel(model?: string): Promise<void> {
		await this.#request("set_model", model ? { model } : {});
	}

	async setMaxThinkingTokens(tokens: number | null): Promise<void> {
		await this.#request("set_max_thinking_tokens", { max_thinking_tokens: tokens });
	}

	async applyFlagSettings(settings: ClaudeFlagSettings): Promise<void> {
		await this.#request("apply_flag_settings", { settings });
	}

	async setMcpServers(servers: LocalMcpServer[]): Promise<void> {
		this.#servers = named(servers);
		const byName = Object.fromEntries(servers.map(({ name }) => [name, { type: "sdk", name }]));
		await this.#request("mcp_set_servers", { servers: byName });
	}

	async mcpServerStatus(): Promise<ClaudeMcpStatus[]> {
		return (await this.#request<{ mcpServers: ClaudeMcpStatus[] }>("mcp_status")).mcpServers;
	}

	getContextUsage(options?: { detail?: "summary" | "full" }): Promise<ClaudeContextUsage> {
		return this.#request("get_context_usage", { ...options });
	}

	async stopTask(taskId: string): Promise<void> {
		await this.#request("stop_task", { task_id: taskId });
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#child.kill();
		const timer = setTimeout(() => this.#child.kill("SIGKILL"), EXIT_MS);
		timer.unref?.();
		void this.#child.exited.then(() => clearTimeout(timer));
		this.#end();
	}

	#end(): void {
		for (const reply of this.#replies.values()) reply.reject(new Error("Claude Code ended"));
		this.#replies.clear();
		for (const asked of this.#asked.values()) asked.abort();
		this.#asked.clear();
	}

	#request<T>(subtype: string, request: Record<string, unknown> = {}): Promise<T> {
		if (this.#closed || this.#child.exitCode !== null) return Promise.reject(new Error("Claude Code ended"));
		const id = randomUUID();
		return new Promise<T>((resolve, reject) => {
			this.#replies.set(id, { resolve: resolve as Reply["resolve"], reject });
			this.#write({ type: "control_request", request_id: id, request: { subtype, ...request } });
		});
	}

	#settle({ response }: ControlResponse): void {
		const reply = this.#replies.get(response.request_id);
		this.#replies.delete(response.request_id);
		if (response.subtype === "success") reply?.resolve(response.response);
		else reply?.reject(new Error(response.error ?? "Claude Code refused"));
	}

	// ---- Claude Code's requests ----

	async #answer({ request_id, request }: ControlRequest): Promise<void> {
		const asked = new AbortController();
		this.#asked.set(request_id, asked);
		let response: Record<string, unknown>;
		try {
			response = { subtype: "success", request_id, response: await this.#handle(request, asked.signal) };
		} catch (error) {
			response = { subtype: "error", request_id, error: error instanceof Error ? error.message : String(error) };
		}
		this.#asked.delete(request_id);
		// A withdrawn request wants no answer.
		if (!asked.signal.aborted) this.#write({ type: "control_response", response });
	}

	async #handle(request: ControlRequest["request"], signal: AbortSignal): Promise<unknown> {
		switch (request.subtype) {
			case "can_use_tool": {
				if (!this.#options.canUseTool) throw new Error("Nobody can answer here");
				const toolUseID = String(request.tool_use_id);
				const result = await this.#options.canUseTool(
					String(request.tool_name),
					request.input as Record<string, unknown>,
					{
						signal,
						...(request.title ? { title: String(request.title) } : {}),
						...(request.description ? { description: String(request.description) } : {}),
					},
				);
				return { ...result, toolUseID };
			}
			case "hook_callback":
				if (request.callback_id === STOP_HOOK) this.#options.onStop?.((request.input ?? {}) as StopHookInput);
				return {};
			case "mcp_message": {
				const server = this.#servers.get(String(request.server_name));
				if (!server) throw new Error(`No MCP server "${request.server_name}"`);
				const answer = await server.ask(request.message as JsonRpcMessage);
				// A notification has no answer, but the control request wants one.
				return { mcp_response: answer ?? { jsonrpc: "2.0", result: {}, id: 0 } };
			}
			default:
				throw new Error(`tiny does not answer ${request.subtype}`);
		}
	}

	// ---- the process ----

	#write(message: unknown): void {
		if (this.#closed || this.#child.exitCode !== null) return;
		this.#child.stdin.write(`${JSON.stringify(message)}\n`);
		void this.#child.stdin.flush();
	}

	async #readErrors(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of this.#child.stderr) this.#options.stderr?.(decoder.decode(chunk, { stream: true }));
	}
}

const named = (servers: readonly LocalMcpServer[]) => new Map(servers.map((server) => [server.name, server]));

function parse(line: string): (Record<string, unknown> & { type?: string }) | undefined {
	try {
		const value = JSON.parse(line);
		return typeof value === "object" && value !== null ? value : undefined;
	} catch {
		return undefined;
	}
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let rest = "";
	for await (const chunk of stream) {
		const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
		rest = parts.pop() ?? "";
		yield* parts.filter((part) => part.trim());
	}
	if (rest.trim()) yield rest;
}
