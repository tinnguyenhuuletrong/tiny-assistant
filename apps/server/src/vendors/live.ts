/**
 * The CLIs kept open between turns, one per chat. What a CLI started in the background (a command, a subagent, a
 * wakeup) lives in its process, so the process outlives the turn: it ends after `idleMs` without a turn or such work.
 */
export interface LiveCli {
	/** False once the process is gone. */
	readonly open: boolean;
	/** A turn runs, or something in the background would be lost with the process. */
	readonly busy: boolean;
	/** Settles once the process is gone. */
	readonly exited: Promise<unknown>;
	close(): void;
}

export class LiveClis<C extends LiveCli> {
	readonly #clis = new Map<number, C>();
	/** Processes that are ending, by chat. */
	readonly #ending = new Map<number, Promise<unknown>>();
	readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();

	/** tiny is about to stop (`Engine.stopping`). */
	stopping = false;

	constructor(readonly idleMs: number) {}

	get(sessionId: number): C | undefined {
		const cli = this.#clis.get(sessionId);
		return cli?.open ? cli : undefined;
	}

	add(sessionId: number, cli: C): void {
		this.#clis.set(sessionId, cli);
	}

	/** Call when a chat's CLI may have become idle or busy. */
	changed(sessionId: number): void {
		clearTimeout(this.#timers.get(sessionId));
		this.#timers.delete(sessionId);
		const cli = this.get(sessionId);
		if (!cli) return;
		if (!cli.busy) {
			const timer = setTimeout(() => {
				// It may just have begun a turn by itself.
				if (!this.get(sessionId)?.busy) void this.release(sessionId);
			}, this.idleMs);
			timer.unref?.();
			this.#timers.set(sessionId, timer);
		}
	}

	/** End a chat's CLI; settles once no process of the chat is left. */
	release(sessionId: number): Promise<unknown> {
		clearTimeout(this.#timers.get(sessionId));
		this.#timers.delete(sessionId);
		const cli = this.#clis.get(sessionId);
		this.#clis.delete(sessionId);
		if (cli) {
			cli.close();
			this.#ending.set(sessionId, cli.exited);
		}
		return this.#ending.get(sessionId) ?? Promise.resolve();
	}

	close(): void {
		for (const sessionId of [...this.#clis.keys()]) void this.release(sessionId);
	}
}
