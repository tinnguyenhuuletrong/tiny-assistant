/**
 * Updates tiny from its git repo. Everything that takes long or may fail happens first, in a folder of its own, while
 * tiny goes on: download, install, build, and a test with a copy of the data (`check.ts`). Only then `main.ts` stops
 * tiny, switches, watches the new version, and goes back if it does not run (`switch.ts`).
 *
 * The web app's button and a chat's `update_tiny` both call `start`: neither can leave a step out.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateCommit, UpdateInfo, UpdateResult, UpdateState, UpdateStep } from "@tiny/core/protocol";
import type { Config } from "../config.ts";
import { withoutSecrets } from "../mcp/env.ts";
import { HttpError } from "../service.ts";
import type { CheckReport } from "./check.ts";
import { DATABASE, failure, nextFolder, readJournal, removeNext, type Update } from "./switch.ts";

const MINUTE = 60_000;
const MAX_COMMITS = 50;

type Options = {
	/** tiny's own repo. */
	root: string;
	config: Pick<Config, "assistantDir" | "dataDir" | "secretNames">;
	/** Hands the prepared update to `main.ts`, which stops this process; absent: nobody is there to do that. */
	requestSwitch?: (update: Update) => void;
	startMs?: number;
	watchMs?: number;
	/** How long running answers may go on before the restart cuts them off. */
	finishMs?: number;
};

export class Updater {
	readonly #options: Options;
	/** The commit this process runs; null: not from a git repo. */
	readonly #commit: string | null;
	#running: UpdateState["running"] = null;
	#last: UpdateResult | null = null;
	#abort: AbortController | undefined;
	readonly #settled = Promise.withResolvers<void>();
	readonly #listeners = new Set<() => void>();
	/** The user's tools, workflows and UI that this version cannot load either. */
	failedCode: () => string[] = () => [];
	/** How many answers of vendor CLIs run: the restart would cut them off. */
	answering: () => number = () => 0;
	#hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	#hurry = false;

	constructor(options: Options) {
		this.#options = options;
		this.#commit = commitOf(options.root);
		const journal = readJournal(options.root);
		if (journal?.state === "done") this.#last = journal.result;
		if (journal?.state === "switching" && options.requestSwitch) {
			const { id, from, to } = journal.update;
			this.#running = { id, from, to, step: "watch" };
		} else this.#settled.resolve();
	}

	/** Settles once it is sure that this version stays. Until then, new work could be lost by going back. */
	get settled(): Promise<void> {
		return this.#settled.promise;
	}

	/** `main.ts` says that this version stays. */
	settle(): void {
		const journal = readJournal(this.#options.root);
		if (journal?.state === "done") this.#last = journal.result;
		if (this.#running?.step === "watch") this.#running = null;
		this.#settled.resolve();
		this.#changed();
	}

	/** Set from when an update waits to restart tiny: settles if it does not come to that. New answers wait for it. */
	get holding(): Promise<void> | undefined {
		return this.#hold?.promise;
	}

	/** Restart now, also if answers run. False: the update does not wait for any. */
	hurry(): boolean {
		if (this.#running?.step !== "wait") return false;
		this.#hurry = true;
		return true;
	}

	get root(): string {
		return this.#options.root;
	}

	state(): UpdateState {
		return { commit: this.#commit, running: this.#running, last: this.#last };
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}

	/** Stop an update that has not switched yet. */
	close(): void {
		this.#abort?.abort(new Error("tiny stopped"));
	}

	/** Look for a new version. Changes nothing but what git knows about the remote. */
	async look(): Promise<UpdateInfo> {
		const head = this.#commit;
		const none = { branch: null, current: null, next: null, commits: [], more: 0 };
		if (!head) return { ...none, blocked: "tiny does not run from a git clone of its own" };
		const branch = await this.#git("rev-parse", "--abbrev-ref", "HEAD");
		const current = await this.#commitOf(head);
		const found = { ...none, branch, current };
		const upstream = await this.#git("rev-parse", "--abbrev-ref", "@{upstream}").catch(() => undefined);
		if (!upstream)
			return { ...found, blocked: `The branch ${branch} follows no branch on the remote. Switch to main first.` };
		const remote = await this.#git("config", `branch.${branch}.remote`);
		await this.#git("fetch", "--quiet", "--prune", remote).catch((error) => {
			throw new HttpError(502, `Cannot look for a new version: ${message(error)}`);
		});
		const tip = await this.#git("rev-parse", "--verify", upstream).catch(() => undefined);
		if (!tip) return { ...found, blocked: `The branch ${branch} is gone from the remote. Switch to main first.` };
		if (await this.#isAncestor(tip, head)) return found;

		const count = Number(await this.#git("rev-list", "--count", "--first-parent", `${head}..${tip}`));
		const listed = await this.#git(
			"log",
			"--first-parent",
			`--max-count=${MAX_COMMITS}`,
			`--format=${COMMIT_FORMAT}`,
			`${head}..${tip}`,
		);
		const commits = commitsIn(listed);
		const blocked = await this.#blocked(head, tip);
		return {
			...found,
			next: commits[0] ?? null,
			commits,
			more: Math.max(0, count - commits.length),
			...(blocked ? { blocked } : {}),
		};
	}

	/** Why tiny cannot go from `head` to `to` by itself. */
	async #blocked(head: string, to: string): Promise<string | undefined> {
		if (!this.#options.requestSwitch) return "tiny was started without main.ts (make dev). Start it with make start.";
		if ((await this.#git("rev-parse", "HEAD")) !== head)
			return "tiny's files changed since it started. Restart tiny first.";
		const edited = await this.#git("status", "--porcelain", "--untracked-files=no");
		if (edited)
			return `tiny's files have changes of your own; commit or undo them first:\n${edited.split("\n").slice(0, 10).join("\n")}`;
		if (!(await this.#isAncestor(head, to))) return "tiny's folder has commits of your own that the new version lacks.";
		return undefined;
	}

	/** What changed in which files, for a model that wants to look closer. */
	filesChanged(to: string): Promise<string> {
		return this.#git("diff", "--stat=100", `${this.#commit}..${to}`);
	}

	/**
	 * Update to the commit `to`, which `look` has shown. Settles with what stopped it, or after a test alone; when the
	 * switch starts, this process ends, and the next one has the result (`resultOf`).
	 */
	async start(options: { to: string; id?: string; testOnly?: boolean; signal?: AbortSignal }): Promise<UpdateResult> {
		if (this.#running) throw new HttpError(409, "An update is already running");
		const from = this.#commit;
		if (!from) throw new HttpError(409, "tiny does not run from a git clone of its own");
		const { to, id = crypto.randomUUID(), testOnly = false } = options;
		if (!/^[0-9a-f]{40}$/.test(to)) throw new HttpError(400, "Expected the full hash of a commit");
		this.#abort = new AbortController();
		const signal = options.signal ? AbortSignal.any([this.#abort.signal, options.signal]) : this.#abort.signal;
		this.#running = { id, from, to, step: "download", ...(testOnly ? { testOnly } : {}) };
		this.#changed();
		const end = (result: Pick<UpdateResult, "ok" | "reason" | "database">): UpdateResult => {
			this.#last = { id, from, to, stage: "test", at: Date.now(), ...result };
			this.#running = null;
			this.#hold?.resolve();
			this.#hold = undefined;
			this.#changed();
			return this.#last;
		};
		try {
			const { database } = await this.#prepare(from, to, signal);
			if (testOnly) return end({ ok: true, database });
			await this.#letFinish(signal);
			// Minutes may have passed.
			const blocked = await this.#blocked(from, to);
			if (blocked) throw new Error(blocked);
			signal.throwIfAborted();
			this.#step("switch");
			const dirs = [...new Set([...movedDirs(this.root), ...movedDirs(nextFolder(this.root))])];
			const { startMs = MINUTE, watchMs = 15_000 } = this.#options;
			this.#options.requestSwitch!({ id, from, to, dirs, dataDir: this.#options.config.dataDir, startMs, watchMs });
			return await new Promise<never>(() => {});
		} catch (error) {
			return end({ ok: false, reason: message(error) });
		}
	}

	/** How an update ended that an earlier process of tiny started; undefined: it never came to the switch. */
	async resultOf(id: string): Promise<UpdateResult | undefined> {
		await this.settled;
		return this.#last?.id === id ? this.#last : undefined;
	}

	#step(step: UpdateStep): void {
		if (this.#running) this.#running = { ...this.#running, step };
		this.#changed();
	}

	/** Hold new answers back, and let those that run end. */
	async #letFinish(signal: AbortSignal): Promise<void> {
		this.#hold = Promise.withResolvers();
		this.#hurry = false;
		this.#step("wait");
		const until = Date.now() + (this.#options.finishMs ?? 10 * MINUTE);
		do {
			await Bun.sleep(100);
			signal.throwIfAborted();
		} while (this.answering() > 0 && !this.#hurry && Date.now() < until);
	}

	async #prepare(from: string, to: string, signal: AbortSignal): Promise<CheckReport> {
		const info = await this.look();
		if (info.blocked) throw new Error(info.blocked);
		if (!info.next) throw new Error("tiny is up to date");
		if (!(await this.#isAncestor(to, info.next.hash)) || (await this.#isAncestor(to, from)))
			throw new Error("This is not one of the new versions");

		const next = nextFolder(this.root);
		const built = join(next, "node_modules", ".tiny-built");
		if (!existsSync(built) || readFileSync(built, "utf8") !== to) {
			removeNext(this.root);
			await this.#git("worktree", "add", "--quiet", "--detach", next, to);
			const wanted = JSON.parse(readFileSync(join(next, "package.json"), "utf8")).engines?.bun;
			if (wanted && !Bun.semver.satisfies(Bun.version, wanted))
				throw new Error(`The new version needs Bun ${wanted}; this is ${Bun.version}. Run \`bun upgrade\` first.`);
			this.#step("install");
			await this.#run("Installing the packages", ["install", "--frozen-lockfile"], { signal, minutes: 10 });
			this.#step("build");
			await this.#run("Building the web app", ["run", "web:build"], { signal, minutes: 5 });
			mkdirSync(join(next, "node_modules"), { recursive: true });
			writeFileSync(built, to);
		}

		this.#step("test");
		return this.#test(signal);
	}

	async #test(signal: AbortSignal): Promise<CheckReport> {
		const { assistantDir, dataDir } = this.#options.config;
		const database = join(dataDir, DATABASE);
		const size = existsSync(database) ? statSync(database).size : 0;
		const disk = statfsSync(dataDir);
		// A copy to test with, the backup, and room to work.
		if (disk.bavail * disk.bsize < size * 3) throw new Error("Not enough free disk space for a copy and a backup");

		// In the data folder: the copy is as private as the data.
		const folder = join(dataDir, "update-test");
		rmSync(folder, { recursive: true, force: true });
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		try {
			await this.#run("The test of the new version", ["apps/server/src/main.ts", "--check", folder], {
				signal,
				minutes: 5,
				// It is tiny itself, so it gets what this process got.
				env: { ...process.env, TINY_ASSISTANT_DIR: assistantDir },
			});
			const report = JSON.parse(readFileSync(join(folder, "report.json"), "utf8")) as CheckReport;
			const known = new Set(this.failedCode());
			const broken = report.failed.filter((file) => !known.has(file));
			if (broken.length > 0) throw new Error(`The new version cannot load ${broken.join(", ")} of your assistant`);
			return report;
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	}

	/** Run Bun in the new version's folder. */
	async #run(
		what: string,
		args: string[],
		options: { signal: AbortSignal; minutes: number; env?: Record<string, string | undefined> },
	): Promise<void> {
		options.signal.throwIfAborted();
		const child = Bun.spawn([process.execPath, ...args], {
			cwd: nextFolder(this.root),
			env: options.env ?? withoutSecrets(this.#options.config.secretNames),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			signal: options.signal,
			timeout: options.minutes * MINUTE,
		});
		const [out, errors] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		options.signal.throwIfAborted();
		if (child.exitCode === 0) return;
		console.warn(`[update] ${what} failed:\n${out}\n${errors}`);
		const why = child.signalCode ? `it took more than ${options.minutes} minutes` : failure(errors.trim() || out);
		throw new Error(`${what} failed: ${why}`);
	}

	async #git(...args: string[]): Promise<string> {
		const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", ...args], {
			cwd: this.root,
			// Nobody is there to type a password.
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(args[0] === "fetch" ? await this.#quietSsh() : {}) },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: MINUTE,
		});
		const [out, errors] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		if (child.exitCode !== 0) throw new Error(failure(errors) || `git ${args[0]} failed`);
		return out.trim();
	}

	/** An SSH command of the user's own, often with a key of its own, stays as it is. */
	async #quietSsh(): Promise<Record<string, string>> {
		if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return {};
		const own = await this.#git("config", "core.sshCommand").catch(() => "");
		return own ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
	}

	#isAncestor(older: string, newer: string): Promise<boolean> {
		return this.#git("merge-base", "--is-ancestor", older, newer).then(
			() => true,
			() => false,
		);
	}

	async #commitOf(hash: string): Promise<UpdateCommit | null> {
		return commitsIn(await this.#git("log", "-1", `--format=${COMMIT_FORMAT}`, hash))[0] ?? null;
	}
}

/** The commit of the repo whose folder this is; null: it is none, or there is no git. */
function commitOf(root: string): string | null {
	try {
		const head = Bun.spawnSync(["git", "rev-parse", "--show-toplevel", "HEAD"], { cwd: root });
		const [top, commit] = head.stdout.toString().trim().split("\n");
		// A copy of tiny inside another repo is not that repo's to update.
		const own = head.exitCode === 0 && top && statSync(top).ino === statSync(root).ino;
		return own && commit ? commit : null;
	} catch {
		return null;
	}
}

const COMMIT_FORMAT = "%H%x1f%cI%x1f%s%x1f%b%x1e";

function commitsIn(log: string): UpdateCommit[] {
	return log
		.split("\x1e")
		.map((entry) => entry.trim().split("\x1f"))
		.filter((parts) => parts.length === 4)
		.map(([hash, date, subject, body]) => {
			// GitHub's merge commits name the branch first and say what it is about below.
			const title = subject!.startsWith("Merge pull request") ? body!.trim().split("\n")[0] : undefined;
			return { hash: hash!, date: date!, title: title || subject! };
		});
}

/** What a version has beside git's files, as folders below `root`. */
function movedDirs(root: string): string[] {
	const packages = [...new Bun.Glob("{packages,apps,examples}/*/package.json").scanSync(root)].map((file) =>
		file.slice(0, -"package.json".length),
	);
	return ["node_modules", ...packages.map((dir) => `${dir}node_modules`), "apps/web/dist"].filter((dir) =>
		existsSync(join(root, dir)),
	);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
