import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { prepareTools } from "@earendil-works/pi-claude-code/src/transcript.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AssistantClient, chatConnectors } from "@tiny/core";
import type { McpServer } from "../src/config.ts";
import { createMcpBridge, duplicateServers, duplicateWarning } from "../src/mcp/bridge.ts";
import { claudeCodeEnv, hiddenFromCommands } from "../src/mcp/env.ts";
import { mcpToolName } from "../src/mcp/naming.ts";
import { toolDescription } from "../src/mcp/tools.ts";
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
		expect(stateOf()).toEqual({
			name: "fake",
			kind: "http",
			address: fake.url,
			state: "ready",
			tools: 2,
			defaultOn: true,
		});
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
		expect(stateOf().tools).toBe(2);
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
		expect(stateOf()).toMatchObject({ state: "connecting", tools: 2 });
		expect(textOf(await service!.mcp.get("fake")!.callTool("echo", { text: "early" }))).toBe("echo: early");
		await service!.close();

		const other = startFakeMcp();
		await open({ fake: { kind: "http", url: other.url } });
		expect(stateOf().tools).toBe(0); // another address is another server
		await other.stop();
	});

	test("gives everything a server offers as JSON, without settings or secrets", async () => {
		fake.token = "s3cret";
		const headers = { Authorization: "Bearer s3cret" };
		await open({ fake: { kind: "http", url: `${fake.url}?key=s3cret`, headers } });
		await reaches("ready");
		const server = startServer(service!);
		const client = new AssistantClient({ baseUrl: `http://127.0.0.1:${server.port}`, client: "web" });
		try {
			const all = await client.exportMcpServer("fake");
			expect(all).toMatchObject({
				name: "fake",
				connected: true,
				serverInfo: { name: "fake" },
				instructions: "Use echo.",
				tools: TOOLS,
				resources: [{ name: "view" }],
				prompts: [{ name: "a" }, { name: "b" }],
			});
			expect(all).not.toHaveProperty("missing"); // it has no resource templates, which is fine
			expect(JSON.stringify(all)).not.toContain("s3cret");
			fake.broken = ["prompts/list"];
			expect((await client.exportMcpServer("fake")).missing).toEqual({ prompts: expect.stringContaining("broken") });
			await fake.stop();
			await service!.mcp.get("fake")!.connect();
			expect(await client.exportMcpServer("fake")).toMatchObject({ connected: false, tools: TOOLS });
			await expect(client.exportMcpServer("nope")).rejects.toThrow('No MCP server "nope"');
		} finally {
			client.close();
			await server.stop(true);
		}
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
		await expect(service!.mcp.get("fake")!.callTool("echo", {})).rejects.toThrow("needs the user to sign in");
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

describe("MCP tools in Tiny chats", () => {
	const callEcho = (text: string) => [
		fauxAssistantMessage(fauxToolCall("mcp__fake__echo", { text }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done."),
	];
	const toolResult = (sessionId: number) =>
		until("the tool result", async () => {
			const { items } = await service!.entries(sessionId, undefined, 50);
			return items.find((entry) => entry.kind === "pi.tool-result")?.model?.[0] as
				| { isError: boolean; content: { text: string }[] }
				| undefined;
		});

	test("the model calls them; tools kept for views are not offered", async () => {
		fx.faux.setResponses(callEcho("mango"));
		await open();
		await reaches("ready");
		expect(service!.tools().map((tool) => tool.name)).toContain("mcp__fake__echo");
		expect(service!.tools().map((tool) => tool.name)).not.toContain("mcp__fake__refresh");
		const session = await service!.createSession({ text: "Echo mango" });
		expect(textOf(await toolResult(session.id))).toBe("echo: mango");
		expect(fake.calls).toEqual(["echo"]);
	});

	test("a chat cut off in a call finishes it after a restart, before the server was connected again", async () => {
		fake.hold = Promise.withResolvers<void>();
		fx.faux.setResponses(callEcho("kiwi"));
		await open();
		await reaches("ready");
		await until("the catalog to be saved", () => service!.db.mcpCatalog("fake", savedFingerprint()));
		const session = await service!.createSession({ text: "Echo kiwi" });
		await until("the call", () => fake.calls.length === 1);
		await service!.close();
		fake.hold = undefined;

		fx.faux.setResponses([fauxAssistantMessage("Done.")]);
		await open();
		const result = await toolResult(session.id);
		expect(result.isError).toBe(false);
		expect(textOf(result)).toBe("echo: kiwi");
	});

	test("a call to a server that is down fails with the reason and the chat goes on", async () => {
		fx.faux.setResponses(callEcho("plum"));
		await open();
		await reaches("ready");
		await fake.stop();
		const session = await service!.createSession({ text: "Echo plum" });
		const result = await toolResult(session.id);
		expect(result.isError).toBe(true);
		await until("the answer", () => service!.session(session.id)?.preview?.includes("Done."));
	});
});

function savedFingerprint(): string {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify([fake.url])).digest("hex");
}

describe("the same server in Claude Code", () => {
	const ours = [
		{ name: "eye", server: { kind: "http" as const, url: "http://127.0.0.1:7070/mcp" }, tools: ["a", "b"] },
	];
	const loaded = (name: string, source: string, rest: object = {}) =>
		[{ name, source, status: "connected", ...rest }] as never;

	test("is found by name, address, or tools, and our own bridge is not", () => {
		expect(duplicateServers(ours, loaded("eye", "sdk"))).toEqual([]);
		expect(duplicateServers(ours, loaded("eye", "user"))).toEqual([{ ours: "eye", theirs: "eye", source: "user" }]);
		const http = { config: { type: "http", url: "http://127.0.0.1:7070/mcp/" } };
		expect(duplicateServers(ours, loaded("other", "project", http))).toHaveLength(1);
		expect(duplicateServers(ours, loaded("other", "claudeai", { tools: [{ name: "b" }, { name: "a" }] }))).toHaveLength(
			1,
		);
		expect(duplicateServers(ours, loaded("other", "user", { tools: [{ name: "a" }] }))).toEqual([]);
		expect(duplicateServers(ours, loaded("eye", "user", { status: "disabled" }))).toEqual([]);
	});

	test("the warning says how to remove the copy", () => {
		const text = duplicateWarning({ ours: "eye", theirs: "my-eye", source: "user" });
		expect(text).toContain('as "my-eye"');
		expect(text).toContain("claude mcp remove my-eye -s user");
	});

	test("the bridge offers the model's tools and passes results and failures on", async () => {
		await open();
		await reaches("ready");
		const [near, far] = InMemoryTransport.createLinkedPair();
		const bridge = createMcpBridge(service!.mcp.get("fake")!);
		await (bridge.instance as unknown as { connect(transport: unknown): Promise<void> }).connect(far);
		const client = new Client({ name: "claude", version: "1" });
		await client.connect(near);
		expect(client.getInstructions()).toBe("Use echo.");
		expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["echo", "env"]);
		const result = await client.callTool({ name: "echo", arguments: { text: "fig" } });
		expect(result).toMatchObject({ content: [{ type: "text", text: "echo: fig" }] });
		await fake.stop();
		expect((await client.callTool({ name: "echo", arguments: { text: "fig" } })).isError).toBe(true);
		await client.close();
	});
});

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
		expect(long).toHaveLength(50);
		expect(long).not.toBe(mcpToolName("server", "t".repeat(81)));
		const name = "issue-tracker__notifications_label_rules_create";
		expect(mcpToolName("my-server", name)).toMatch(/^mcp__my-server__issue_[0-9a-f]{6}_label_rules_create$/);
		expect(toolDescription("my-server", { name, description: "Add a rule", inputSchema: {} } as never)).toBe(
			`${name}: Add a rule`,
		);
		const end = (tool: string) => mcpToolName("my-server", tool).replace(/[0-9a-f]{6}/, "#");
		expect(end("issue-tracker__list_my_open_requests")).toBe("mcp__my-server__issue_#_list_my_open_requests");
		expect(end(`a_${"b".repeat(40)}_c`)).toEndWith("bbbb_c"); // half a word says more than "c" alone
		for (const server of ["s", "s".repeat(32)])
			for (const tool of [name, "x.y", "é".repeat(60)])
				expect(mcpToolName(server, tool)).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
	});

	test("the Claude login of Tiny chats takes the names", () => {
		const tools = [...TOOLS, { name: "a_very_long_name".repeat(5), inputSchema: { type: "object" } }].map((tool) => ({
			name: mcpToolName("my-server", tool.name),
			description: toolDescription("my-server", tool as never),
			parameters: tool.inputSchema,
		}));
		expect(prepareTools(tools as never).names.size).toBe(tools.length);
	});
});

describe("MCP servers per chat", () => {
	test("a server off by default starts off in a new chat; a chat switches it, and the Tiny loop follows", async () => {
		await open({ fake: { kind: "http", url: fake.url, defaultOn: false } });
		await reaches("ready");
		expect(stateOf().defaultOn).toBe(false);
		const session = await service!.createSession({});
		const offered = async () => {
			const conversation = await service!.harness.conversation(session.id as never, BACKGROUND);
			return (await conversation!.agent(BACKGROUND)).tools.map((tool) => tool.name);
		};
		const switches = async () => {
			const { value, stop } = await service!.follow(session.id, () => {});
			stop();
			return chatConnectors(value.docs, service!.mcp.list()).map(({ server, on }) => `${server.name}: ${on}`);
		};
		expect(await switches()).toEqual(["fake: false"]);
		expect(await offered()).not.toContain("mcp__fake__echo");
		expect([...(await service!.connectorsOn(session.id))]).toEqual([]);

		await service!.updateSession(session.id, { connectors: { fake: true } });
		expect(await switches()).toEqual(["fake: true"]);
		expect(await offered()).toContain("mcp__fake__echo");
		expect([...(await service!.connectorsOn(session.id))]).toEqual(["fake"]);

		await service!.updateSession(session.id, { connectors: { fake: false } });
		expect(await offered()).not.toContain("mcp__fake__echo");
		await expect(service!.updateSession(session.id, { connectors: { nope: true } })).rejects.toThrow("No MCP server");
		await expect(service!.updateSession(session.id, { chrome: true })).rejects.toThrow("Claude Code chats");
		// Other chats keep their own switches.
		expect(await switches()).toEqual(["fake: false"]);
		const other = await service!.createSession({});
		expect([...(await service!.connectorsOn(other.id))]).toEqual([]);
		// A new chat can start with a server switched, before its first message.
		const chosen = await service!.createSession({ connectors: { fake: true } });
		expect([...(await service!.connectorsOn(chosen.id))]).toEqual(["fake"]);
		await expect(service!.createSession({ chrome: true })).rejects.toThrow("Claude Code chats");
	});
});
