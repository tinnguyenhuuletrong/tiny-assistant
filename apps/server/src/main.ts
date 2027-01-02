#!/usr/bin/env bun
/**
 * Starts tiny: runs the daemon (`daemon.ts`) in a process of its own and, when the daemon asks for it, switches to a new
 * version and back again if that one does not run. It must work when the rest of tiny does not, so it imports only
 * `update/switch.ts` and what Bun brings.
 *
 * It goes on with its own code when the daemon is already a newer version: add messages, never change one.
 */
import { join, resolve } from "node:path";
import { failure, goBack, keep, readJournal, switchTo, type Update } from "./update/switch.ts";

export type ToDaemon =
	/** Start working: nothing of the chats runs before. */
	| { t: "go" }
	/** This version stays. */
	| { t: "settled" }
	| { t: "ping" };
export type FromDaemon = { t: "ready" } | { t: "switch"; update: Update } | { t: "pong" };

const root = resolve(import.meta.dir, "../../..");
/** The daemon takes up to 5 seconds to close. */
const STOP_MS = 15_000;
const PONG_MS = 10_000;

const log = (text: string) => console.log(`[update] ${text}`);

/** Set once tiny itself is told to stop. */
let stopping = false;
let current: Daemon | undefined;

class Daemon {
	readonly #process: Bun.Subprocess<"inherit", "inherit", "pipe">;
	readonly #ready = Promise.withResolvers<void>();
	readonly #update = Promise.withResolvers<Update>();
	#pong = Promise.withResolvers<void>();
	#errors = "";

	constructor(args: string[] = []) {
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- the signals go to the one that runs
		current = this;
		this.#process = Bun.spawn([process.execPath, join(import.meta.dir, "daemon.ts"), ...args], {
			env: process.env,
			stdio: ["inherit", "inherit", "pipe"],
			ipc: (message: FromDaemon) => {
				if (message.t === "ready") this.#ready.resolve();
				else if (message.t === "switch") this.#update.resolve(message.update);
				else if (message.t === "pong") this.#pong.resolve();
			},
		});
		void this.#copyErrors();
	}

	async #copyErrors(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of this.#process.stderr) {
			process.stderr.write(chunk);
			this.#errors = (this.#errors + decoder.decode(chunk, { stream: true })).slice(-2000);
		}
	}

	get exited(): Promise<number> {
		return this.#process.exited;
	}

	send(message: ToDaemon): void {
		try {
			this.#process.send(message);
		} catch {
			// It just ended; `exited` says so.
		}
	}

	signal(signal: NodeJS.Signals): void {
		this.#process.kill(signal);
	}

	async stop(): Promise<void> {
		this.signal("SIGTERM");
		const timer = setTimeout(() => this.signal("SIGKILL"), STOP_MS);
		await this.exited;
		clearTimeout(timer);
	}

	/** This version stays: let it work as soon as it can. */
	settle(): this {
		void this.#ready.promise.then(() => {
			this.send({ t: "go" });
			this.send({ t: "settled" });
		});
		return this;
	}

	/** The update the daemon asks for, or the code it ended with. */
	next(): Promise<Update | number> {
		return Promise.race([this.#update.promise, this.exited]);
	}

	/** Start a new version and watch it. Returns what is wrong with it, if anything. */
	async prove({ startMs, watchMs }: Update): Promise<string | undefined> {
		const started = await this.#within(this.#ready.promise, startMs);
		if (started !== "yes") return started === "ended" ? this.#ended() : `it did not start in ${startMs / 1000} seconds`;
		this.send({ t: "go" });
		const end = Date.now() + watchMs;
		while (Date.now() < end) {
			this.#pong = Promise.withResolvers();
			this.send({ t: "ping" });
			const answered = await this.#within(this.#pong.promise, PONG_MS);
			if (answered !== "yes") return answered === "ended" ? this.#ended() : "it stopped answering";
			if ((await this.#within(new Promise(() => {}), Math.min(1000, watchMs))) === "ended") return this.#ended();
		}
		return undefined;
	}

	#ended(): string {
		const why = failure(this.#errors);
		return `it stopped by itself${why ? `: ${why}` : ""}`;
	}

	async #within(event: Promise<void>, ms: number): Promise<"yes" | "ended" | "late"> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((done) => {
			timer = setTimeout(() => done("late"), ms);
		});
		const outcome = await Promise.race([
			event.then(() => "yes" as const),
			this.exited.then(() => "ended" as const),
			late,
		]);
		clearTimeout(timer);
		return outcome;
	}
}

/** Switch to the new version. Returns the daemon that runs in the end: the new one, or the old one again. */
async function apply(update: Update): Promise<Daemon> {
	log(`switching from ${update.from.slice(0, 7)} to ${update.to.slice(0, 7)}`);
	let problem: string | undefined;
	let daemon: Daemon | undefined;
	try {
		switchTo(root, update);
		daemon = new Daemon();
		problem = await daemon.prove(update);
		if (!problem && !stopping) {
			keep(root, update);
			daemon.send({ t: "settled" });
			log("the new version runs");
			return daemon;
		}
	} catch (error) {
		problem = error instanceof Error ? error.message : String(error);
	}
	// Nobody may have the database open while the old one comes back.
	await daemon?.stop();
	// The journal still says "switching": the next start puts the old version back.
	if (stopping) process.exit(0);
	log(`going back to ${update.from.slice(0, 7)}: ${problem}`);
	goBack(root, update, problem ?? "unknown");
	return new Daemon().settle();
}

for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		stopping = true;
		current?.signal("SIGTERM");
	});

const args = process.argv.slice(2);
if (args.length > 0) process.exit(await new Daemon(args).exited);

const left = readJournal(root);
if (left?.state === "switching") {
	log("the last update was cut off: going back");
	goBack(root, left.update, "tiny or the computer stopped in the middle of the update");
}
let daemon = new Daemon().settle();
for (;;) {
	const next = await daemon.next();
	if (typeof next === "number") process.exit(next);
	await daemon.stop();
	if (stopping) process.exit(0);
	daemon = await apply(next);
}
