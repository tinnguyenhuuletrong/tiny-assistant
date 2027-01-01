/**
 * CLIs that outlived the tiny that started them. Killed outright, tiny cannot end its CLIs, and one with work in the
 * background goes on for a while. Each one is noted in a file while it runs, so that the next tiny can end it before it
 * opens the same session again.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How long a left-over CLI may take to end itself before it is killed. */
const EXIT_MS = 10_000;

/** `ps` rounds: the same process may show a start a second apart. */
const SAME_START_MS = 2000;

type Note = { started: number; parent: number };

export class Leftovers {
	/** `dir` holds one file per running CLI, named by its process id. */
	constructor(readonly dir: string) {}

	/** Note a CLI that tiny just started, until `exited`. The CLI runs on without a note if that fails. */
	add(pid: number, exited: Promise<unknown>): void {
		const note = look(pid);
		if (!note) return;
		const file = join(this.dir, String(pid));
		try {
			mkdirSync(this.dir, { recursive: true });
			writeFileSync(file, JSON.stringify(note));
		} catch (error) {
			console.warn(`[engine] could not note process ${pid}: ${error}`);
			return;
		}
		const forget = () => rmSync(file, { force: true });
		void exited.then(forget, forget);
	}

	/** End what an earlier tiny left running; settles once it is gone. Returns how many there were. */
	async end(): Promise<number> {
		let files: string[] = [];
		try {
			files = readdirSync(this.dir).filter((name) => /^\d+$/.test(name));
		} catch {
			// No CLI was ever noted.
		}
		const ended = await Promise.all(files.map((name) => this.#end(Number(name), join(this.dir, name))));
		return ended.filter(Boolean).length;
	}

	async #end(pid: number, file: string): Promise<boolean> {
		const now = look(pid);
		const note = read(file);
		const same = now && note && Math.abs(now.started - note.started) <= SAME_START_MS;
		// Its parent is still the tiny that started it: that one runs, and so may its CLI.
		if (same && now.parent === note.parent) return false;
		if (same) {
			signal(pid, "SIGTERM");
			const deadline = Date.now() + EXIT_MS;
			while (signal(pid, 0) && Date.now() < deadline) await Bun.sleep(50);
			signal(pid, "SIGKILL");
		}
		rmSync(file, { force: true });
		return Boolean(same);
	}
}

/** When a process started, and its parent: together with its id they say that it is the one tiny started. */
function look(pid: number): Note | undefined {
	try {
		const { stdout } = Bun.spawnSync(["ps", "-o", "ppid=,lstart=", "-p", String(pid)], {
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
		});
		const [, parent, start] = /^\s*(\d+)\s+(.+?)\s*$/.exec(stdout.toString()) ?? [];
		const started = Date.parse(`${start} UTC`);
		return Number.isNaN(started) ? undefined : { started, parent: Number(parent) };
	} catch {
		return undefined; // no `ps` here
	}
}

function read(file: string): Note | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Note;
	} catch {
		return undefined;
	}
}

/** False when there is no such process. */
function signal(pid: number, name: NodeJS.Signals | 0): boolean {
	try {
		process.kill(pid, name);
		return true;
	} catch {
		return false;
	}
}
