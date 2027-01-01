/**
 * The part of an update that runs while tiny is stopped: put the new version in place, or the old one back.
 *
 * `main.ts` runs it, also right after a crash in the middle of an update, when no package can be relied on: this file
 * imports only what Bun brings. Everything is in `.tiny-update/` of this repo:
 *
 *   journal.json   the update that runs, or how the last one ended
 *   next/          the new version: a git worktree, with its packages and web app
 *   previous/      the packages and web app that the switch took out
 *
 * The journal says "switching" before the first change and "done" after the last. Whoever finds "switching" puts the
 * old version back; each step of that may run again.
 */
import {
	constants,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { UpdateResult } from "@tiny/core/protocol";

export const DATABASE = "assistant.sqlite";

/** What to switch to. `main.ts` of an older version may read it: add fields, never change one. */
export type Update = {
	id: string;
	/** Commits. */
	from: string;
	to: string;
	/** Folders git does not have, which move with the version: `node_modules`, `apps/web/dist`. */
	dirs: string[];
	dataDir: string;
	/** How long the new version may take to start, and how long it is watched after that. */
	startMs: number;
	watchMs: number;
};

export type Journal =
	/** `had`: which of `update.dirs` the old version has. */
	{ update: Update; state: "switching"; had?: string[] } | { update?: Update; state: "done"; result: UpdateResult };

export const updateFolder = (root: string) => join(root, ".tiny-update");
export const nextFolder = (root: string) => join(updateFolder(root), "next");
/** The database as it was before the last switch. */
export const backupFolder = (dataDir: string) => join(dataDir, "update-backup");

export function readJournal(root: string): Journal | undefined {
	try {
		return JSON.parse(readFileSync(join(updateFolder(root), "journal.json"), "utf8")) as Journal;
	} catch {
		return undefined;
	}
}

function writeJournal(root: string, journal: Journal): void {
	const file = join(updateFolder(root), "journal.json");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.new`, JSON.stringify(journal, null, "\t"), { flush: true });
	renameSync(`${file}.new`, file);
}

export function git(root: string, ...args: string[]): string {
	// No hooks: they are for the user's own commits and may do anything.
	const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
	if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
	return result.stdout.toString().trim();
}

/** What a program that failed says about it: its last error, without the code Bun prints around it, or its last lines. */
export function failure(output: string): string {
	const lines = Bun.stripANSI(output).trim().split("\n");
	const error = lines.findLast((line) => /^\s*(error|[A-Za-z]*Error): ./.test(line));
	return (error?.trim() ?? lines.slice(-12).join("\n")).slice(-1500);
}

/** Put the new version in place. If it throws, `goBack` puts everything as it was. */
export function switchTo(root: string, update: Update): void {
	if (git(root, "rev-parse", "HEAD") !== update.from) throw new Error("tiny's folder is at another commit than before");
	const previous = join(updateFolder(root), "previous");
	rmSync(previous, { recursive: true, force: true });
	copyDatabase(update.dataDir, backupFolder(update.dataDir));
	writeJournal(root, { update, state: "switching", had: update.dirs.filter((dir) => existsSync(join(root, dir))) });
	git(root, "merge", "--ff-only", "--quiet", update.to);
	for (const dir of update.dirs) {
		move(join(root, dir), join(previous, dir));
		move(join(nextFolder(root), dir), join(root, dir));
	}
}

/** The new version runs: keep it. */
export function keep(root: string, update: Update): void {
	finish(root, update, { ok: true });
}

/** Put the old version and its data back, however far the switch came. */
export function goBack(root: string, update: Update, reason: string): void {
	const journal = readJournal(root);
	if (journal?.state === "switching") {
		restoreFiles(root, update);
		const previous = join(updateFolder(root), "previous");
		for (const dir of update.dirs) {
			// Packages that only the new version has would be found before the old version's own.
			if (journal.had && !journal.had.includes(dir)) rmSync(join(root, dir), { recursive: true, force: true });
			if (!existsSync(join(previous, dir))) continue;
			rmSync(join(root, dir), { recursive: true, force: true });
			move(join(previous, dir), join(root, dir));
		}
		copyDatabase(backupFolder(update.dataDir), update.dataDir);
	}
	finish(root, update, { ok: false, reason });
}

/** git's files as the old version has them, also when git was killed while it wrote them. */
function restoreFiles(root: string, { from, to }: Update): void {
	clearLock(root);
	const head = git(root, "rev-parse", "HEAD");
	undoHalfWritten(root, head, head === from ? to : from);
	if (head === from) return;
	try {
		git(root, "reset", "--keep", "--quiet", from);
	} catch {
		// Someone edited tiny's files in the last minute: keep those edits where git can give them back.
		const who = ["-c", "user.name=tiny", "-c", "user.email=tiny@localhost"];
		git(root, ...who, "stash", "push", "--quiet", "--message", "edits from while tiny updated");
		git(root, "reset", "--keep", "--quiet", from);
	}
}

/** A git that was killed leaves its lock behind. One that still runs is done in a moment. */
function clearLock(root: string): void {
	const lock = resolve(root, git(root, "rev-parse", "--git-path", "index.lock"));
	for (let tries = 0; existsSync(lock) && tries < 50; tries++) Bun.sleepSync(100);
	rmSync(lock, { force: true });
}

/**
 * git moves HEAD last. Killed on its way from `head` to `other`, it leaves some files as `other` has them, and maybe one
 * that is cut off or gone: put those back. Any other content is an edit of the user's, and stays.
 */
function undoHalfWritten(root: string, head: string, other: string): void {
	if (!git(root, "status", "--porcelain")) return;
	const changed = (filter: string) =>
		git(root, "diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, "-z", head, other)
			.split("\0")
			.filter((file) => file && isWritten(join(root, file), root, `${other}:${file}`));
	for (const file of changed("A")) rmSync(join(root, file), { force: true });
	const known = changed("a");
	if (known.length > 0) git(root, "--literal-pathspecs", "checkout", "--quiet", head, "--", ...known);
}

/** Whether a file is gone, or has what git keeps as `blob` or the start of it. */
function isWritten(path: string, root: string, blob: string): boolean {
	const found = lstatSync(path, { throwIfNoEntry: false });
	if (!found) return true;
	if (!found.isFile()) return false;
	const written = readFileSync(path);
	const whole = Bun.spawnSync(["git", "cat-file", "blob", blob], { cwd: root });
	return whole.exitCode === 0 && written.equals(whole.stdout.subarray(0, written.length));
}

function finish(root: string, update: Update, end: { ok: boolean; reason?: string }): void {
	const { id, from, to } = update;
	writeJournal(root, { update, state: "done", result: { id, from, to, stage: "switch", at: Date.now(), ...end } });
	try {
		rmSync(join(updateFolder(root), "previous"), { recursive: true, force: true });
		removeNext(root);
	} catch (error) {
		console.warn(`[update] could not clean up: ${error}`);
	}
}

export function removeNext(root: string): void {
	rmSync(nextFolder(root), { recursive: true, force: true });
	git(root, "worktree", "prune");
}

function move(from: string, to: string): void {
	if (!existsSync(from)) return;
	mkdirSync(dirname(to), { recursive: true });
	try {
		renameSync(from, to);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		// The folder is a mount of its own.
		cpSync(from, to, { recursive: true, verbatimSymlinks: true });
		rmSync(from, { recursive: true, force: true });
	}
}

/** The database and what SQLite keeps next to it. Nobody may have it open. */
function copyDatabase(from: string, to: string): void {
	if (!existsSync(join(from, DATABASE))) return;
	mkdirSync(to, { recursive: true });
	for (const name of [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`]) {
		rmSync(join(to, name), { force: true });
		// Copy-on-write where the disk can, as on a Mac: a large database takes no time and no space.
		if (existsSync(join(from, name))) copyFileSync(join(from, name), join(to, name), constants.COPYFILE_FICLONE);
	}
}
