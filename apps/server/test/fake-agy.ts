// A stand-in for `agy acp` in tests: ACP over stdio, driven by the prompt's text.
//
//   echo           replays the recorded turn of vendors/agy/fixtures/echo-turn.jsonl
//   call <json>    calls tools of tiny's MCP endpoint as agy does: {"server", "tool", "args"}; replies with their text
//   serve          starts a daemon and ends the turn; the daemon goes on
//   serve briefly  the same, but the daemon ends a little later, and agy says so by itself
//   timer          sets a one-time timer: the prompt stays open until it has fired
//   cron           sets a recurring schedule: the prompt stays open until it is cancelled or another one comes
//   ask            asks the user a question and ends the turn; the next prompt is the answer
//   ask permission asks it as a permission request instead, and says which option came back
//   run            begins a command, and waits as `wait` does
//   wait           waits for session/cancel or another prompt, then ends the turn as cancelled
//
// Every message it gets is appended to $FAKE_AGY_LOG, one JSON per line; first a line `_start` with what it can see of
// $TINY_TEST_SECRET. $FAKE_AGY_SLOW_INIT makes `initialize` take half a second.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const log = process.env.FAKE_AGY_LOG;
const fixture = readFileSync(join(import.meta.dir, "../src/vendors/agy/fixtures/echo-turn.jsonl"), "utf8")
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line));

type Server = { name: string; url: string; headers: { name: string; value: string }[] };
const sessions = new Map<string, Server[]>();
let cancelled: (() => void) | undefined;
let question: object | undefined;
let answered: ((result: unknown) => void) | undefined;
if (log)
	appendFileSync(
		log,
		`${JSON.stringify({ method: "_start", params: { secret: process.env.TINY_TEST_SECRET ?? null } })}\n`,
	);

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const update = (sessionId: string, value: unknown) =>
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });

async function callTool(server: Server, tool: string, args: unknown): Promise<string> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	for (const header of server.headers) headers[header.name] = header.value;
	const post = (body: unknown) => fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
	await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
	const response = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } });
	if (!response.ok) return `HTTP ${response.status}`;
	const { result } = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } };
	return `${result.isError ? "error: " : ""}${result.content.map((block) => block.text).join("")}`;
}

async function prompt(id: number, sessionId: string, text: string) {
	if (text.startsWith("echo")) {
		for (const message of fixture) if (message.method === "session/update") update(sessionId, message.params.update);
		const recorded = fixture.find((message) => message.result?.stopReason);
		send({ jsonrpc: "2.0", id, result: recorded.result });
		return;
	}
	if (text.startsWith("call ")) {
		const calls = JSON.parse(text.slice(5)) as { server: string; tool: string; args: unknown }[];
		const replies: string[] = [];
		for (const [index, call] of calls.entries()) {
			const server = sessions.get(sessionId)?.find((candidate) => candidate.name === call.server);
			const toolCallId = `call_${index}`;
			update(sessionId, {
				sessionUpdate: "tool_call",
				toolCallId,
				// As agy does: an MCP call is its own step, naming the server and the tool.
				name: "call_mcp_tool",
				status: "in_progress",
				rawInput: { ServerName: call.server, ToolName: call.tool, Arguments: call.args },
			});
			const reply = server ? await callTool(server, call.tool, call.args) : `no server ${call.server}`;
			update(sessionId, {
				sessionUpdate: "tool_call_update",
				toolCallId,
				status: reply.startsWith("error") ? "failed" : "completed",
				content: [{ type: "content", content: { type: "text", text: reply } }],
			});
			replies.push(reply);
		}
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replies.join(" | ") } });
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } } });
		return;
	}
	const say = (words: string) =>
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } });
	const step = (sessionUpdate: string, status: string, call: object, more: object = {}) =>
		update(sessionId, { sessionUpdate, status, ...call, ...more });
	if (question) {
		const asked = question;
		question = undefined;
		step("tool_call_update", "in_progress", asked);
		step("tool_call_update", "completed", asked);
		say(`PICKED ${text}`);
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}
	if (text.startsWith("serve")) {
		const call = {
			toolCallId: "serve_1",
			name: "run_command",
			rawInput: { CommandLine: "bun run dev", IsDaemon: true, WaitMsBeforeAsync: 500 },
		};
		step("tool_call", "in_progress", call);
		say("Started");
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		if (!text.startsWith("serve briefly")) return;
		await Bun.sleep(200);
		step("tool_call_update", "completed", call, {
			rawOutput: { output: "bye", exit_code: 0 },
			content: [{ type: "content", content: { type: "text", text: "bye" } }],
		});
		say("The server ended");
		return;
	}
	if (text.startsWith("timer") || text.startsWith("cron")) {
		const recurring = text.startsWith("cron");
		const call = {
			toolCallId: "schedule_1",
			name: "schedule",
			title: "Run schedule",
			rawInput: recurring
				? { CronExpression: "* * * * *", Prompt: "Reply TICK" }
				: { DurationSeconds: 1, Prompt: "Reply WAKE" },
		};
		step("tool_call", "in_progress", call);
		say("OK");
		let over = false;
		cancelled = () => {
			over = true;
			step("tool_call_update", "failed", { toolCallId: call.toolCallId, name: "schedule" });
			send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 7 } } });
		};
		do {
			await Bun.sleep(800);
			if (over) return;
			if (!recurring) step("tool_call_update", "completed", call);
			say(recurring ? "TICK" : "WAKE");
		} while (recurring);
		cancelled = undefined;
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 7 } } });
		return;
	}
	if (text === "ask") {
		const questions = [{ is_multi_select: false, options: ["(Recommended) Red", "Blue"], question: "Which color?" }];
		question = { toolCallId: "ask_1", name: "ask_question", rawInput: { questions } };
		step("tool_call", "in_progress", question);
		step("tool_call_update", "pending", question);
		say("Which color?\n- [1] Red\n- [2] Blue");
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}
	if (text.startsWith("ask permission")) {
		const answer = new Promise<unknown>((resolve) => {
			answered = resolve;
		});
		send({
			jsonrpc: "2.0",
			id: "ask-1",
			method: "session/request_permission",
			params: {
				sessionId,
				toolCall: { toolCallId: "ask_1", name: "ask_question", title: "Which color?" },
				options: [
					{ optionId: "r", name: "Red", kind: "allow_once" },
					{ optionId: "b", name: "Blue", kind: "allow_once" },
				],
			},
		});
		update(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: JSON.stringify(await answer) },
		});
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}
	if (text.startsWith("run")) {
		step("tool_call", "in_progress", {
			toolCallId: "run_1",
			name: "run_command",
			rawInput: { CommandLine: "sleep 60" },
		});
	}
	if (text.startsWith("wait") || text.startsWith("run")) {
		if (text.startsWith("wait"))
			update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
		await new Promise<void>((resolve) => {
			cancelled = resolve;
		});
		send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
		return;
	}
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `You said: ${text}` } });
	send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (log) appendFileSync(log, `${line}\n`);
	const { id, method, params } = message;
	if (id === "ask-1") answered?.(message.result);
	switch (method) {
		case "initialize":
			if (process.env.FAKE_AGY_SLOW_INIT) {
				setTimeout(() => send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }), 500);
				return;
			}
			send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
			return;
		case "session/new": {
			const sessionId = `fake-${Date.now()}`;
			sessions.set(sessionId, params.mcpServers);
			send({
				jsonrpc: "2.0",
				id,
				result: {
					sessionId,
					models: {
						availableModels: [
							{ modelId: "fake-model-high", name: "Fake Model (High)" },
							{ modelId: "fake-model-low", name: "Fake Model (Low)" },
							{ modelId: "fake-solo", name: "Fake Solo" },
						],
					},
				},
			});
			return;
		}
		case "session/load":
			if (params.sessionId === "forgotten") {
				send({ jsonrpc: "2.0", id, error: { code: -32002, message: "session not found" } });
				return;
			}
			sessions.set(params.sessionId, params.mcpServers);
			// agy replays the session's history before it answers.
			update(params.sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "OLD HISTORY" },
			});
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		case "session/set_model":
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		case "session/prompt":
			// A prompt during a prompt ends the running one, as agy does.
			cancelled?.();
			cancelled = undefined;
			void prompt(id, params.sessionId, params.prompt[0].text);
			return;
		case "session/cancel":
			cancelled?.();
			cancelled = undefined;
			return;
	}
});
