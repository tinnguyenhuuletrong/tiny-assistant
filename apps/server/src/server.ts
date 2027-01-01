/**
 * The daemon's API: REST under `/api`, the live WebSocket at `/ws`, and the built web app for everything else.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { isViewable } from "@tiny/core/media";
import {
	type ActRequest,
	type AppContext,
	type ClientMessage,
	type DirListing,
	MCP_APP_METHODS,
	type McpApp,
	type McpAppAnswer,
	type McpAppRequest,
	type McpSignInStart,
	type McpViewData,
	type ServerMessage,
} from "@tiny/core/protocol";
import type { Server, ServerWebSocket } from "bun";
import { authorize, TokenGuard } from "./auth.ts";
import { McpSignInNeeded, serverFingerprint } from "./mcp/connection.ts";
import { Sandbox, siteOf } from "./mcp/sandbox.ts";
import { callbackPage, MCP_CALLBACK_PATH } from "./mcp/sign-in.ts";
import { type ViewPage, viewMayCall } from "./mcp/views.ts";
import { type AssistantService, HttpError } from "./service.ts";
import { FILE_REF } from "./ui.ts";

type Follow = { stop: (() => void) | undefined };
type SocketData = { follows: Map<number, Follow>; client: string; login: string | undefined };

const ALL = "all";

/** What the custom UI's folder may serve. */
const UI_TYPES = new Set([".html", ".js", ".css", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".json", ".woff2"]);
/** tiny's look as CSS variables, for the web app (bundled) and for views (`/tiny.css`). */
const TINY_CSS = join(import.meta.dir, "../../web/src/tiny.css");

/** The custom UI's paths: behind the login, unlike the web app's own files. */
function isUiPath(pathname: string): boolean {
	return (
		pathname === "/tiny.js" ||
		pathname === "/tiny.css" ||
		pathname.startsWith("/ui/") ||
		pathname.startsWith("/ui-files/")
	);
}

function serveFile(path: string, type: string): Response {
	return new Response(Bun.file(path), { headers: { "content-type": type, "cache-control": "no-cache" } });
}

function json(value: unknown, status = 200): Response {
	return new Response(value === undefined ? null : JSON.stringify(value), {
		status: value === undefined && status === 200 ? 204 : status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

function errorResponse(error: unknown): Response {
	if (error instanceof HttpError) return json({ error: error.message }, error.status);
	console.error("[http]", error);
	return json({ error: error instanceof Error ? error.message : String(error) }, 500);
}

async function body<T>(request: Request): Promise<T> {
	try {
		return (await request.json()) as T;
	} catch {
		throw new HttpError(400, "Expected a JSON body");
	}
}

function intParam(value: string | null | undefined, name: string): number {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number <= 0) throw new HttpError(400, `Bad ${name}`);
	return number;
}

const PROJECT_MARKERS = [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "AGENTS.md", "CLAUDE.md"];

function listDir(service: AssistantService, requested: string | null): DirListing {
	const roots = service.config.fsRoots;
	const path = resolve(requested || roots[0]!);
	if (!service.isAllowedPath(path)) throw new HttpError(403, "That folder is outside the allowed roots");
	if (!existsSync(path) || !statSync(path).isDirectory()) throw new HttpError(404, "Not a folder");
	const dirs = readdirSync(path, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
		.map((entry) => {
			const full = join(path, entry.name);
			let isProject = false;
			try {
				isProject = PROJECT_MARKERS.some((marker) => existsSync(join(full, marker)));
			} catch {}
			return { name: entry.name, path: full, isProject };
		})
		.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
	const parent = dirname(path);
	return { path, parent: parent !== path && service.isAllowedPath(parent) ? parent : null, roots, dirs };
}

export function startServer(service: AssistantService): Server<SocketData> {
	const config = service.config;
	const webDir = config.webDir && existsSync(join(config.webDir, "index.html")) ? config.webDir : undefined;
	const guard = new TokenGuard();

	/** Keeps the token in a cookie that no script can read, so browsers never need it in a URL. */
	function tokenCookie(request: Request, url: URL): string {
		const secure = url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
		return `tiny_token=${config.token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
	}

	/** Where logins of MCP servers return to. One address for all: a login is bound to the one it was made with. */
	const callbackUrl = () => `${config.publicUrl ?? `http://127.0.0.1:${server.port}`}${MCP_CALLBACK_PATH}`;

	function mcpServer(name: string | undefined) {
		const connection = service.mcp.get(name ?? "");
		if (!connection) throw new HttpError(404, `No MCP server "${name}" in tiny.yaml`);
		return connection;
	}

	/** A stored MCP result and the server it came from. */
	/** A page as the web app gets it: it only learns where the sandbox has it. */
	function published(server: string, { html, ...page }: ViewPage): McpApp["page"] {
		if (!service.sandbox) throw new HttpError(503, "The sandbox for apps is not running");
		const site = siteOf(server, serverFingerprint(mcpServer(server).server));
		return { ...page, key: service.sandbox.publish(html, page.csp), site };
	}

	function updater() {
		if (!service.updater) throw new HttpError(404, "This tiny does not update itself");
		return service.updater;
	}

	function storedView(id: string | undefined) {
		const view = service.db.mcpView(id ?? "");
		if (!view) throw new HttpError(404, "No such app");
		const server = service.mcp.get(view.server);
		if (!server) throw new HttpError(404, `The MCP server "${view.server}" is no longer in tiny.yaml`);
		return { view, server };
	}

	const handlers: Record<
		string,
		Record<string, (request: Request, url: URL, params: string[]) => Promise<Response>>
	> = {
		"/api/state": { GET: async () => json(service.state()) },
		"/api/accounts": { GET: async () => json(await service.accounts()) },
		"/api/models/refresh": {
			POST: async () => {
				await service.refreshModels();
				return json(service.modelList);
			},
		},
		"/api/projects": {
			GET: async () => json(service.db.projects()),
			POST: async (request) => json(service.createProject(await body(request)), 201),
		},
		"/api/projects/:id": {
			PATCH: async (request, _url, [id]) =>
				json(service.renameProject(id!, (await body<{ name: string }>(request)).name)),
			DELETE: async (_request, _url, [id]) => {
				service.deleteProject(id!);
				return json(undefined);
			},
		},
		"/api/sessions": {
			GET: async () => json(service.sessions()),
			POST: async (request) => json(await service.createSession(await body(request)), 201),
		},
		"/api/sessions/:id": {
			PATCH: async (request, _url, [id]) => json(await service.updateSession(intParam(id, "id"), await body(request))),
			DELETE: async (_request, _url, [id]) => {
				await service.updateSession(intParam(id, "id"), { archived: true });
				return json(undefined);
			},
		},
		"/api/sessions/:id/context": {
			GET: async (_request, _url, [id]) => json(await service.contextReport(intParam(id, "id"))),
		},
		"/api/sessions/:id/messages": {
			POST: async (request, _url, [id]) => {
				const input = await body<{
					text?: string;
					mode?: "followUp" | "steer";
					requestId?: string;
					attachments?: string[];
				}>(request);
				await service.send(
					intParam(id, "id"),
					input.text ?? "",
					input.mode ?? "followUp",
					input.requestId ?? crypto.randomUUID(),
					input.attachments ?? [],
				);
				return json({ ok: true }, 202);
			},
		},
		"/api/sessions/:id/app-context": {
			POST: async (request, _url, [id]) => {
				const { callId, server, tool, text } = await body<AppContext & { callId: string }>(request);
				for (const value of [callId, server, tool, text])
					if (typeof value !== "string") throw new HttpError(400, "Expected callId, server, tool, and text");
				await service.setAppContext(intParam(id, "id"), callId, { server, tool, text });
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/abort": {
			POST: async (_request, _url, [id]) => {
				await service.abort(intParam(id, "id"));
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/answer": {
			POST: async (request, _url, [id]) => {
				const input = await body<{ questionId: string; answers: Record<string, string> }>(request);
				await service.answerQuestion(intParam(id, "id"), input?.questionId, input?.answers);
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/background/stop": {
			POST: async (_request, _url, [id]) => {
				await service.stopBackground(intParam(id, "id"));
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/background/:work/stop": {
			POST: async (_request, _url, [id, work]) => {
				await service.stopWork(intParam(id, "id"), work ?? "");
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/act": {
			POST: async (request, _url, [id]) => {
				const input = await body<ActRequest>(request);
				if (typeof input?.action !== "string") throw new HttpError(400, "Expected action");
				await service.act(intParam(id, "id"), input.action, input.args);
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/compact": {
			POST: async (request, _url, [id]) => {
				const input = await body<{ instructions?: string }>(request).catch(() => ({}) as { instructions?: string });
				await service.compact(intParam(id, "id"), input.instructions);
				return json({ ok: true }, 202);
			},
		},
		"/api/sessions/:id/reset": {
			POST: async (_request, _url, [id]) => {
				await service.reset(intParam(id, "id"));
				return json({ ok: true });
			},
		},
		"/api/sessions/:id/file": {
			GET: async (_request, url, [id]) => {
				const path = service.chatFile(intParam(id, "id"), url.searchParams.get("path") ?? "");
				const file = Bun.file(path);
				const type = file.type.split(";")[0]!;
				// Images and PDFs as they are; text (code, Markdown, pages, SVG) as plain text, never run as the app; anything
				// else downloads. Sandboxed and unsniffed, like uploads.
				const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
				const text = !head.includes(0);
				const shown = isViewable(type) && type !== "image/svg+xml" ? type : text ? "text/plain; charset=utf-8" : "";
				const name = encodeURIComponent(path.split(sep).pop() ?? "file");
				return new Response(file, {
					headers: {
						"content-type": shown || "application/octet-stream",
						"content-disposition": `${shown ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
						"x-content-type-options": "nosniff",
						...(type === "application/pdf"
							? {}
							: {
									"content-security-policy":
										"sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
								}),
						"cache-control": "no-store",
					},
				});
			},
		},
		"/api/sessions/:id/entries": {
			GET: async (_request, url, [id]) => {
				const before = url.searchParams.get("before");
				const limit = Number(url.searchParams.get("limit") ?? 50);
				return json(await service.entries(intParam(id, "id"), before ? intParam(before, "before") : undefined, limit));
			},
		},
		"/api/uploads": {
			// multipart/form-data, one or more `file` fields.
			POST: async (request) => {
				const form = await request.formData().catch(() => {
					throw new HttpError(400, "Expected multipart/form-data with `file` fields");
				});
				const files = form.getAll("file").filter((value) => typeof value !== "string") as File[];
				return json(await service.upload(files), 201);
			},
		},
		"/api/uploads/:id": {
			GET: async (_request, url, [id]) => {
				const upload = service.db.upload(id!);
				const file = upload && Bun.file(upload.path);
				if (!upload || !file || !(await file.exists())) throw new HttpError(404, "No such upload");
				// Shown in the page only when it is a plain image or a PDF; anything else downloads, sandboxed and unsniffed,
				// so an uploaded HTML or SVG file never runs as the app. PDFs skip the sandbox: Chrome does not open its PDF
				// viewer in a sandboxed document.
				const viewable = isViewable(upload.mimeType);
				const disposition = viewable && url.searchParams.get("download") !== "1" ? "inline" : "attachment";
				const pdf = upload.mimeType === "application/pdf";
				return new Response(file, {
					headers: {
						"content-type": viewable ? upload.mimeType : "application/octet-stream",
						"content-disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(upload.name)}`,
						"x-content-type-options": "nosniff",
						...(pdf && disposition === "inline"
							? {}
							: {
									"content-security-policy":
										"sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
								}),
						"cache-control": "private, max-age=31536000, immutable",
					},
				});
			},
		},
		"/api/workflows": { GET: async () => json(service.workflows.list()) },
		"/api/workflows/run": { POST: async (request) => json(await service.runWorkflow(await body(request)), 202) },
		"/api/workflows/:runId/answer": {
			POST: async (request, _url, [runId]) => {
				const input = await body<{ sessionId: number; key: string; value: string }>(request);
				await service.answerWorkflow({ ...input, runId: intParam(runId, "runId") });
				return json({ ok: true });
			},
		},
		"/api/mcp/:name/export": {
			GET: async (_request, _url, [name]) => json(await mcpServer(name).export()),
		},
		"/api/mcp/:name/reconnect": {
			POST: async (_request, _url, [name]) => {
				const server = mcpServer(name);
				await server.connect();
				return json(server.info());
			},
		},
		"/api/mcp/:name/sign-in": {
			POST: async (_request, _url, [name]) => {
				const url = await service.mcp.signIns.start(mcpServer(name), callbackUrl()).catch((error) => {
					throw new HttpError(502, `Cannot sign in to "${name}": ${error instanceof Error ? error.message : error}`);
				});
				return json({ url: url ?? null } satisfies McpSignInStart);
			},
		},
		"/api/mcp/:name/sign-out": {
			POST: async (_request, _url, [name]) => {
				const server = mcpServer(name);
				await server.signOut();
				return json(server.info());
			},
		},
		// For when the browser cannot reach the callback below: the user pastes the address it was sent to.
		"/api/mcp/oauth/paste": {
			POST: async (request) => {
				const { address } = await body<{ address: string }>(request);
				const server = await service.mcp.signIns.finish(String(address)).catch((error) => {
					throw new HttpError(400, error instanceof Error ? error.message : String(error));
				});
				return json(server.info());
			},
		},
		[MCP_CALLBACK_PATH]: {
			GET: async (_request, url) => {
				try {
					const { name } = await service.mcp.signIns.finish(`${callbackUrl()}${url.search}`);
					return callbackPage(`Signed in to ${name}`, "You can close this page and go back to tiny.", 200);
				} catch (error) {
					return callbackPage("Not signed in", error instanceof Error ? error.message : String(error), 400);
				}
			},
		},
		// What an app asks of its own server. The web app sends it on for the app, after asking the user where needed.
		"/api/mcp/:name/app": {
			POST: async (request, _url, [name]) => {
				const server = mcpServer(name);
				const { method, params = {}, approved } = await body<McpAppRequest>(request);
				if (!MCP_APP_METHODS.includes(method)) throw new HttpError(400, `Apps may not ask for "${method}"`);
				let answer: Promise<object>;
				if (method === "tools/call") {
					const tool = server.catalog.tools.find((candidate) => candidate.name === params.name);
					const allowed = viewMayCall(tool, server.server.viewTools);
					if (!tool || allowed === "no")
						throw new HttpError(403, `Apps of "${server.name}" may not call "${String(params.name)}"`);
					if (allowed === "ask" && approved !== true) return json({ ask: true } satisfies McpAppAnswer);
					answer = server.callTool(tool.name, (params.arguments ?? {}) as Record<string, unknown>);
				} else answer = server.answerView(method, params);
				try {
					return json({ result: await answer } satisfies McpAppAnswer);
				} catch (error) {
					if (error instanceof McpSignInNeeded) return json({ signIn: true } satisfies McpAppAnswer);
					throw new HttpError(502, error instanceof Error ? error.message : String(error));
				}
			},
		},
		"/api/mcp/apps/:tool": {
			GET: async (_request, _url, [tool]) => {
				const app = await service.mcp.app(tool ?? "").catch((error) => {
					throw new HttpError(502, error instanceof Error ? error.message : String(error));
				});
				if (!app) throw new HttpError(404, `"${tool}" has no app`);
				return json({ ...app, page: published(app.server, app.page) } satisfies McpApp);
			},
		},
		"/api/mcp/views/:id": {
			GET: async (_request, _url, [id]) => {
				const { view, server } = storedView(id);
				const page = await server.view(view.uri).catch((error) => {
					throw new HttpError(502, error instanceof Error ? error.message : String(error));
				});
				const tool = server.catalog.tools.find((candidate) => candidate.name === view.tool);
				const app = { server: server.name, tool: { ...tool, name: view.tool }, page: published(server.name, page) };
				return json({ ...app, result: view.result } satisfies McpViewData);
			},
		},
		"/api/update": {
			GET: async () => json({ ...(await updater().look()), work: await service.updateWork() }),
			POST: async (request) => {
				const { to } = await body<{ to: string }>(request);
				if (updater().state().running) throw new HttpError(409, "An update is already running");
				// It takes minutes: how it goes, and its end, are in the state.
				void updater()
					.start({ to: String(to) })
					.catch((error) => console.warn(`[update] ${error instanceof Error ? error.message : error}`));
				return json({ ok: true }, 202);
			},
		},
		"/api/update/now": {
			POST: async () => {
				if (!updater().hurry()) throw new HttpError(409, "The update does not wait for an answer");
				return json({ ok: true });
			},
		},
		"/api/search": {
			GET: async (_request, url) => json(service.db.search((url.searchParams.get("q") ?? "").slice(0, 200))),
		},
		"/api/fs": { GET: async (_request, url) => json(listDir(service, url.searchParams.get("path"))) },
		"/api/stats": {
			GET: async (_request, url) => {
				const session = url.searchParams.get("session");
				return json(service.db.runs(session ? intParam(session, "session") : undefined));
			},
		},
		"/api/health": { GET: async () => json({ ok: true, version: service.state().version }) },
		// The web app signs in here once (the token in the Authorization header, which `authorize` checked).
		"/api/login": {
			POST: async (request, url) =>
				new Response(null, { status: 204, headers: config.token ? { "set-cookie": tokenCookie(request, url) } : {} }),
		},
	};

	const routes = Object.entries(handlers).map(([pattern, methods]) => ({
		regex: new RegExp(`^${pattern.replace(/:[A-Za-z]+/g, "([^/]+)")}$`),
		methods,
	}));

	async function handleApi(request: Request, url: URL): Promise<Response> {
		for (const route of routes) {
			const match = route.regex.exec(url.pathname);
			if (!match) continue;
			const handler = route.methods[request.method];
			if (!handler) return json({ error: "Method not allowed" }, 405);
			try {
				// A new version on trial may go back to the data from before it: what you do meanwhile waits for the outcome.
				if (request.method !== "GET" && url.pathname !== "/api/login") await service.updater?.settled;
				return await handler(request, url, match.slice(1).map(decodeURIComponent));
			} catch (error) {
				return errorResponse(error);
			}
		}
		return json({ error: "Not found" }, 404);
	}

	/** The web app frames the MCP sandbox and nothing else, so an app cannot turn its frame into another page. */
	function webPolicy({ hostname }: URL): string {
		const port = service.sandbox?.port;
		const names = [hostname, "*.localhost"];
		const sandbox = port ? names.map((name) => `http://${name}:${port} https://${name}:${port}`) : [];
		// The custom UI's view runs beside the chat, from /ui/ on this origin.
		const frames = [...(service.ui.dir ? ["'self'"] : []), ...sandbox].join(" ") || "'none'";
		return `frame-src ${frames}; frame-ancestors 'self'; object-src 'none'; base-uri 'self'`;
	}

	/**
	 * The custom UI's files, behind the same login as the API: only files inside its folder, only the types a page
	 * needs. Never dotfiles, never `.ts` (state.ts is the daemon's code), never `..` or a link out of the folder.
	 */
	function serveUi(url: URL): Response {
		const dir = service.ui.dir;
		if (!dir || !existsSync(dir)) return json({ error: "This assistant has no custom UI" }, 404);
		let relative: string;
		try {
			relative = decodeURIComponent(url.pathname.slice("/ui/".length)) || "index.html";
		} catch {
			return json({ error: "Bad path" }, 400);
		}
		const parts = relative.split("/");
		if (parts.some((part) => part === "" || part.startsWith(".") || part.includes("\\"))) {
			return json({ error: "Not found" }, 404);
		}
		const type = extname(relative).toLowerCase();
		if (!UI_TYPES.has(type)) return json({ error: "Not found" }, 404);
		const path = resolve(dir, relative);
		if (!existsSync(path) || !statSync(path).isFile() || !realpathSync(path).startsWith(`${realpathSync(dir)}${sep}`)) {
			return json({ error: "Not found" }, 404);
		}
		// The view is your own code: it may only be framed by the web app.
		const page =
			type === ".html"
				? { "content-security-policy": "frame-ancestors 'self'; object-src 'none'; base-uri 'self'" }
				: {};
		return new Response(Bun.file(path), {
			headers: { "cache-control": "no-cache", "x-content-type-options": "nosniff", ...page },
		});
	}

	/** A file an action stored (an image the AI made): named by its hash, so it never changes. */
	function serveUiFile(url: URL): Response {
		const match = FILE_REF.exec(url.pathname);
		const path = match && join(service.ui.filesDir, match[1]!);
		if (!path || !existsSync(path)) return json({ error: "Not found" }, 404);
		const type = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[
			path.slice(path.lastIndexOf(".") + 1) as "png"
		];
		return new Response(Bun.file(path), {
			headers: {
				"content-type": type,
				"cache-control": "private, max-age=31536000, immutable",
				"x-content-type-options": "nosniff",
			},
		});
	}

	/** `/tiny.js`, the library of a custom UI's view, built once from `@tiny/core/view`. */
	let viewLibrary: Promise<string> | undefined;
	async function serveViewLibrary(): Promise<Response> {
		viewLibrary ??= Bun.build({
			entrypoints: [join(import.meta.dir, "../../../packages/core/src/view.ts")],
			target: "browser",
			format: "esm",
			minify: true,
		}).then(async (result) => {
			if (!result.success || !result.outputs[0]) throw new Error(result.logs.map(String).join("\n"));
			return result.outputs[0].text();
		});
		try {
			return new Response(await viewLibrary, {
				headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
			});
		} catch (error) {
			viewLibrary = undefined;
			return errorResponse(error);
		}
	}

	async function serveStatic(url: URL): Promise<Response> {
		if (!webDir) {
			return new Response(
				"tiny-assistant daemon is running. The web app is not built: run `make build` (or `bun run web:dev`).",
				{ headers: { "content-type": "text/plain" } },
			);
		}
		let pathname: string;
		try {
			pathname = decodeURIComponent(url.pathname);
		} catch {
			return json({ error: "Bad path" }, 400);
		}
		const path = resolve(webDir, `.${pathname}`);
		if (path.startsWith(`${webDir}${sep}`) && existsSync(path) && statSync(path).isFile()) {
			const immutable = url.pathname.startsWith("/assets/");
			// Every page of the app gets the policy, also /index.html itself, which runs the whole app.
			const page = /\.html?$/i.test(path) ? { "content-security-policy": webPolicy(url) } : {};
			return new Response(Bun.file(path), {
				headers: { "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache", ...page },
			});
		}
		return new Response(Bun.file(join(webDir, "index.html")), {
			headers: { "cache-control": "no-cache", "content-security-policy": webPolicy(url) },
		});
	}

	/** The TUI as one file, so any machine with Bun can run it: `curl -o tiny.js <daemon>/tui.js && bun tiny.js <daemon>`. */
	let tuiBundle: Promise<string> | undefined;
	async function serveTuiBundle(): Promise<Response> {
		tuiBundle ??= Bun.build({
			entrypoints: [join(import.meta.dir, "../../tui/src/main.ts")],
			target: "bun",
			minify: true,
		}).then(async (result) => {
			if (!result.success || !result.outputs[0]) throw new Error(result.logs.map(String).join("\n"));
			return result.outputs[0].text();
		});
		try {
			return new Response(await tuiBundle, {
				headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
			});
		} catch (error) {
			tuiBundle = undefined;
			return errorResponse(error);
		}
	}

	function send(ws: ServerWebSocket<SocketData>, message: ServerMessage): void {
		ws.send(JSON.stringify(message));
	}

	async function onMessage(ws: ServerWebSocket<SocketData>, message: ClientMessage): Promise<void> {
		switch (message.t) {
			case "hello":
				ws.data.client = `${message.client}${message.name ? `:${message.name}` : ""}`;
				send(ws, { t: "state", state: service.state() });
				return;
			case "subscribe": {
				const id = message.sessionId;
				if (ws.data.follows.has(id)) return;
				// Each subscribe owns one entry. A later unsubscribe/subscribe replaces it, so a follow that resolves after
				// being superseded stops itself instead of leaking a second listener on this socket.
				const entry: Follow = { stop: undefined };
				ws.data.follows.set(id, entry);
				const current = () => ws.data.follows.get(id) === entry;
				let follow: Awaited<ReturnType<AssistantService["follow"]>>;
				try {
					follow = await service.follow(id, (update) => {
						if (!current()) return;
						if (update.t === "ops") send(ws, { t: "ops", sessionId: id, ops: update.ops });
						else send(ws, { t: "ended", sessionId: id, reason: update.reason });
					});
				} catch (error) {
					if (current()) ws.data.follows.delete(id);
					throw error;
				}
				if (!current()) {
					follow.stop();
					return;
				}
				entry.stop = follow.stop;
				send(ws, { t: "view", sessionId: id, value: follow.value });
				return;
			}
			case "unsubscribe":
				ws.data.follows.get(message.sessionId)?.stop?.();
				ws.data.follows.delete(message.sessionId);
				return;
			case "send":
				await service.updater?.settled;
				await service.send(
					message.sessionId,
					message.text,
					message.mode ?? "followUp",
					message.requestId,
					message.attachments ?? [],
				);
				return;
			case "abort":
				await service.abort(message.sessionId);
				return;
			case "ping":
				send(ws, { t: "pong" });
				return;
		}
	}

	const server = Bun.serve<SocketData>({
		hostname: config.host,
		port: config.port,
		// Uploads: several files of up to `maxUploadBytes` each in one request.
		maxRequestBodySize: Math.max(128 * 1024 * 1024, config.maxUploadBytes * 4),
		idleTimeout: 120,
		async fetch(request, server) {
			const url = new URL(request.url);
			const address = server.requestIP(request)?.address;
			const auth = authorize(config, request, address, guard);
			if (!auth.ok) {
				// The web app's own files hold no secret, and its sign-in screen is one of them: they load without the token.
				const appFile =
					auth.status === 401 &&
					(request.method === "GET" || request.method === "HEAD") &&
					!url.pathname.startsWith("/api/") &&
					url.pathname !== "/ws" &&
					url.pathname !== "/tui.js" &&
					!isUiPath(url.pathname) &&
					!url.searchParams.has("token");
				return appFile ? serveStatic(url) : json({ error: auth.reason }, auth.status);
			}

			if (url.pathname === "/ws") {
				const upgraded = server.upgrade(request, {
					data: { follows: new Map(), client: "unknown", login: auth.login },
				});
				return upgraded ? (undefined as unknown as Response) : json({ error: "Expected a WebSocket" }, 400);
			}
			if (url.pathname.startsWith("/api/")) return handleApi(request, url);
			if (url.pathname === "/tui.js") return serveTuiBundle();
			if (url.pathname === "/tiny.js") return serveViewLibrary();
			if (url.pathname === "/tiny.css") return serveFile(TINY_CSS, "text/css; charset=utf-8");
			if (url.pathname.startsWith("/ui/")) return serveUi(url);
			if (url.pathname.startsWith("/ui-files/")) return serveUiFile(url);
			if (config.token && url.searchParams.get("token") === config.token) {
				// Opening the web app once with ?token= remembers it in a cookie, so the phone needs no login screen.
				url.searchParams.delete("token");
				return new Response(null, {
					status: 302,
					headers: { location: `${url.pathname}${url.search}`, "set-cookie": tokenCookie(request, url) },
				});
			}
			return serveStatic(url);
		},
		websocket: {
			idleTimeout: 120,
			perMessageDeflate: true,
			open(ws) {
				ws.subscribe(ALL);
			},
			async message(ws, raw) {
				let message: ClientMessage;
				try {
					message = JSON.parse(String(raw)) as ClientMessage;
				} catch {
					send(ws, { t: "error", message: "Bad JSON" });
					return;
				}
				try {
					await onMessage(ws, message);
				} catch (error) {
					const sessionId = "sessionId" in message ? message.sessionId : undefined;
					send(ws, { t: "error", message: error instanceof Error ? error.message : String(error), sessionId });
				}
			},
			close(ws) {
				for (const entry of ws.data.follows.values()) entry.stop?.();
				ws.data.follows.clear();
			},
		},
	});

	if (Object.keys(config.mcpServers).length > 0) {
		try {
			const sandbox = new Sandbox(config);
			service.sandbox = sandbox;
			service.onClose(() => void sandbox.stop());
		} catch (error) {
			console.warn(`[mcp] no apps in the chat: cannot listen on server.sandboxPort ${config.sandboxPort}: ${error}`);
		}
	}

	service.onSessionsChanged(() => {
		const message: ServerMessage = { t: "sessions", sessions: service.sessions(), projects: service.db.projects() };
		server.publish(ALL, JSON.stringify(message));
	});
	service.onClose(
		service.updater?.onChange(() => {
			const message: ServerMessage = { t: "update", update: service.updater?.state() ?? null };
			server.publish(ALL, JSON.stringify(message));
		}) ?? (() => {}),
	);
	service.onRegistryChanged(() => {
		const message: ServerMessage = {
			t: "registry",
			workflows: service.workflows.list(),
			tools: service.tools(),
			mcp: service.mcp.list(),
			models: service.modelList,
			engines: service.engineList(),
			ui: service.ui.info(),
		};
		server.publish(ALL, JSON.stringify(message));
	});

	return server;
}
