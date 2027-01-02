import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig, parseConfig } from "../src/config.ts";

const example = readFileSync(resolve(import.meta.dir, "../../../examples/basic/tiny.example.yaml"), "utf8");

describe("settings", () => {
	test("tiny.example.yaml is the defaults", () => {
		expect(parseConfig(example)).toEqual(parseConfig(""));
	});

	test("tiny.example.yaml is still valid with its examples turned on", () => {
		const on = example.slice(example.indexOf("# mcp:")).replace(/^# ?/gm, "");
		const { mcpServers } = parseConfig(on, { EXAMPLE_TOKEN: "t", EXAMPLE_SECRET: "s" });
		expect(Object.values(mcpServers).map((server) => server.kind)).toEqual(["http", "http", "http", "http", "stdio"]);
		expect(mcpServers["with-a-token"]).toMatchObject({ headers: { Authorization: "Bearer t" } });
	});

	test("engines: claude-code and agy; tiny's own MCP server names are taken", () => {
		expect(parseConfig("engines: [agy]").engines).toEqual(["agy"]);
		expect(() => parseConfig("engines: [codex]")).toThrow("engines[0]");
		expect(() => parseConfig("mcp: { servers: { tiny: { url: 'https://x.example/mcp' } } }")).toThrow(
			"tiny's own servers",
		);
	});

	test("a section with everything commented out means its defaults", () => {
		expect(parseConfig("server:\n  # port: 1\nmcp:\n  servers:\n")).toEqual(parseConfig(""));
	});

	test("paths: ~ is the home folder, relative ones start at the assistant folder", () => {
		const config = parseConfig('dataDir: ~/d\nprojects: { roots: ["~", ./work, /srv] }', {}, "/me/assistant");
		expect(config.dataDir).toBe(join(homedir(), "d"));
		expect(config.fsRoots).toEqual([homedir(), "/me/assistant/work", "/srv"]);
	});

	test("the token comes from the environment, never from the file", () => {
		expect(parseConfig("", { TINY_TOKEN: "a-long-enough-token" }).token).toBe("a-long-enough-token");
		expect(() => parseConfig("access: { token: s }")).toThrow("access.token: unknown field");
		// A short token could be guessed.
		expect(() => parseConfig("", { TINY_TOKEN: "change-me" })).toThrow("TINY_TOKEN in .env: use at least 16");
	});

	test("browser origins: only the listed ones and server.publicUrl's, never another local port by default", () => {
		expect(parseConfig("").allowedOrigins).toEqual([]);
		const config = parseConfig(
			"server: { publicUrl: https://mac.tail.ts.net }\naccess: { allowedOrigins: [https://x.example] }",
		);
		expect(config.allowedOrigins).toEqual(["https://x.example", "https://mac.tail.ts.net"]);
	});

	test("limits: a daily spending limit, off by default", () => {
		expect(parseConfig("").limits).toEqual({ dailyUsd: undefined });
		expect(parseConfig("limits: { dailyUsd: 2.5 }").limits).toEqual({ dailyUsd: 2.5 });
		expect(() => parseConfig("limits: { dailyUsd: 0 }")).toThrow("limits.dailyUsd");
	});

	test("chrome: on, off, or your Claude Code settings", () => {
		const chrome = (value: string) => parseConfig(`claude: { chrome: ${value} }`).claude.chrome;
		expect([chrome("on"), chrome("true"), chrome("off"), chrome("false"), chrome("settings")]).toEqual([
			true,
			true,
			false,
			false,
			undefined,
		]);
	});

	test("every problem is reported at once, with its path", () => {
		const text = "server: { port: high, prot: 1 }\nprojects: { roots: [~] }\nclaude: { permissionMode: yolo }";
		let message = "";
		try {
			parseConfig(text);
		} catch (error) {
			message = String(error);
		}
		for (const part of ["server.port", "server.prot: unknown field", "projects.roots[0]", '"~", in quotes'])
			expect(message).toContain(part);
		expect(message).toContain("claude.permissionMode");
		expect(() => parseConfig("a: [1\nb: 2")).toThrow("tiny.yaml has a problem");
	});

	test("a settings file that still picks a Claude driver is fine", () => {
		expect(() => parseConfig("claude: { driver: sdk }")).not.toThrow();
	});

	test("a missing secret and a broken MCP server are errors", () => {
		// The settings file's own placeholder
		const server = "mcp: { servers: { eye: { url: https://x.example/mcp, headers: { A: '${NOPE}' } } } }";
		// The settings file's own placeholder
		expect(() => parseConfig(server)).toThrow("mcp.servers.eye.headers.A: ${NOPE} is not set");
		expect(() => parseConfig("mcp: { servers: { eye: { url: 'not a url' } } }")).toThrow("mcp.servers.eye");
		expect(() => parseConfig("mcp:\n  servers:\n    eye:\n")).toThrow("mcp.servers.eye");
		const eye = (extra: string) => () => parseConfig(`mcp: { servers: { eye: { command: x, ${extra} } } }`);
		expect(eye("comand: y")).toThrow("mcp.servers.eye.comand");
		expect(eye("viewTools: run")).toThrow("mcp.servers.eye.viewTools");
		expect(parseConfig("mcp: { servers: { eye: { command: x, enabled: false } } }").mcpServers).toEqual({});
		// `default: off`: off in new chats; anything else but on is a mistake.
		expect(parseConfig("mcp: { servers: { eye: { command: x, default: off } } }").mcpServers.eye?.defaultOn).toBe(
			false,
		);
		expect(parseConfig("mcp: { servers: { eye: { command: x } } }").mcpServers.eye?.defaultOn).toBe(true);
		expect(eye("default: maybe")).toThrow("mcp.servers.eye.default");
	});

	test("the address logins return to, and the key that keeps them", () => {
		const publicUrl = (value: string) => parseConfig(`server: { publicUrl: "${value}" }`);
		expect(publicUrl("https://mac.tail.ts.net/")).toMatchObject({
			publicUrl: "https://mac.tail.ts.net",
			allowedHosts: ["mac.tail.ts.net"],
		});
		expect(publicUrl("http://localhost:7777").publicUrl).toBe("http://localhost:7777");
		for (const bad of ["http://mac.tail.ts.net", "https://x.example/tiny", "mac"])
			expect(() => publicUrl(bad)).toThrow("server.publicUrl");
		const key = Buffer.alloc(32, 7).toString("base64");
		expect(parseConfig("", { TINY_MASTER_KEY: key }).masterKey).toHaveLength(32);
		expect(parseConfig("", { TINY_MASTER_KEY: "" }).masterKey).toBeUndefined();
		expect(() => parseConfig("", { TINY_MASTER_KEY: "secret" })).toThrow("openssl rand -base64 32");
		const oauth = "mcp: { servers: { eye: { url: https://x.example/mcp, oauth: { callbackPort: 1 } } } }";
		expect(() => parseConfig(oauth)).toThrow("mcp.servers.eye.oauth.callbackPort");
	});

	test("an old TINY_* setting stops the start and names its new place", () => {
		// Ignoring it would be unsafe: a forgotten TINY_ALLOWED_LOGINS would let everyone in.
		expect(() => parseConfig("", { TINY_ALLOWED_LOGINS: "me@example.com" })).toThrow("set access.allowedLogins here");
	});

	test("the assistant folder holds the settings and the secrets", () => {
		const folder = mkdtempSync(join(tmpdir(), "tiny-config-"));
		try {
			const env: Record<string, string | undefined> = { TINY_ASSISTANT_DIR: folder, SET: "environment" };
			expect(loadConfig(env)).toEqual({ ...parseConfig(""), assistantDir: folder });
			writeFileSync(join(folder, "tiny.yaml"), "server: { port: 8123 }\ndataDir: data\n");
			writeFileSync(join(folder, ".env"), "TINY_TOKEN=from-file-0123456789\nSET=file\nOPENAI_API_KEY=k\n");
			expect(loadConfig(env)).toMatchObject({
				port: 8123,
				dataDir: join(folder, "data"),
				token: "from-file-0123456789",
			});
			// Model providers read their keys from the environment; what was already set there wins.
			expect(env).toMatchObject({ OPENAI_API_KEY: "k", SET: "environment" });
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
		expect(() => loadConfig({ TINY_ASSISTANT_DIR: folder })).toThrow("the assistant folder does not exist");
	});
});
