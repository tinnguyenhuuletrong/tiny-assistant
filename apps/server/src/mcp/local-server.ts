/**
 * An MCP server inside tiny, for a CLI that reaches it over a connection it already has (Claude Code's JSON lines):
 * JSON-RPC messages in, answers out. It offers tools and nothing else, and says nothing of its own accord.
 */

export type JsonRpcMessage = {
	jsonrpc: "2.0";
	id?: string | number;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code: number; message: string };
};

export type LocalMcpTool = {
	name: string;
	title?: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations?: unknown;
};

export type LocalMcpCall = {
	name: string;
	arguments: Record<string, unknown>;
	meta: Record<string, unknown>;
	signal: AbortSignal;
};

const PROTOCOL_VERSION = "2025-11-25";
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export class LocalMcpServer {
	readonly #calls = new Map<string | number, AbortController>();

	constructor(
		readonly name: string,
		readonly offers: {
			instructions?: string | undefined;
			tools: readonly LocalMcpTool[];
			call(call: LocalMcpCall): Promise<unknown>;
		},
	) {}

	/** The answer to a request; undefined for a notification, which wants none. */
	async ask({ id, method, params = {} }: JsonRpcMessage): Promise<JsonRpcMessage | undefined> {
		if (id === undefined) {
			if (method === "notifications/cancelled") this.#calls.get(params.requestId as string | number)?.abort();
			return undefined;
		}
		try {
			const result = await this.#handle(id, method, params);
			if (result !== undefined) return { jsonrpc: "2.0", id, result };
			return { jsonrpc: "2.0", id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message } };
		}
	}

	async #handle(id: string | number, method: string | undefined, params: Record<string, unknown>): Promise<unknown> {
		switch (method) {
			case "initialize":
				return {
					protocolVersion: params.protocolVersion ?? PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: this.name, version: "1" },
					...(this.offers.instructions ? { instructions: this.offers.instructions } : {}),
				};
			case "ping":
				return {};
			case "tools/list":
				return { tools: this.offers.tools };
			case "tools/call": {
				const call = new AbortController();
				this.#calls.set(id, call);
				try {
					return await this.offers.call({
						name: String(params.name),
						arguments: (params.arguments ?? {}) as Record<string, unknown>,
						meta: (params._meta ?? {}) as Record<string, unknown>,
						signal: call.signal,
					});
				} finally {
					this.#calls.delete(id);
				}
			}
			default:
				return undefined;
		}
	}
}
