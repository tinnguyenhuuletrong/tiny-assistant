/**
 * Where the charts of MCP servers run (MCP Apps views). A view is a web page from the server, so it must not share the
 * web app's origin: it runs in an iframe of the one page served here, on a port of its own. That page has no powers; it
 * passes messages between the web app and the view, and its content security policy, which the view inherits, decides
 * what the view may load. Following the MCP Apps specification 2026-01-26, "Sandbox proxy".
 *
 * The view's own frame has no origin (no `allow-same-origin`): browsers share cookies between the ports of a host, so a
 * view could otherwise read those of any web app on this machine, and views of different servers would share storage.
 * Views that use `localStorage` get one that lasts as long as they do.
 */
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

/** `host` is the machine's name as the browser knows it; only pages of that machine may embed the sandbox. */
export function sandboxPolicy(csp: ViewCsp, host: string): string {
	const resources = origins(csp.resourceDomains);
	const list = (...sources: string[]) => sources.join(" ");
	const orNone = (sources: string[]) => (sources.length > 0 ? sources.join(" ") : "'none'");
	return [
		"default-src 'none'",
		`script-src ${list("'self'", "'unsafe-inline'", ...resources)}`,
		`style-src ${list("'self'", "'unsafe-inline'", ...resources)}`,
		`img-src ${list("'self'", "data:", "blob:", ...resources)}`,
		`media-src ${list("'self'", "data:", "blob:", ...resources)}`,
		`font-src ${list("'self'", "data:", ...resources)}`,
		`connect-src ${orNone(origins(csp.connectDomains))}`,
		// Also keeps the view from leaving for another page, with what it knows in the address.
		`frame-src ${orNone(origins(csp.frameDomains))}`,
		`base-uri ${list("'self'", ...origins(csp.baseUriDomains))}`,
		"form-action 'none'",
		"object-src 'none'",
		`frame-ancestors http://${host}:* https://${host}:*`,
	].join("; ");
}

const PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>MCP view</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden } iframe { display: block; border: 0; width: 100%; height: 100% }</style>
</head>
<body>
<script>
const host = window.parent;
let view;
const storage = "<script>for (const name of ['localStorage', 'sessionStorage']) { const items = new Map(); Object.defineProperty(window, name, { value: { get length() { return items.size }, key: (i) => [...items.keys()][i] ?? null, getItem: (k) => items.get(String(k)) ?? null, setItem: (k, v) => void items.set(String(k), String(v)), removeItem: (k) => void items.delete(String(k)), clear: () => items.clear() } }); }<\\/script>";
window.addEventListener("message", (event) => {
	const message = event.data;
	const method = String((message && message.method) || "");
	if (event.source === host) {
		if (method !== "ui/notifications/sandbox-resource-ready") {
			if (view) view.contentWindow.postMessage(message, "*");
		} else if (!view) {
			view = document.createElement("iframe");
			view.setAttribute("sandbox", "allow-scripts allow-forms");
			const html = String(message.params.html);
			const head = /<head[^>]*>/i.exec(html);
			view.srcdoc = head ? html.replace(head[0], () => head[0] + storage) : html;
			document.body.append(view);
		}
	} else if (view && event.source === view.contentWindow && !method.startsWith("ui/notifications/sandbox-")) {
		host.postMessage(message, "*");
	}
});
host.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, "*");
</script>
</body>
</html>
`;

/** Serve the sandbox page. Nothing in it is private, so it asks for no token. */
export function startSandbox(config: Config): Server<undefined> {
	return Bun.serve({
		hostname: config.host,
		port: config.sandboxPort,
		fetch(request, server) {
			const host = request.headers.get("host") ?? "";
			const trusted = config.allowAnyNetwork || isTrustedAddress(server.requestIP(request)?.address);
			const name = hostnameOf(host);
			if (!trusted || !isAllowedHost(config, host) || !/^[a-z0-9.-]+$/.test(name))
				return new Response("Forbidden", { status: 403 });
			const url = new URL(request.url);
			if (url.pathname !== "/") return new Response("Not found", { status: 404 });
			let csp: ViewCsp = {};
			try {
				csp = (JSON.parse(url.searchParams.get("csp") ?? "{}") as ViewCsp | null) ?? {};
			} catch {
				// Nothing declared: the strictest policy.
			}
			return new Response(PAGE, {
				headers: {
					"content-type": "text/html; charset=utf-8",
					"content-security-policy": sandboxPolicy(csp, name),
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
					"referrer-policy": "no-referrer",
				},
			});
		},
	});
}
