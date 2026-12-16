import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantClient, buildDisplay } from "@tiny/core";
import type { McpToolDetails } from "@tiny/core/protocol";
import { McpViewHost } from "../../web/src/lib/mcpHost.ts";
import { isAllowedOrigin } from "../src/auth.ts";
import { sandboxPolicy } from "../src/mcp/sandbox.ts";
import { toolDescription } from "../src/mcp/tools.ts";
import { viewMayCall } from "../src/mcp/views.ts";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
import { type FakeMcp, startFakeMcp } from "./fake-mcp.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

let fx: Fixture;
let service: AssistantService;
let server: ReturnType<typeof startServer>;
let client: AssistantClient;
let fake: FakeMcp;

beforeEach(async () => {
	fx = fixture();
	fake = startFakeMcp();
	fx.config.mcpServers = { fake: { kind: "http", url: fake.url } };
	fx.config.webDir = join(fx.root, "web");
	mkdirSync(fx.config.webDir);
	writeFileSync(join(fx.config.webDir, "index.html"), "<p>app</p>");
	service = await fx.open({ mcpTiming: { connectMs: 1000 } });
	await until("the first connection", () => service.mcp.get("fake")!.info().state === "ready");
	server = startServer(service);
	client = new AssistantClient({ baseUrl: `http://127.0.0.1:${server.port}`, client: "web" });
});

afterEach(async () => {
	client.close();
	await server.stop(true);
	await service.close();
	await fake.stop();
	fx.cleanup();
});

async function echo(text: string) {
	fx.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("mcp__fake__echo", { text }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done."),
	]);
	const session = await service.createSession({ text: "go" });
	return until("the tool result", async () => {
		const { items } = await service.entries(session.id, undefined, 50);
		const parts = buildDisplay(items, {} as never).flatMap((item) => ("parts" in item ? item.parts : []));
		return parts.flatMap((part) => (part.type === "tool" && part.tool.status === "done" ? [part.tool] : []))[0];
	});
}

describe("results with a view", () => {
	test("the chat holds a reference, and the whole result comes with the page", async () => {
		const tool = await echo("pear");
		const { mcp } = tool.details as McpToolDetails;
		expect(mcp).toEqual({ server: "fake", tool: "echo", view: expect.any(String) });
		expect(JSON.stringify(tool)).not.toContain("fake/data");
		const data = await client.mcpView(mcp.view!);
		expect(data.tool).toMatchObject({ name: "echo", description: "Say it back" });
		expect(data.result).toMatchObject({ _meta: { "fake/data": { points: [1, 2, 3] } } });
		expect(data.page).toEqual({ html: "<p>view</p>", csp: {} });
	});

	test("the model knows that the user sees the result", async () => {
		const shown = "shows this result to the user";
		expect(JSON.stringify((await echo("pear")).output)).toContain(shown);
		expect(JSON.stringify((await echo("x".repeat(1024 * 1024))).output)).not.toContain(shown);
		const [echoTool, envTool] = fake.tools;
		expect(toolDescription(echoTool as never)).toMatch(/^The web app draws this tool's result.*\n\nSay it back$/s);
		expect(toolDescription(envTool as never)).toBe("Environment variable names");
	});

	test("a result that is too big stays text", async () => {
		const tool = await echo("x".repeat(1024 * 1024));
		expect(tool.details).toEqual({ mcp: { server: "fake", tool: "echo" } });
	});

	test("a view may call its server's tools: read-only and listed ones directly, others when allowed", async () => {
		const { mcp } = (await echo("pear")).details as McpToolDetails;
		const call = (tool: string, approved?: boolean) =>
			client.callFromMcpView(mcp.view!, { tool, arguments: { text: "again" }, ...(approved ? { approved } : {}) });
		expect(await call("echo")).toMatchObject({ result: { content: [{ text: "echo: again" }] } });
		fake.calls.length = 0;
		expect(await call("env")).toEqual({ ask: true });
		expect(fake.calls).toEqual([]);
		expect(await call("env", true)).toHaveProperty("result");
		service.mcp.get("fake")!.server.viewTools = ["refresh"];
		expect(await call("refresh")).toHaveProperty("result");
		await expect(call("unknown", true)).rejects.toThrow('may not call "unknown"');
		const tool = { name: "model-only", inputSchema: {}, annotations: { readOnlyHint: true } };
		expect(viewMayCall({ ...tool, _meta: { ui: { visibility: ["model"] } } }, ["model-only"])).toBe("no");
	});

	test("without its server, the page is missing with a reason", async () => {
		const { mcp } = (await echo("pear")).details as McpToolDetails;
		await fake.stop();
		await service.mcp.get("fake")!.connect();
		await expect(client.mcpView(mcp.view!)).rejects.toThrow('"fake" is not connected');
		await expect(client.mcpView("nope")).rejects.toThrow("No such chart");
	});
});

describe("the sandbox", () => {
	test("is one page on its own port, with the strictest policy by default", async () => {
		const response = await fetch(`http://127.0.0.1:${service.state().sandboxPort}/`);
		const policy = response.headers.get("content-security-policy")!;
		expect(policy).toContain("default-src 'none'");
		expect(policy).toContain("connect-src 'none'");
		expect(policy).toContain("frame-src 'none'");
		expect(policy).toContain("frame-ancestors http://127.0.0.1:* https://127.0.0.1:*");
		expect(await response.text()).toContain('"allow-scripts allow-forms"');
		expect((await fetch(`http://127.0.0.1:${service.sandboxPort}/api/state`)).status).toBe(404);
	});

	test("the policy allows the declared hosts and nothing smuggled in", () => {
		const policy = sandboxPolicy(
			{
				connectDomains: ["https://api.example.com", "https://x; script-src *", "*"],
				resourceDomains: ["https://*.cdn.com"],
			},
			"mac",
		);
		expect(policy).toContain("connect-src https://api.example.com;");
		expect(policy).toContain("script-src 'self' 'unsafe-inline' https://*.cdn.com;");
		expect(policy.split("script-src")).toHaveLength(2);
	});

	test("the web app frames nothing but the sandbox, which may not change anything", async () => {
		const page = await fetch(`http://127.0.0.1:${server.port}/`);
		const sandbox = `http://127.0.0.1:${service.sandboxPort}`;
		expect(page.headers.get("content-security-policy")).toContain(`frame-src ${sandbox} `);
		const post = await fetch(`http://127.0.0.1:${server.port}/api/models/refresh`, {
			method: "POST",
			headers: { origin: sandbox },
		});
		expect(post.status).toBe(403);
		expect(isAllowedOrigin(fx.config, "https://mac.tail.ts.net:7778", "mac.tail.ts.net")).toBe(false);
		expect(isAllowedOrigin(fx.config, "https://mac.tail.ts.net:7778", "127.0.0.1:7777")).toBe(false);
		expect(isAllowedOrigin(fx.config, "https://mac.tail.ts.net", "127.0.0.1:7777")).toBe(true);
	});
});

describe("the view's host", () => {
	const host = (openLink = (_url: string) => true) => {
		const sent: Record<string, unknown>[] = [];
		const heights: number[] = [];
		const view = new McpViewHost({
			data: { tool: { name: "echo" }, result: { content: [] }, page: { html: "<p>", csp: {} } },
			args: { text: "hi" },
			theme: "dark",
			post: (message) => sent.push(message),
			onHeight: (height) => heights.push(height),
			openLink,
			callTool: async (name) => {
				if (name !== "echo") throw new Error("no");
				return { content: [] };
			},
		});
		const say = (message: object) => {
			sent.length = 0;
			view.receive({ jsonrpc: "2.0", ...message });
			return [...sent];
		};
		return { view, say, heights, sent };
	};

	test("loads the page, then gives input and result once the view is ready", () => {
		const { say } = host();
		expect(say({ method: "ui/notifications/sandbox-proxy-ready" })).toMatchObject([
			{ method: "ui/notifications/sandbox-resource-ready", params: { html: "<p>" } },
		]);
		expect(say({ id: 1, method: "ui/initialize", params: {} })).toMatchObject([
			{ id: 1, result: { protocolVersion: "2026-01-26", hostContext: { theme: "dark" } } },
		]);
		expect(say({ method: "ui/notifications/initialized" })).toMatchObject([
			{ method: "ui/notifications/tool-input", params: { arguments: { text: "hi" } } },
			{ method: "ui/notifications/tool-result", params: { content: [] } },
		]);
		expect(say({ method: "ui/notifications/initialized" })).toEqual([]);
	});

	test("follows the height and opens only web links the user accepts", () => {
		const { say, heights } = host((url) => url.includes("yes"));
		say({ method: "ui/notifications/size-changed", params: { height: 321 } });
		expect(heights).toEqual([321]);
		const open = (url: string) => say({ id: 2, method: "ui/open-link", params: { url } })[0];
		expect(open("https://yes.example")).toMatchObject({ result: {} });
		expect(open("https://no.example")).toMatchObject({ error: { message: "The user declined" } });
		expect(open("javascript:alert(1)")).toMatchObject({ error: { code: -32000 } });
	});

	test("answers tool calls with the result, or with why not", async () => {
		const { say, sent } = host();
		say({ id: 5, method: "tools/call", params: { name: "echo", arguments: {} } });
		await until("the answer", () => sent.length === 1);
		expect(sent[0]).toMatchObject({ id: 5, result: { content: [] } });
		say({ id: 6, method: "tools/call", params: { name: "other" } });
		await until("the refusal", () => sent.length === 1);
		expect(sent[0]).toMatchObject({ id: 6, error: { message: "no" } });
	});

	test("refuses what it does not support", () => {
		expect(host().say({ id: 3, method: "ui/message", params: {} })).toMatchObject([{ id: 3, error: { code: -32601 } }]);
		expect(host().say({ id: 4, method: "ping" })).toEqual([{ jsonrpc: "2.0", id: 4, result: {} }]);
	});
});
