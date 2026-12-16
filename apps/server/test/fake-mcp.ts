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
				capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
				serverInfo: { name: "fake", version: "1" },
				instructions: "Use echo.",
			};
		case "tools/list":
			return { tools };
		case "resources/read":
			return { contents: [{ uri: VIEW_URI, mimeType: "text/html;profile=mcp-app", text: "<p>view</p>" }] };
		case "resources/list": {
			const ui = {
				csp: { connectDomains: ["https://api.example"] },
				permissions: { camera: {} },
				prefersBorder: false,
			};
			return { resources: [{ uri: VIEW_URI, name: "view", _meta: { ui } }] };
		}
		case "resources/templates/list":
			throw { code: -32601, message: "Method not found" };
		case "prompts/list":
			return message.params?.cursor ? { prompts: [{ name: "b" }] } : { prompts: [{ name: "a" }], nextCursor: "2" };
		case "tools/call": {
			const { name, arguments: args } = message.params as { name: string; arguments?: { text?: string } };
			const text = name === "env" ? Object.keys(process.env).sort().join(",") : `echo: ${args?.text ?? ""}`;
			return { content: [{ type: "text", text }], _meta: { "fake/data": { points: [1, 2, 3] } } };
		}
		default:
			return {};
	}
}

/** A login server (OAuth) whose user always agrees. Like tiny-eye, it ends a login whose old refresh token is used. */
export class FakeLogin {
	/** Access tokens that work. */
	readonly tokens = new Set<string>();
	/** What the login page was asked for. */
	readonly requests: URLSearchParams[] = [];
	refreshes = 0;
	expiresIn = 3600;
	/** The user's answer on the login page. */
	denies = false;
	/** Whether apps may register themselves (DCR). `refuses` offers it and then says no. */
	registration: "open" | "refuses" | "none" = "open";
	/** Takes the address of a metadata document as the client's ID (CIMD). */
	takesDocuments = false;
	/** How clients showed who they are when they got tokens: `id`, or `id:secret`. */
	readonly clients: string[] = [];
	readonly #codes = new Map<string, string>();
	#refreshToken: string | undefined;

	/** End the login, as an administrator would. */
	revoke(): void {
		this.tokens.clear();
		this.#refreshToken = undefined;
	}

	async handle(request: Request, url: URL): Promise<Response | undefined> {
		const { origin } = url;
		switch (url.pathname) {
			case "/.well-known/oauth-protected-resource/mcp":
				return Response.json({
					resource: `${origin}/mcp`,
					authorization_servers: [origin],
					scopes_supported: ["query"],
				});
			case "/.well-known/oauth-authorization-server":
				return Response.json({
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					...(this.registration === "none" ? {} : { registration_endpoint: `${origin}/register` }),
					...(this.takesDocuments ? { client_id_metadata_document_supported: true } : {}),
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
				});
			case "/register":
				if (this.registration === "refuses") return Response.json({ error: "access_denied" }, { status: 403 });
				return Response.json({ ...((await request.json()) as object), client_id: "client" }, { status: 201 });
			case "/authorize": {
				this.requests.push(url.searchParams);
				const back = new URL(url.searchParams.get("redirect_uri")!);
				back.searchParams.set("state", url.searchParams.get("state")!);
				if (this.denies) back.searchParams.set("error", "access_denied");
				else {
					const code = crypto.randomUUID();
					this.#codes.set(code, url.searchParams.get("code_challenge")!);
					back.searchParams.set("code", code);
				}
				return Response.redirect(back.href);
			}
			case "/token": {
				const form = new URLSearchParams(await request.text());
				const basic = request.headers.get("authorization")?.replace("Basic ", "");
				const posted = [form.get("client_id"), form.get("client_secret")].filter(Boolean).join(":");
				this.clients.push(basic ? atob(basic) : posted);
				if (form.get("grant_type") === "refresh_token") {
					this.refreshes++;
					if (form.get("refresh_token") !== this.#refreshToken) {
						this.revoke();
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					}
				} else {
					const challenge = new Bun.CryptoHasher("sha256").update(form.get("code_verifier")!).digest("base64url");
					const known = this.#codes.get(form.get("code")!);
					this.#codes.delete(form.get("code")!);
					if (known !== challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
				}
				this.tokens.clear();
				const access = crypto.randomUUID();
				this.tokens.add(access);
				this.#refreshToken = crypto.randomUUID();
				return Response.json({
					access_token: access,
					refresh_token: this.#refreshToken,
					token_type: "Bearer",
					expires_in: this.expiresIn,
				});
			}
		}
		return undefined;
	}
}

export type FakeMcp = {
	url: string;
	tools: Tool[];
	/** Names of the tools called. */
	calls: string[];
	/** Requests must carry this bearer token. */
	token: string | undefined;
	/** Requests must carry a token of this login server, which runs at the same address. */
	login: FakeLogin | undefined;
	/** When set, only these tools need the login; the rest works without. */
	loginFor: string[] | undefined;
	/** Tools the login has too few rights for. */
	forbidden: string[];
	/** Methods that fail. */
	broken: string[];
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
			if (fake.login) {
				const url = new URL(request.url);
				const reply = await fake.login.handle(request, url);
				if (reply) return reply;
				const asked = request.method === "POST" ? ((await request.clone().json()) as Message) : undefined;
				const open = fake.loginFor && !fake.loginFor.includes(String(asked?.params?.name));
				if (!open && !fake.login.tokens.has(request.headers.get("authorization")?.replace("Bearer ", "") ?? "")) {
					const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
					return new Response("no", {
						status: 401,
						headers: { "www-authenticate": `Bearer resource_metadata="${metadata}"` },
					});
				}
			}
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
			if (message.method === "tools/call" && fake.forbidden.includes(String(message.params?.name))) {
				const challenge = 'Bearer error="insufficient_scope", scope="admin"';
				return new Response("no", { status: 403, headers: { "www-authenticate": challenge } });
			}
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
			if (fake.broken.includes(String(message.method)))
				return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "broken" } });
			try {
				return Response.json({ jsonrpc: "2.0", id: message.id, result: answer(message, fake.tools) }, { headers });
			} catch (error) {
				return Response.json({ jsonrpc: "2.0", id: message.id, error });
			}
		},
	});
	const fake: FakeMcp = {
		url: `http://127.0.0.1:${server.port}/mcp`,
		tools: TOOLS,
		calls: [],
		token: undefined,
		login: undefined,
		loginFor: undefined,
		forbidden: [],
		broken: [],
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
