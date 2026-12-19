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
import {
	createMcpAuthProvider,
	type McpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	type McpOAuthClientOptions,
	type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type {
	McpAppRequest,
	McpServerExport,
	McpServerInfo,
	McpServerState,
	McpToolDetails,
} from "@tiny/core/protocol";
import type { McpServer } from "../config.ts";
import type { ClientChoice } from "./client-id.ts";
import { mcpServerEnv } from "./env.ts";
import type { McpLogin, McpLogins } from "./logins.ts";
import { isModelTool } from "./tools.ts";
import {
	isAppTool,
	MAX_VIEW_BYTES,
	pageMeta,
	type StoredView,
	UI_CAPABILITY,
	type ViewPage,
	viewPage,
	viewUri,
} from "./views.ts";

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
	logins: McpLogins;
	/** Where the public file is that says who tiny is (`mcp.clientMetadataUrl`). */
	clientMetadataUrl: string;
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

/** Whether the user has to sign in before the server answers. */
const needsSignIn = (error: unknown) =>
	error instanceof McpAuthRequiredError || error instanceof McpOAuthAuthorizationRequiredError;

/** The user must sign in, or sign in again with more rights, before the server does this. */
export class McpSignInNeeded extends Error {
	constructor(readonly server: string) {
		super(
			`The MCP server "${server}" needs the user to sign in for this. The app shows them how ("Sign in" in the web app, \`/mcp ${server}\` in the TUI). Call the tool again once they have.`,
		);
	}
}

export class McpConnection {
	/** How to sign in; absent for local programs and servers whose login is a header in tiny.yaml. */
	readonly oauth: McpOAuthClientOptions | undefined;
	/** Who tiny is to the login server. */
	readonly clientChoice: ClientChoice;
	/** What the server last said about the login it wants. */
	challenge: OAuthChallenge | undefined;
	readonly #login: McpLogin | undefined;
	readonly #auth: McpAuthProvider | undefined;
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
	#wantsSignIn = false;

	constructor(
		readonly name: string,
		readonly server: McpServer,
		options: McpConnectionOptions,
	) {
		this.#options = options;
		this.#catalog = options.remembered ?? { tools: [], instructions: undefined };
		const { authServerMetadataUrl, clientRegistration, ...settings } = (server.kind === "http" && server.oauth) || {};
		this.clientChoice = { registration: clientRegistration ?? "auto", documentUrl: options.clientMetadataUrl };
		if (server.kind !== "http" || new Headers(server.headers).has("authorization")) return;
		const login = options.logins.of(server.url);
		const oauth: McpOAuthClientOptions = {
			serverUrl: server.url,
			store: login,
			clientName: "tiny-assistant",
			settings: {
				...settings,
				...(authServerMetadataUrl ? { authServerMetadataUrl: new URL(authServerMetadataUrl) } : {}),
			},
		};
		this.oauth = oauth;
		this.#login = login;
		this.#auth = createMcpAuthProvider({
			...oauth,
			settings: () => oauth.settings,
			onChallenge: (challenge) => {
				this.challenge = challenge;
			},
		});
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
			defaultOn: this.server.defaultOn !== false,
			...(this.server.description ? { description: this.server.description } : {}),
			...(this.#reason ? { reason: this.#reason } : {}),
			...(this.#wantsSignIn && this.#state === "ready" ? { wantsSignIn: true as const } : {}),
			...(this.#login?.signedIn ? { signedIn: this.#login.signedIn } : {}),
		};
	}

	/** Forget the login, and connect without it. */
	async signOut(): Promise<void> {
		await this.#login?.forget();
		await this.connect();
	}

	/** There is a new login. A working connection uses it from the next call on; what the server offers may differ. */
	async signedIn(): Promise<void> {
		this.challenge = undefined;
		if (this.#state !== "ready" || !this.#client) return this.connect();
		this.#wantsSignIn = false;
		this.#options.onChange("state");
		await this.#relist(this.#client);
	}

	/** Connect now: at start, or when the user asks for it. */
	connect(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		this.#wantsSignIn = false;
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
		// A refresh under way has used up the old token: wait until the new one is saved.
		await this.#auth?.settled();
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
		const page = await this.#request(async (client) => {
			const read = await client.readResource(uri);
			if (read.contents.some(pageMeta)) return viewPage(uri, read);
			// Servers may say it in their list instead.
			const listed = await client.listResources().catch(() => []);
			return viewPage(uri, read, pageMeta(listed.find((resource) => resource.uri === uri)));
		}, undefined);
		this.#pages.set(uri, page);
		return page;
	}

	/** Ask the server for one of its views: only what it offers to views, and nothing that changes something. */
	async answerView(method: Exclude<McpAppRequest["method"], "tools/call">, params: Record<string, unknown>) {
		if (method === "tools/list") return { tools: this.#catalog.tools.filter(isAppTool) };
		return this.#request((client) => client.request<object>(method, params), undefined);
	}

	/** Everything the server offers. Its resources and prompts are not used by chats, so they are only asked for here. */
	async export(): Promise<McpServerExport> {
		const client = this.#state === "ready" ? this.#client : undefined;
		const { tools, instructions } = this.#catalog;
		const known: McpServerExport = {
			name: this.name,
			address: addressOf(this.server),
			exportedAt: new Date().toISOString(),
			connected: client !== undefined,
			...(instructions ? { instructions } : {}),
			tools,
		};
		if (!client) return known;
		const { protocolVersion, serverInfo, serverCapabilities: capabilities } = client;
		const lists: Record<string, () => Promise<object[]>> = {
			...(capabilities?.resources
				? { resources: () => client.listResources(), resourceTemplates: () => client.listResourceTemplates() }
				: {}),
			...(capabilities?.prompts ? { prompts: () => listPrompts(client) } : {}),
		};
		const missing: Record<string, string> = {};
		const given = await Promise.all(
			Object.entries(lists).map(async ([key, list]) => {
				try {
					return [[key, await list()]];
				} catch (error) {
					// Many servers have resources but no templates, and say so with an error.
					if (!(error instanceof McpError && error.code === METHOD_NOT_FOUND)) missing[key] = describe(error);
					return [];
				}
			}),
		);
		return {
			...known,
			...(protocolVersion ? { protocolVersion } : {}),
			...(serverInfo ? { serverInfo } : {}),
			...(capabilities ? { capabilities } : {}),
			...Object.fromEntries(given.flat()),
			...(Object.keys(missing).length > 0 ? { missing } : {}),
		};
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
			if (needsSignIn(error) && this.oauth) {
				// Either the server lets nobody in without a login, or only this call needs one (or more rights).
				if (await this.#answers(client)) {
					this.#wantsSignIn = true;
					this.#options.onChange("state");
				}
				throw new McpSignInNeeded(this.name);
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
		if (this.#state === "sign-in") throw new McpSignInNeeded(this.name);
		throw new Error(`The MCP server "${this.name}" is not connected: ${this.#reason ?? "still connecting"}`);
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
			this.#lost(client, stderr ? new Error(stderr) : error);
		}
	}

	#transport(): McpTransport {
		const { server } = this;
		if (server.kind === "http") {
			return new StreamableHttpTransport({
				url: server.url,
				...(server.headers ? { headers: server.headers } : {}),
				...(this.#auth ? { authProvider: this.#auth } : {}),
			});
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
		if (needsSignIn(error) && this.oauth) {
			this.#setState("sign-in");
			return;
		}
		const { retryMs, retryMaxMs } = this.#options.timing;
		const delay = Math.min(retryMaxMs, retryMs * 2 ** this.#failures++);
		this.#retryTimer = setTimeout(() => void this.#try(), delay);
		const refused = needsSignIn(error) ? "it refused the Authorization header of tiny.yaml" : undefined;
		this.#setState("failed", refused ?? describe(error));
	}

	async #check(client: McpClient): Promise<void> {
		await this.#answers(client);
	}

	/** Ask the server whether it is still there; without an answer the connection is lost. */
	async #answers(client: McpClient): Promise<boolean> {
		if (this.#client !== client) return false;
		try {
			await client.ping({ timeoutMs: this.#options.timing.connectMs });
		} catch (error) {
			// An error the server sent is an answer.
			if (!(error instanceof McpError)) {
				this.#lost(client, error);
				return false;
			}
		}
		return true;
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

const METHOD_NOT_FOUND = -32601;

/** A server that lists more than this is not answered: it would keep the export (and the daemon's memory) growing. */
export const MAX_PROMPT_PAGES = 100;
export const MAX_PROMPTS = 10_000;

export async function listPrompts(client: Pick<McpClient, "request">): Promise<object[]> {
	const prompts: object[] = [];
	let cursor: string | undefined;
	const seen = new Set<string>();
	let pages = 0;
	do {
		if (++pages > MAX_PROMPT_PAGES) throw new Error(`the server lists more than ${MAX_PROMPT_PAGES} pages of prompts`);
		const page = await client.request<{ prompts?: object[]; nextCursor?: string }>(
			"prompts/list",
			cursor ? { cursor } : {},
		);
		prompts.push(...(page.prompts ?? []));
		if (prompts.length > MAX_PROMPTS) throw new Error(`the server lists more than ${MAX_PROMPTS} prompts`);
		cursor = page.nextCursor;
		if (cursor && seen.has(cursor)) throw new Error("the server repeats its list of prompts without end");
		if (cursor) seen.add(cursor);
	} while (cursor);
	return prompts;
}

/** The last lines a local server printed: they explain a failed start better than the closed pipe does. */
function stderrOf(transport: McpTransport): string {
	return transport instanceof StdioTransport ? transport.stderr.trim().split("\n").slice(-3).join("\n") : "";
}

function describe(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}
