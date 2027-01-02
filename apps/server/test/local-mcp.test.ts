import { expect, test } from "bun:test";
import { LocalMcpServer } from "../src/mcp/local-server.ts";

const server = (call: (signal: AbortSignal) => Promise<unknown>) =>
	new LocalMcpServer("s", { tools: [], call: ({ signal }) => call(signal) });
const request = (method: string) => ({ jsonrpc: "2.0" as const, id: 0, method, params: {} });

test("speaks the version it is asked for, and answers a ping", async () => {
	const s = server(async () => ({}));
	const hello = await s.ask({ ...request("initialize"), params: { protocolVersion: "2025-06-18" } });
	expect(hello).toMatchObject({ id: 0, result: { protocolVersion: "2025-06-18", serverInfo: { name: "s" } } });
	expect(hello!.result).not.toHaveProperty("instructions");
	expect(await s.ask(request("ping"))).toEqual({ jsonrpc: "2.0", id: 0, result: {} });
});

test("a notification gets no answer; an unknown method and a failed call get an error", async () => {
	const s = server(async () => {
		throw new Error("no such tool");
	});
	expect(await s.ask({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
	expect((await s.ask(request("resources/list")))?.error?.code).toBe(-32601);
	expect((await s.ask(request("tools/call")))?.error?.message).toBe("no such tool");
});

test("a cancelled call is told so", async () => {
	const s = server(
		(signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
	);
	const answer = s.ask(request("tools/call"));
	await s.ask({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } });
	expect((await answer)?.error).toBeDefined();
});
