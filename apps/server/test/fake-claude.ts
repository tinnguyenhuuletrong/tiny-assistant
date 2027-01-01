// A stand-in for `claude -p` with JSON lines on stdin and stdout, for both drivers, driven by the message's text:
//
//   serve   leaves a command running; 200 ms later the command ends and Claude Code begins a turn by itself
//   keep    leaves a command running that does not end
//   ask     asks the user a question, and says what came back
//   wait    runs until it is interrupted
//   tool    calls `ui_ping` of tiny's MCP server, and says what came back
//
// Anything else is answered with `You said: ...`. $FAKE_CLAUDE_LOG gets what it is started with and every message, one
// JSON per line. Resuming the session "forgotten" fails, as for a session that is gone.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

type Json = Record<string, unknown>;
const log = (value: unknown) => appendFileSync(process.env.FAKE_CLAUDE_LOG!, `${JSON.stringify(value)}\n`);
log({ started: process.pid, args: process.argv.slice(2) });

const flag = (name: string) => {
	const index = process.argv.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
	if (index < 0) return undefined;
	const [, value] = process.argv[index]!.split("=");
	return value ?? process.argv[index + 1];
};
const resume = flag("resume");
const session = resume ?? crypto.randomUUID();
const send = (message: Json) =>
	process.stdout.write(`${JSON.stringify({ session_id: session, uuid: crypto.randomUUID(), ...message })}\n`);

const replies = new Map<string, (response: Json) => void>();
function request(body: Json): Promise<Json> {
	const request_id = crypto.randomUUID();
	send({ type: "control_request", request_id, request: body });
	return new Promise((resolve) => replies.set(request_id, resolve));
}

let interrupted: (() => void) | undefined;
let calls = 0;
const say = (content: Json[]) =>
	send({
		type: "assistant",
		parent_tool_use_id: null,
		message: { id: `msg_${++calls}`, role: "assistant", model: "fake-claude", content },
	});
const result = (uuids: string[], more: Json = {}) =>
	send({
		type: "result",
		subtype: "success",
		is_error: false,
		total_cost_usd: 0.01,
		usage: { input_tokens: 1, output_tokens: 1 },
		user_message_uuids: uuids,
		...more,
	});
const init = () =>
	send({
		type: "system",
		subtype: "init",
		model: "fake-claude",
		tools: [],
		mcp_servers: [],
		permissionMode: "default",
	});
const tasks = (list: Json[]) => send({ type: "system", subtype: "background_tasks_changed", tasks: list });

async function turn(text: string, uuid: string): Promise<void> {
	init();
	const uuids = [uuid];
	if (text.startsWith("serve") || text.startsWith("keep")) {
		tasks([{ task_id: "b1", description: "bun run dev" }]);
		say([{ type: "text", text: "Started" }]);
		result(uuids);
		if (text.startsWith("keep")) return;
		await Bun.sleep(200);
		tasks([]);
		send({ type: "system", subtype: "task_notification", summary: "the command ended" });
		init();
		say([{ type: "text", text: "It is done" }]);
		result([], { origin: { kind: "task-notification" } });
		return;
	}
	if (text.startsWith("ask")) {
		const questions = [{ question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }];
		const answer = await request({
			subtype: "can_use_tool",
			tool_name: "AskUserQuestion",
			tool_use_id: "toolu_ask",
			input: { questions },
		});
		say([{ type: "text", text: JSON.stringify(answer) }]);
		result(uuids);
		return;
	}
	if (text.startsWith("wait")) {
		say([{ type: "text", text: "Working" }]);
		await new Promise<void>((resolve) => {
			interrupted = resolve;
		});
		result(uuids, { subtype: "error_during_execution", is_error: true, errors: [] });
		return;
	}
	if (text.startsWith("tool")) {
		const message = (id: number | undefined, method: string, params: Json) =>
			request({
				subtype: "mcp_message",
				server_name: "tiny",
				message: { jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params },
			});
		await message(0, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "fake", version: "1" },
		});
		await message(undefined, "notifications/initialized", {});
		say([{ type: "text", text: JSON.stringify(await message(1, "tools/call", { name: "ui_ping", arguments: {} })) }]);
		result(uuids);
		return;
	}
	say([{ type: "text", text: `You said: ${text}` }]);
	result(uuids);
}

if (resume === "forgotten") {
	result([], {
		subtype: "error_during_execution",
		is_error: true,
		errors: ["No conversation found with session ID: forgotten"],
	});
	process.exit(1);
}

let running: Promise<void> = Promise.resolve();
createInterface({ input: process.stdin })
	.on("line", (line) => {
		const message = JSON.parse(line) as Json;
		log(message);
		if (message.type === "control_response") {
			const response = message.response as { request_id: string; response?: Json; error?: string };
			replies.get(response.request_id)?.(response.response ?? { error: response.error });
		} else if (message.type === "control_request") {
			const { subtype } = message.request as { subtype: string };
			if (subtype === "interrupt") interrupted?.();
			const response =
				subtype === "interrupt" ? { still_queued: [] } : subtype === "mcp_status" ? { mcpServers: [] } : {};
			send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
		} else if (message.type === "user") {
			const { content } = message.message as { content: { text: string }[] };
			running = running.then(() => turn(content[0]!.text, String(message.uuid)));
		}
	})
	.on("close", () => process.exit(0));
