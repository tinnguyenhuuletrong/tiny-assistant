/**
 * Records the demos in docs/media: `bun record.ts <demo>…`, or no name to see them. Needs Chrome and ffmpeg. The daemon
 * is started here with an empty data folder, so none of your own chats are in the picture.
 */
import type { FrameLocator } from "playwright-core";
import { AssistantClient } from "../../packages/core/src/index.ts";
import { joinVideos, Studio } from "./studio.ts";

const ENTER = "\r";
const pause = (ms: number) => Bun.sleep(ms);

const api = (studio: Studio) => new AssistantClient({ baseUrl: studio.url, client: "tui", name: "demo" });

/** Resolves when the daemon has a chat like this. */
async function chat(studio: Studio, like: "idle" | "waiting" | "any") {
	for (const end = Date.now() + 5 * 60_000; Date.now() < end; ) {
		const client = api(studio);
		await client.loadState();
		const last = client.state?.sessions.toSorted((a, b) => b.updatedAt - a.updatedAt)[0];
		if (last && (like === "any" || (like === "waiting" ? last.waitingForInput : !last.busy))) return last;
		await pause(200);
	}
	throw new Error(`No chat was ${like} in 5 minutes`);
}

/** These workflows call no model. A chat must have one to start, so it gets one with a key that opens nothing. */
const NO_LOGIN = "engines: []\nmodels:\n  providers: [anthropic]\n  default: anthropic/claude-sonnet-5-5";

const WEATHER = {
	"package.json": `{ "name": "weather-cli", "type": "module" }\n`,
	"src/cities.ts": `export const cities = { hanoi: [21.03, 105.85], saigon: [10.82, 106.63], berlin: [52.52, 13.4] };\n`,
	"src/cli.ts": `import { cities } from "./cities.ts";\n\nconst name = process.argv[2]?.toLowerCase();\nif (!name || !(name in cities)) {\n\tconsole.error("Usage: weather <city>");\n\tprocess.exit(1);\n}\nconsole.log(name, cities[name as keyof typeof cities]);\n`,
};

/** Work long enough to see: each helper reads, then checks. */
const HELPERS =
	"Use two subagents at the same time. One checks every city in src/cities.ts against what it knows, the other looks for bugs in src/cli.ts and runs it with three cities. Then sum up both in three lines.";

const example = (path: string) => Bun.file(new URL(`../../examples/apps/${path}`, import.meta.url)).text();
const [COURSE, WEEK] = await Promise.all([example("race/course.csv"), example("shop/week.csv")]);

/** Scrolls smoothly to a part of the app. */
const scroll = (view: FrameLocator, to: string, block: string) =>
	view.locator(to).evaluate((element, block) => {
		element.scrollIntoView({ behavior: "smooth", block: block as ScrollLogicalPosition });
	}, block);

type App = {
	name: string;
	title: string;
	/** Its project: without one a chat works in your home folder, and the picture would show its path. */
	project: [name: string, files: Record<string, string>];
	/** What you ask, from the phone and then from the laptop. */
	asks: [string, string];
	/** Brings what the second answer made into the picture, if it is further down. */
	show?(view: FrameLocator): Promise<void>;
	/** What you change by hand on the phone; the laptop follows. */
	change(view: FrameLocator): Promise<void>;
};

const APPS: App[] = [
	{
		name: "race",
		title: "Pine Ridge 21K",
		project: ["my-race", { "course.csv": COURSE }],
		// The runner and the race are made up.
		asks: [
			"Plan my race from course.csv: Pine Ridge 21K, 14 March 2027, 06:30. Pace, food, and my last week. I run 30 km a week, marathon 4:30, 65 kg.",
			"It will be 30 degrees. Go slower, and add water and salt.",
		],
		async show(view) {
			await scroll(view, "#food", "center");
			await pause(2500);
			await scroll(view, "#title", "center");
			await pause(900);
		},
		async change(view) {
			for (let times = 0; times < 3; times++) {
				await view.locator("#slower").tap();
				await pause(600);
			}
		},
	},
	{
		name: "pixel",
		title: "Mascot",
		project: ["our-mascot", {}],
		asks: ["Draw our mascot: a white chicken on a sunny green hill.", "Make it hop, in three frames, and play it."],
		async change(view) {
			const picture = view.locator("#picture");
			const { width } = (await picture.boundingBox())!;
			for (const step of [2, 3, 4, 5]) await picture.tap({ position: { x: (width * step) / 32, y: (width * 3) / 32 } });
		},
	},
	{
		name: "shop",
		title: "Our week",
		project: ["our-shop", { "week.csv": WEEK }],
		asks: [
			"Make a board of week.csv for the team, with a table to correct the numbers in.",
			"What should we do next? Put three tasks on the board.",
		],
		async show(view) {
			await scroll(view, ".tile.tasks", "center");
			await pause(2500);
			await scroll(view, "#title", "center");
			await pause(900);
		},
		async change(view) {
			const field = view.locator("td input").nth(3);
			await field.tap();
			await pause(500);
			await field.fill("140");
			await pause(500);
			await field.press("Enter");
			await pause(700);
		},
	},
];

const partOf = (app: App) => `three-apps-${app.name}`;

/** The same story for each app: ask on the phone, ask again on the laptop, then change something by hand. */
async function recordApp(studio: Studio, app: App): Promise<void> {
	const project = await api(studio).createProject({ path: studio.folder(...app.project) });
	await api(studio).createSession({ title: app.title, engine: "claude-code", projectId: project.id });
	const { id } = await chat(studio, "any");
	const phone = await studio.phone(70, `/s/${id}`);
	const laptop = await studio.laptop(450, `/s/${id}`, { "tiny.sidebarCollapsed": true, "tiny.chatWidth": 380 });
	const view = phone.frameLocator("iframe");
	await studio.record();
	await pause(500);
	await phone.tap(".composer-input");
	await phone.keyboard.type(app.asks[0], { delay: 25 });
	await phone.tap(".composer-send");
	await pause(600);
	await phone.tap(".mobile-tab >> nth=1");
	await studio.wait(chat(studio, "idle"), 9);
	await pause(1200);
	await laptop.click(".composer-input");
	await laptop.keyboard.type(app.asks[1], { delay: 25 });
	await laptop.click(".composer-send");
	await pause(600);
	await studio.wait(chat(studio, "idle"), 5);
	await pause(1200);
	await Promise.all([phone, laptop].map((page) => app.show?.(page.frameLocator("iframe"))));
	await app.change(view);
	await pause(1800);
	await studio.save(partOf(app));
}

const demos: Record<string, { needs: string; record: () => Promise<void> }> = {
	"workflow-demo": {
		needs: "nothing",
		record: () =>
			Studio.use("basic", NO_LOGIN, async (studio) => {
				const phone = await studio.phone(70);
				const laptop = await studio.laptop(450);
				await studio.record();
				await pause(600);
				await phone.tap(".newchat-workflows");
				await phone.waitForSelector(".dialog-row");
				await pause(700);
				await phone.tap('.dialog-row:has-text("checkout")');
				await pause(700);
				await phone.tap('.wf-example:has-text("declined")');
				await pause(800);
				await phone.tap('.dialog-footer .btn-primary:has-text("Run")');
				await laptop.click(".sidebar-row-link");
				await pause(1000);
				await chat(studio, "idle");
				await pause(2500);
				await studio.save("workflow-demo");
			}),
	},
	"approval-sync": {
		needs: "nothing",
		record: () =>
			Studio.use("basic", NO_LOGIN, async (studio) => {
				const terminal = await studio.terminal(70);
				const phone = await studio.phone(900);
				await studio.record();
				await pause(500);
				await terminal.type("/run expense-approval");
				await pause(400);
				// The name from the list, the command, then its first example.
				for (const wait of [300, 1200, 0]) {
					terminal.key(ENTER);
					await pause(wait);
				}
				await chat(studio, "waiting");
				await pause(1200);
				await phone.tap(".newchat-waiting-chat");
				await pause(1400);
				await phone.tap('.wf-run-choice:has-text("Approve")');
				await chat(studio, "idle");
				await pause(2500);
				await studio.save("approval-sync");
			}),
	},
	"web-demo": {
		needs: "Claude Code, logged in",
		record: () =>
			Studio.use("basic", "", async (studio) => {
				const project = await api(studio).createProject({ path: studio.folder("weather-cli", WEATHER) });
				const phone = await studio.phone(70, "/", { "tiny.lastProject": project.id });
				const laptop = await studio.laptop(450);
				await studio.record();
				await pause(600);
				await phone.tap(".composer-input");
				await phone.keyboard.type("Add a --list flag that prints the cities, then run it.", { delay: 45 });
				await phone.tap(".composer-send");
				await laptop.click(".sidebar-row-link");
				await pause(2000);
				await studio.wait(chat(studio, "idle"));
				await pause(1500);
				await phone
					.tap(".steps-toggle", { timeout: 2000 })
					.catch(() => console.log("Fewer than three steps: nothing to unfold"));
				await pause(3000);
				await studio.save("web-demo");
			}),
	},
	"running-demo": {
		needs: "Claude Code, logged in",
		record: () =>
			Studio.use("basic", "", async (studio) => {
				const project = await api(studio).createProject({ path: studio.folder("weather-cli", WEATHER) });
				await api(studio).createSession({ projectId: project.id, title: "Two helpers", engine: "claude-code" });
				const { id } = await chat(studio, "any");
				const phone = await studio.phone(70, `/s/${id}`);
				const laptop = await studio.laptop(450, `/s/${id}`);
				await phone.tap(".composer-input");
				await phone.keyboard.type(HELPERS);
				await studio.record();
				await pause(1000);
				await phone.tap(".composer-send");
				await studio.wait(phone.waitForSelector(".running-line", { timeout: 120_000 }));
				await pause(1200);
				await phone.tap(".running-line");
				await pause(3500);
				await phone.tap(".running-dialog .icon-btn[aria-label=Close]");
				// Helpers in the background go on after the answer; each that ends may start a turn of its own.
				const summedUp = async () => {
					await laptop.waitForSelector(".running-line", { state: "detached", timeout: 5 * 60_000 });
					await pause(2000);
					await chat(studio, "idle");
				};
				await studio.wait(summedUp());
				await pause(3000);
				await studio.save("running-demo");
			}),
	},
	...Object.fromEntries(
		APPS.map((app) => [
			partOf(app),
			{
				needs: "Claude Code, logged in",
				record: () => Studio.use("apps", `ui: ${app.name}`, (studio) => recordApp(studio, app)),
			},
		]),
	),
	"three-apps": {
		needs: "the three above: joins them into one video, and removes them",
		record: () => joinVideos("three-apps", APPS.map(partOf)),
	},
};

const names = process.argv.slice(2);
const unknown = names.filter((name) => !demos[name]);
if (names.length === 0 || unknown.length > 0) {
	if (unknown.length > 0) console.error(`No demo named ${unknown.join(", ")}.`);
	console.log("bun record.ts <demo>…\n");
	for (const [name, { needs }] of Object.entries(demos)) console.log(`  ${name.padEnd(17)} needs ${needs}`);
	process.exit(unknown.length > 0 ? 1 : 0);
}
for (const name of names) {
	console.log(`Recording ${name}…`);
	await demos[name]!.record();
	console.log(`Saved docs/media/${name}`);
}
