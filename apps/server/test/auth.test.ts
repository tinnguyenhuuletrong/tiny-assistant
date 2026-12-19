import { describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { authorize, isAllowedHost, isTrustedAddress, MAX_FAILURES, TokenGuard } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";

describe("auth", () => {
	test("trusts loopback and the tailnet only", () => {
		expect(isTrustedAddress("127.0.0.1")).toBe(true);
		expect(isTrustedAddress("::1")).toBe(true);
		expect(isTrustedAddress("::ffff:127.0.0.1")).toBe(true);
		expect(isTrustedAddress("100.101.102.103")).toBe(true);
		expect(isTrustedAddress("100.128.0.1")).toBe(false);
		expect(isTrustedAddress("192.168.1.10")).toBe(false);
		expect(isTrustedAddress("fd7a:115c:a1e0::1")).toBe(true);
	});

	test("token and Tailscale identity", () => {
		const config = { ...parseConfig(""), token: "secret", allowedLogins: ["me@example.com"] };
		const request = (headers: Record<string, string> = {}, url = "http://x/api/state") => new Request(url, { headers });
		expect(authorize(config, request(), "127.0.0.1")).toMatchObject({ ok: false, status: 401 });
		expect(authorize(config, request({ authorization: "Bearer secret" }), "127.0.0.1").ok).toBe(true);
		expect(authorize(config, request({}, "http://x/ws?token=secret"), "100.64.0.9").ok).toBe(true);
		expect(authorize(config, request({ "tailscale-user-login": "me@example.com" }), "127.0.0.1").ok).toBe(true);
		expect(authorize(config, request({ "tailscale-user-login": "other@example.com" }), "127.0.0.1")).toMatchObject({
			ok: false,
			status: 403,
		});
		expect(authorize(config, request({ authorization: "Bearer secret" }), "8.8.8.8")).toMatchObject({ ok: false });
		// The Tailscale header only counts from loopback (tailscale serve); a tailnet peer cannot forge it.
		expect(authorize(config, request({ "tailscale-user-login": "me@example.com" }), "100.64.0.9")).toMatchObject({
			ok: false,
			status: 401,
		});
	});

	test("browser requests from other sites cannot drive the daemon", () => {
		const config = parseConfig("");
		const post = (headers: Record<string, string>) =>
			new Request("http://127.0.0.1:7777/api/sessions", {
				method: "POST",
				headers: { host: "127.0.0.1:7777", ...headers },
			});
		expect(authorize(config, post({ origin: "https://evil.example" }), "127.0.0.1")).toMatchObject({
			ok: false,
			status: 403,
		});
		expect(authorize(config, post({ origin: "null" }), "127.0.0.1")).toMatchObject({ ok: false });
		expect(authorize(config, post({ origin: "http://127.0.0.1:7777" }), "127.0.0.1").ok).toBe(true); // the web app
		// Another site on another local port is not us; a proxy that passes its own Host has an origin that matches.
		expect(authorize(config, post({ origin: "http://localhost:5173" }), "127.0.0.1")).toMatchObject({ ok: false });
		const proxied = new Request("http://localhost:5173/api/sessions", {
			method: "POST",
			headers: { host: "localhost:5173", origin: "http://localhost:5173" },
		});
		expect(authorize(config, proxied, "127.0.0.1").ok).toBe(true);
		// Anyone can publish a page on *.ts.net (Tailscale Funnel): only our own name counts.
		expect(authorize(config, post({ origin: "https://evil.other-tailnet.ts.net" }), "127.0.0.1")).toMatchObject({
			ok: false,
			status: 403,
		});
		const served = new Request("https://mac.tail1234.ts.net/api/sessions", {
			method: "POST",
			headers: { host: "mac.tail1234.ts.net", origin: "https://mac.tail1234.ts.net" },
		});
		expect(authorize(config, served, "127.0.0.1").ok).toBe(true);
		const withPublicUrl = parseConfig("server: { publicUrl: https://mac.tail1234.ts.net }");
		expect(authorize(withPublicUrl, post({ origin: "https://mac.tail1234.ts.net" }), "127.0.0.1").ok).toBe(true);
		expect(authorize(config, post({}), "127.0.0.1").ok).toBe(true); // TUI, curl: no Origin
		const ws = new Request("http://127.0.0.1:7777/ws", {
			headers: { host: "127.0.0.1:7777", upgrade: "websocket", origin: "https://evil.example" },
		});
		expect(authorize(config, ws, "127.0.0.1")).toMatchObject({ ok: false, status: 403 });
		// Reading is fine cross-origin (the browser withholds the response), but not through a rebound DNS name.
		const rebound = new Request("http://evil.example:7777/api/state", { headers: { host: "evil.example:7777" } });
		expect(authorize(config, rebound, "127.0.0.1")).toMatchObject({ ok: false, status: 403 });
		for (const host of ["127.0.0.1:7777", "localhost:7777", "mac-mini.tail1234.ts.net", "[::1]:7777"]) {
			const get = new Request(`http://${host}/api/state`, { headers: { host } });
			expect(authorize(config, get, "127.0.0.1").ok).toBe(true);
		}
	});

	test("Host: this machine's own names, but not any .local or single-label name (LAN DNS rebinding)", () => {
		const config = parseConfig("access: { allowedHosts: [nas] }");
		const own = ["mac-mini.local", "mac-mini", "mac-mini.local"];
		for (const host of ["mac-mini:7777", "mac-mini.local:7777", "nas", "x.tail1234.ts.net", "100.64.0.1"])
			expect(isAllowedHost(config, host, own)).toBe(true);
		for (const host of ["evil.local:7777", "evil:7777", "evil.example"])
			expect(isAllowedHost(config, host, own)).toBe(false);
	});

	test("allowedLogins also holds for tailnet clients that carry no login", () => {
		const config = { ...parseConfig(""), allowedLogins: ["me@example.com"] };
		const request = (headers: Record<string, string> = {}) => new Request("http://x/api/state", { headers });
		// A tailnet peer straight to the daemon (server.host: 0.0.0.0), and `tailscale serve` without a login.
		expect(authorize(config, request(), "100.64.0.9")).toMatchObject({ ok: false, status: 403 });
		expect(authorize(config, request({ "x-forwarded-for": "100.64.0.9" }), "127.0.0.1")).toMatchObject({
			ok: false,
			status: 403,
		});
		expect(authorize(config, request({ "tailscale-user-login": "me@example.com" }), "127.0.0.1").ok).toBe(true);
		expect(authorize(config, request(), "127.0.0.1").ok).toBe(true); // this machine: the TUI, a local browser
		// With a token, other clients may use it.
		const withToken = { ...config, token: "secret" };
		const bearer = { authorization: "Bearer secret" };
		expect(authorize(withToken, request(bearer), "100.64.0.9").ok).toBe(true);
	});

	test("wrong tokens: compared in constant time, and a client that keeps guessing must wait", () => {
		const config = { ...parseConfig(""), token: "secret" };
		const guard = new TokenGuard();
		const guess = (token: string, address = "100.64.0.9") =>
			authorize(
				config,
				new Request("http://x/api/state", { headers: { authorization: `Bearer ${token}` } }),
				address,
				guard,
			);
		for (let i = 0; i < MAX_FAILURES; i++) expect(guess(`wrong-${i}`)).toMatchObject({ ok: false, status: 401 });
		expect(guess("secret")).toMatchObject({ ok: false, status: 429 }); // even the right one, for a while
		expect(guess("secret", "100.64.0.10").ok).toBe(true); // other clients are not held up
		expect(guard.blocked("100.64.0.9", Date.now() + 61_000)).toBe(false);
		expect(guess("secret").ok).toBe(true);
	});

	test("nobody can lock the owner out: no token, this machine, and other sites' pages are not guesses", () => {
		const config = { ...parseConfig(""), token: "secret" };
		const guard = new TokenGuard();
		const send = (address: string, headers: Record<string, string> = {}, url = "http://x/api/state") =>
			authorize(config, new Request(url, { headers }), address, guard);
		for (let i = 0; i < MAX_FAILURES * 2; i++) {
			expect(send("100.64.0.9")).toMatchObject({ status: 401 }); // no token at all (an <img> of a web page)
			expect(send("127.0.0.1", {}, "http://x/api/state?token=wrong")).toMatchObject({ status: 401 }); // this machine
			const crossSite = { "sec-fetch-site": "cross-site", "x-forwarded-for": "100.64.0.9" };
			expect(send("127.0.0.1", crossSite, "http://x/a?token=wrong")).toMatchObject({ status: 401 });
		}
		expect(send("100.64.0.9", { authorization: "Bearer secret" }).ok).toBe(true);
		expect(send("127.0.0.1", { authorization: "Bearer secret" }).ok).toBe(true);
	});

	test("the Host check knows this machine's real name", () => {
		const name = hostname().toLowerCase();
		expect(isAllowedHost(parseConfig(""), `${name}:7777`)).toBe(true);
		expect(isAllowedHost(parseConfig(""), `${name.split(".")[0]}.local:7777`)).toBe(true);
	});
});
