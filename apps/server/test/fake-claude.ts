// A stand-in for `claude -p` with JSON lines on stdin and stdout, for both drivers, driven by the message's text:
//
//   serve   leaves a command running; 200 ms later the command ends and Claude Code begins a turn by itself
//           ("serve until told": once the file $FAKE_CLAUDE_LOG.end is there)
//   keep    leaves a command running that does not end
//   ask     asks the user a question, and says what came back
//   wait    runs until it is interrupted
//   stuck   runs a command that never ends
//   tool    calls `ui_ping` of tiny's MCP server, and says what came back
//   explore a subagent the turn waits for: it takes two steps, and its report is the call's result
//   late    a subagent in the background, which takes a step and ends right after the turn's result
//   move    a subagent the turn waits for, which goes to the background after its first step
//   team    a subagent in the background, in the middle of its second step, and a command; `stop_task` ends either
//
// Anything else is answered with `You said: ...`. $FAKE_CLAUDE_LOG gets what it is started with and every message, one
// JSON per line. Resuming the session "forgotten" fails, as for a session that is gone.
import { appendFileSync, existsSync } from "node:fs";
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

/** What runs in the background, by task. */
const team = new Map<string, Json>();
const task = (subtype: string, task_id: string, tool_use_id: string, more: Json) =>
	send({ type: "system", subtype, task_id, tool_use_id, ...more });
/** A message of a subagent, or (without `parent`) a tool's result in the chat. */
const inner = (type: "assistant" | "user", parent: string | null, block: Json) =>
	send({ type, parent_tool_use_id: parent, message: { id: `msg_${++calls}`, role: type, content: [block] } });
const use = (id: string, name: string, input: Json) => ({ type: "tool_use", id, name, input });
const got = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content });

async function explore(uuids: string[]): Promise<void> {
	say([
		use("toolu_x", "Agent", { description: "Look around", subagent_type: "Explore", prompt: "Find the slow part." }),
	]);
	const about = { description: "Look around", subagent_type: "Explore", task_type: "local_agent" };
	task("task_started", "x1", "toolu_x", { ...about, is_backgrounded: false });
	inner("assistant", "toolu_x", use("toolu_x1", "Grep", { pattern: "SELECT" }));
	await Bun.sleep(50);
	inner("user", "toolu_x", got("toolu_x1", "cart/load.ts:12"));
	inner("assistant", "toolu_x", use("toolu_x2", "Read", { file_path: "cart/load.ts" }));
	const usage = { total_tokens: 1200, tool_uses: 2, duration_ms: 60 };
	task("task_progress", "x1", "toolu_x", { description: "Reading cart/load.ts", usage });
	await Bun.sleep(300);
	inner("user", "toolu_x", got("toolu_x2", "for (const item of cart) await load(item);"));
	task("task_notification", "x1", "toolu_x", { status: "completed", summary: "One query per item.", usage });
	inner("user", null, got("toolu_x", "[Subagent hand-back] Notes for the model.\n  One query per item.\nagentId: x1"));
	say([{ type: "text", text: "Each item has its own query" }]);
	result(uuids);
}

function startTeam(uuids: string[]): void {
	const prompt = "Look for other loops that load one thing at a time.";
	say([use("toolu_t", "Agent", { description: "Check other carts", subagent_type: "Explore", prompt })]);
	const start_time = Date.now();
	const about = { description: "Check other carts", subagent_type: "Explore", task_type: "local_agent" };
	team.set("t1", { task_id: "t1", ...about, start_time, tool_use_id: "toolu_t" });
	tasks([...team.values()].map(({ tool_use_id: _, ...listed }) => listed));
	task("task_started", "t1", "toolu_t", { ...about, is_backgrounded: true });
	inner("user", null, got("toolu_t", "Async agent launched successfully."));
	say([use("toolu_d", "Bash", { command: "bun run dev", run_in_background: true })]);
	const command = { description: "Start the dev server", task_type: "local_bash" };
	team.set("d1", { task_id: "d1", ...command, start_time, tool_use_id: "toolu_d" });
	tasks([...team.values()].map(({ tool_use_id: _, ...listed }) => listed));
	task("task_started", "d1", "toolu_d", { ...command, is_backgrounded: true });
	inner("user", null, got("toolu_d", "Command running in background with ID: d1."));
	inner("assistant", "toolu_t", use("toolu_t1", "Grep", { pattern: "await load" }));
	inner("user", "toolu_t", got("toolu_t1", "orders/list.ts:40"));
	inner("assistant", "toolu_t", use("toolu_t2", "Read", { file_path: "orders/list.ts" }));
	const usage = { total_tokens: 15300, tool_uses: 2, duration_ms: 900 };
	task("task_progress", "t1", "toolu_t", { description: "Reading orders/list.ts", usage });
	say([{ type: "text", text: "A helper checks the other carts, and the dev server runs." }]);
	result(uuids);
}

/** What comes in one piece with the result is there before the turn is over. */
function late(uuids: string[]): void {
	say([use("toolu_l", "Agent", { description: "Look later", subagent_type: "Explore", prompt: "Look." })]);
	inner("user", null, got("toolu_l", "Async agent launched successfully."));
	const about = { description: "Look later", subagent_type: "Explore", task_type: "local_agent" };
	result(uuids);
	task("task_started", "l1", "toolu_l", { ...about, is_backgrounded: true });
	inner("assistant", "toolu_l", use("toolu_l1", "Read", { file_path: "late.ts" }));
	inner("user", "toolu_l", got("toolu_l1", "late"));
	task("task_notification", "l1", "toolu_l", { status: "completed", summary: "Looked." });
}

async function move(uuids: string[]): Promise<void> {
	say([use("toolu_m", "Agent", { description: "Look long", subagent_type: "Explore", prompt: "Look." })]);
	const about = { description: "Look long", subagent_type: "Explore", task_type: "local_agent" };
	task("task_started", "m1", "toolu_m", { ...about, is_backgrounded: false });
	inner("assistant", "toolu_m", use("toolu_m1", "Read", { file_path: "long.ts" }));
	await Bun.sleep(200);
	tasks([{ task_id: "m1", ...about }]);
	inner("user", null, got("toolu_m", "Async agent launched successfully."));
	say([{ type: "text", text: "It goes on" }]);
	result(uuids);
}

function stopTask(id: string): void {
	const stopped = team.get(id);
	if (!stopped) return;
	team.delete(id);
	task("task_notification", id, String(stopped.tool_use_id), { status: "stopped", summary: stopped.description });
	tasks([...team.values()]);
}

async function turn(text: string, uuid: string): Promise<void> {
	init();
	const uuids = [uuid];
	if (text.startsWith("serve") || text.startsWith("keep")) {
		tasks([{ task_id: "b1", description: "bun run dev" }]);
		say([{ type: "text", text: "Started" }]);
		result(uuids);
		if (text.startsWith("keep")) return;
		if (text.includes("until told")) while (!existsSync(`${process.env.FAKE_CLAUDE_LOG}.end`)) await Bun.sleep(20);
		else await Bun.sleep(200);
		tasks([]);
		send({ type: "system", subtype: "task_notification", summary: "the command ended\n\nWith a long report." });
		init();
		say([{ type: "text", text: "It is done" }]);
		result([], { origin: { kind: "task-notification" } });
		return;
	}
	if (text.startsWith("explore")) return explore(uuids);
	if (text.startsWith("late")) return late(uuids);
	if (text.startsWith("move")) return move(uuids);
	if (text.startsWith("team")) return startTeam(uuids);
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
	if (text.startsWith("stuck")) {
		say([use("toolu_s", "Bash", { command: "make everything" })]);
		return new Promise(() => {});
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
			const { subtype, task_id } = message.request as { subtype: string; task_id?: string };
			if (subtype === "interrupt") interrupted?.();
			if (subtype === "stop_task") stopTask(String(task_id));
			const response =
				subtype === "interrupt" ? { still_queued: [] } : subtype === "mcp_status" ? { mcpServers: [] } : {};
			send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
		} else if (message.type === "user") {
			const { content } = message.message as { content: { text: string }[] };
			running = running.then(() => turn(content[0]!.text, String(message.uuid)));
		}
	})
	.on("close", () => process.exit(0));
