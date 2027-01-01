/**
 * One chat's `agy acp`, kept open between turns, so that what agy leaves running (a dev server, a schedule) goes on
 * after the answer. What agy says later, on its own, is a turn of its own here. agy keeps a prompt open while a schedule
 * is set; tiny's turn ends before that, once agy has said its piece (`#held`).
 */
import type { AgentBackground, AgentQuestion, McpToolDetails } from "@tiny/core/protocol";
import { promptWithAttachments } from "../../attachments.ts";
import type { LiveCli } from "../live.ts";
import type { TurnEvent, TurnInput } from "../types.ts";
import { AcpClient } from "./acp.ts";
import { type AgyMcp, startAgyMcp } from "./mcp.ts";
import {
	type AcpPromptResult,
	type AcpUpdate,
	AgyTranslator,
	runsOn,
	type ToolCallBlock,
	toolCall,
} from "./translate.ts";

/** How long a stopped turn may take to end before its process is ended instead. */
const STOP_MS = 3000;

/** Where nothing marks the end of agy's turn (it began by itself, or a schedule is set), this long a silence does. */
const QUIET_MS = 10_000;

export type AgyModelEntry = { modelId: string; name: string };
type SessionResult = { sessionId?: string; models?: { availableModels?: AgyModelEntry[] } };

/** A prompt sent to agy, and how it ended. */
type Prompt = { result?: AcpPromptResult; error?: unknown };
type Questions = AgentQuestion["questions"];

export type AgySessionOptions = {
	command: string;
	cwd: string;
	env: Record<string, string | undefined>;
	/** The variant of a model for the chat's thinking level, as agy names it. */
	variant(input: TurnInput): string | undefined;
	onModels(list: readonly AgyModelEntry[]): void;
	/** agy began a turn nobody asked for. */
	turnStarted(): void;
	/** Its background work, or whether it is busy, changed. */
	changed(): void;
	/** tiny stops, which ends the turn: nobody asked agy to stop it. */
	cutOff(): boolean;
	/** It ended although nobody asked it to, and with it this work. */
	lost(work: AgentBackground[]): void;
	/** Stopping the turn ended this work too. */
	stopped(work: AgentBackground[]): void;
	ask(question: Omit<AgentQuestion, "id">, signal: AbortSignal): Promise<Record<string, string>>;
	quietMs?: number;
};

/** What only a new process can take: a change of one starts another, loading the session. */
function launchKey(input: TurnInput): string {
	return JSON.stringify([
		input.cwd,
		input.mcp.map((server) => [server.name, server.catalog.instructions, server.modelTools()]),
		input.tools.map(({ name, description, inputSchema }) => [name, description, inputSchema]),
	]);
}

export class AgySession implements LiveCli {
	readonly #options: AgySessionOptions;
	readonly #launched: string;
	readonly #acp: AcpClient;
	readonly #mcp: AgyMcp;
	/** What tiny's MCP endpoint recorded for each call (an app's view), until its result comes: oldest first. */
	readonly #recorded = new Map<string, McpToolDetails[]>();

	#sessionId: string | undefined;
	#model: string | undefined;
	/** Updates before the session is open replay agy's history (`session/load`). */
	#listening = false;
	#updates: AcpUpdate[] = [];
	/** Something happened since the turn last looked. */
	#news = false;
	#waiting: (() => void) | undefined;
	/** What agy runs beside its turns: its daemons and schedules, from their step's start to its end. */
	#background: AgentBackground[] = [];
	/** Steps that wait for their result, also after the turn that began them. */
	readonly #calls = new Map<string, ToolCallBlock>();
	/** Prompts of earlier turns that a schedule still keeps open. `news`: it ended with what agy says by itself. */
	#held: (Prompt & { news?: boolean })[] = [];
	/** What agy's `ask_question` steps ask, by step: they end the prompt, and the next one brings the answer. */
	readonly #questions = new Map<string, Questions>();
	/** Questions waiting for the user. */
	#asking = 0;
	/** Aborted when the turn is stopped or the process ends: what it asked wants no answer then. */
	#asked = new AbortController();
	#turnRunning = false;
	#selfStarted = false;
	#stopping: Promise<void> | undefined;
	#open = true;

	constructor(input: TurnInput, options: AgySessionOptions) {
		this.#options = options;
		this.#launched = launchKey(input);
		this.#mcp = startAgyMcp(input.sessionId, input.tools, input.mcp, (key, details) => {
			this.#recorded.set(key, [...(this.#recorded.get(key) ?? []), details]);
		});
		this.#acp = new AcpClient({
			command: options.command,
			args: ["acp"],
			cwd: options.cwd,
			env: options.env,
			onNotification: (method, params) => {
				if (method === "session/update") this.#receive((params as { update: AcpUpdate }).update);
			},
			onRequest: (method, params) => this.#answer(method, params),
		});
		void this.#acp.exited.then(() => this.#end());
	}

	get open(): boolean {
		return this.#open;
	}

	get exited(): Promise<unknown> {
		return this.#acp.exited;
	}

	get busy(): boolean {
		return this.#turnRunning || this.#selfStarted || this.#stopping !== undefined || this.background.length > 0;
	}

	get background(): AgentBackground[] {
		return this.#open ? this.#background : [];
	}

	get sessionId(): string | undefined {
		return this.#sessionId;
	}

	stderr(): string {
		return this.#acp.stderr();
	}

	/** False: this turn needs another process (its folder or its MCP servers changed). */
	fits(input: TurnInput): boolean {
		return launchKey(input) === this.#launched;
	}

	close(): void {
		if (!this.#open) return;
		this.#background = [];
		this.#acp.kill();
		this.#end();
	}

	/** Settles once a stopped turn has ended, or the process with it. */
	get stopping(): Promise<void> | undefined {
		return this.#stopping;
	}

	/** Run one turn of tiny: the message, or (`selfStarted`) what agy goes on with by itself. */
	async *turn(input: TurnInput): AsyncGenerator<TurnEvent> {
		await this.#stopping;
		this.#turnRunning = true;
		this.#options.changed();
		const wake = () => this.#wake();
		input.signal.addEventListener("abort", wake, { once: true });
		let finished = false;
		try {
			if (input.selfStarted && !this.#selfStarted) {
				// A turn of the user that ran meanwhile has already read it.
				finished = true;
				yield { type: "done" };
				return;
			}
			if (input.selfStarted) yield { type: "notice", level: "info", text: "agy went on by itself" };
			for await (const event of this.#run(input)) {
				finished = event.type === "done";
				yield event;
			}
		} finally {
			input.signal.removeEventListener("abort", wake);
			input.steering.close();
			if (!finished && this.#open) {
				if (this.#options.cutOff()) this.close();
				else this.#stop();
			}
			this.#turnRunning = false;
			this.#selfStarted = false;
			for (const update of this.#updates.splice(0)) this.#receive(update);
			this.#options.changed();
		}
	}

	async *#run(input: TurnInput): AsyncGenerator<TurnEvent> {
		let prompt = input.prompt;
		if (!this.#sessionId) {
			const lost = yield* this.#openSession(input);
			if (lost && !prompt.startsWith("/")) prompt = `${await input.history()}${prompt}`;
		}
		yield* this.#chooseModel(input);
		input.signal.throwIfAborted();

		const translator = new AgyTranslator(input.model ?? "agy", (key) => this.#recorded.get(key)?.shift(), this.#calls);
		const queue: TurnEvent[] = [];
		let over = false;
		// A message sent mid-turn is one more prompt: agy ends the running one and goes on with both asks. The turn ends
		// with the answer to the last one.
		const answers: Prompt[] = [];
		let heard = Date.now();
		const send = (text: string, attachments: TurnInput["attachments"]) => {
			const answer: Prompt = {};
			answers.push(answer);
			heard = Date.now();
			this.#prompt(text, attachments)
				.then(
					(result) => {
						answer.result = result;
					},
					(error: unknown) => {
						answer.error = error;
					},
				)
				.finally(() => {
					const held = this.#held.find((prompt) => prompt === answer);
					if (held) held.news = this.#turnRunning || this.#selfStarted;
					this.#wake();
				});
		};
		// A message of the user instead of an answer withdraws the question.
		let asking = new AbortController();
		const ask = (ids: string[], questions: Questions) => {
			asking = new AbortController();
			const signal = asking.signal;
			// Until the answer is sent, so that the turn does not end in between.
			this.#asking++;
			const answered = this.#ask(questions, signal).then((answers) => {
				if (!answers || signal.aborted) return;
				const text = questions
					.map(({ question }) => (questions.length > 1 ? `${question}: ${answers[question]}` : answers[question]))
					.join("\n");
				queue.push(...translator.cut(), ...ids.flatMap((id) => translator.answered(id, text)));
				send(text, []);
			});
			void answered.finally(() => {
				this.#asking--;
				this.#wake();
			});
		};
		if (!input.selfStarted) send(prompt, input.attachments);
		const steering = (async () => {
			for (let message = await input.steering.next(); message; message = await input.steering.next()) {
				// Too late for this turn: tiny runs it as the next one.
				if (over || input.signal.aborted) return;
				for (const update of this.#updates.splice(0)) queue.push(...translator.push(update));
				asking.abort();
				this.#questions.clear();
				queue.push(...translator.cut(), { type: "steered", id: message.id });
				send(message.prompt, message.attachments);
				this.#wake();
			}
		})();

		for (;;) {
			this.#news = false;
			input.signal.throwIfAborted();
			if (this.#updates.length > 0) heard = Date.now();
			for (const update of this.#updates.splice(0)) queue.push(...translator.push(update));
			yield* queue.splice(0);

			while (answers.length > 1 && (answers[0]!.result || answers[0]!.error)) {
				const { result } = answers.shift()!;
				if (result) translator.absorb(result);
			}
			let newsEnded = false;
			this.#held = this.#held.filter((prompt) => {
				if (prompt.result) translator.absorb(prompt.result);
				newsEnded ||= prompt.news === true;
				return !prompt.result && !prompt.error;
			});

			const last = answers.length === 1 ? answers[0]! : undefined;
			const waiting = translator.calling || this.#asking > 0;
			// With a schedule set, agy answers and keeps the prompt open.
			const open = answers.length > 0 && !(translator.said && this.#background.some(({ kind }) => kind === "schedule"));
			const quiet = !open && !waiting && Date.now() - heard >= this.#quietMs;
			const ended = last?.result || last?.error || (answers.length === 0 && !waiting && newsEnded);
			if (!this.#open || (this.#asking === 0 && (ended || quiet))) {
				if (this.#open && this.#questions.size > 0) {
					const questions = [...this.#questions];
					this.#questions.clear();
					ask(
						questions.map(([id]) => id),
						questions.flatMap(([, asked]) => asked),
					);
					continue;
				}
				const sent = answers.length;
				input.steering.close();
				await steering;
				// A message or an update that came in the meantime is still part of the turn.
				if (queue.length > 0 || this.#updates.length > 0 || answers.length > sent) continue;
				if (last?.error) throw last.error;
				if (!this.#open) await this.#acp.request("ping", {}); // says why agy is gone
				over = true;
				if (!last?.result) this.#held.push(...answers);
				yield* translator.finish(last?.result ?? { stopReason: "end_turn" });
				return;
			}
			await this.#nextChange(open ? undefined : this.#quietMs);
		}
	}

	get #quietMs(): number {
		return this.#options.quietMs ?? QUIET_MS;
	}

	#wake(): void {
		this.#news = true;
		this.#waiting?.();
	}

	/** Until an update, an answer, a stop, or the end of the process; at most `limit`. */
	async #nextChange(limit: number | undefined): Promise<void> {
		if (this.#news) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await new Promise<void>((resolve) => {
			this.#waiting = resolve;
			if (limit !== undefined) timer = setTimeout(resolve, limit);
		});
		clearTimeout(timer);
	}

	/** Open agy's session, or load it; true when it was lost and a new one took its place. */
	async *#openSession(input: TurnInput): AsyncGenerator<TurnEvent, boolean> {
		const setup = { cwd: this.#options.cwd, mcpServers: this.#mcp.servers };
		const request = <T>(method: string, params: unknown) =>
			abortable(this.#acp.request<T>(method, params), input.signal);
		await request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "tiny-assistant", version: "2" },
		});
		let opened: SessionResult | undefined;
		if (input.resume) {
			try {
				opened = {
					...(await request<SessionResult>("session/load", { sessionId: input.resume, ...setup })),
					sessionId: input.resume,
				};
			} catch (error) {
				input.signal.throwIfAborted();
				yield {
					type: "notice",
					level: "warn",
					text: `agy could not load its session (${messageOf(error)}): started a new one from the messages tiny saved.`,
				};
			}
		}
		const lost = input.resume !== null && !opened;
		opened ??= await request<SessionResult>("session/new", setup);
		if (!opened.sessionId) throw new Error("agy did not open a session");
		this.#sessionId = opened.sessionId;
		this.#listening = true;
		yield { type: "session", id: opened.sessionId };
		this.#options.onModels(opened.models?.availableModels ?? []);
		return lost;
	}

	async *#chooseModel(input: TurnInput): AsyncGenerator<TurnEvent> {
		const modelId = this.#options.variant(input);
		if (!modelId || modelId === this.#model) return;
		try {
			await abortable(this.#acp.request("session/set_model", { sessionId: this.#sessionId, modelId }), input.signal);
			this.#model = modelId;
		} catch (error) {
			input.signal.throwIfAborted();
			yield { type: "notice", level: "warn", text: `agy kept its own model: ${messageOf(error)}` };
		}
	}

	#prompt(text: string, attachments: TurnInput["attachments"]): Promise<AcpPromptResult> {
		const prompt: unknown[] = [{ type: "text", text: promptWithAttachments(text, attachments) }];
		for (const attachment of attachments) {
			if (attachment.inline)
				prompt.push({ type: "image", data: attachment.inline.data, mimeType: attachment.inline.mimeType });
		}
		return this.#acp.request<AcpPromptResult>("session/prompt", { sessionId: this.#sessionId, prompt });
	}

	#receive(update: AcpUpdate): void {
		if (!this.#listening || this.#stopping) return;
		const workEnded = this.#track(update);
		if (!this.#turnRunning && !this.#selfStarted) {
			const says = ["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate);
			if (!says && !workEnded) return;
			this.#selfStarted = true;
			this.#updates.push(update);
			this.#options.turnStarted();
			return;
		}
		this.#updates.push(update);
		this.#wake();
	}

	/** Keep the lists of background work and open questions; true when `update` ends such work. */
	#track(update: AcpUpdate): boolean {
		const id = update.toolCallId;
		if (!id) return false;
		const listed = this.#background.some((work) => work.id === id);
		if (update.status === "completed" || update.status === "failed") {
			this.#questions.delete(id);
			if (!listed) return false;
			this.#background = this.#background.filter((work) => work.id !== id);
			this.#options.changed();
			return true;
		}
		const call = toolCall(id, update);
		if (call.name === "ask_question" && update.status === "pending") {
			const questions = questionsOf(call);
			if (questions.length > 0) this.#questions.set(id, questions);
		}
		if (!listed && runsOn(call)) {
			this.#background = [...this.#background, workOf(call)];
			this.#options.changed();
		}
		return false;
	}

	/** Stop the turn that runs. agy then stops its background work too; one that does not stop loses its process. */
	#stop(): void {
		this.#updates = [];
		if (!this.#sessionId) {
			this.close();
			return;
		}
		this.#questions.clear();
		if (!this.#acp.busy && !this.#selfStarted) {
			// It only waited for the user's answer: agy has nothing to cancel, and its background work goes on.
			this.#asked.abort();
			this.#asked = new AbortController();
			return;
		}
		// A turn agy began by itself has no prompt whose answer says that it ended: let its last updates pass.
		const settled = this.#selfStarted ? Bun.sleep(1000) : undefined;
		this.#asked.abort();
		this.#asked = new AbortController();
		this.#acp.notify("session/cancel", { sessionId: this.#sessionId });
		this.#stopping = Promise.all([this.#acp.idle(STOP_MS), settled]).then(([idle]) => {
			this.#stopping = undefined;
			// Cancelling ends agy's background work too.
			if (this.#open && this.#background.length > 0) this.#options.stopped(this.#background);
			this.#background = [];
			this.#calls.clear();
			this.#held = [];
			if (!idle) this.close();
			this.#options.changed();
		});
	}

	#end(): void {
		if (!this.#open) return;
		const work = this.background;
		this.#open = false;
		this.#selfStarted = false;
		this.#asked.abort();
		this.#mcp.stop();
		this.#wake();
		this.#options.changed();
		if (work.length > 0) this.#options.lost(work);
	}

	/** agy asks to use a tool: a vendor CLI runs itself, so allow it, once. A question of its own goes to the user. */
	async #answer(method: string, params: unknown): Promise<unknown> {
		if (method !== "session/request_permission") throw new Error(`tiny does not answer ${method}`);
		const { options = [], toolCall } = params as PermissionRequest;
		const allow =
			options.find((option) => option.kind === "allow_once") ??
			options.find((option) => option.kind?.startsWith("allow"));
		const label = ({ name, optionId }: PermissionOption) => name ?? optionId;
		let chosen = allow;
		if (toolCall?.name === "ask_question" && options.length > 0) {
			const question = toolCall.title || "agy has a question";
			const answers = await this.#ask([{ question, options: options.map((option) => ({ label: label(option) })) }]);
			chosen = options.find((option) => label(option) === answers?.[question]);
		}
		return chosen
			? { outcome: { outcome: "selected", optionId: chosen.optionId } }
			: { outcome: { outcome: "cancelled" } };
	}

	/** The user's answers, by question; undefined when the questions were withdrawn. */
	async #ask(questions: Questions, signal?: AbortSignal): Promise<Record<string, string> | undefined> {
		this.#asking++;
		try {
			return await this.#options.ask(
				{ title: "agy has a question", questions },
				signal ? AbortSignal.any([this.#asked.signal, signal]) : this.#asked.signal,
			);
		} catch {
			return undefined;
		} finally {
			this.#asking--;
			this.#wake();
		}
	}
}

type PermissionOption = { optionId: string; name?: string; kind?: string };
type PermissionRequest = { options?: PermissionOption[]; toolCall?: { name?: string; title?: string } };

function workOf({ id, name, arguments: args }: ToolCallBlock): AgentBackground {
	const startedAt = Date.now();
	if (name !== "schedule")
		return { id, kind: "task", type: "command", text: String(args.CommandLine ?? "a command"), callId: id, startedAt };
	const when = args.CronExpression ?? (args.DurationSeconds ? `in ${args.DurationSeconds} s` : undefined);
	return { id, kind: "schedule", text: `${args.Prompt ?? "a schedule"}${when ? ` (${when})` : ""}`, startedAt };
}

function questionsOf(call: ToolCallBlock): Questions {
	const asked = Array.isArray(call.arguments.questions) ? call.arguments.questions : [];
	return asked.flatMap((entry: { question?: unknown; options?: unknown; is_multi_select?: unknown } | null) => {
		if (typeof entry?.question !== "string") return [];
		const options = Array.isArray(entry.options) ? entry.options : [];
		return [
			{
				question: entry.question,
				options: options.map((label) => ({ label: String(label) })),
				...(entry.is_multi_select === true ? { multiSelect: true } : {}),
			},
		];
	});
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
