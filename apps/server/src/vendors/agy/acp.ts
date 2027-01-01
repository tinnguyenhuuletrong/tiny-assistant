/**
 * A client of the Agent Client Protocol (ACP, https://agentclientprotocol.com): JSON-RPC 2.0, one message per line,
 * over the stdio of `agy acp`. Only what tiny uses: requests, notifications, and answering the agent's own requests.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Message = {
	jsonrpc: "2.0";
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
};

export class AcpError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

export type AcpOptions = {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	/** A notification from the agent (`session/update`). */
	onNotification(method: string, params: unknown): void;
	/** A request from the agent (`session/request_permission`); throw to answer with an error. */
	onRequest(method: string, params: unknown): Promise<unknown>;
};

export class AcpClient {
	readonly #child: ChildProcessWithoutNullStreams;
	readonly #pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	readonly #stderr: string[] = [];
	#next = 1;
	#exited: Error | undefined;
	/** Settles when the process exits. */
	readonly exited: Promise<void>;

	constructor(readonly options: AcpOptions) {
		this.#child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: options.env as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"],
			// Out of reach of the terminal's Ctrl+C: tiny ends it.
			detached: true,
		});
		this.#child.stderr.on("data", (chunk: Buffer) => {
			this.#stderr.push(String(chunk));
			if (this.#stderr.length > 40) this.#stderr.shift();
		});
		createInterface({ input: this.#child.stdout }).on("line", (line) => this.#receive(line));
		this.exited = new Promise((resolve) => {
			const done = (error: Error) => {
				if (this.#exited) return;
				this.#exited = error;
				for (const pending of this.#pending.values()) pending.reject(error);
				this.#pending.clear();
				resolve();
			};
			this.#child.on("error", (error) => done(new Error(`${options.command}: ${error.message}`)));
			this.#child.on("exit", (code, signal) => {
				const tail = this.stderr().trim().split("\n").slice(-5).join("\n");
				done(new Error(`${options.command} exited (${signal ?? `code ${code}`})${tail ? `: ${tail}` : ""}`));
			});
		});
	}

	get pid(): number | undefined {
		return this.#child.pid;
	}

	/** The last of what the agent wrote to stderr. */
	stderr(): string {
		return this.#stderr.join("");
	}

	request<T>(method: string, params: unknown): Promise<T> {
		if (this.#exited) return Promise.reject(this.#exited);
		const id = this.#next++;
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
			this.#write({ jsonrpc: "2.0", id, method, params });
		});
	}

	/** A request waits for its answer. */
	get busy(): boolean {
		return this.#pending.size > 0;
	}

	/** True once every request is answered, false when that takes longer than `ms`. */
	async idle(ms: number): Promise<boolean> {
		const deadline = Date.now() + ms;
		while (this.#pending.size > 0 && Date.now() < deadline) await Bun.sleep(20);
		return this.#pending.size === 0;
	}

	notify(method: string, params: unknown): void {
		if (!this.#exited) this.#write({ jsonrpc: "2.0", method, params });
	}

	/** SIGTERM, then SIGKILL if agy is still there a few seconds later. */
	kill(): void {
		if (this.#exited) return;
		this.#child.kill();
		setTimeout(() => {
			if (!this.#exited) this.#child.kill("SIGKILL");
		}, 3000).unref?.();
	}

	#write(message: Message): void {
		this.#child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	#receive(line: string): void {
		let message: Message;
		try {
			message = JSON.parse(line) as Message;
		} catch {
			return; // not ours: a log line
		}
		if (message.method === undefined && message.id !== undefined) {
			const pending = this.#pending.get(Number(message.id));
			if (!pending) return;
			this.#pending.delete(Number(message.id));
			if (message.error) pending.reject(new AcpError(message.error.code, message.error.message));
			else pending.resolve(message.result);
			return;
		}
		if (message.method === undefined) return;
		if (message.id === undefined) {
			this.options.onNotification(message.method, message.params);
			return;
		}
		const id = message.id;
		this.options.onRequest(message.method, message.params).then(
			(result) => this.#write({ jsonrpc: "2.0", id, result }),
			(error) =>
				this.#write({
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: error instanceof Error ? error.message : String(error) },
				}),
		);
	}
}
