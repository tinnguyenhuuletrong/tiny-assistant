/**
 * A small MCP server for tests, over HTTP (`startFakeMcp`) or, when this file is run, over stdin and stdout. Its tools:
 * `echo`, `env` (the names of its environment variables), and `refresh`, which only views may call.
 */
import { createInterface } from "node:readline";

type Message = { id?: number | string; method?: string; params?: Record<string, unknown> };
type Tool = { name: string; description?: string; inputSchema: unknown; annotations?: unknown; _meta?: unknown };

export const VIEW_URI = "ui://fake/view.html";

export const TOOLS: Tool[] = [
	{
		name: "echo",
		description: "Say it back",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		annotations: { readOnlyHint: true },
		_meta: { ui: { resourceUri: VIEW_URI } },
	},
	{ name: "env", description: "Environment variable names", inputSchema: { type: "object", properties: {} } },
	{
		name: "refresh",
		description: "For the view",
		inputSchema: { type: "object", properties: {} },
		_meta: { ui: { resourceUri: VIEW_URI, visibility: ["app"] } },
	},
];

function answer(message: Message, tools: Tool[]): unknown {
	switch (message.method) {
		case "initialize":
			return {
				protocolVersion: message.params?.protocolVersion,
				capabilities: { tools: { listChanged: true }, resources: {} },
				serverInfo: { name: "fake", version: "1" },
				instructions: "Use echo.",
			};
		case "tools/list":
			return { tools };
		case "resources/read":
			return { contents: [{ uri: VIEW_URI, mimeType: "text/html;profile=mcp-app", text: "<p>view</p>" }] };
		case "tools/call": {
			const { name, arguments: args } = message.params as { name: string; arguments?: { text?: string } };
			const text = name === "env" ? Object.keys(process.env).sort().join(",") : `echo: ${args?.text ?? ""}`;
			return { content: [{ type: "text", text }], _meta: { "fake/data": { points: [1, 2, 3] } } };
		}
		default:
			return {};
	}
}

export type FakeMcp = {
	url: string;
	tools: Tool[];
	/** Names of the tools called. */
	calls: string[];
	/** Requests must carry this bearer token. */
	token: string | undefined;
	/** Tool calls wait for this before they are answered. */
	hold: PromiseWithResolvers<void> | undefined;
	/** Tell connected clients that the tools changed. */
	announce(): void;
	/** Forget every session, as a restarted server does. */
	forget(): void;
	stop(): Promise<void>;
};

export function startFakeMcp(port = 0): FakeMcp {
	const sessions = new Set<string>();
	const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const server = Bun.serve({
		port,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(request) {
			if (fake.token && request.headers.get("authorization") !== `Bearer ${fake.token}`)
				return new Response("no", { status: 401 });
			const session = request.headers.get("mcp-session-id");
			if (session && !sessions.has(session)) return new Response("unknown session", { status: 404 });
			if (request.method === "GET") {
				let own: ReadableStreamDefaultController<Uint8Array>;
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						own = controller;
						streams.add(controller);
						controller.enqueue(new TextEncoder().encode(": open\n\n"));
					},
					cancel: () => void streams.delete(own),
				});
				return new Response(stream, { headers: { "content-type": "text/event-stream" } });
			}
			if (request.method !== "POST") return new Response(null, { status: 204 });
			const message = (await request.json()) as Message;
			if (message.id === undefined) return new Response(null, { status: 202 });
			if (message.method === "tools/call") {
				fake.calls.push(String(message.params?.name));
				await fake.hold?.promise;
			}
			const headers: Record<string, string> = {};
			if (message.method === "initialize") {
				const id = crypto.randomUUID();
				sessions.add(id);
				headers["mcp-session-id"] = id;
			}
			return Response.json({ jsonrpc: "2.0", id: message.id, result: answer(message, fake.tools) }, { headers });
		},
	});
	const fake: FakeMcp = {
		url: `http://127.0.0.1:${server.port}/mcp`,
		tools: TOOLS,
		calls: [],
		token: undefined,
		hold: undefined,
		announce() {
			const event = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
			for (const stream of streams) stream.enqueue(new TextEncoder().encode(event));
		},
		forget: () => sessions.clear(),
		stop: () => server.stop(true),
	};
	return fake;
}

if (import.meta.main) {
	if (process.argv.includes("--broken")) {
		console.error("missing API key");
		process.exit(1);
	}
	for await (const line of createInterface({ input: process.stdin })) {
		const message = JSON.parse(line) as Message;
		if (message.id === undefined) continue;
		console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: answer(message, TOOLS) }));
	}
}
