/**
 * agy (Google's Antigravity CLI) as an engine, over ACP: each turn starts `agy acp` in the chat's folder, opens or
 * loads agy's own session, sends the message, and turns agy's updates into tiny's turn events. agy runs the whole
 * turn itself, with its own tools, and allows its own steps without asking (it is a vendor CLI: it runs itself).
 * tiny gives it the chat's tools and the MCP servers of tiny.yaml through a loopback endpoint (`./mcp.ts`).
 *
 * Tested with agy 1.6.1. Notes on what we saw: `NOTES.md`.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AccountInfo, ModelInfo } from "@tiny/core/protocol";
import { INLINE_IMAGE_TYPES, promptWithAttachments } from "../../attachments.ts";
import { withoutSecrets } from "../../mcp/env.ts";
import { type Engine, runStatus, type TurnEvent, type TurnInput } from "../types.ts";
import { AcpClient, AcpError } from "./acp.ts";
import { startAgyMcp } from "./mcp.ts";
import { type AcpPromptResult, type AcpUpdate, AgyTranslator } from "./translate.ts";

export type AgyEngineOptions = {
	/** The `agy` executable: a name on the PATH or a path. */
	command: string;
	/** Where chats without a project work: `<dir>/<chat id>`, outside the assistant folder. */
	chatsDir: string;
	/** Variables of the daemon agy never gets. */
	secretNames: readonly string[];
};

export const AGY_TESTED_VERSION = "1.6.1";

/** The models agy 1.6.1 offers; the list agy sends at the start of each session replaces it. */
const KNOWN_MODELS: [id: string, name: string][] = [
	["gemini-4-neon-high", "Gemini Neon (High)"],
	["gemini-4-neon-medium", "Gemini Neon (Medium)"],
	["gemini-4-neon-low", "Gemini Neon (Low)"],
	["gemini-4-carbon-high", "Gemini Carbon (High)"],
	["gemini-4-carbon-low", "Gemini Carbon (Low)"],
	["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
	["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
];

type SessionResult = { sessionId?: string; models?: { availableModels?: { modelId: string; name: string }[] } };

function resolveCommand(command: string): string | undefined {
	if (command.includes("/")) return existsSync(command) ? command : undefined;
	return Bun.which(command) ?? undefined;
}

function modelInfo(id: string, name: string): ModelInfo {
	return { provider: "agy", id, name, reasoning: true, input: ["text", "image"] };
}

export function createAgyEngine(options: AgyEngineOptions): Engine {
	let models = KNOWN_MODELS.map(([id, name]) => modelInfo(id, name));
	return {
		id: "agy",
		name: "agy",
		note: "Runs agy, Google's Antigravity CLI, in the project, on your Google plan: its own tools (shell, files, browser, images) and models (Gemini, Claude), allowed without asking. Its turns are recorded in this session.",
		media: { inline: INLINE_IMAGE_TYPES },
		steer: true,
		models: () => models,
		availability() {
			if (resolveCommand(options.command)) return { available: true };
			return {
				available: false,
				reason: `\`${options.command}\` is not on the PATH. Install the Antigravity CLI and run \`agy login\`.`,
			};
		},
		account: () => account(options),
		run: (input) =>
			runTurn(options, input, (list) => {
				if (list.length > 0) models = list.map((model) => modelInfo(model.modelId, model.name));
			}),
	};
}

/** What `agy usage` says: the quotas left on the account agy chats run on (one line each, tab-separated). */
async function account(options: AgyEngineOptions): Promise<AccountInfo> {
	const signIn = "agy login";
	const command = resolveCommand(options.command);
	if (!command) return { signedIn: false, details: [], signIn, error: `\`${options.command}\` is not on the PATH` };
	const { ok, out, err } = await runStatus(command, ["usage"], withoutSecrets(options.secretNames));
	const details = out
		.split("\n")
		.map((line) => line.split("\t").map((cell) => cell.trim()))
		.filter((cells) => cells.length >= 3 && cells[2])
		.map(([group, limit, left, resets]) => ({
			label: `${group}, ${limit?.replace(/ Remaining$/, "").toLowerCase()}`,
			value: `${left} left${resets ? `, resets ${resets.slice(0, 16).replace("T", " ")} UTC` : ""}`,
		}));
	if (ok && details.length > 0) return { signedIn: true, details, signIn };
	return { signedIn: false, details: [], signIn, error: err || "`agy usage` said nothing tiny can read" };
}

async function* runTurn(
	options: AgyEngineOptions,
	input: TurnInput,
	onModels: (list: { modelId: string; name: string }[]) => void,
): AsyncGenerator<TurnEvent> {
	const command = resolveCommand(options.command);
	if (!command) throw new Error(`\`${options.command}\` is not on the PATH`);
	const cwd = input.cwd ?? join(options.chatsDir, String(input.sessionId));
	mkdirSync(cwd, { recursive: true });

	// Events come from callbacks (updates) and from awaited requests: one queue, read in order below.
	const queue: TurnEvent[] = [];
	let wake: (() => void) | undefined;
	const push = (...events: TurnEvent[]) => {
		queue.push(...events);
		wake?.();
	};
	const translator = new AgyTranslator(input.model ?? "agy");
	/** Updates before our session is ready replay agy's history (`session/load`): not this turn. */
	let live = false;

	const mcp = startAgyMcp(input.sessionId, input.tools, input.mcp);
	const acp = new AcpClient({
		command,
		args: ["acp"],
		cwd,
		// None of `.env`: agy is Google's, and runs commands of its own.
		env: withoutSecrets(options.secretNames),
		onNotification(method, params) {
			if (method !== "session/update" || !live) return;
			push(...translator.push((params as { update: AcpUpdate }).update));
		},
		async onRequest(method, params) {
			if (method === "session/request_permission") {
				// A vendor CLI runs itself: allow, once.
				const choices = (params as { options?: { optionId: string; kind?: string }[] }).options ?? [];
				const allow =
					choices.find((option) => option.kind === "allow_once") ??
					choices.find((option) => option.kind?.startsWith("allow"));
				return allow
					? { outcome: { outcome: "selected", optionId: allow.optionId } }
					: { outcome: { outcome: "cancelled" } };
			}
			throw new Error(`tiny does not answer ${method}`);
		},
	});

	let sessionId: string | undefined;
	const stop = () => {
		if (sessionId) acp.notify("session/cancel", { sessionId });
		// Give agy a moment to end the turn itself, then stop it.
		setTimeout(() => acp.kill(), 3000).unref?.();
	};
	if (input.signal.aborted) stop();
	input.signal.addEventListener("abort", stop, { once: true });

	const turn = (async () => {
		// Stopped before the prompt went out: end here, before agy does anything.
		const stopped = () => input.signal.aborted;
		await acp.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "tiny-assistant", version: "2" },
		});
		let opened: SessionResult;
		if (input.resume) {
			try {
				opened = await acp.request<SessionResult>("session/load", {
					sessionId: input.resume,
					cwd,
					mcpServers: mcp.servers,
				});
				sessionId = input.resume;
			} catch (error) {
				// agy forgot the session (its data was cleared): start a new one, and say so.
				push({
					type: "notice",
					level: "warn",
					text: `agy could not load its session (${messageOf(error)}): starting a new one.`,
				});
				opened = await acp.request<SessionResult>("session/new", { cwd, mcpServers: mcp.servers });
				sessionId = opened.sessionId;
			}
		} else {
			opened = await acp.request<SessionResult>("session/new", { cwd, mcpServers: mcp.servers });
			sessionId = opened.sessionId;
		}
		if (!sessionId) throw new Error("agy did not open a session");
		if (stopped()) return;
		push({ type: "session", id: sessionId });
		onModels(opened.models?.availableModels ?? []);
		if (input.model && input.model !== "default") {
			await acp.request("session/set_model", { sessionId, modelId: input.model }).catch((error: unknown) => {
				push({ type: "notice", level: "warn", text: `agy kept its own model: ${messageOf(error)}` });
			});
		}
		if (stopped()) return;
		live = true;
		const send = (text: string, attachments: TurnInput["attachments"]) => {
			const prompt: unknown[] = [{ type: "text", text: promptWithAttachments(text, attachments) }];
			for (const attachment of attachments) {
				if (attachment.inline)
					prompt.push({ type: "image", data: attachment.inline.data, mimeType: attachment.inline.mimeType });
			}
			return acp.request<AcpPromptResult>("session/prompt", { sessionId, prompt });
		};
		// A message sent mid-turn is one more prompt: agy ends the running one and goes on with both asks.
		let latest = send(input.prompt, input.attachments);
		const steer = (async () => {
			for (;;) {
				const message = await input.steering.next();
				if (!message) return;
				push(...translator.cut(), { type: "steered", id: message.id });
				latest = send(message.prompt, message.attachments);
			}
		})();
		let result: AcpPromptResult;
		for (;;) {
			const awaited = latest;
			const answer = await awaited.catch((error: unknown) => {
				if (awaited !== latest) return { stopReason: "cancelled" } as AcpPromptResult;
				throw error;
			});
			// The turn ends with the answer to the last prompt; no more come once steering is closed.
			if (awaited === latest) {
				input.steering.close();
				await steer;
			}
			if (awaited !== latest) {
				translator.absorb(answer);
				continue;
			}
			result = answer;
			break;
		}
		live = false;
		push(...translator.finish(result));
	})();

	let failure: unknown;
	let ended = false;
	turn
		.catch((error) => {
			failure = error;
		})
		.finally(() => {
			ended = true;
			wake?.();
		});

	try {
		while (true) {
			while (queue.length > 0) yield queue.shift()!;
			if (ended) break;
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
			wake = undefined;
		}
		if (failure) {
			if (input.signal.aborted) return;
			throw new Error(explain(failure, acp.stderr()));
		}
	} finally {
		input.signal.removeEventListener("abort", stop);
		input.steering.close();
		acp.kill();
		mcp.stop();
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A failure, with the hint that fixes the usual ones. */
function explain(error: unknown, stderr: string): string {
	const message = messageOf(error);
	const text = `${message}\n${stderr}`.toLowerCase();
	if (error instanceof AcpError || text.includes("auth") || text.includes("login") || text.includes("sign in")) {
		if (/auth|login|sign in|credential/.test(text)) return `agy is not logged in: run \`agy login\`. (${message})`;
	}
	return message;
}
