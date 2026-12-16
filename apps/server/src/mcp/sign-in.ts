/**
 * Signing in to an MCP server (OAuth) in the user's browser. `start` gives the login page's address; the browser comes
 * back to `MCP_CALLBACK_PATH` with a code, or the user pastes the address it came back to, and `finish` trades the code
 * for tokens. Each sign-in has a random `state` that works once and expires.
 */
import {
	completeMcpSignIn,
	type McpSignInOptions,
	type McpSignInRedirect,
	responseFromRedirectUrl,
	startMcpSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { chooseClient, explainSignInError } from "./client-id.ts";
import type { McpConnection } from "./connection.ts";

export const MCP_CALLBACK_PATH = "/api/mcp/oauth/callback";

const EXPIRES_MS = 10 * 60_000;

type Pending = {
	connection: McpConnection;
	options: McpSignInOptions;
	authorization: McpSignInRedirect;
	expiresAt: number;
};

export class McpSignIns {
	readonly #pending = new Map<string, Pending>();

	/** The page to open in the browser; none when the stored login still works and the server is connected again. */
	async start(connection: McpConnection, redirectUrl: string): Promise<string | undefined> {
		const client = connection.oauth;
		if (!client)
			throw new Error(`"${connection.name}" has no sign-in: it is a local program or has its own login header`);
		const options = { ...client, redirectUrl, ...(connection.challenge ? { challenge: connection.challenge } : {}) };
		const authorization = await chooseClient(client, connection.clientChoice, redirectUrl, connection.challenge)
			.then(() => startMcpSignIn(options))
			.catch((error) => {
				throw explainSignInError(error, redirectUrl);
			});
		if (authorization.kind === "authorized") {
			await connection.signedIn();
			return undefined;
		}
		const now = Date.now();
		for (const [state, other] of this.#pending) {
			// The server's login holds the secrets of its latest sign-in only.
			if (other.expiresAt < now || other.options.serverUrl === options.serverUrl) this.#pending.delete(state);
		}
		this.#pending.set(authorization.state, { connection, options, authorization, expiresAt: now + EXPIRES_MS });
		return authorization.authorizationUrl;
	}

	/** `address` is where the browser came back to, with the code or an error. */
	async finish(address: string): Promise<McpConnection> {
		const state = URL.canParse(address.trim()) ? new URL(address.trim()).searchParams.get("state") : null;
		const pending = this.#pending.get(state ?? "");
		this.#pending.delete(state ?? "");
		if (!pending || pending.expiresAt < Date.now()) {
			throw new Error("This sign-in is unknown, finished, or older than 10 minutes. Start it again.");
		}
		const { connection, options, authorization } = pending;
		const response = responseFromRedirectUrl(address, authorization);
		await completeMcpSignIn({ ...options, authorization, response });
		await connection.signedIn();
		return connection;
	}
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** What the browser shows after the login page. It runs nothing and loads nothing. */
export function callbackPage(title: string, text: string, status: number): Response {
	const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:20vh auto;padding:0 1.5rem}h1{font-size:1.25rem}</style>
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></html>`;
	return new Response(html, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
		},
	});
}
