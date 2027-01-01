/**
 * Claude Code without the Agent SDK: the plain `claude -p` with JSON lines on stdin and stdout (`claude.driver: cli`).
 * It speaks the same messages as the SDK, which starts the same command, so `ClaudeSession` runs on either. Beside the
 * messages there are control requests both ways: tiny's (interrupt, change the model) and Claude Code's (may I use this
 * tool, a hook, a call of an MCP server that lives in tiny).
 */
import { randomUUID } from "node:crypto";
import type {
	McpSdkServerConfigWithInstance,
	Options,
	Query,
	SDKMessage,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** What tiny uses of the SDK's `Query`. */
export type ClaudeQuery = AsyncIterable<SDKMessage> &
	Pick<
		Query,
		| "interrupt"
		| "setModel"
		| "setMaxThinkingTokens"
		| "applyFlagSettings"
		| "setMcpServers"
		| "mcpServerStatus"
		| "getContextUsage"
		| "stopTask"
		| "close"
	> & {
		/** Settles once the process is gone. */
		exited?: Promise<unknown>;
	};

export type RunClaude = (params: {
	prompt: AsyncIterable<SDKUserMessage>;
	options: Options;
	/** Told the process id, and when it is gone. */
	started?: ((pid: number, exited: Promise<unknown>) => void) | undefined;
}) => ClaudeQuery;

type Reply = { resolve(value: unknown): void; reject(error: Error): void };
type ControlRequest = { request_id: string; request: Record<string, unknown> & { subtype: string } };
type ControlResponse = { response: { request_id: string; subtype: string; response?: unknown; error?: string } };

/** How long `claude` may take to end itself before it is killed. */
export const EXIT_MS = 5000;

export const runCli: RunClaude = ({ prompt, options, started }) => new CliQuery(prompt, options, started);

/** The flags for tiny's options; those not listed here are not used by tiny. */
export function cliFlags(options: Options): string[] {
	const thinkingOff = options.thinking?.type === "disabled";
	return [
		"-p",
		"--input-format=stream-json",
		"--output-format=stream-json",
		"--verbose",
		"--include-partial-messages",
		"--permission-prompt-tool=stdio",
		`--permission-mode=${options.permissionMode ?? "default"}`,
		...(options.allowDangerouslySkipPermissions ? ["--allow-dangerously-skip-permissions"] : []),
		...(options.settingSources ? [`--setting-sources=${options.settingSources.join(",")}`] : []),
		...(options.strictMcpConfig ? ["--strict-mcp-config"] : []),
		...(options.model ? [`--model=${options.model}`] : []),
		...(options.effort ? [`--effort=${options.effort}`] : []),
		...(thinkingOff ? ["--thinking=disabled"] : []),
		...(options.resume ? [`--resume=${options.resume}`] : []),
		...(options.additionalDirectories ?? []).map((directory) => `--add-dir=${directory}`),
		...Object.entries(options.extraArgs ?? {}).map(([name, value]) => `--${name}${value === null ? "" : `=${value}`}`),
	];
}

class CliQuery implements ClaudeQuery {
	readonly #options: Options;
	readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly #replies = new Map<string, Reply>();
	readonly #asked = new Map<string, AbortController>();
	readonly #hooks = new Map<string, (input: unknown) => Promise<unknown>>();
	#servers = new Map<string, InProcessServer>();
	#closed = false;

	constructor(
		prompt: AsyncIterable<SDKUserMessage>,
		options: Options,
		started?: (pid: number, exited: Promise<unknown>) => void,
	) {
		this.#options = options;
		this.#child = Bun.spawn([options.pathToClaudeCodeExecutable ?? "claude", ...cliFlags(options)], {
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

	async #start(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
		const servers = this.#options.mcpServers as Record<string, McpSdkServerConfigWithInstance> | undefined;
		await this.#connect(servers ?? {});
		const hooks: Record<string, { hookCallbackIds: string[] }[]> = {};
		for (const [event, matchers] of Object.entries(this.#options.hooks ?? {})) {
			hooks[event] = matchers.map((matcher) => ({
				hookCallbackIds: matcher.hooks.map((hook) => {
					const id = `hook_${this.#hooks.size}`;
					this.#hooks.set(id, (input) => hook(input as never, undefined, { signal: new AbortController().signal }));
					return id;
				}),
			}));
		}
		await this.#request("initialize", { hooks, sdkMcpServers: [...this.#servers.keys()] });
		for await (const message of prompt) this.#write(message);
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
		try {
			for await (const line of lines(this.#child.stdout)) {
				const message = parse(line);
				if (!message) continue;
				if (message.type === "control_response") this.#settle(message as unknown as ControlResponse);
				else if (message.type === "control_request") void this.#answer(message as unknown as ControlRequest);
				else if (message.type === "control_cancel_request") this.#asked.get(String(message.request_id))?.abort();
				else if (message.type !== "keep_alive") yield message as unknown as SDKMessage;
			}
			const code = await this.#child.exited;
			if (code !== 0 && !this.#closed) throw new Error(`Claude Code exited with code ${code}`);
		} finally {
			this.#end();
		}
	}

	// ---- tiny's requests ----

	interrupt(): ReturnType<Query["interrupt"]> {
		return this.#request("interrupt");
	}

	async setModel(model?: string): Promise<void> {
		await this.#request("set_model", model ? { model } : {});
	}

	async setMaxThinkingTokens(tokens: number | null): Promise<void> {
		await this.#request("set_max_thinking_tokens", { max_thinking_tokens: tokens });
	}

	async applyFlagSettings(settings: Parameters<Query["applyFlagSettings"]>[0]): Promise<void> {
		await this.#request("apply_flag_settings", { settings });
	}

	async setMcpServers(servers: Parameters<Query["setMcpServers"]>[0]): ReturnType<Query["setMcpServers"]> {
		await this.#connect(servers as Record<string, McpSdkServerConfigWithInstance>);
		const named = Object.fromEntries([...this.#servers.keys()].map((name) => [name, { type: "sdk", name }]));
		return this.#request("mcp_set_servers", { servers: named });
	}

	async mcpServerStatus(): ReturnType<Query["mcpServerStatus"]> {
		const answer = await this.#request<{ mcpServers: Awaited<ReturnType<Query["mcpServerStatus"]>> }>("mcp_status");
		return answer.mcpServers;
	}

	getContextUsage(options?: { detail?: "summary" | "full" }): ReturnType<Query["getContextUsage"]> {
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
					request.input as never,
					{
						signal,
						toolUseID,
						...(request.title ? { title: String(request.title) } : {}),
						...(request.description ? { description: String(request.description) } : {}),
					} as never,
				);
				return { ...result, toolUseID };
			}
			case "hook_callback":
				return (await this.#hooks.get(String(request.callback_id))?.(request.input)) ?? {};
			case "mcp_message": {
				const server = this.#servers.get(String(request.server_name));
				if (!server) throw new Error(`No MCP server "${request.server_name}"`);
				return { mcp_response: await server.ask(request.message as JSONRPCMessage) };
			}
			default:
				throw new Error(`tiny does not answer ${request.subtype}`);
		}
	}

	async #connect(servers: Record<string, McpSdkServerConfigWithInstance>): Promise<void> {
		const next = new Map<string, InProcessServer>();
		for (const [name, { instance }] of Object.entries(servers)) {
			const server = new InProcessServer();
			await (instance as unknown as Server).connect(server);
			next.set(name, server);
		}
		this.#servers = next;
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

/** The connection of an MCP server that lives in tiny: a message of Claude Code goes in, its answer comes out. */
class InProcessServer implements Transport {
	onmessage?: (message: JSONRPCMessage) => void;
	onclose?: () => void;
	readonly #waiting = new Map<string | number, (answer: JSONRPCMessage) => void>();

	async start(): Promise<void> {}

	async close(): Promise<void> {
		this.onclose?.();
	}

	/** What the server says: the answer to a request. tiny's servers say nothing of their own accord. */
	async send(message: JSONRPCMessage): Promise<void> {
		if (!("id" in message) || message.id === undefined) return;
		this.#waiting.get(message.id)?.(message);
		this.#waiting.delete(message.id);
	}

	ask(message: JSONRPCMessage): Promise<JSONRPCMessage> {
		const wantsAnswer = "method" in message && "id" in message;
		if (!wantsAnswer) {
			this.onmessage?.(message);
			return Promise.resolve({ jsonrpc: "2.0", result: {}, id: 0 });
		}
		return new Promise((resolve) => {
			this.#waiting.set(message.id, resolve);
			this.onmessage?.(message);
		});
	}
}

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
