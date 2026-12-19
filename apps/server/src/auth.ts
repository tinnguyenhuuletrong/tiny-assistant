/**
 * Who may talk to the daemon. It is meant to sit on a home machine reachable over Tailscale:
 *
 * - Network: loopback and tailnet addresses (100.64.0.0/10, fd7a:115c:a1e0::/48) only, unless
 *   `access.allowAnyNetwork: true`. `tailscale serve` proxies from loopback, so it passes.
 * - Host: the `Host` header must name this machine (an IP, localhost, this machine's own name, a `*.ts.net` name, or
 *   `access.allowedHosts`), which defeats DNS rebinding. Other `.local` and single-label names are refused: anyone on
 *   the local network can answer for those.
 * - Origin: requests that change something, and WebSocket upgrades, must come from the daemon's own origin (the
 *   request's `Host`, `server.publicUrl`, or `access.allowedOrigins`) when a browser sends them. Without this, any web
 *   page could drive the agent through 127.0.0.1. Non-browser clients (the TUI, curl) send no Origin.
 * - Identity: behind `tailscale serve`, requests carry `Tailscale-User-Login`. It is trusted only on connections from
 *   loopback (where `tailscale serve` connects from); `access.allowedLogins` restricts it. With `allowedLogins` set, a
 *   client that is not this machine (a tailnet peer, or `tailscale serve` without a login) needs an allowed login or
 *   the token.
 * - Token: with `TINY_TOKEN` set, every request must carry it (Bearer header, `?token=`, or the `tiny_token` cookie),
 *   except an allowed Tailscale login, and the page a browser returns to from the login of an MCP server: coming from
 *   another site, it does not send the cookie. That page needs the one-time `state` of a sign-in instead. Wrong tokens
 *   from clients other than this machine are counted per client: after `MAX_FAILURES`, that client waits `BLOCK_MS`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import type { Config } from "./config.ts";
import { MCP_CALLBACK_PATH } from "./mcp/sign-in.ts";

function ipv4ToInt(ip: string): number | undefined {
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
	return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function isLoopback(address: string | undefined): boolean {
	if (!address) return false;
	const ip = address.replace(/^::ffff:/, "");
	return ip === "::1" || ip.startsWith("127.");
}

export function isTrustedAddress(address: string | undefined): boolean {
	if (!address) return false;
	if (isLoopback(address)) return true;
	const ip = address.replace(/^::ffff:/, "");
	const v4 = ipv4ToInt(ip);
	if (v4 !== undefined) {
		// 100.64.0.0/10: Tailscale's CGNAT range.
		return v4 >>> 22 === ipv4ToInt("100.64.0.0")! >>> 22;
	}
	return ip.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

/** The hostname of a `Host` header or URL authority, lowercased, without port or IPv6 brackets. */
export function hostnameOf(authority: string): string {
	const value = authority.trim().toLowerCase();
	if (value.startsWith("[")) return value.slice(1, value.indexOf("]"));
	const colons = value.split(":").length - 1;
	return colons === 1 ? value.slice(0, value.indexOf(":")) : value;
}

/** This machine's own names: its hostname, the first label of it (the MagicDNS short name), and `<label>.local`. */
function ownNames(): string[] {
	const full = hostname().toLowerCase();
	const label = full.split(".")[0] ?? full;
	return [full, label, `${label}.local`];
}

/**
 * Whether a `Host` header names this machine. DNS rebinding needs a name that the attacker can point at this machine.
 * IP literals, `localhost`, and `*.ts.net` (only Tailscale answers for those) are safe. Any other `.local` or
 * single-label name can be answered by anyone on the local network (mDNS, LLMNR, search domains), so only this
 * machine's own name and `access.allowedHosts` are accepted.
 */
export function isAllowedHost(config: Config, host: string | null, own: readonly string[] = ownNames()): boolean {
	if (!host) return true;
	const name = hostnameOf(host);
	if (config.allowedHosts.includes(name) || own.includes(name)) return true;
	if (name === "localhost" || name.endsWith(".localhost")) return true;
	if (ipv4ToInt(name) !== undefined || name.includes(":")) return true;
	return name.endsWith(".ts.net");
}

/**
 * Whether a browser `Origin` may make state-changing requests: the daemon's own origin (the one the request is
 * addressed to), or one listed in `access.allowedOrigins` (which holds `server.publicUrl`). Other `*.ts.net` names are
 * other people's: anyone can publish a page there with Tailscale Funnel. The MCP sandbox (another port) is not ours
 * either: it runs other people's pages.
 */
export function isAllowedOrigin(config: Config, origin: string, host: string | null): boolean {
	if (config.allowedOrigins.includes(origin)) return true;
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false; // includes "null" (sandboxed iframes, file://)
	}
	return host !== null && url.host.toLowerCase() === host.trim().toLowerCase();
}

function tokenOf(request: Request): string | undefined {
	const header = request.headers.get("authorization");
	if (header?.startsWith("Bearer ")) return header.slice(7);
	const url = new URL(request.url);
	const query = url.searchParams.get("token");
	if (query) return query;
	const cookie = request.headers.get("cookie");
	return cookie?.match(/(?:^|;\s*)tiny_token=([^;]+)/)?.[1];
}

/** Compares in constant time: both sides are hashed first, so their lengths do not show either. */
function sameToken(given: string | undefined, expected: string): boolean {
	if (given === undefined) return false;
	const digest = (value: string) => createHash("sha256").update(value).digest();
	return timingSafeEqual(digest(given), digest(expected));
}

/** Wrong tokens in a row before a client must wait. */
export const MAX_FAILURES = 10;
/** How long a client waits after `MAX_FAILURES` wrong tokens. */
export const BLOCK_MS = 60_000;

/** Counts wrong tokens per client, so a short token cannot be guessed by trying many. */
export class TokenGuard {
	readonly #failures = new Map<string, { count: number; until: number }>();

	/** Whether `client` must wait; the time it waits is over once this says false. */
	blocked(client: string, now = Date.now()): boolean {
		const entry = this.#failures.get(client);
		if (!entry || entry.until === 0) return false;
		if (entry.until > now) return true;
		this.#failures.delete(client);
		return false;
	}

	failed(client: string, now = Date.now()): void {
		const count = (this.#failures.get(client)?.count ?? 0) + 1;
		this.#failures.set(client, { count, until: count >= MAX_FAILURES ? now + BLOCK_MS : 0 });
	}

	succeeded(client: string): void {
		this.#failures.delete(client);
	}
}

export type AuthResult = { ok: true; login: string | undefined } | { ok: false; status: number; reason: string };

export function authorize(
	config: Config,
	request: Request,
	address: string | undefined,
	guard: TokenGuard = new TokenGuard(),
): AuthResult {
	if (!config.allowAnyNetwork && !isTrustedAddress(address)) {
		return { ok: false, status: 403, reason: "Only loopback and tailnet clients may connect" };
	}
	const host = request.headers.get("host");
	if (!isAllowedHost(config, host)) {
		return {
			ok: false,
			status: 403,
			reason: `Unexpected Host "${host}". Add it to access.allowedHosts in tiny.yaml if it is yours.`,
		};
	}
	const origin = request.headers.get("origin");
	const changes = !["GET", "HEAD", "OPTIONS"].includes(request.method);
	const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
	if ((changes || upgrade) && origin !== null && !isAllowedOrigin(config, origin, host)) {
		return { ok: false, status: 403, reason: `Cross-origin request from ${origin} refused` };
	}
	// Only `tailscale serve` (connecting from loopback) can vouch for a Tailscale identity.
	const loopback = isLoopback(address);
	const login = loopback ? (request.headers.get("tailscale-user-login") ?? undefined) : undefined;
	if (login && config.allowedLogins.length > 0 && !config.allowedLogins.includes(login)) {
		return { ok: false, status: 403, reason: `Tailscale user ${login} is not allowed` };
	}
	const loginAllowed = login !== undefined && config.allowedLogins.includes(login);
	const returning = request.method === "GET" && new URL(request.url).pathname === MCP_CALLBACK_PATH;
	if (loginAllowed || returning) return { ok: true, login };
	// Someone other than this machine: a tailnet peer, or a client of `tailscale serve` (which forwards its address).
	const forwardedFor = loopback ? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() : undefined;
	const remote = !loopback || forwardedFor !== undefined || login !== undefined;
	const restricted = config.allowedLogins.length > 0 && remote;
	if (!config.token) {
		if (!restricted) return { ok: true, login };
		return {
			ok: false,
			status: 403,
			reason: "Only the Tailscale logins of access.allowedLogins may connect (or set TINY_TOKEN for other clients)",
		};
	}
	// Wrong tokens count only for a client other than this machine that sends one, and not for a browser request from
	// another site: a web page could send those (or none at all) in the owner's name, only to lock the owner out.
	const client = forwardedFor ?? address ?? "unknown";
	if (remote && guard.blocked(client)) {
		return { ok: false, status: 429, reason: "Too many wrong tokens: wait a minute and try again" };
	}
	const given = tokenOf(request);
	if (!sameToken(given, config.token)) {
		const guess = remote && given !== undefined && request.headers.get("sec-fetch-site") !== "cross-site";
		if (guess) guard.failed(client);
		return { ok: false, status: 401, reason: "Missing or wrong token" };
	}
	if (remote) guard.succeeded(client);
	return { ok: true, login };
}
