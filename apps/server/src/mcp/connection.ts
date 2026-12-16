/**
 * One configured MCP server: its connection, its state, and its tools. pi-mcp speaks the protocol on one connection;
 * this keeps the server connected (retries, health checks) and knows its tools while it is not.
 */
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
	type CallToolResult,
	McpAbortError,
	McpAuthRequiredError,
	McpClient,
	McpError,
	type McpRequestOptions,
	McpSessionExpiredError,
	McpTimeoutError,
	type McpTransport,
	STATELESS_PROTOCOL_VERSION,
	StdioTransport,
	StreamableHttpTransport,
	type Tool,
} from "@earendil-works/pi-mcp";
import type { McpServerInfo, McpServerState, McpToolDetails } from "@tiny/core/protocol";
import type { McpServer } from "../config.ts";
import { mcpServerEnv } from "./env.ts";
import { isModelTool } from "./tools.ts";
import { MAX_VIEW_BYTES, type StoredView, UI_CAPABILITY, type ViewPage, viewPage, viewUri } from "./views.ts";

/** What is remembered of a server between starts, so its tools exist before it is connected. */
export type McpCatalog = { tools: Tool[]; instructions: string | undefined };

export type McpTiming = {
	/** First wait before trying a lost server again; doubles up to `retryMaxMs`. */
	retryMs: number;
	retryMaxMs: number;
	/** How often a connected HTTP server is asked whether it is still there. Local programs report their own end. */
	healthMs: number;
	/** How long opening a connection may take, and how long a call waits for it. */
	connectMs: number;
};

export const MCP_TIMING: McpTiming = { retryMs: 1000, retryMaxMs: 60_000, healthMs: 30_000, connectMs: 20_000 };

export type McpConnectionOptions = {
	version: string;
	timing: McpTiming;
	remembered: McpCatalog | undefined;
	saveView: (view: StoredView) => Promise<void>;
	/** The state or the catalog changed. */
	onChange: (change: "state" | "catalog") => void;
};

/** Identifies what a server entry points at, without keeping it: arguments and URLs may hold secrets. */
export function serverFingerprint(server: McpServer): string {
	const target = server.kind === "http" ? [server.url] : [server.command, server.args ?? [], server.cwd ?? ""];
	return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

/** Where a server is, for people: without arguments, queries, or logins in the URL. */
function addressOf(server: McpServer): string {
	if (server.kind === "stdio") return basename(server.command);
	const url = new URL(server.url);
	return `${url.origin}${url.pathname}`;
}

export class McpConnection {
	readonly #options: McpConnectionOptions;
	#catalog: McpCatalog;
	readonly #pages = new Map<string, ViewPage>();
	#client: McpClient | undefined;
	#state: McpServerState = "connecting";
	#reason: string | undefined;
	#attempt: Promise<void> | undefined;
	#failures = 0;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#healthTimer: ReturnType<typeof setInterval> | undefined;
	#closed = false;

	constructor(
		readonly name: string,
		readonly server: McpServer,
		options: McpConnectionOptions,
	) {
		this.#options = options;
		this.#catalog = options.remembered ?? { tools: [], instructions: undefined };
	}

	get catalog(): McpCatalog {
		return this.#catalog;
	}

	/** The tools the model may call. */
	modelTools(): Tool[] {
		return this.#catalog.tools.filter(isModelTool);
	}

	info(): McpServerInfo {
		return {
			name: this.name,
			kind: this.server.kind,
			address: addressOf(this.server),
			state: this.#state,
			tools: this.modelTools().length,
			...(this.server.description ? { description: this.server.description } : {}),
			...(this.#reason ? { reason: this.#reason } : {}),
		};
	}

	/** Connect now: at start, or when the user asks for it. */
	connect(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (!this.#attempt) {
			const previous = this.#client;
			this.#drop();
			void previous?.close().catch(() => {});
			this.#failures = 0;
			this.#setState("connecting");
		}
		return this.#try();
	}

	async close(): Promise<void> {
		this.#closed = true;
		const client = this.#client;
		this.#drop();
		await client?.close().catch(() => {});
	}

	/**
	 * Call a tool, waiting for the connection first. Only a call the server never took is sent again: one whose session
	 * it no longer knows (it restarted). Any other failure may have happened after the tool ran.
	 */
	async callTool(
		tool: string,
		args: Record<string, unknown>,
		options: McpRequestOptions = {},
	): Promise<CallToolResult> {
		return this.#request((client) => client.callTool(tool, args, options), options.signal);
	}

	/** What the chat's entry says about a result. One that has a view is kept whole, for the view to draw. */
	async describeResult(tool: Tool, result: CallToolResult): Promise<McpToolDetails> {
		const mcp = { server: this.name, tool: tool.name };
		const uri = viewUri(tool);
		if (!uri || result.isError || JSON.stringify(result).length > MAX_VIEW_BYTES) return { mcp };
		const id = randomUUID();
		await this.#options.saveView({ id, server: this.name, tool: tool.name, uri, result });
		return { mcp: { ...mcp, view: id } };
	}

	/** A view's page; read once per connection, as a server may change it when it restarts. */
	async view(uri: string): Promise<ViewPage> {
		const known = this.#pages.get(uri);
		if (known) return known;
		const page = viewPage(uri, await this.#request((client) => client.readResource(uri), undefined));
		this.#pages.set(uri, page);
		return page;
	}

	async #request<T>(send: (client: McpClient) => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
		const client = await this.#ready(signal);
		try {
			return await send(client);
		} catch (error) {
			if (error instanceof McpSessionExpiredError) {
				this.#lost(client, error);
				return send(await this.#ready(signal));
			}
			// The server answered, or the caller gave up: the connection is fine. Otherwise find out.
			if (!(error instanceof McpError || error instanceof McpAbortError || error instanceof McpTimeoutError)) {
				void this.#check(client);
			}
			throw error;
		}
	}

	async #ready(signal: AbortSignal | undefined): Promise<McpClient> {
		if (this.#state !== "ready" && this.#state !== "sign-in") {
			const waited = Promise.withResolvers<void>();
			const timer = setTimeout(waited.resolve, this.#options.timing.connectMs);
			signal?.addEventListener("abort", () => waited.resolve(), { once: true });
			await Promise.race([this.#try(), waited.promise]);
			clearTimeout(timer);
		}
		signal?.throwIfAborted();
		if (this.#state === "ready" && this.#client) return this.#client;
		const why = this.#state === "sign-in" ? "it needs a sign-in" : (this.#reason ?? "still connecting");
		throw new Error(`The MCP server "${this.name}" is not connected: ${why}`);
	}

	/** One connection attempt; callers share the one that is running. */
	#try(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		clearTimeout(this.#retryTimer);
		this.#attempt ??= this.#open().finally(() => {
			this.#attempt = undefined;
		});
		return this.#attempt;
	}

	async #open(): Promise<void> {
		const { timing, version } = this.#options;
		const transport = this.#transport();
		const client = new McpClient({
			name: "tiny-assistant",
			version,
			capabilities: { extensions: UI_CAPABILITY },
			connectTimeoutMs: timing.connectMs,
			...(this.server.timeout ? { requestTimeoutMs: this.server.timeout * 1000 } : {}),
			...(this.server.protocol ? { protocol: this.server.protocol } : {}),
		});
		this.#client = client;
		try {
			await client.connect(transport);
			const tools = await client.listTools({ timeoutMs: timing.connectMs });
			if (this.#client !== client) throw new Error("replaced");
			client.onNotification("notifications/tools/list_changed", () => void this.#relist(client));
			client.onClose(() => this.#lost(client, new Error(stderrOf(transport) || "the server closed the connection")));
			if (client.connectionState !== "connected") throw new Error("the server closed the connection");
			if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && client.serverCapabilities?.tools?.listChanged) {
				client.listen({ toolsListChanged: true }).catch(() => {});
			}
			this.#failures = 0;
			this.#pages.clear();
			this.#learn({ tools, instructions: client.instructions });
			if (this.server.kind === "http") {
				clearInterval(this.#healthTimer);
				this.#healthTimer = setInterval(() => void this.#check(client), timing.healthMs);
			}
			this.#setState("ready");
		} catch (error) {
			const stderr = stderrOf(transport);
			await client.close().catch(() => {});
			this.#lost(client, stderr && !(error instanceof McpAuthRequiredError) ? new Error(stderr) : error);
		}
	}

	#transport(): McpTransport {
		const { server } = this;
		if (server.kind === "http") {
			return new StreamableHttpTransport({ url: server.url, ...(server.headers ? { headers: server.headers } : {}) });
		}
		return new StdioTransport({
			command: server.command,
			args: server.args ?? [],
			...(server.cwd ? { cwd: server.cwd } : {}),
			env: mcpServerEnv(server.env),
			inheritEnv: false,
		});
	}

	/** `client` is gone: say why, and try again later (a missing sign-in waits for the user). */
	#lost(client: McpClient, error: unknown): void {
		if (this.#client !== client || this.#closed) return;
		this.#drop();
		void client.close().catch(() => {});
		if (error instanceof McpAuthRequiredError) {
			this.#setState("sign-in");
			return;
		}
		const { retryMs, retryMaxMs } = this.#options.timing;
		const delay = Math.min(retryMaxMs, retryMs * 2 ** this.#failures++);
		this.#retryTimer = setTimeout(() => void this.#try(), delay);
		this.#setState("failed", describe(error));
	}

	async #check(client: McpClient): Promise<void> {
		if (this.#client !== client) return;
		try {
			await client.ping({ timeoutMs: this.#options.timing.connectMs });
		} catch (error) {
			// An error the server sent is an answer.
			if (!(error instanceof McpError)) this.#lost(client, error);
		}
	}

	async #relist(client: McpClient): Promise<void> {
		try {
			const tools = await client.listTools();
			if (this.#client === client) this.#learn({ tools, instructions: client.instructions });
		} catch {
			void this.#check(client);
		}
	}

	#learn(catalog: McpCatalog): void {
		if (JSON.stringify(catalog) === JSON.stringify(this.#catalog)) return;
		this.#catalog = catalog;
		this.#options.onChange("catalog");
	}

	#setState(state: McpServerState, reason?: string): void {
		if (this.#state === state && this.#reason === reason) return;
		this.#state = state;
		this.#reason = reason;
		if (!this.#closed) this.#options.onChange("state");
	}

	#drop(): void {
		clearTimeout(this.#retryTimer);
		clearInterval(this.#healthTimer);
		this.#client = undefined;
	}
}

/** The last lines a local server printed: they explain a failed start better than the closed pipe does. */
function stderrOf(transport: McpTransport): string {
	return transport instanceof StdioTransport ? transport.stderr.trim().split("\n").slice(-3).join("\n") : "";
}

function describe(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}
