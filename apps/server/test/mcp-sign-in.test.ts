import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantClient } from "@tiny/core";
import { parseConfig } from "../src/config.ts";
import { decryptLogin, encryptLogin } from "../src/mcp/logins.ts";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
import { FakeLogin, type FakeMcp, startFakeMcp } from "./fake-mcp.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

let fx: Fixture;
let service: AssistantService | undefined;
let server: ReturnType<typeof startServer>;
let client: AssistantClient;
let fake: FakeMcp;
let login: FakeLogin;

const info = () => service!.mcp.list()[0]!;
const reaches = (state: string) => until(state, () => info().state === state);
const call = () => service!.mcp.get("fake")!.callTool("echo", { text: "hi" });
const callback = (query: string) => fetch(`http://127.0.0.1:${server.port}/api/mcp/oauth/callback${query}`);

async function open() {
	service = await fx.open({ mcpTiming: { connectMs: 1000 } });
	server = startServer(service);
	const token = fx.config.token ? { token: fx.config.token } : {};
	client = new AssistantClient({ baseUrl: `http://127.0.0.1:${server.port}`, client: "web", ...token });
}

async function close() {
	client.close();
	await server.stop(true);
	await service?.close();
	service = undefined;
}

/** What the browser does: open the login page, agree, and follow it back. */
const browse = async () => fetch((await client.signInToMcpServer("fake")).url!);

beforeEach(() => {
	fx = fixture();
	fake = startFakeMcp();
	login = fake.login = new FakeLogin();
	fx.config.mcpServers = { fake: { kind: "http", url: fake.url } };
});

afterEach(async () => {
	await close();
	await fake.stop();
	fx.cleanup();
});

describe("signing in to an MCP server", () => {
	test("goes through the login page and back, also with a token on the daemon", async () => {
		fx.config.token = "t";
		await open();
		await reaches("sign-in");
		expect(info().signedIn).toBeUndefined();
		const page = await browse();
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("Signed in to fake");
		expect(info()).toMatchObject({ state: "ready", signedIn: "until-restart", tools: 2 });
		expect(await call()).toMatchObject({ content: [{ text: "echo: hi" }] });
		// Only the callback goes without the daemon's token.
		expect((await fetch(`http://127.0.0.1:${server.port}/api/state`)).status).toBe(401);
		expect((await fetch(`http://127.0.0.1:${server.port}/api/mcp/fake/sign-in`, { method: "POST" })).status).toBe(401);
	});

	test("each sign-in works once, and unknown ones do nothing", async () => {
		await open();
		await reaches("sign-in");
		const { url } = await client.signInToMcpServer("fake");
		const back = (await fetch(url!, { redirect: "manual" })).headers.get("location")!;
		expect((await callback("?code=x&state=guessed")).status).toBe(400);
		expect((await callback("")).status).toBe(400);
		expect((await fetch(back)).status).toBe(200);
		const again = await fetch(back);
		expect(again.status).toBe(400);
		expect(await again.text()).toContain("Start it again");
		expect(info().state).toBe("ready");
	});

	test("says when the user declined, without running the server's text", async () => {
		await open();
		await reaches("sign-in");
		login.denies = true;
		const { url } = await client.signInToMcpServer("fake");
		const back = new URL((await fetch(url!, { redirect: "manual" })).headers.get("location")!);
		back.searchParams.set("error_description", "<script>alert(1)</script>");
		const page = await fetch(back);
		expect(page.status).toBe(400);
		expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(await page.text()).not.toContain("<script>");
		expect(info().state).toBe("sign-in");
	});

	test("returns to server.publicUrl with the configured scope, or takes the pasted address", async () => {
		fx.config.publicUrl = "https://mac.tail.ts.net";
		fx.config.mcpServers = { fake: { kind: "http", url: fake.url, oauth: { scope: "query" } } };
		await open();
		await reaches("sign-in");
		const { url } = await client.signInToMcpServer("fake");
		const back = (await fetch(url!, { redirect: "manual" })).headers.get("location")!;
		expect(back).toStartWith("https://mac.tail.ts.net/api/mcp/oauth/callback?");
		expect(login.requests[0]!.get("scope")).toBe("query");
		await expect(client.finishMcpSignIn("not an address")).rejects.toThrow("Start it again");
		expect(await client.finishMcpSignIn(` ${back} `)).toMatchObject({ state: "ready" });
	});

	test("signs out, and asks again when the server ended the login", async () => {
		await open();
		await reaches("sign-in");
		await browse();
		expect(await client.signOutOfMcpServer("fake")).toMatchObject({ state: "sign-in" });
		expect(info().signedIn).toBeUndefined();
		await browse();
		login.revoke();
		await expect(call()).rejects.toThrow();
		await reaches("sign-in");
		expect((await browse()).status).toBe(200);
	});

	test("refreshes once for calls at the same time", async () => {
		await open();
		await reaches("sign-in");
		login.expiresIn = 1; // always due for a refresh
		await browse();
		login.expiresIn = 3600;
		login.refreshes = 0;
		await Promise.all([call(), call(), call()]);
		expect(login.refreshes).toBe(1);
		expect(info().state).toBe("ready");
	});

	test("a call beyond the login's rights fails alone, and the next sign-in asks for them", async () => {
		await open();
		await reaches("sign-in");
		await browse();
		expect(info().wantsSignIn).toBeUndefined();
		fake.forbidden = ["env"];
		const env = () => service!.mcp.get("fake")!.callTool("env", {});
		await expect(env()).rejects.toThrow("needs the user to sign in");
		expect(info()).toMatchObject({ state: "ready", wantsSignIn: true });
		expect(await call()).toHaveProperty("content");
		fake.forbidden = [];
		await browse();
		expect(login.requests.at(-1)!.get("scope")).toContain("admin");
		expect(info().wantsSignIn).toBeUndefined();
		expect(await env()).toHaveProperty("content");
	});

	test("a server that wants a login for some tools only is connected before it", async () => {
		fake.loginFor = ["echo"];
		await open();
		await reaches("ready");
		expect(info().signedIn).toBeUndefined();
		await expect(call()).rejects.toThrow("needs the user to sign in");
		expect(info()).toMatchObject({ state: "ready", wantsSignIn: true });
		expect((await browse()).status).toBe(200);
		expect(await call()).toHaveProperty("content");
		expect(info()).toMatchObject({ state: "ready", signedIn: "until-restart" });
	});

	test("a refused header of tiny.yaml is a failure, not a sign-in", async () => {
		fx.config.mcpServers = { fake: { kind: "http", url: fake.url, headers: { Authorization: "Bearer old" } } };
		await open();
		await reaches("failed");
		expect(info().reason).toContain("refused the Authorization header");
		await expect(client.signInToMcpServer("fake")).rejects.toThrow("has no sign-in");
	});
});

describe("who tiny is to the login server", () => {
	const callbackUrl = () => `http://127.0.0.1:${server.port}/api/mcp/oauth/callback`;
	let files: ReturnType<typeof Bun.serve>;
	let document: Record<string, unknown> | undefined;
	let documentUrl: string;

	beforeEach(() => {
		document = undefined;
		files = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => (document ? Response.json(document) : new Response("no", { status: 404 })),
		});
		documentUrl = fx.config.clientMetadataUrl = `http://127.0.0.1:${files.port}/client.json`;
	});

	afterEach(() => files.stop(true));

	async function openWith(oauth: object) {
		fx.config.mcpServers = { fake: { kind: "http", url: fake.url, oauth } };
		await open();
		await reaches("sign-in");
	}

	const publish = (redirect = callbackUrl()) => {
		document = { client_id: documentUrl, redirect_uris: [redirect] };
	};

	test("registers itself where nothing else is said", async () => {
		await openWith({});
		await browse();
		expect(login.clients).toEqual(["client"]);
	});

	test("an ID and secret of tiny.yaml are used as they are", async () => {
		login.registration = "none";
		await openWith({ clientId: "mine", clientSecret: "s3" });
		expect((await browse()).status).toBe(200);
		expect(login.requests[0]!.get("client_id")).toBe("mine");
		expect(login.requests[0]!.get("redirect_uri")).toBe(callbackUrl());
		expect(login.clients).toEqual(["mine:s3"]);
	});

	test("the metadata document is used where the server takes it, also to refresh", async () => {
		login.registration = "none";
		login.takesDocuments = true;
		await openWith({});
		publish();
		login.expiresIn = 1;
		expect((await browse()).status).toBe(200);
		expect(login.requests[0]!.get("client_id")).toBe(documentUrl);
		await call();
		expect(login.refreshes).toBeGreaterThan(0);
		expect(new Set(login.clients)).toEqual(new Set([documentUrl]));
	});

	test("another port of this machine is fine in the document only when there is no other way", async () => {
		login.takesDocuments = true;
		await openWith({});
		publish("http://127.0.0.1:1/api/mcp/oauth/callback");
		await browse();
		expect(login.clients).toEqual(["client"]);
		await client.signOutOfMcpServer("fake");
		login.registration = "none";
		await browse();
		expect(login.clients).toEqual(["client", documentUrl]);
	});

	test("`cimd` and `dcr` decide it", async () => {
		login.takesDocuments = true;
		await openWith({ clientRegistration: "dcr" });
		publish();
		await browse();
		expect(login.clients).toEqual(["client"]);
		await close();
		await openWith({ clientRegistration: "cimd" });
		publish();
		await browse();
		expect(login.clients).toEqual(["client", documentUrl]);
		login.takesDocuments = false;
		await client.signOutOfMcpServer("fake");
		await expect(client.signInToMcpServer("fake")).rejects.toThrow("does not take metadata documents");
	});

	test("says what to do when the server takes none of them", async () => {
		login.registration = "refuses";
		await openWith({});
		const start = () => client.signInToMcpServer("fake");
		await expect(start()).rejects.toThrow("refused to register tiny (HTTP 403");
		await expect(start()).rejects.toThrow(`with the return address ${callbackUrl()}`);
		login.registration = "none";
		await expect(start()).rejects.toThrow("does not let apps register themselves");
		login.takesDocuments = true;
		await expect(start()).rejects.toThrow("HTTP 404");
		publish("https://elsewhere.example/callback");
		await expect(start()).rejects.toThrow("does not list");
		document = { client_id: "https://someone.example/client.json", redirect_uris: [callbackUrl()] };
		await expect(start()).rejects.toThrow("is not its own address");
	});

	test("the published document fits the default settings", () => {
		const path = join(import.meta.dir, "../../../site/oauth/client.json");
		const published = JSON.parse(readFileSync(path, "utf8"));
		const { port, clientMetadataUrl } = parseConfig("");
		expect(published.client_id).toBe(clientMetadataUrl);
		expect(published.redirect_uris).toContain(`http://127.0.0.1:${port}/api/mcp/oauth/callback`);
	});
});

describe("keeping logins", () => {
	test("with TINY_MASTER_KEY a login survives a restart, encrypted; without it, it is gone", async () => {
		fx.config.masterKey = randomBytes(32);
		await open();
		await reaches("sign-in");
		await browse();
		expect(info().signedIn).toBe("kept");
		const [token] = [...login.tokens];
		const { dataDir } = fx.config;
		const bytes = () => readdirSync(dataDir).filter((name) => name.includes("sqlite"));
		expect(bytes().length).toBeGreaterThan(0);
		for (const name of bytes()) expect(readFileSync(join(dataDir, name)).includes(token!)).toBe(false);
		await close();

		await open();
		await reaches("ready");
		expect(await call()).toHaveProperty("content");
		await close();

		const key = fx.config.masterKey;
		fx.config.masterKey = randomBytes(32);
		await open();
		await reaches("sign-in"); // another key: sign in again
		await close();

		fx.config.masterKey = key;
		await open();
		await reaches("ready");
		await client.signOutOfMcpServer("fake");
		const file = readdirSync(dataDir).find((name) => name.endsWith(".sqlite"))!;
		const db = new Database(join(dataDir, file), { readonly: true });
		expect(db.query("SELECT count(*) AS n FROM app_mcp_logins").get()).toEqual({ n: 0 });
		db.close();
	});

	test("an encrypted login opens only with its key, for its server, and unchanged", () => {
		const key = randomBytes(32);
		const state = { serverUrl: "https://a.example/mcp", tokens: { access_token: "s", token_type: "Bearer" } };
		const data = encryptLogin(key, state.serverUrl, state);
		expect(decryptLogin(key, state.serverUrl, data)).toEqual(state);
		expect(encryptLogin(key, state.serverUrl, state)).not.toEqual(data);
		expect(() => decryptLogin(randomBytes(32), state.serverUrl, data)).toThrow();
		expect(() => decryptLogin(key, "https://b.example/mcp", data)).toThrow();
		const changed = Uint8Array.from(data);
		changed[changed.length - 1]! ^= 1;
		expect(() => decryptLogin(key, state.serverUrl, changed)).toThrow();
	});
});
