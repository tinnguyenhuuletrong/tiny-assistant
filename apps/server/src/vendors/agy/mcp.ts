/**
 * tiny's tools for agy: agy takes MCP servers per session (`session/new`, `session/load`), as HTTP endpoints. For each
 * `agy acp` tiny opens one loopback server on a free port, with a fresh token that agy sends as a header. Paths:
 *
 *   /mcp/tiny-<chat>    the chat's own tools (the custom UI's)
 *   /mcp/<server>       each MCP server of tiny.yaml, through tiny's connection
 *
 * agy keeps the headers of its sessions in its own database, so the token is new at every start and resume, and the
 * daemon's own token never leaves it. The server answers plain JSON (no streams): enough for tool calls.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { McpToolDetails } from "@tiny/core/protocol";
import type { McpConnection } from "../../mcp/connection.ts";
import { shownNote, signInResult, toolDescription } from "../../mcp/tools.ts";
import type { ChatTool } from "../types.ts";

type Tool = {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	call(args: Record<string, unknown>, signal: AbortSignal): Promise<{ content: unknown[]; isError: boolean }>;
};

export type AgyMcpServer = { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };

export type AgyMcp = {
	/** What `session/new` and `session/load` take as `mcpServers`. */
	servers: AgyMcpServer[];
	stop(): void;
};

/** The name of the chat's own server: agy caches schemas per name, so each chat has its own. */
export function chatServerName(sessionId: number): string {
	return `tiny-${sessionId}`;
}

export function isChatServer(name: string): boolean {
	return /^tiny-\d+$/.test(name);
}

/**
 * Which call a result belongs to. agy does not tell MCP servers the ID of its step, so a call is known by its server,
 * tool and arguments: the same as its `call_mcp_tool` step shows them.
 */
export function mcpCallKey(server: string, tool: string, args: unknown): string {
	return JSON.stringify([server, tool, sorted(args)]);
}

function sorted(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sorted);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
	);
}

/** Called before agy gets an MCP result, with its call's key and what the chat's entry should say (an app's view). */
export type OnAgyResult = (key: string, details: McpToolDetails) => void;

export function startAgyMcp(
	sessionId: number,
	tools: readonly ChatTool[],
	connections: readonly McpConnection[],
	onResult: OnAgyResult = () => {},
): AgyMcp {
	const servers = new Map<string, { tools: Map<string, Tool>; instructions?: string }>();
	if (tools.length > 0) {
		servers.set(chatServerName(sessionId), {
			tools: new Map(
				tools.map((tool) => [
					tool.name,
					{
						name: tool.name,
						description: tool.description,
						inputSchema: tool.inputSchema,
						async call(args) {
							const result = await tool.call(args);
							return { content: [{ type: "text", text: result.text }], isError: result.isError };
						},
					},
				]),
			),
			instructions: "The custom UI beside this chat: read it with ui_read, change it with the other ui_* tools.",
		});
	}
	for (const connection of connections) {
		servers.set(connection.name, {
			tools: new Map(
				connection.modelTools().map((tool) => [
					tool.name,
					{
						name: tool.name,
						description: toolDescription(connection.name, tool),
						inputSchema: { ...tool.inputSchema, type: "object" },
						async call(args, signal) {
							const key = mcpCallKey(connection.name, tool.name, args);
							try {
								const result = await connection.callTool(tool.name, args, { signal });
								const details = await connection.describeResult(tool, result);
								onResult(key, details);
								return {
									content: [...(result.content as unknown[]), ...shownNote(details)],
									isError: result.isError === true,
								};
							} catch (error) {
								const signIn = signInResult(error, connection.name, tool.name);
								if (signIn) onResult(key, signIn.details);
								return {
									content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
									isError: true,
								};
							}
						},
					},
				]),
			),
			...(connection.catalog.instructions ? { instructions: connection.catalog.instructions } : {}),
		});
	}
	if (servers.size === 0) return { servers: [], stop() {} };

	const token = randomBytes(24).toString("hex");
	const expected = Buffer.from(`Bearer ${token}`);
	const http = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const given = Buffer.from(request.headers.get("authorization") ?? "");
			if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
				return new Response("Unauthorized", { status: 401 });
			}
			const name = decodeURIComponent(new URL(request.url).pathname.replace(/^\/mcp\//, ""));
			const server = servers.get(name);
			if (!server) return new Response("Not found", { status: 404 });
			if (request.method !== "POST") return new Response(null, { status: 405 });
			let message: { id?: number | string; method?: string; params?: Record<string, unknown> };
			try {
				message = (await request.json()) as typeof message;
			} catch {
				return new Response("Bad JSON", { status: 400 });
			}
			if (message.id === undefined) return new Response(null, { status: 202 }); // a notification
			const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
			switch (message.method) {
				case "initialize":
					return answer({
						protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name, version: "1" },
						...(server.instructions ? { instructions: server.instructions } : {}),
					});
				case "ping":
					return answer({});
				case "tools/list":
					return answer({
						tools: [...server.tools.values()].map(({ name, description, inputSchema }) => ({
							name,
							description,
							inputSchema: { ...inputSchema, type: "object" },
						})),
					});
				case "tools/call": {
					const tool = server.tools.get(String(message.params?.name));
					if (!tool) return answer({ content: [{ type: "text", text: "No such tool" }], isError: true });
					const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
					return answer(await tool.call(args, request.signal));
				}
				default:
					return Response.json({
						jsonrpc: "2.0",
						id: message.id,
						error: { code: -32601, message: `No method ${message.method}` },
					});
			}
		},
	});
	const headers = [{ name: "Authorization", value: `Bearer ${token}` }];
	return {
		servers: [...servers.keys()].map((name) => ({
			type: "http",
			name,
			url: `http://127.0.0.1:${http.port}/mcp/${encodeURIComponent(name)}`,
			headers,
		})),
		stop: () => void http.stop(true),
	};
}
