/**
 * Claude Code as an engine, through the Claude Agent SDK or the plain CLI (`driver`). Each chat has its own `claude`
 * (the one on the PATH), in the chat's project folder, which stays open between turns (`session.ts`). `setup: minimal` (the default) gives it its own
 * prompt and tools, the project's CLAUDE.md and settings, and only tiny's MCP servers; `full` adds your user settings
 * (skills, plugins, hooks, MCP servers), as `claude` starts there. Permissions are bypassed by default. Claude Code
 * keeps its own session, resumed by id when a new process has to go on with it; tiny records the turns into the
 * pi-durable session.
 *
 * Recorded sessions in `fixtures/` (made by `record.ts`) replay in the tests. Notes: `NOTES.md`.
 *
 * Unlike the `claude-code` model provider (pi-claude-code), which uses Claude Code only to reach the model, here Claude
 * Code runs the whole turn: its own tools, its own context management.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { AccountInfo } from "@tiny/core/protocol";
import { INLINE_IMAGE_TYPES } from "../../attachments.ts";
import type { ClaudeTelemetry } from "../../config.ts";
import { claudeCodeEnv } from "../../mcp/env.ts";
import { telemetryEnv } from "../../telemetry.ts";
import { Leftovers } from "../leftovers.ts";
import { LiveClis } from "../live.ts";
import { type Engine, type EngineEvents, NO_EVENTS, runStatus, type TurnEvent, type TurnInput } from "../types.ts";
import { type RunClaude, runCli } from "./cli.ts";
import { runSdk } from "./sdk.ts";
import { ClaudeSession } from "./session.ts";

export type ClaudeCodeEngineOptions = {
	/** The `claude` executable: a name on the PATH or a path. */
	command: string;
	/** What runs it: the Agent SDK, or tiny itself over the CLI's JSON lines (`cli.ts`). */
	driver: "sdk" | "cli";
	/** Claude Code's permission mode; `bypassPermissions` is what `claude --dangerously-skip-permissions` does. */
	permissionMode: NonNullable<Options["permissionMode"]>;
	/** `minimal`: the project's settings only. `full`: your user settings too (skills, plugins, hooks, MCP servers). */
	setup: "minimal" | "full";
	/** Runs Claude Code; tests pass one that replays a recorded session (`fixtures/`). */
	query?: RunClaude;
	/** Claude in Chrome: true `--chrome`, false `--no-chrome`, undefined whatever your settings say. */
	chrome: boolean | undefined;
	/** Keep `ANTHROPIC_API_KEY` for the CLI (API billing). Off: it uses your Claude login, like pi-claude-code. */
	useApiKey: boolean;
	/** Where Claude Code sends its OpenTelemetry metrics, events, and traces; undefined: nowhere. */
	otel?: ClaudeTelemetry | undefined;
	/** How long a chat's CLI stays open after its last turn, when it has no work in the background. */
	idleMs: number;
	/** Where the running CLIs are noted, to end those that outlive tiny. */
	runningDir?: string;
	/** Variables of the daemon that Claude Code gets only if it reads them itself (its login, say). */
	secretNames: readonly string[];
};

function resolveCommand(command: string): string | undefined {
	if (command.includes("/")) return existsSync(command) ? command : undefined;
	return Bun.which(command) ?? undefined;
}

export function createClaudeCodeEngine(options: ClaudeCodeEngineOptions): Engine {
	const permissions =
		options.permissionMode === "bypassPermissions" ? "full permissions" : `permission mode ${options.permissionMode}`;
	/** Duplicate servers already reported, by session, so a chat says it once per daemon run. */
	const warned = new Set<string>();
	const leftovers = options.runningDir ? new Leftovers(options.runningDir) : undefined;
	const start = options.query ?? (options.driver === "cli" ? runCli : runSdk);
	const runClaude: RunClaude = (params) => start({ ...params, started: (pid, exited) => leftovers?.add(pid, exited) });
	const clis = new LiveClis<ClaudeSession>(options.idleMs);
	let events: EngineEvents = NO_EVENTS;

	const open = async (input: TurnInput): Promise<ClaudeSession> => {
		const { sessionId } = input;
		// The old process first: two must not work on one session.
		await clis.release(sessionId);
		input.signal.throwIfAborted();
		const cli: ClaudeSession = new ClaudeSession(runClaude, launchOptions(options, input), input, {
			chrome: options.chrome,
			cutOff: () => clis.stopping,
			events: {
				turnStarted: () => events.turnStarted(sessionId),
				changed: () => {
					// An older process of this chat has no say any more.
					const current = clis.get(sessionId);
					if (current && current !== cli) return;
					events.background(sessionId, cli.background);
					clis.changed(sessionId);
				},
				lost: (work) => events.lost(sessionId, work),
				subagent: (subagent) => events.subagent(sessionId, subagent),
				ask: (question, signal) => events.ask(sessionId, question, signal),
			},
		});
		clis.add(sessionId, cli);
		return cli;
	};

	async function* run(input: TurnInput): AsyncGenerator<TurnEvent> {
		await clis.get(input.sessionId)?.stopping;
		const current = clis.get(input.sessionId);
		if (input.selfStarted && !current) {
			yield { type: "done" };
			return;
		}
		// Without a session to resume the chat starts afresh, so an open CLI with the old one will not do.
		const reuse = current && (input.selfStarted || (input.resume !== null && current.fits(input)));
		let lost = false;
		try {
			for await (const event of (reuse ? current : await open(input)).turn(input, warned)) {
				lost = event.type === "done" && sessionGone(event.error);
				if (!lost) yield event;
			}
		} catch (error) {
			if (input.signal.aborted || !sessionGone(error)) throw error;
			lost = true;
		}
		if (!lost) return;
		const history = input.prompt.startsWith("/") ? "" : await input.history();
		yield {
			type: "notice",
			level: "warn",
			text: "Claude Code no longer has this chat's session: started a new one from the messages tiny saved.",
		};
		const again = { ...input, resume: null, prompt: `${history}${input.prompt}` };
		yield* (await open(again)).turn(again, warned);
	}

	return {
		id: "claude-code",
		name: "Claude Code",
		note: `Runs Claude Code itself in the project: ${options.setup === "full" ? "set up like `claude` there, with your skills, plugins, hooks, MCP servers, and CLAUDE.md" : "its own prompt and tools, the project's CLAUDE.md and settings"}, tiny's MCP servers${options.chrome === true ? ", Claude in Chrome" : ""}, with ${permissions}. Its turns are recorded in this session${options.otel ? `, and its OpenTelemetry metrics, events, and traces go to ${options.otel.endpoint}` : ""}.`,
		modelProviders: ["claude-code"],
		steer: true,
		continues: true,
		chrome: options.chrome === true,
		// Claude takes images and PDFs as content; anything else reaches it as a path its Read and Bash tools can open.
		media: { inline: [...INLINE_IMAGE_TYPES, "application/pdf"] },
		availability() {
			if (resolveCommand(options.command)) return { available: true };
			return {
				available: false,
				reason: `\`${options.command}\` is not on the PATH. Install Claude Code and run \`claude auth login\`.`,
			};
		},
		account: () => account(options),
		run,
		connect: (connected) => {
			events = connected;
		},
		stopWork: async (sessionId, workId) => (await clis.get(sessionId)?.stopWork(workId)) ?? false,
		release: (sessionId) => void clis.release(sessionId),
		endLeftovers: async () => (await leftovers?.end()) ?? 0,
		stopping: () => {
			clis.stopping = true;
		},
		close: () => clis.close(),
	};
}

/** Claude Code's word for a session to resume that it does not have. */
const sessionGone = (error: unknown) => /No conversation found/i.test(String(error ?? ""));

/** What a chat's `claude` is started with, whatever its turns bring. */
function launchOptions(options: ClaudeCodeEngineOptions, input: TurnInput): Options {
	const executable = resolveCommand(options.command);
	if (!executable) throw new Error(`\`${options.command}\` is not on the PATH`);
	const env: Record<string, string | undefined> = {
		...claudeCodeEnv(options.secretNames),
		CLAUDE_AGENT_SDK_CLIENT_APP: "tiny-assistant",
	};
	if (!options.useApiKey) delete env.ANTHROPIC_API_KEY;
	if (options.otel) {
		// A process's counters start at zero: a fresh `service.instance.id` makes each process a series of its own.
		const tags = {
			"service.instance.id": randomUUID(),
			"tiny.engine": "claude-code",
			"tiny.session.id": String(input.sessionId),
			"tiny.project": input.cwd,
		};
		Object.assign(env, telemetryEnv(options.otel, env, tags));
	}
	return {
		pathToClaudeCodeExecutable: executable,
		env,
		// Minimal: the project's settings, and only tiny's MCP servers (none of the account's or the plugins').
		// The project's files (CLAUDE.md, .claude/) come with "project" and "local"; a chat can switch them off.
		settingSources: [
			...(options.setup === "full" ? (["user"] as const) : []),
			...(input.projectFiles === false ? [] : (["project", "local"] as const)),
		],
		...(options.setup === "minimal" ? { strictMcpConfig: true } : {}),
		systemPrompt: { type: "preset", preset: "claude_code" },
		tools: { type: "preset", preset: "claude_code" },
		permissionMode: options.permissionMode,
		allowDangerouslySkipPermissions: options.permissionMode === "bypassPermissions",
	};
}

/** What `claude auth status` says: the login Claude Code chats run on. */
async function account(options: ClaudeCodeEngineOptions): Promise<AccountInfo> {
	const signIn = "claude auth login";
	const executable = resolveCommand(options.command);
	if (!executable) return { signedIn: false, details: [], signIn, error: `\`${options.command}\` is not on the PATH` };
	const env = { ...claudeCodeEnv(options.secretNames), ...(options.useApiKey ? {} : { ANTHROPIC_API_KEY: undefined }) };
	const { out, err } = await runStatus(executable, ["auth", "status", "--json"], env);
	let status: Record<string, unknown>;
	try {
		status = JSON.parse(out);
	} catch {
		return { signedIn: false, details: [], signIn, error: err || "`claude auth status` said nothing tiny can read" };
	}
	const text = (key: string) => (typeof status[key] === "string" && status[key] ? String(status[key]) : undefined);
	const details: AccountInfo["details"] = [];
	const method = text("authMethod");
	if (method) details.push({ label: "Signed in with", value: method === "claude.ai" ? "Claude account" : method });
	const org = text("orgName");
	if (org) details.push({ label: "Organization", value: org });
	const expires = text("loginExpiresAt");
	if (expires) details.push({ label: "Login until", value: expires.slice(0, 10) });
	const who = text("email");
	const plan = text("subscriptionType");
	return {
		signedIn: status.loggedIn === true,
		...(who ? { who } : {}),
		...(plan ? { plan } : {}),
		details,
		signIn,
	};
}
