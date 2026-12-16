import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { AssistantClient } from "@tiny/core";
import type { McpServer } from "../src/config.ts";
import { claudeCodeEnv, hiddenFromCommands } from "../src/mcp/env.ts";
import { mcpToolName } from "../src/mcp/naming.ts";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
import { type FakeMcp, startFakeMcp, TOOLS } from "./fake-mcp.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

const TIMING = { retryMs: 30, retryMaxMs: 60, healthMs: 40, connectMs: 2000 };

let fx: Fixture;
let service: AssistantService | undefined;
let fake: FakeMcp;

beforeEach(() => {
	fx = fixture();
	fake = startFakeMcp();
});

afterEach(async () => {
	await service?.close();
	service = undefined;
	await fake.stop();
	fx.cleanup();
});

async function open(servers: Record<string, McpServer> = { fake: { kind: "http", url: fake.url } }) {
	fx.config.mcpServers = servers;
	service = await fx.open({ mcpTiming: TIMING });
	return service;
}

const stateOf = (name = "fake") => service!.mcp.get(name)!.info();
const reaches = (state: string, name = "fake") => until(state, () => stateOf(name).state === state);
const textOf = (result: { content: unknown }) => (result.content as { text: string }[])[0]?.text ?? "";

describe("MCP servers", () => {
	test("connects in the background, calls tools, and keeps the whole result", async () => {
		await open();
		await reaches("ready");
		expect(stateOf()).toEqual({ name: "fake", kind: "http", address: fake.url, state: "ready", tools: 3 });
		const result = await service!.mcp.get("fake")!.callTool("echo", { text: "hi" });
		expect(textOf(result)).toBe("echo: hi");
		expect(result._meta).toEqual({ "fake/data": { points: [1, 2, 3] } });
	});

	test("shows a server that stopped as failed, and recovers when it is back", async () => {
		await open();
		await reaches("ready");
		const port = Number(new URL(fake.url).port);
		await fake.stop();
		await reaches("failed");
		expect(stateOf().reason).toBeTruthy();
		expect(stateOf().tools).toBe(3);
		fake = startFakeMcp(port);
		await reaches("ready");
	});

	test("a call after the server restarted is sent again once, in a new session", async () => {
		await open();
		await reaches("ready");
		fake.forget();
		expect(textOf(await service!.mcp.get("fake")!.callTool("echo", { text: "again" }))).toBe("echo: again");
		expect(fake.calls).toEqual(["echo"]);
	});

	test("knows the tools right at the next start, and a call waits for the connection", async () => {
		await open();
		await reaches("ready");
		await until("the catalog to be saved", () => service!.db.mcpCatalog("fake", savedFingerprint()));
		await service!.close();
		await open();
		expect(stateOf()).toMatchObject({ state: "connecting", tools: 3 });
		expect(textOf(await service!.mcp.get("fake")!.callTool("echo", { text: "early" }))).toBe("echo: early");
		await service!.close();

		const other = startFakeMcp();
		await open({ fake: { kind: "http", url: other.url } });
		expect(stateOf().tools).toBe(0); // another address is another server
		await other.stop();
	});

	test("follows changes of the tool list", async () => {
		await open();
		await reaches("ready");
		fake.tools = TOOLS.slice(0, 1);
		await until("the new tool list", () => {
			fake.announce();
			return stateOf().tools === 1;
		});
	});

	test("waits for a sign-in without trying again, then connects when asked", async () => {
		fake.token = "secret";
		await open();
		await reaches("sign-in");
		await expect(service!.mcp.get("fake")!.callTool("echo", {})).rejects.toThrow("needs a sign-in");
		fake.token = undefined;
		await Bun.sleep(150);
		expect(stateOf().state).toBe("sign-in");
		await service!.mcp.get("fake")!.connect();
		expect(stateOf().state).toBe("ready");
	});

	test("a local program gets its own env and no secrets, and a broken one says why", async () => {
		process.env.FAKE_SECRET = "x";
		const command = process.execPath;
		const script = join(import.meta.dir, "fake-mcp.ts");
		await open({
			local: { kind: "stdio", command, args: [script], env: { GIVEN: "1" } },
			broken: { kind: "stdio", command, args: [script, "--broken"] },
			missing: { kind: "stdio", command: "no-such-program-here" },
		});
		const names = textOf(await service!.mcp.get("local")!.callTool("env", {})).split(",");
		delete process.env.FAKE_SECRET;
		expect(names).toContain("PATH");
		expect(names).toContain("GIVEN");
		expect(names).not.toContain("FAKE_SECRET");
		await reaches("failed", "broken");
		expect(stateOf("broken").reason).toContain("missing API key");
		await reaches("failed", "missing");
		expect(stateOf("missing").reason).toContain("no-such-program-here");
		expect(stateOf("local").state).toBe("ready");
	});

	test("clients see the servers live and can reconnect them", async () => {
		await fake.stop();
		await open();
		const server = startServer(service!);
		const client = new AssistantClient({ baseUrl: `http://127.0.0.1:${server.port}`, client: "tui" });
		client.connect();
		await until("the failure", () => client.mcpServers()[0]?.state === "failed");
		fake = startFakeMcp(Number(new URL(stateOf().address).port));
		expect((await client.reconnectMcpServer("fake")).state).toBe("ready");
		await until("the update", () => client.mcpServers()[0]?.state === "ready");
		await expect(client.reconnectMcpServer("nope")).rejects.toThrow('No MCP server "nope"');
		client.close();
		await server.stop(true);
	});
});

function savedFingerprint(): string {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify([fake.url])).digest("hex");
}

describe("secrets and names", () => {
	test("commands do not see secrets; Claude Code keeps only what it reads itself", () => {
		const base = { PATH: "/bin", GITHUB_TOKEN: "a", CLAUDE_CODE_OAUTH_TOKEN: "b", OTHER: "c" };
		const secrets = ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];
		expect(claudeCodeEnv(secrets, base)).toEqual({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "b", OTHER: "c" });
		const env = { ...process.env, TINY_HIDDEN: "x", ...hiddenFromCommands(["TINY_HIDDEN"]) };
		const child = Bun.spawnSync(["sh", "-c", "echo [$TINY_HIDDEN]"], { env });
		expect(child.stdout.toString().trim()).toBe("[]");
	});

	test("tool names stay as they are when they can, and are cut with a hash when they cannot", () => {
		expect(mcpToolName("tiny-eye", "run_tqs")).toBe("mcp__tiny-eye__run_tqs");
		expect(mcpToolName("a", "x.y")).not.toBe(mcpToolName("a", "x_y"));
		const long = mcpToolName("server", "t".repeat(80));
		expect(long).toHaveLength(64);
		expect(long).not.toBe(mcpToolName("server", "t".repeat(81)));
	});
});
