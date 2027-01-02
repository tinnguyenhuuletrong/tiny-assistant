/**
 * agy (Google's Antigravity CLI) as an engine, over ACP: each chat has its own `agy acp` in the chat's folder, which
 * stays open between turns (`session.ts`). tiny sends it messages and turns its updates into turn events. agy runs the
 * whole turn itself, with its own tools, and allows its own steps without asking (it is a vendor CLI: it runs itself).
 * tiny gives it the chat's tools and the MCP servers of tiny.yaml through a loopback endpoint (`./mcp.ts`).
 *
 * Tested with agy 1.6.7. Notes on what we saw: `NOTES.md`.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AccountInfo, ModelInfo, ThinkingLevel } from "@tiny/core/protocol";
import { INLINE_IMAGE_TYPES } from "../../attachments.ts";
import { withoutSecrets } from "../../mcp/env.ts";
import { LiveClis } from "../live.ts";
import { type Engine, type EngineEvents, NO_EVENTS, runStatus, type TurnEvent, type TurnInput } from "../types.ts";
import { AcpClient, AcpError } from "./acp.ts";
import { type AgyModelEntry, AgySession, messageOf } from "./session.ts";

export type AgyEngineOptions = {
	/** The `agy` executable: a name on the PATH or a path. */
	command: string;
	/** How long a chat's CLI stays open after its last turn. */
	idleMs: number;
	/** How long after its last update a turn agy began by itself is over. */
	quietMs?: number;
	/** Where chats without a project work: `<dir>/<chat id>`, outside the assistant folder. */
	chatsDir: string;
	/** Variables of the daemon agy never gets. */
	secretNames: readonly string[];
};

export const AGY_TESTED_VERSION = "1.6.7";

/** The models agy 1.6.1 offered; replaced by what agy says at start and at the start of each session. */
const KNOWN_MODELS: AgyModelEntry[] = [
	["gemini-4-neon", "Gemini Neon", ["low", "medium", "high", "xhigh"]],
	["gemini-4-carbon", "Gemini Carbon", ["low", "medium", "high"]],
	["gemini-helium", "Gemini Helium", ["low", "medium", "high", "xhigh"]],
	["gemini-4-hydrogen", "Gemini Hydrogen", ["low", "medium", "high", "xhigh"]],
	["claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"]],
	["claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"]],
].flatMap(([id, name, efforts]) =>
	(efforts as string[]).map((effort) => ({
		modelId: `${id}-${effort}`,
		name: `${name} (${effort === "xhigh" ? "XHigh" : effort.charAt(0).toUpperCase() + effort.slice(1)})`,
	})),
);

const EFFORTS = ["low", "medium", "high", "xhigh"];

/** One model of agy, as tiny lists it: agy's variants of it by effort (`gemini-4-hydrogen-high`), none for some. */
export type AgyModel = { id: string; name: string; efforts: string[] };

/**
 * agy lists a model once per effort ("Gemini Hydrogen (High)", id `gemini-4-hydrogen-high`). tiny lists each model once
 * and lets the chat's thinking level pick the variant (`variantFor`), so effort is chosen in one place.
 */
export function groupModels(list: readonly AgyModelEntry[]): AgyModel[] {
	const byId = new Map<string, AgyModel>();
	for (const { modelId, name } of list) {
		const match = /^(.+)-(low|medium|high|xhigh)$/.exec(modelId);
		const id = match?.[1] ?? modelId;
		let model = byId.get(id);
		if (!model) {
			model = { id, name: match ? name.replace(/\s*\([^)]*\)$/, "") : name, efforts: [] };
			byId.set(id, model);
		}
		if (match?.[2]) model.efforts.push(match[2]);
	}
	for (const model of byId.values()) model.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
	return [...byId.values()];
}

/**
 * The id agy runs: the model's variant nearest the chat's thinking level (off and minimal: its lowest; between two,
 * the lower). A model without variants, or an id agy listed itself (a chat from before), goes as it is.
 */
export function variantFor(models: readonly AgyModel[], model: string, thinking: ThinkingLevel | null): string {
	const found = models.find((candidate) => candidate.id === model);
	if (!found || found.efforts.length === 0) return model;
	const wanted = EFFORTS.indexOf(thinking === "off" || thinking === "minimal" ? "low" : (thinking ?? "medium"));
	const distance = (effort: string) => Math.abs(EFFORTS.indexOf(effort) - wanted);
	const effort = found.efforts.reduce((best, effort) => (distance(effort) < distance(best) ? effort : best));
	return `${found.id}-${effort}`;
}

function resolveCommand(command: string): string | undefined {
	if (command.includes("/")) return existsSync(command) ? command : undefined;
	return Bun.which(command) ?? undefined;
}

function modelInfo(model: AgyModel): ModelInfo {
	return {
		provider: "agy",
		id: model.id,
		name: model.name,
		reasoning: model.efforts.length > 0,
		input: ["text", "image"],
	};
}

export function createAgyEngine(options: AgyEngineOptions): Engine {
	let grouped = groupModels(KNOWN_MODELS);
	/** Takes agy's list; true when it changed what tiny offers. */
	const learn = (list: readonly AgyModelEntry[]): boolean => {
		if (list.length === 0) return false;
		const next = groupModels(list);
		const changed = JSON.stringify(next) !== JSON.stringify(grouped);
		grouped = next;
		return changed;
	};
	const clis = new LiveClis<AgySession>(options.idleMs);
	let events: EngineEvents = NO_EVENTS;

	const open = async (input: TurnInput): Promise<AgySession> => {
		const command = resolveCommand(options.command);
		if (!command) throw new Error(`\`${options.command}\` is not on the PATH`);
		const { sessionId } = input;
		const cwd = input.cwd ?? join(options.chatsDir, String(sessionId));
		mkdirSync(cwd, { recursive: true });
		// The old process first: two must not work on one session of agy's.
		await clis.release(sessionId);
		input.signal.throwIfAborted();
		const cli: AgySession = new AgySession(input, {
			command,
			cwd,
			// None of `.env`: agy is Google's, and runs commands of its own.
			env: withoutSecrets(options.secretNames),
			variant: ({ model, thinking }) =>
				model && model !== "default" ? variantFor(grouped, model, thinking) : undefined,
			onModels: learn,
			...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
			turnStarted: () => events.turnStarted(sessionId),
			cutOff: () => clis.stopping,
			lost: (work) => events.lost(sessionId, work),
			stopped: (work) => events.stopped(sessionId, work),
			ask: (question, signal) => events.ask(sessionId, question, signal),
			changed: () => {
				// An older process of this chat has no say any more.
				const current = clis.get(sessionId);
				if (current && current !== cli) return;
				events.background(sessionId, cli.background);
				clis.changed(sessionId);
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
		const same = current && input.resume !== null && input.resume === current.sessionId && current.fits(input);
		const cli = current && (input.selfStarted || same) ? current : await open(input);
		try {
			yield* cli.turn(input);
		} catch (error) {
			if (input.signal.aborted) throw error;
			throw new Error(explain(error, cli.stderr()), { cause: error });
		}
	}

	return {
		id: "agy",
		name: "agy",
		note: "Runs agy, Google's Antigravity CLI, in the project, on your Google plan: its own tools (shell, files, browser, images) and models (Gemini, Claude), allowed without asking. Its turns are recorded in this session.",
		media: { inline: INLINE_IMAGE_TYPES },
		steer: true,
		continues: true,
		models: () => grouped.map(modelInfo),
		refreshModels: async () => {
			const command = resolveCommand(options.command);
			return command ? learn(await listModels(command, options)) : false;
		},
		availability() {
			if (resolveCommand(options.command)) return { available: true };
			return {
				available: false,
				reason: `\`${options.command}\` is not on the PATH. Install the Antigravity CLI and run \`agy login\`.`,
			};
		},
		account: () => account(options),
		run,
		connect: (connected) => {
			events = connected;
		},
		release: (sessionId) => void clis.release(sessionId),
		stopping: () => {
			clis.stopping = true;
		},
		close: () => clis.close(),
	};
}

/** agy's models, as a new session states them: `agy acp` opens one in a folder of its own, then stops. */
async function listModels(command: string, options: AgyEngineOptions): Promise<AgyModelEntry[]> {
	const cwd = join(options.chatsDir, ".models");
	mkdirSync(cwd, { recursive: true });
	const acp = new AcpClient({
		command,
		args: ["acp"],
		cwd,
		env: withoutSecrets(options.secretNames),
		onNotification() {},
		async onRequest(method) {
			throw new Error(`tiny does not answer ${method}`);
		},
	});
	try {
		await acp.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "tiny-assistant", version: "2" },
		});
		const opened = await acp.request<{ models?: { availableModels?: AgyModelEntry[] } }>("session/new", {
			cwd,
			mcpServers: [],
		});
		return opened.models?.availableModels ?? [];
	} finally {
		acp.kill();
	}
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

/** A failure, with the hint that fixes the usual ones. */
function explain(error: unknown, stderr: string): string {
	const message = messageOf(error);
	const text = `${message}\n${stderr}`.toLowerCase();
	if (error instanceof AcpError || text.includes("auth") || text.includes("login") || text.includes("sign in")) {
		if (/auth|login|sign in|credential/.test(text)) return `agy is not logged in: run \`agy login\`. (${message})`;
	}
	return message;
}
