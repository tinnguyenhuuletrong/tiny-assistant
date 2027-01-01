import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { UpdateInfo, UpdateState } from "@tiny/core/protocol";
import { failure, goBack, readJournal, switchTo } from "../src/update/switch.ts";
import { until } from "./helpers.ts";

const SOURCE = resolve(import.meta.dir, "../src");

/**
 * A daemon that only updates itself, with the real `main.ts` and `Updater` around it. `how` is what goes wrong with a
 * version. Each version writes its name into the database when it starts, as a migration would.
 */
const daemon = (name: string, how: string) => `
import { Database } from "bun:sqlite";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Updater } from "${SOURCE}/update/updater.ts";

const how: string = "${how}";
const data = process.env.TEST_DATA!;
if (process.argv[2] === "--check") {
	if (how === "fails the test") throw new Error("no such setting");
	writeFileSync(join(process.argv[3]!, "report.json"), JSON.stringify({ database: { from: 1, to: 2 }, failed: how === "breaks a tool" ? ["tools/mine.ts"] : [], chats: 0 }));
	process.exit(0);
}
const db = new Database(join(data, "assistant.sqlite"), { create: true });
db.exec("CREATE TABLE IF NOT EXISTS starts (name TEXT)");
db.query("INSERT INTO starts VALUES (?)").run("${name}");
if (how === "does not start") throw new Error("cannot start: ${name}");
const updater = new Updater({
	root: join(import.meta.dir, "../../.."),
	config: { assistantDir: data, dataDir: data, secretNames: ["TEST_SECRET"] },
	requestSwitch: (update) => process.send!({ t: "switch", update }),
	startMs: 3000,
	watchMs: 600,
});
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const { pathname, searchParams } = new URL(request.url);
		if (pathname === "/busy") updater.answering = () => 1;
		if (pathname === "/now") return Response.json(updater.hurry());
		if (pathname === "/look") return Response.json(await updater.look());
		if (pathname === "/start") {
			const run = updater.start({ to: searchParams.get("to")!, testOnly: searchParams.has("test") });
			return Response.json(searchParams.has("test") ? await run : {});
		}
		const starts = db.query("SELECT name FROM starts").all().map((row) => (row as { name: string }).name);
		return Response.json({ name: "${name}", pid: process.pid, web: readFileSync(join(import.meta.dir, "../../web/dist/index.html"), "utf8"), starts, ...updater.state() });
	},
});
process.on("message", (message: { t: string }) => {
	if (message.t === "ping" && how !== "stops answering") process.send!({ t: "pong" });
	if (message.t === "settled") updater.settle();
	if (message.t === "go" && how === "crashes at work") setTimeout(() => { throw new Error("cannot work"); }, 200);
});
process.on("disconnect", () => process.exit(0));
process.on("SIGTERM", () => { db.close(); process.exit(0); });
writeFileSync(join(data, "port"), String(server.port));
if (how !== "hangs") process.send!({ t: "ready" });
`;

type State = UpdateState & { name: string; pid: number; web: string; starts: string[] };

const cleanups: (() => void | Promise<void>)[] = [];
afterAll(async () => {
	for (const cleanup of cleanups) await cleanup();
});

/** A published repo and a clone of it that runs "one", through the clone's own `main.ts`. */
async function setup() {
	const folder = mkdtempSync(join(tmpdir(), "tiny-update-"));
	const [origin, root, data] = ["origin", "clone", "data"].map((name) => join(folder, name)) as [
		string,
		string,
		string,
	];
	const git = (cwd: string, ...args: string[]) => {
		const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	mkdirSync(data);
	for (const dir of ["apps/server/src/update", "apps/web", "packages/core"])
		mkdirSync(join(origin, dir), { recursive: true });
	for (const file of ["main.ts", "update/switch.ts"]) cpSync(join(SOURCE, file), join(origin, "apps/server/src", file));
	git(origin, "init", "--quiet", "--initial-branch=main");
	writeFileSync(join(origin, ".gitignore"), "node_modules\ndist\n/.tiny-update/\n");
	writeFileSync(join(origin, "packages/core/package.json"), '{ "name": "@test/core", "version": "1.0.0" }');

	/** Publish a version. */
	const publish = (name: string, how = "", engines = ">=1") => {
		writeFileSync(
			join(origin, "package.json"),
			JSON.stringify({
				name: "test",
				workspaces: ["packages/*"],
				dependencies: { "@test/core": "workspace:*" },
				engines: { bun: engines },
				scripts: {
					"web:build":
						how === "does not build" ? "exit 3" : `mkdir -p apps/web/dist && echo ${name} > apps/web/dist/index.html`,
				},
			}),
		);
		writeFileSync(join(origin, "apps/server/src/daemon.ts"), daemon(name, how));
		Bun.spawnSync([process.execPath, "install"], { cwd: origin });
		git(origin, "add", "-A");
		git(origin, "commit", "--quiet", "-m", `Version ${name}`);
		return git(origin, "rev-parse", "HEAD");
	};
	const one = publish("one");
	git(folder, "clone", "--quiet", origin, root);
	Bun.spawnSync([process.execPath, "install"], { cwd: root });
	Bun.spawnSync([process.execPath, "run", "web:build"], { cwd: root });

	let main: Bun.Subprocess | undefined;
	const run = () => {
		rmSync(join(data, "port"), { force: true });
		main = Bun.spawn([process.execPath, join(root, "apps/server/src/main.ts")], {
			cwd: root,
			env: { ...process.env, TEST_DATA: data },
			stdout: "ignore",
			stderr: "ignore",
		});
		return main;
	};
	const ask = async <T>(path: string): Promise<T> => {
		const port = readFileSync(join(data, "port"), "utf8");
		return (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as T;
	};
	/** The state once nothing runs any more and `check` holds. */
	const settled = (check: (state: State) => boolean) =>
		until(
			"the update to end",
			async () => {
				const state = await ask<State>("/").catch(() => undefined);
				return state && !state.running && check(state) ? state : undefined;
			},
			20_000,
		);
	cleanups.push(async () => {
		main?.kill();
		await main?.exited;
		rmSync(folder, { recursive: true, force: true });
	});
	return { root, data, one, git, publish, run, ask, settled };
}

/** What an update leaves behind when it went back, or never switched. */
async function expectOld(tiny: Awaited<ReturnType<typeof setup>>, state: State) {
	expect(state.name).toBe("one");
	expect(state.web).toBe("one\n");
	expect(state.commit).toBe(tiny.one);
	// The other version wrote its name; the data from before it is back.
	expect(new Set(state.starts)).toEqual(new Set(["one"]));
	expect(tiny.git(tiny.root, "rev-parse", "HEAD")).toBe(tiny.one);
	expect(tiny.git(tiny.root, "status", "--porcelain")).toBe("");
	expect(existsSync(join(tiny.root, "node_modules/@test/core/package.json"))).toBe(true);
}

describe.concurrent("updating tiny", () => {
	test("switches to a version that runs, and keeps it", async () => {
		const tiny = await setup();
		tiny.run();
		await tiny.settled(() => true);
		expect(await tiny.ask<UpdateInfo>("/look")).toMatchObject({ next: null, commits: [] });
		const two = tiny.publish("two");
		const info = await tiny.ask<UpdateInfo>("/look");
		expect(info.blocked).toBeUndefined();
		expect(info.next).toMatchObject({ hash: two, title: "Version two" });

		expect(await tiny.ask(`/start?test&to=${two}`)).toMatchObject({
			ok: true,
			stage: "test",
			database: { from: 1, to: 2 },
		});
		expect((await tiny.settled(() => true)).name).toBe("one");

		await tiny.ask(`/start?to=${two}`);
		const state = await tiny.settled((now) => now.last?.stage === "switch");
		expect(state).toMatchObject({
			name: "two",
			web: "two\n",
			commit: two,
			last: { ok: true, from: tiny.one, to: two },
		});
		expect(state.starts).toEqual(["one", "two"]);
		expect(tiny.git(tiny.root, "status", "--porcelain")).toBe("");
		expect(tiny.git(tiny.root, "branch", "--show-current")).toBe("main");
		expect(readdirSync(join(tiny.root, ".tiny-update"))).toEqual(["journal.json"]);
		expect(tiny.git(tiny.root, "worktree", "list").split("\n")).toHaveLength(1);
	}, 40_000);

	test("lets answers finish before the restart, unless told to hurry", async () => {
		const tiny = await setup();
		tiny.run();
		await tiny.settled(() => true);
		await tiny.ask("/busy");
		expect(await tiny.ask<boolean>("/now")).toBe(false);
		await tiny.ask(`/start?to=${tiny.publish("two")}`);
		const waits = () => tiny.ask<State>("/").then((state) => state.running?.step === "wait");
		await until("the wait", waits, 20_000);
		await Bun.sleep(400);
		expect(await waits()).toBe(true);
		expect(await tiny.ask<boolean>("/now")).toBe(true);
		expect(await tiny.settled((now) => now.last !== null)).toMatchObject({ name: "two", last: { ok: true } });
	}, 40_000);

	test("stops when tiny's files changed during the wait, and answers again", async () => {
		const tiny = await setup();
		tiny.run();
		await tiny.settled(() => true);
		await tiny.ask("/busy");
		await tiny.ask(`/start?to=${tiny.publish("two")}`);
		await until("the wait", () => tiny.ask<State>("/").then((state) => state.running?.step === "wait"), 20_000);
		writeFileSync(join(tiny.root, "package.json"), "{}");
		await tiny.ask("/now");
		const state = await tiny.settled((now) => now.last !== null);
		expect(state).toMatchObject({ name: "one", last: { ok: false, stage: "test" } });
		expect(state.last?.reason).toContain("changes of your own");
	}, 40_000);

	for (const [how, reason] of [
		["does not start", "cannot start: two"],
		["hangs", "did not start in 3 seconds"],
		["crashes at work", "cannot work"],
	] as const)
		test(`goes back when the new version ${how}`, async () => {
			const tiny = await setup();
			tiny.run();
			await tiny.settled(() => true);
			const two = tiny.publish("two", how);
			await tiny.ask(`/start?to=${two}`);
			const state = await tiny.settled((now) => now.last !== null);
			expect(state.last).toMatchObject({ ok: false, stage: "switch", to: two });
			expect(state.last?.reason).toContain(reason);
			await expectOld(tiny, state);
		}, 40_000);

	for (const [how, reason] of [
		["fails the test", "failed: error: no such setting"],
		["breaks a tool", "cannot load tools/mine.ts"],
		["does not build", "Building the web app failed"],
	] as const)
		test(`never stops tiny when the new version ${how}`, async () => {
			const tiny = await setup();
			tiny.run();
			const { pid } = await tiny.settled(() => true);
			await tiny.ask(`/start?to=${tiny.publish("two", how)}`);
			const state = await tiny.settled((now) => now.last !== null);
			expect(state.last).toMatchObject({ ok: false, stage: "test" });
			expect(state.last?.reason).toContain(reason);
			expect(state.pid).toBe(pid);
			await expectOld(tiny, state);
		}, 40_000);

	test("goes back at the next start when everything was killed in the middle", async () => {
		const tiny = await setup();
		const main = tiny.run();
		await tiny.settled(() => true);
		await tiny.ask(`/start?to=${tiny.publish("two", "hangs")}`);
		await until("the switch", () => readJournal(tiny.root)?.state === "switching", 20_000);
		await until("the new version", () =>
			tiny.ask<State>("/").then(
				(state) => state.name === "two",
				() => false,
			),
		);
		main.kill("SIGKILL");
		await main.exited;
		// The daemon sees that main.ts is gone, and ends.
		await until("the daemon to end", () =>
			tiny.ask("/").then(
				() => false,
				() => true,
			),
		);
		tiny.run();
		const state = await tiny.settled((now) => now.last !== null);
		expect(state.last?.reason).toContain("stopped in the middle");
		await expectOld(tiny, state);
	}, 40_000);

	test("refuses what it cannot do safely", async () => {
		const tiny = await setup();
		tiny.run();
		await tiny.settled(() => true);
		const two = tiny.publish("two", "", ">=99");
		await tiny.ask(`/start?to=${two}`);
		expect((await tiny.settled((now) => now.last !== null)).last?.reason).toContain("needs Bun >=99");

		const file = join(tiny.root, "package.json");
		const before = readFileSync(file, "utf8");
		writeFileSync(file, `${before}\n`);
		expect((await tiny.ask<UpdateInfo>("/look")).blocked).toContain("package.json");
		writeFileSync(file, before);

		tiny.git(tiny.root, "commit", "--quiet", "--allow-empty", "-m", "Mine");
		expect((await tiny.ask<UpdateInfo>("/look")).blocked).toContain("Restart tiny first");
		tiny.git(tiny.root, "reset", "--quiet", "--hard", tiny.one);

		tiny.git(tiny.root, "branch", "--unset-upstream");
		expect((await tiny.ask<UpdateInfo>("/look")).blocked).toContain("follows no branch");
	}, 40_000);

	test("goes back when git was killed while it wrote the files", async () => {
		const { root, data, one, git, publish } = await setup();
		const clean = () => git(root, "status", "--porcelain");
		const [kept, origin] = [join(root, "packages/core/package.json"), join(root, "../origin")];
		writeFileSync(join(origin, "new.txt"), "a new file of the next version\n");
		const to = publish("two");
		git(root, "fetch", "--quiet");
		const show = (file: string) => Bun.spawnSync(["git", "show", `${to}:${file}`], { cwd: root }).stdout.toString();
		const update = { id: "1", from: one, to, dirs: [], dataDir: data, startMs: 1, watchMs: 1 };
		switchTo(root, update);
		// As `git merge` leaves it: the lock, HEAD at the old version, one file written, one cut off, one gone.
		git(root, "reset", "--quiet", "--hard", one);
		writeFileSync(join(root, "package.json"), show("package.json"));
		writeFileSync(join(root, "new.txt"), show("new.txt").slice(0, 9));
		rmSync(join(root, "apps/server/src/daemon.ts"));
		writeFileSync(join(root, ".git/index.lock"), "");
		writeFileSync(kept, `${readFileSync(kept, "utf8")}\n`);
		goBack(root, update, "why");
		expect(git(root, "rev-parse", "HEAD")).toBe(one);
		expect(clean()).toBe("M packages/core/package.json");
		git(root, "checkout", "--quiet", ".");
		git(root, "merge", "--quiet", "--ff-only", to);
		expect(clean()).toBe("");
	}, 40_000);

	test("going back leaves no packages that only the new version has", async () => {
		const { root, data, one, git, publish } = await setup();
		const to = publish("two");
		git(root, "fetch", "--quiet");
		const own = "packages/core/node_modules";
		const next = join(root, ".tiny-update/next", own);
		mkdirSync(next, { recursive: true });
		const update = { id: "1", from: one, to, dirs: ["node_modules", own], dataDir: data, startMs: 1, watchMs: 1 };
		switchTo(root, update);
		expect(existsSync(join(root, own))).toBe(true);
		goBack(root, update, "why");
		expect(existsSync(join(root, own))).toBe(false);
		expect(existsSync(join(root, "node_modules/@test/core/package.json"))).toBe(true);
	}, 40_000);

	test("the daemon ends with main.ts, also while it still opens", async () => {
		const { root } = await setup();
		const folder = mkdtempSync(join(tmpdir(), "tiny-orphan-"));
		cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
		writeFileSync(
			join(folder, "tiny.yaml"),
			`dataDir: ${folder}/data\nserver: { port: 0 }\nmodels: { providers: [] }\nengines: []\n`,
		);
		// A tool that takes its time: the daemon is still opening when main.ts goes.
		mkdirSync(join(folder, "tools"));
		writeFileSync(
			join(folder, "tools/slow.ts"),
			`await Bun.write("${folder}/opening", String(process.pid)); await Bun.sleep(3000); await Bun.write("${folder}/opened", "");`,
		);
		const main = Bun.spawn([process.execPath, join(SOURCE, "main.ts")], {
			cwd: root,
			env: { ...process.env, TINY_ASSISTANT_DIR: folder },
			stdio: ["ignore", "ignore", "ignore"],
		});
		const pid = Number(
			await until(
				"the daemon to open",
				() => existsSync(join(folder, "opening")) && readFileSync(join(folder, "opening"), "utf8"),
				20_000,
			),
		);
		main.kill("SIGKILL");
		const alive = () => {
			try {
				return process.kill(pid, 0);
			} catch {
				return false;
			}
		};
		await until("the daemon to end", () => !alive());
		expect(existsSync(join(folder, "opened"))).toBe(false);
	}, 40_000);

	test("going back keeps what you edited meanwhile, and may run twice", async () => {
		const { root, data, one, git, publish } = await setup();
		const to = publish("two");
		git(root, "fetch", "--quiet");
		const update = { id: "1", from: one, to, dirs: ["apps/web/dist"], dataDir: data, startMs: 1, watchMs: 1 };
		switchTo(root, update);
		const file = join(root, "apps/server/src/daemon.ts");
		writeFileSync(file, `${readFileSync(file, "utf8")}// mine\n`);
		goBack(root, update, "why");
		goBack(root, update, "why");
		expect(git(root, "rev-parse", "HEAD")).toBe(one);
		expect(git(root, "stash", "show", "-p")).toContain("+// mine");
		expect(readFileSync(join(root, "apps/web/dist/index.html"), "utf8")).toBe("one\n");
	}, 40_000);
});

test("without git, tiny only cannot update itself", () => {
	const script = `import { Updater } from "${SOURCE}/update/updater.ts"; console.log(new Updater({ root: process.cwd(), config: {} as never }).state().commit);`;
	const ran = Bun.spawnSync([process.execPath, "-e", script], {
		cwd: resolve(SOURCE, "../../.."),
		env: { PATH: "/nowhere" },
	});
	expect(ran.stdout.toString().trim()).toBe("null");
});

test("a failure is told by its error, or by the last lines", () => {
	expect(failure("1 | code\n\u001b[31merror\u001b[0m: no such chat\n  at x.ts:1")).toBe("error: no such chat");
	expect(failure("one\ntwo")).toBe("one\ntwo");
});
