/**
 * Questions of vendor CLIs, waiting for the user's answer. A chat shows one at a time: others (two subagents may ask at
 * once) wait for theirs. In memory only: a question ends with the CLI that asked it.
 */
import type { AgentQuestion } from "@tiny/core/protocol";

type Answers = Record<string, string>;

export class Questions {
	readonly #open = new Map<number, { id: string; answer(answers: Answers): void }>();
	readonly #lines = new Map<number, Promise<unknown>>();

	/** `show` puts a chat's question on the screen, or takes it off (null). */
	constructor(readonly show: (sessionId: number, question: AgentQuestion | null) => Promise<void>) {}

	ask(sessionId: number, question: Omit<AgentQuestion, "id">, signal: AbortSignal): Promise<Answers> {
		const before = this.#lines.get(sessionId) ?? Promise.resolve();
		const asked = before.then(() => this.#ask(sessionId, question, signal));
		this.#lines.set(
			sessionId,
			asked.catch(() => undefined),
		);
		return asked;
	}

	/** False when that question no longer waits. */
	answer(sessionId: number, questionId: string, answers: Answers): boolean {
		const open = this.#open.get(sessionId);
		if (open?.id !== questionId) return false;
		this.#open.delete(sessionId);
		open.answer(answers);
		return true;
	}

	async #ask(sessionId: number, question: Omit<AgentQuestion, "id">, signal: AbortSignal): Promise<Answers> {
		signal.throwIfAborted();
		const id = crypto.randomUUID();
		const { promise: answered, resolve, reject } = Promise.withResolvers<Answers>();
		const withdraw = () => reject(new Error("The question was withdrawn"));
		this.#open.set(sessionId, { id, answer: resolve });
		signal.addEventListener("abort", withdraw, { once: true });
		answered.catch(() => {});
		try {
			await this.show(sessionId, { id, ...question });
			return await answered;
		} finally {
			signal.removeEventListener("abort", withdraw);
			this.#open.delete(sessionId);
			await this.show(sessionId, null).catch(() => undefined);
		}
	}
}
