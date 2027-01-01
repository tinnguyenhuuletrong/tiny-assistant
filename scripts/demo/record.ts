/**
 * Records the demos in docs/media: `bun record.ts <demo>…`, or no name to see them. Needs Chrome and ffmpeg. The daemon
 * is started here with an empty data folder, so none of your own chats are in the picture.
 */
import { AssistantClient } from "../../packages/core/src/index.ts";
import { Studio } from "./studio.ts";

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
	"canvas-agy": {
		needs: "agy, logged in",
		record: () =>
			Studio.use("canvas", "ui: canvas\nengines: [agy]", async (studio) => {
				const first = await api(studio).createSession({ title: "Board", engine: "agy" });
				await api(studio).act(first.id, "addNote", {
					id: "ask",
					text: "We need a mascot: a pixel-art chicken",
					x: 40,
					y: 60,
					color: "blue",
				});
				const phone = await studio.phone(70, `/s/${first.id}`);
				const laptop = await studio.laptop(450, `/s/${first.id}`);
				await phone.tap(".composer-input");
				await phone.keyboard.type("Read the board, make the picture the note asks for, and put it next to the note.");
				await phone.tap(".composer-send");
				await pause(3000);
				await chat(studio, "idle");
				await pause(1500);
				await phone.tap('.mobile-tab:has-text("Canvas")');
				await pause(800);
				// The whole board, on both screens.
				await phone.frameLocator("iframe").locator('[data-zoom="fit"]').tap();
				await laptop.frameLocator("iframe").locator('[data-zoom="fit"]').click();
				await pause(1200);
				await studio.picture("canvas-agy");
			}),
	},
};

const names = process.argv.slice(2);
const unknown = names.filter((name) => !demos[name]);
if (names.length === 0 || unknown.length > 0) {
	if (unknown.length > 0) console.error(`No demo named ${unknown.join(", ")}.`);
	console.log("bun record.ts <demo>…\n");
	for (const [name, { needs }] of Object.entries(demos)) console.log(`  ${name.padEnd(14)} needs ${needs}`);
	process.exit(unknown.length > 0 ? 1 : 0);
}
for (const name of names) {
	console.log(`Recording ${name}…`);
	await demos[name]!.record();
	console.log(`Saved docs/media/${name}`);
}
