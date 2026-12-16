/**
 * Where the apps of MCP servers run (MCP Apps views). An app is a web page from the server, so it must not share the web
 * app's origin: it is served here, on a port of its own, and the web app shows it in an iframe. Each app comes with a
 * content security policy made from the hosts its server declares, and the web app frames nothing but this port, so an
 * app cannot leave for a page elsewhere either.
 *
 * A port alone is not enough: browsers share cookies between the ports of a host. On this machine, every server gets a
 * site of its own (`mcp-….localhost`), with its own storage. Under any other name (the tailnet's) there are no such
 * sites, so apps run without an origin (`sandbox` without `allow-same-origin`): they share nothing, but they have no
 * storage that lasts and cannot start module workers.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Server } from "bun";
import { hostnameOf, isAllowedHost, isTrustedAddress } from "../auth.ts";
import type { Config } from "../config.ts";

/** The hosts a view may use, as its server declares them (`_meta.ui.csp`). */
export type ViewCsp = {
	connectDomains?: string[];
	resourceDomains?: string[];
	frameDomains?: string[];
	baseUriDomains?: string[];
};

/** An origin, perhaps with a wildcard: nothing that could end the directive and start another. */
const ORIGIN = /^(https?|wss?):\/\/(\*\.)?[a-z0-9.-]+(:(\d+|\*))?\/?$/i;

function origins(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && ORIGIN.test(item));
}

const hasOwnSite = (host: string) => /^mcp-[0-9a-f]+\.localhost$/.test(host);

/** `host` is the name the app is opened under. Only pages of this machine may embed it. */
export function appPolicy(csp: ViewCsp, host: string): string {
	const embedders = hasOwnSite(host) ? ["localhost", "127.0.0.1", "[::1]"] : [host];
	const resources = origins(csp.resourceDomains);
	const list = (...sources: string[]) => sources.join(" ");
	const orNone = (sources: string[]) => (sources.length > 0 ? sources.join(" ") : "'none'");
	return [
		`sandbox allow-scripts allow-forms${hasOwnSite(host) ? " allow-same-origin" : ""}`,
		"default-src 'none'",
		// The code is the server's anyway: where it comes from inside the page changes nothing.
		`script-src ${list("'self'", "'unsafe-inline'", "'unsafe-eval'", "data:", "blob:", ...resources)}`,
		`worker-src ${list("'self'", "data:", "blob:", ...resources)}`,
		`style-src ${list("'self'", "'unsafe-inline'", "data:", "blob:", ...resources)}`,
		`img-src ${list("'self'", "data:", "blob:", ...resources)}`,
		`media-src ${list("'self'", "data:", "blob:", ...resources)}`,
		`font-src ${list("'self'", "data:", "blob:", ...resources)}`,
		`connect-src ${list("data:", "blob:", ...origins(csp.connectDomains))}`,
		`frame-src ${orNone(origins(csp.frameDomains))}`,
		`base-uri ${list("'self'", ...origins(csp.baseUriDomains))}`,
		"form-action 'none'",
		"object-src 'none'",
		`frame-ancestors ${embedders.map((name) => `http://${name}:* https://${name}:*`).join(" ")}`,
	].join("; ");
}

/** Without an origin, a page has no storage, and even asking for it fails. */
const STORAGE = `<script>for (const name of ["localStorage", "sessionStorage"]) { const items = new Map(); Object.defineProperty(window, name, { value: { get length() { return items.size }, key: (i) => [...items.keys()][i] ?? null, getItem: (k) => items.get(String(k)) ?? null, setItem: (k, v) => void items.set(String(k), String(v)), removeItem: (k) => void items.delete(String(k)), clear: () => items.clear() } }); }</script>`;

function withStorage(html: string): string {
	const head = /<head[^>]*>/i.exec(html)?.[0] ?? /<html[^>]*>/i.exec(html)?.[0] ?? /<!doctype[^>]*>/i.exec(html)?.[0];
	return head ? html.replace(head, () => head + STORAGE) : STORAGE + html;
}

/** The site of a server's apps: the same after a restart, so what they store there lasts. `target`: what it points at. */
export function siteOf(name: string, target: string): string {
	return `mcp-${createHash("sha256")
		.update(JSON.stringify([name, target]))
		.digest("hex")
		.slice(0, 16)}`;
}

/** Apps kept for browsers to fetch; a chat that is opened again publishes its apps again. */
const MAX_APPS = 200;

export class Sandbox {
	readonly #apps = new Map<string, { html: string; csp: ViewCsp }>();
	readonly #secret = randomBytes(32);
	readonly #server: Server<undefined>;

	constructor(config: Config) {
		this.#server = Bun.serve({
			hostname: config.host,
			port: config.sandboxPort,
			fetch: (request, server) => {
				const host = request.headers.get("host") ?? "";
				const trusted = config.allowAnyNetwork || isTrustedAddress(server.requestIP(request)?.address);
				const name = hostnameOf(host);
				if (!trusted || !isAllowedHost(config, host) || !/^[a-z0-9.-]+$/.test(name))
					return new Response("Forbidden", { status: 403 });
				return this.#answer(new URL(request.url).pathname, name);
			},
		});
	}

	get port(): number | null {
		return this.#server.port ?? null;
	}

	/** Make an app available at `/<key>`; nobody can guess the key. */
	publish(html: string, csp: ViewCsp): string {
		const key = createHmac("sha256", this.#secret)
			.update(JSON.stringify([html, csp]))
			.digest("base64url");
		this.#apps.delete(key);
		this.#apps.set(key, { html, csp });
		for (const oldest of this.#apps.keys()) {
			if (this.#apps.size <= MAX_APPS) break;
			this.#apps.delete(oldest);
		}
		return key;
	}

	async stop(): Promise<void> {
		await this.#server.stop(true);
	}

	#answer(path: string, host: string): Response {
		const app = this.#apps.get(path.slice(1));
		if (!app) return new Response("Not found", { status: 404 });
		return new Response(hasOwnSite(host) ? app.html : withStorage(app.html), {
			headers: {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy": appPolicy(app.csp, host),
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
				// Map servers and others want to know who asks. The name of a tailnet machine is nobody's business.
				"referrer-policy": hasOwnSite(host) ? "strict-origin" : "no-referrer",
			},
		});
	}
}
