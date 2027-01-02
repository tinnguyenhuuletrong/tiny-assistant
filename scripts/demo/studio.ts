/**
 * The studio: a daemon of its own in a temporary folder (none of your chats), screens that show it, and a camera. Each
 * screen is a real browser page; its frames are put on one picture with ffmpeg.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Browser, type CDPSession, chromium, type Page } from "playwright-core";

const REPO = join(import.meta.dir, "../..");
const PORT = Number(process.env.DEMO_PORT ?? 7797);
export const MEDIA = join(REPO, "docs/media");

/** The picture, in points, and how many pixels a point has in the video. */
const STAGE = { width: 1280, height: 800 };
const SCALE = 1.5;
const FPS = 30;
/** Said in the file, too, or players guess and shift the colors. */
const COLORS = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p";
/** Waiting for a model is shown this much faster. */
const WAIT_SPEED = 4;

type Example = "basic" | "apps";
type Box = { x: number; y: number; width: number; height: number; radius: number };
type Frame = { at: number; file: string };
type Screen = { page: Page; cdp: CDPSession; box: Box; frames: Frame[]; kind: "phone" | "laptop" | "terminal" };

const sleep = (ms: number) => Bun.sleep(ms);

async function run(command: string[], what: string): Promise<void> {
	const child = Bun.spawn(command, { cwd: REPO, stdout: "ignore", stderr: "pipe" });
	const errors = await new Response(child.stderr).text();
	if ((await child.exited) !== 0) throw new Error(`${what} failed:\n${errors.slice(-2000)}`);
}

/** Chats show paths in it: the temporary folder macOS gives each user is long, and says which Mac it is. */
const TEMP = process.platform === "darwin" ? realpathSync("/tmp") : tmpdir();

/** A ring where a finger or the mouse presses, so a viewer sees it. */
const SHOW_TAPS = `addEventListener("pointerdown", (event) => {
	const ring = document.createElement("div");
	ring.style.cssText = "position:fixed;z-index:999;width:44px;height:44px;margin:-22px;border-radius:50%;pointer-events:none;background:rgb(120 120 140/.35);border:2px solid rgb(120 120 140/.6);left:" + event.clientX + "px;top:" + event.clientY + "px";
	document.body.append(ring);
	ring.animate([{ transform: "scale(.6)" }, { transform: "scale(1)", offset: 0.3 }, { transform: "scale(1.2)", opacity: 0 }], 700).onfinish = () => ring.remove();
}, true);`;

export class Studio {
	readonly url = `http://127.0.0.1:${PORT}`;
	readonly root = mkdtempSync(join(TEMP, "tiny-demo-"));
	#daemon: Bun.Subprocess | undefined;
	#terminal: Bun.Subprocess | undefined;
	#browser: Browser | undefined;
	#screens: Screen[] = [];
	#waits: { from: number; to: number; speed: number }[] = [];
	#started = 0;

	/** A studio for one demo. If the demo fails, pictures of its screens stay, to see why. */
	static async use(example: Example, settings: string, demo: (studio: Studio) => Promise<void>) {
		const studio = await Studio.#open(example, settings);
		try {
			await demo(studio);
		} catch (error) {
			for (const [index, { page }] of studio.#screens.entries()) {
				const path = join(tmpdir(), `tiny-demo-failed-${index}.png`);
				await page.screenshot({ path }).then(
					() => console.error(`What the screen showed: ${path}`),
					() => {},
				);
			}
			throw error;
		} finally {
			await studio.close();
		}
	}

	/** Builds the web app and starts the daemon on a copy of an example's folder. */
	static async #open(example: Example, settings: string): Promise<Studio> {
		const studio = new Studio();
		const assistant = join(studio.root, "assistant");
		await run(["bun", "run", "web:build"], "Building the web app");
		await run(["cp", "-R", join(REPO, "examples", example), assistant], "Copying the example");
		writeFileSync(
			join(assistant, "tiny.yaml"),
			`dataDir: ${join(studio.root, "data")}\nserver:\n  port: ${PORT}\nprojects:\n  roots: ["${studio.root}"]\n${settings}\n`,
		);
		if (settings.includes("anthropic")) writeFileSync(join(assistant, ".env"), "ANTHROPIC_API_KEY=not-a-key\n");
		studio.#daemon = Bun.spawn(["bun", "apps/server/src/main.ts"], {
			cwd: REPO,
			env: { ...process.env, TINY_ASSISTANT_DIR: assistant },
			stdout: "ignore",
			stderr: "inherit",
		});
		// From here on a failure must not leave the daemon running.
		process.once("exit", () => studio.#daemon?.kill());
		for (let tries = 0; ; tries++) {
			if (studio.#daemon.exitCode !== null) throw new Error("The daemon ended; see its message above");
			if (
				await fetch(`${studio.url}/api/state`).then(
					(answer) => answer.ok,
					() => false,
				)
			)
				break;
			if (tries > 100) throw new Error("The daemon did not start in 20 seconds");
			await sleep(200);
		}
		studio.#browser = await chromium.launch({
			...(process.env.DEMO_CHROME ? { executablePath: process.env.DEMO_CHROME } : { channel: "chrome" }),
			// The camera takes what Chrome draws: without this it gets one pixel per point, whatever the page's own factor.
			args: ["--force-device-scale-factor=2"],
		});
		return studio;
	}

	/** A folder to use as a project, with these files. */
	folder(name: string, files: Record<string, string>): string {
		const path = join(this.root, name);
		mkdirSync(path);
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(dirname(join(path, file)), { recursive: true });
			writeFileSync(join(path, file), text);
		}
		return path;
	}

	async phone(x: number, path = "/", storage: Record<string, unknown> = {}): Promise<Page> {
		return this.#app("phone", { x, y: 32, width: 340, height: 736, radius: 44 }, 390, path, storage);
	}

	async laptop(x: number, path = "/", storage: Record<string, unknown> = {}): Promise<Page> {
		return this.#app("laptop", { x, y: 120, width: 800, height: 560, radius: 14 }, 1100, path, storage);
	}

	async #app(kind: "phone" | "laptop", box: Box, width: number, path: string, storage: Record<string, unknown>) {
		const context = await this.#browser!.newContext({
			viewport: { width, height: Math.round((box.height * width) / box.width) },
			deviceScaleFactor: 2,
			...(kind === "phone" ? { hasTouch: true, isMobile: true } : {}),
		});
		await context.addInitScript(SHOW_TAPS);
		await context.addInitScript(
			(values: Record<string, string>) => {
				for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
			},
			Object.fromEntries(Object.entries(storage).map(([key, value]) => [key, JSON.stringify(value)])),
		);
		const page = await context.newPage();
		await page.goto(`${this.url}/#${path}`);
		await page.waitForSelector(".layout");
		return this.#add(kind, page, box);
	}

	/** The terminal client in a terminal of its own. Returns how to type into it. */
	async terminal(
		x: number,
		args: string[] = [],
	): Promise<{ page: Page; type(text: string): Promise<void>; key(code: string): void }> {
		const box = { x, y: 150, width: 800, height: 500, radius: 14 };
		const size = { cols: 96, rows: 22 };
		const context = await this.#browser!.newContext({
			viewport: { width: box.width, height: box.height },
			deviceScaleFactor: 2,
		});
		const page = await context.newPage();
		const files = dirname(createRequire(import.meta.url).resolve("@xterm/xterm/package.json"));
		await page.setContent(
			`<body style="margin:0;background:#16181f"><div id="screen" style="padding:42px 14px 0"></div></body>`,
		);
		await page.addStyleTag({ path: join(files, "css/xterm.css") });
		await page.addScriptTag({ path: join(files, "lib/xterm.js") });
		await page.evaluate((size) => {
			const Terminal = (
				window as unknown as {
					Terminal: new (options: object) => { open(el: Element): void; write(data: string): void };
				}
			).Terminal;
			const terminal = new Terminal({
				...size,
				fontSize: 13.3,
				lineHeight: 1.15,
				fontFamily: "JetBrains Mono, Menlo, monospace",
				theme: { background: "#16181f", foreground: "#eceef4" },
				scrollback: 0,
			});
			terminal.open(document.getElementById("screen")!);
			Object.assign(window, { show: (data: string) => terminal.write(data) });
		}, size);
		const decoder = new TextDecoder();
		let shown = Promise.resolve();
		this.#terminal = Bun.spawn(["bun", "apps/tui/src/main.ts", this.url, ...args], {
			cwd: REPO,
			env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
			terminal: {
				...size,
				data: (_, data) => {
					const text = decoder.decode(data, { stream: true });
					shown = shown
						.then(() => page.evaluate((text) => (window as unknown as { show(data: string): void }).show(text), text))
						.catch(() => {});
				},
			},
		});
		await this.#add("terminal", page, box);
		const key = (code: string) => void this.#terminal!.terminal!.write(code);
		const type = async (text: string) => {
			for (const letter of text) {
				key(letter);
				await sleep(55);
			}
		};
		await sleep(1500);
		return { page, type, key };
	}

	async #add(kind: Screen["kind"], page: Page, box: Box): Promise<Page> {
		this.#screens.push({ kind, page, box, frames: [], cdp: await page.context().newCDPSession(page) });
		return page;
	}

	/** Starts the camera. Chrome sends a frame whenever a page changes. */
	async record(): Promise<void> {
		this.#started = Date.now();
		await Promise.all(
			this.#screens.map(async (screen, index) => {
				const folder = join(this.root, `frames-${index}`);
				mkdirSync(folder);
				const keep = (data: string, at: number) => {
					const file = join(folder, `${screen.frames.length}.png`);
					writeFileSync(file, Buffer.from(data, "base64"));
					screen.frames.push({ at, file });
				};
				screen.cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
					keep(data, Date.now() - this.#started);
					void screen.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
				});
				await screen.cdp.send("Page.startScreencast", { format: "png" });
				while (screen.frames.length === 0) await sleep(20);
				screen.frames[0]!.at = 0;
			}),
		);
	}

	/** Waits for a model; the video shows it faster, and in `atMost` seconds. */
	async wait(until: Promise<unknown>, atMost = Number.POSITIVE_INFINITY): Promise<void> {
		const from = Date.now() - this.#started;
		await until;
		const to = Date.now() - this.#started;
		this.#waits.push({ from, to, speed: Math.max(WAIT_SPEED, (to - from) / 1000 / atMost) });
	}

	/** When a moment of the recording happens in the video, in seconds. */
	#videoTime(at: number): number {
		let time = at;
		for (const { from, to, speed } of this.#waits) time -= Math.max(0, Math.min(at, to) - from) * (1 - 1 / speed);
		return time / 1000;
	}

	/** What is around the screens: a colored ground, and a frame for each. */
	async #backdrop(holes: boolean): Promise<Buffer> {
		const context = await this.#browser!.newContext({ viewport: STAGE, deviceScaleFactor: SCALE });
		const page = await context.newPage();
		const edge = { phone: 9, laptop: 1, terminal: 1 };
		await page.setContent(
			`<body style="margin:0;${holes ? "background:#000" : "background:#ffd95c"}">${this.#screens
				.map(({ box, kind }) => {
					const bar = kind === "laptop" && !holes ? 30 : 0;
					const place = `position:absolute;left:${box.x}px;top:${box.y - bar}px;width:${box.width}px;height:${box.height + bar}px;border-radius:${box.radius}px;`;
					return holes
						? `<div style="${place}background:#fff;${kind === "laptop" ? "border-radius:0 0 14px 14px" : ""}"></div>`
						: `<div style="${place}background:${kind === "laptop" ? "#e4e6ed" : "#16181f"};box-shadow:0 0 0 ${edge[kind]}px #16181f,0 24px 48px rgb(60 40 0/.28)">${bar ? dots() : ""}</div>`;
				})
				.join("")}</body>`,
		);
		const picture = await page.screenshot();
		await context.close();
		return picture;
	}

	/** Ends the recording and writes `docs/media/<name>.mp4` and `.gif`. */
	async save(name: string): Promise<void> {
		const length = this.#videoTime(Date.now() - this.#started);
		await Promise.all(this.#screens.map((screen) => screen.cdp.send("Page.stopScreencast")));
		const ground = join(this.root, "ground.png");
		const mask = join(this.root, "mask.png");
		writeFileSync(ground, await this.#backdrop(false));
		writeFileSync(mask, await this.#backdrop(true));
		const px = (points: number) => Math.round((points * SCALE) / 2) * 2;
		const inputs = this.#screens.flatMap((screen, index) => {
			const list = join(this.root, `${index}.txt`);
			const lines = screen.frames.map((frame, at) => {
				const next = screen.frames[at + 1];
				const end = next ? this.#videoTime(next.at) : length;
				return `file '${frame.file}'\nduration ${Math.max(0, end - this.#videoTime(frame.at)).toFixed(4)}`;
			});
			writeFileSync(list, `${lines.join("\n")}\nfile '${screen.frames.at(-1)!.file}'\n`);
			return ["-f", "concat", "-safe", "0", "-i", list];
		});
		const steps = this.#screens.map(({ box }, index) => {
			const [w, h, x, y] = [px(box.width), px(box.height), px(box.x), px(box.y)];
			return [
				`[${index + 2}]fps=${FPS},scale=${w}:${h}:flags=lanczos,format=rgba[s${index}]`,
				`[1]crop=${w}:${h}:${x}:${y},scale=out_range=pc,format=gray[m${index}]`,
				`[s${index}][m${index}]alphamerge[c${index}]`,
				`[v${index}][c${index}]overlay=${x}:${y}[v${index + 1}]`,
			].join(";");
		});
		const out = join(MEDIA, name);
		await run(
			[
				...["ffmpeg", "-v", "error", "-y", "-loop", "1", "-framerate", String(FPS), "-i", ground],
				...["-loop", "1", "-framerate", String(FPS), "-i", mask, ...inputs],
				...[
					"-filter_complex",
					`[0]null[v0];${steps.join(";")};[v${this.#screens.length}]${COLORS}[out]`,
					"-map",
					"[out]",
				],
				...["-t", length.toFixed(2), "-c:v", "libx264", "-crf", "24", "-preset", "slow", "-colorspace", "bt709"],
				...["-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"],
				...["-movflags", "+faststart", `${out}.mp4`],
			],
			"Making the video",
		);
		await makeGif(out);
	}

	async close(): Promise<void> {
		await this.#browser?.close();
		this.#terminal?.kill();
		this.#daemon?.kill();
		await this.#daemon?.exited;
		if (process.env.DEMO_KEEP) return;
		rmSync(this.root, { recursive: true, force: true });
	}
}

async function makeGif(out: string): Promise<void> {
	const gif = "fps=12,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];";
	await run(
		[
			...["ffmpeg", "-v", "error", "-y", "-i", `${out}.mp4`],
			...["-filter_complex", `${gif}[b][p]paletteuse=dither=none`, `${out}.gif`],
		],
		"Making the GIF",
	);
}

/** Puts saved videos one after the other, as `docs/media/<name>.mp4` and `.gif`; the parts go. */
export async function joinVideos(name: string, parts: string[]): Promise<void> {
	const files = parts.map((part) => join(MEDIA, part));
	const list = join(tmpdir(), `${name}.txt`);
	writeFileSync(list, files.map((file) => `file '${file}.mp4'\n`).join(""));
	const out = join(MEDIA, name);
	await run(
		["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", `${out}.mp4`],
		"Joining the videos",
	);
	await makeGif(out);
	for (const file of [list, ...files.flatMap((file) => [`${file}.mp4`, `${file}.gif`])]) rmSync(file);
}

const dots = () =>
	`<div style="display:flex;gap:7px;padding:10px 14px">${["#ff6b8b", "#ffc93d", "#4fc38a"].map((color) => `<i style="width:10px;height:10px;border-radius:50%;background:${color}"></i>`).join("")}</div>`;
