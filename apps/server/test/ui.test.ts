// The custom UI (docs/design/v2/custom-ui.md), on the canvas example: documents per chat, actions as commits, the
// model's tools with "push without pull", and the documents in each chat's feed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AssistantClient } from "@tiny/core";
import type { DeltaOp } from "@tiny/core/protocol";
import { connect, type UIDocs } from "@tiny/core/view";
import { parseConfig } from "../src/config.ts";
import { createChatToolsBridge } from "../src/mcp/bridge.ts";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
import { changedPaths } from "../src/ui.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

type Board = { notes: Record<string, { text: string; x: number; y: number; color: string }> };
type Result = { isError: boolean; content: { text: string }[] };

let fx: Fixture;
let service: AssistantService | undefined;

beforeEach(() => {
	fx = fixture();
	cpSync(join(import.meta.dir, "../../../examples/canvas/canvas"), join(fx.config.assistantDir, "canvas"), {
		recursive: true,
	});
	fx.config.ui = "canvas";
});

afterEach(async () => {
	await service?.close();
	service = undefined;
	fx.cleanup();
});

/** The board of a chat, as its feed has it. */
async function board(id: number): Promise<Board> {
	const { value, stop } = await service!.follow(id, () => {});
	stop();
	return value.docs["ui.board"] as unknown as Board;
}

async function toolResults(id: number, count: number): Promise<Result[]> {
	return until(`${count} tool results`, async () => {
		const { items } = await service!.entries(id, undefined, 50);
		const results = items.filter((entry) => entry.kind === "pi.tool-result").map((entry) => entry.model?.[0] as Result);
		return results.length >= count && results;
	});
}

const call = (name: string, args: object) => fauxToolCall(`ui_${name}`, args);
const add = (id: string, x = 10) => call("addNote", { id, text: id, x, y: 10 });

describe("the custom UI", () => {
	test("is reported to clients, with its documents and the actions the model may call", async () => {
		service = await fx.open();
		expect(service.state().ui).toEqual({
			folder: "canvas",
			docs: ["ui.board"],
			actions: ["addNote", "addImage", "editNote", "moveNote", "removeNote"].map((name) => ({ name, model: true })),
			view: true,
			problem: null,
		});
		expect(service.tools().map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["ui_read", "ui_addNote", "ui_moveNote"]),
		);
	});

	test("your actions: one commit each, shown in the feed, no transcript entry; a throw stores nothing", async () => {
		service = await fx.open();
		const session = await service.createSession({});
		const ops: DeltaOp[][] = [];
		const { value, stop } = await service.follow(session.id, (message) => {
			if (message.t === "ops") ops.push(message.ops);
		});
		expect(value.docs["ui.board"]).toEqual({ notes: {} });

		await service.act(session.id, "addNote", { id: "a", text: "hello", x: 1, y: 2 });
		await until("the change in the feed", () =>
			ops.flat().some((op) => op[0] === "s" && JSON.stringify(op[1]).startsWith('["docs","ui.board"')),
		);
		await service.act(session.id, "moveNote", { id: "a", x: 50, y: 60 });
		expect(await board(session.id)).toEqual({ notes: { a: { text: "hello", x: 50, y: 60, color: "yellow" } } });

		await expect(service.act(session.id, "moveNote", { id: "nope", x: 0, y: 0 })).rejects.toThrow('no note "nope"');
		await expect(service.act(session.id, "addNote", { id: "b", text: "x", x: 0, y: 0, color: "red" })).rejects.toThrow(
			"color must be one of",
		);
		await expect(service.act(session.id, "addNote", { id: "b" })).rejects.toThrow("text");
		await expect(service.act(session.id, "fly", {})).rejects.toThrow('No action "fly"');
		expect(Object.keys((await board(session.id)).notes)).toEqual(["a"]);

		const { items } = await service.entries(session.id, undefined, 50);
		expect(items).toEqual([]);
		stop();
	});

	test("an action that throws after changing things stores none of it", async () => {
		writeFileSync(
			join(fx.config.assistantDir, "canvas/state.ts"),
			`import { action, defineUI, doc, obj } from "tiny-assistant/define";
export default defineUI({
	docs: { board: doc({ version: 1, initial: () => ({ notes: {} as Record<string, unknown>, n: 0 }) }) },
	actions: {
		half: action({ args: obj({}), run: ({ board }) => { board.n = 99; board.notes.a = {}; throw new Error("boom"); } }),
	},
});`,
		);
		service = await fx.open();
		const session = await service.createSession({});
		await expect(service.act(session.id, "half", {})).rejects.toThrow("boom");
		expect(await board(session.id)).toEqual({ notes: {}, n: 0 } as unknown as Board);
	});

	test("ids like __proto__ cannot reach Object.prototype (the canvas keys notes by id)", async () => {
		service = await fx.open();
		const session = await service.createSession({});
		await expect(service.act(session.id, "addNote", { id: "__proto__", text: "x", x: 7, y: 7 })).rejects.toThrow();
		await expect(service.act(session.id, "moveNote", { id: "__proto__", x: 7, y: 7 })).rejects.toThrow();
		await expect(service.act(session.id, "moveNote", { id: "constructor", x: 7, y: 7 })).rejects.toThrow("no note");
		// A plain own key: a note like any other.
		await service.act(session.id, "addNote", { id: "constructor", text: "x", x: 7, y: 7 });
		expect(({} as { x?: number }).x).toBeUndefined();
		expect(Object.keys((await board(session.id)).notes)).toEqual(["constructor"]);
	});

	test("each chat has its own board", async () => {
		service = await fx.open();
		const one = await service.createSession({});
		const two = await service.createSession({});
		await service.act(one.id, "addNote", { id: "a", text: "one", x: 0, y: 0 });
		expect(Object.keys((await board(one.id)).notes)).toEqual(["a"]);
		expect((await board(two.id)).notes).toEqual({});
	});

	test("the model's writes pass back to back; after yours, only those to the same part are refused", async () => {
		fx.faux.setResponses([
			fauxAssistantMessage([add("a"), add("b", 200)], { stopReason: "toolUse" }),
			fauxAssistantMessage("Added two notes."),
		]);
		service = await fx.open();
		const session = await service.createSession({ text: "Add two notes" });
		const [first, second] = await toolResults(session.id, 2);
		expect([first!.isError, second!.isError]).toEqual([false, false]);
		await until("the answer", () => service!.session(session.id)?.preview?.includes("Added"));

		// You move both notes. The model has not seen that: none of its moves may pass, also when it sends them at once.
		await service.act(session.id, "moveNote", { id: "a", x: 500, y: 500 });
		await service.act(session.id, "moveNote", { id: "b", x: 600, y: 600 });
		fx.faux.setResponses([
			fauxAssistantMessage(
				[
					call("moveNote", { id: "a", x: 0, y: 0 }),
					call("moveNote", { id: "b", x: 0, y: 0 }),
					call("removeNote", { id: "b" }),
					call("editNote", { id: "b", text: "renamed" }),
					add("c"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(call("read", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(call("moveNote", { id: "a", x: 1, y: 1 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		await service.send(session.id, "Tidy up", "followUp", crypto.randomUUID());
		const results = (await toolResults(session.id, 9)).slice(2);
		expect(results.map((result) => result.isError)).toEqual([true, true, true, false, false, false, false]);
		expect(results[0]!.content[0]!.text).toContain('{"board/notes/a/x":500,"board/notes/a/y":500}');
		// The other parts pass, and the model hears that there is news.
		expect(results[3]!.content[0]!.text).toStartWith("done. The user changed other parts");
		expect(results[6]!.content[0]!.text).toBe("done");
		const { notes } = await board(session.id);
		expect(notes.a).toMatchObject({ x: 1, y: 1 });
		expect(notes.b).toMatchObject({ x: 600, y: 600, text: "renamed" });
		expect(Object.keys(notes)).toEqual(["a", "b", "c"]);
	});

	test("you and the model at the same moment: every change is there", async () => {
		const many = 20;
		const ids = Array.from({ length: many }, (_, index) => index);
		fx.faux.setResponses([
			fauxAssistantMessage(
				ids.map((index) => add(`ai${index}`)),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done."),
		]);
		service = await fx.open();
		const session = await service.createSession({});
		await service.send(session.id, "Add notes", "followUp", crypto.randomUUID());
		await Promise.all(
			ids.map((index) => service!.act(session.id, "addNote", { id: `me${index}`, text: "", x: 0, y: 0 })),
		);
		expect((await toolResults(session.id, many)).filter((result) => result.isError)).toEqual([]);
		expect(Object.keys((await board(session.id)).notes)).toHaveLength(2 * many);
	});

	test("the parts that changed are the smallest ones", () => {
		const before = { trip: { title: "a", places: { x: { day: 1, time: "9" }, y: { day: 2 } } }, list: [1, 2, 3] };
		const after = { trip: { title: "a", places: { x: { day: 2, time: "9" }, z: { day: 1 } } }, list: [1, 2, 3, 4] };
		expect(changedPaths(before, after).map((path) => path.join("/"))).toEqual([
			"trip/places/x/day",
			"trip/places/y",
			"trip/places/z",
			"list/3",
		]);
		expect(changedPaths(before, structuredClone(before))).toEqual([]);
	});

	test("ui_read gives the board and counts as seen", async () => {
		fx.faux.setResponses([
			fauxAssistantMessage(call("read", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(call("moveNote", { id: "a", x: 9, y: 9 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Moved."),
		]);
		service = await fx.open();
		const session = await service.createSession({});
		await service.act(session.id, "addNote", { id: "a", text: "mine", x: 1, y: 1 });
		await service.send(session.id, "Move my note", "followUp", crypto.randomUUID());
		const [read, move] = await toolResults(session.id, 2);
		expect(JSON.parse(read!.content[0]!.text)).toEqual({
			board: { notes: { a: { text: "mine", x: 1, y: 1, color: "yellow" } } },
		});
		expect(move!.isError).toBe(false);
		expect((await board(session.id)).notes.a).toMatchObject({ x: 9, y: 9 });
	});

	test("an action without a `model` text is yours only", async () => {
		writeFileSync(
			join(fx.config.assistantDir, "canvas/state.ts"),
			`import { action, defineUI, doc, obj } from "tiny-assistant/define";
export default defineUI({
	docs: { count: doc({ version: 1, initial: () => ({ n: 0 }) }) },
	actions: { bump: action({ args: obj({}), run: ({ count }) => { count.n++; } }) },
});`,
		);
		fx.faux.setResponses([
			fauxAssistantMessage(call("bump", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Hm."),
		]);
		service = await fx.open();
		expect(service.tools().map((tool) => tool.name)).not.toContain("ui_bump");
		const session = await service.createSession({});
		await service.act(session.id, "bump", {});
		await service.send(session.id, "Bump it", "followUp", crypto.randomUUID());
		const [result] = await toolResults(session.id, 1);
		expect(result!.isError).toBe(true);
		const { value, stop } = await service.follow(session.id, () => {});
		stop();
		expect(value.docs["ui.count"]).toEqual({ n: 1 });
	});

	test("a changed state.ts reloads: an open feed gets the migrated board", async () => {
		service = await fx.open();
		const session = await service.createSession({});
		await service.act(session.id, "addNote", { id: "a", text: "old", x: 1, y: 1 });
		const { stop } = await service.follow(session.id, () => {});
		const path = join(fx.config.assistantDir, "canvas/state.ts");
		const source = await Bun.file(path).text();
		writeFileSync(
			path,
			source.replace(
				"doc<Board>({ version: 1, initial: () => ({ notes: {} }) })",
				`doc<Board>({
		version: 2,
		initial: () => ({ notes: {} }),
		migrate: (old) => ({ notes: Object.fromEntries(Object.entries(old.notes as Board["notes"]).map(([id, n]) => [id, { ...n, text: n.text.toUpperCase() }])) }),
	})`,
			),
		);
		await until("the migrated board", async () => (await board(session.id)).notes.a?.text === "OLD");
		stop();
	});

	test("reloads that overlap watch each document once", async () => {
		service = await fx.open();
		const session = await service.createSession({});
		const ops: DeltaOp[] = [];
		const { stop } = await service.follow(session.id, (message) => {
			if (message.t === "ops") ops.push(...message.ops);
		});
		await Promise.all([service.reloadUi(), service.reloadUi(), service.reloadUi()]);
		ops.length = 0;
		await service.act(session.id, "addNote", { id: "a", text: "once", x: 1, y: 1 });
		await Bun.sleep(200);
		expect(ops.filter((op) => JSON.stringify(op).includes('"once"'))).toHaveLength(1);
		stop();
	});

	test("a broken state.ts leaves the chat working and says why", async () => {
		writeFileSync(join(fx.config.assistantDir, "canvas/state.ts"), "export default { not: 'a ui' };");
		service = await fx.open();
		expect(service.state().ui?.problem).toContain("defineUI");
		const session = await service.createSession({});
		await expect(service.act(session.id, "addNote", {})).rejects.toThrow("The UI is not loaded");
	});

	test("Claude Code chats get the same tools, as the in-process server `tiny`", async () => {
		service = await fx.open();
		const session = await service.createSession({});
		const bridge = createChatToolsBridge(service.chatTools(session.id));
		expect(bridge.name).toBe("tiny");
		const [near, far] = InMemoryTransport.createLinkedPair();
		await (bridge.instance as unknown as { connect(transport: unknown): Promise<void> }).connect(far);
		const client = new Client({ name: "claude", version: "1" });
		await client.connect(near);
		// Claude Code shows its model only the names of these tools at first: this says what they are for.
		expect(client.getInstructions()).toContain("do it there with the `ui_*` tools");
		expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
			"ui_read",
			"ui_addNote",
			"ui_addImage",
			"ui_editNote",
			"ui_moveNote",
			"ui_removeNote",
		]);
		await client.callTool({ name: "ui_addNote", arguments: { id: "c", text: "from Claude Code", x: 0, y: 0 } });
		expect((await board(session.id)).notes.c?.text).toBe("from Claude Code");
		const refused = await client.callTool({ name: "ui_moveNote", arguments: { id: "nope", x: 0, y: 0 } });
		expect(refused).toMatchObject({ isError: true, content: [{ text: 'no note "nope"' }] });
		await client.close();
	});

	test("over HTTP: POST /api/sessions/:id/act", async () => {
		service = await fx.open();
		const server = startServer(service);
		try {
			const client = new AssistantClient({ baseUrl: `http://127.0.0.1:${server.port}`, client: "web" });
			const session = await service.createSession({});
			await client.act(session.id, "addNote", { id: "h", text: "via http", x: 0, y: 0 });
			expect((await board(session.id)).notes.h?.text).toBe("via http");
			await expect(client.act(session.id, "moveNote", { id: "zz", x: 0, y: 0 })).rejects.toThrow('no note "zz"');
		} finally {
			await server.stop(true);
		}
	});
});

describe("the view", () => {
	async function serve(): Promise<{ base: string; stop: () => Promise<void> }> {
		service = await fx.open();
		const server = startServer(service);
		return { base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
	}

	test("/ui/ serves the folder's page files and nothing else", async () => {
		writeFileSync(join(fx.config.assistantDir, "canvas/.secret.json"), "{}");
		writeFileSync(join(fx.config.assistantDir, "canvas/notes.txt"), "hi");
		symlinkSync(join(fx.config.assistantDir, "tools"), join(fx.config.assistantDir, "canvas/out"));
		writeFileSync(join(fx.config.assistantDir, "tools/x.js"), "secret");
		const { base, stop } = await serve();
		try {
			const page = await fetch(`${base}/ui/index.html?session=1`);
			expect(page.status).toBe(200);
			expect(await page.text()).toContain('src="view.js"');
			expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
			expect((await fetch(`${base}/ui/view.js`)).headers.get("content-type")).toContain("javascript");
			expect((await fetch(`${base}/ui/`)).status).toBe(200);
			for (const path of ["state.ts", ".secret.json", "notes.txt", "out/x.js", "missing.css", "a%2F..%2Fstate.ts"]) {
				expect([path, (await fetch(`${base}/ui/${path}`)).status]).toEqual([path, 404]);
			}
			// URLs fold `..` before the daemon sees them: this one asks for /tools/x.js, which is not served.
			expect(await (await fetch(`${base}/ui/%2e%2e/tools/x.js`)).text()).not.toContain("secret");
		} finally {
			await stop();
		}
	});

	test("the web app may frame it; /tiny.css and /tiny.js are served", async () => {
		fx.config.webDir = join(fx.root, "project");
		writeFileSync(join(fx.config.webDir, "index.html"), "<!doctype html>");
		const { base, stop } = await serve();
		try {
			expect((await fetch(`${base}/`)).headers.get("content-security-policy")).toStartWith("frame-src 'self'");
			const css = await fetch(`${base}/tiny.css`);
			expect(css.headers.get("content-type")).toContain("text/css");
			expect(await css.text()).toContain("--tiny-bg:");
			const js = await fetch(`${base}/tiny.js`);
			expect(js.headers.get("content-type")).toContain("javascript");
			expect(await js.text()).toContain("connect");
		} finally {
			await stop();
		}
	});

	test("behind the login, unlike the web app's own files", async () => {
		fx.config.token = "a-long-enough-test-token";
		const { base, stop } = await serve();
		try {
			for (const path of ["/ui/index.html", "/tiny.js", "/tiny.css"]) {
				expect([path, (await fetch(`${base}${path}`)).status]).toEqual([path, 401]);
			}
			const signedIn = { headers: { authorization: `Bearer ${fx.config.token}` } };
			expect((await fetch(`${base}/ui/index.html`, signedIn)).status).toBe(200);
		} finally {
			await stop();
		}
	});

	test("connect(): the view draws the board, and redraws on your actions and the AI's", async () => {
		const { base, stop } = await serve();
		const session = await service!.createSession({});
		const draws: UIDocs[] = [];
		const ui = await connect({ session: session.id, baseUrl: base });
		try {
			ui.watch((docs) => draws.push(docs));
			expect(draws).toEqual([{ board: { notes: {} } }]);
			await ui.act("addNote", { id: "v", text: "from the view", x: 1, y: 2 });
			await until("the redraw", () => draws.length === 2);
			expect((draws[1]!.board as Board).notes.v?.text).toBe("from the view");
			await expect(ui.act("moveNote", { id: "nope", x: 0, y: 0 })).rejects.toThrow('no note "nope"');

			// The AI has not seen your note yet: it reads the board first, or its move would be refused.
			fx.faux.setResponses([
				fauxAssistantMessage(call("read", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage(call("moveNote", { id: "v", x: 300, y: 300 }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Moved."),
			]);
			await service!.send(session.id, "Move it", "followUp", crypto.randomUUID());
			await until("the AI's move", () => (draws.at(-1)?.board as Board | undefined)?.notes.v?.x === 300);
		} finally {
			ui.close();
			await stop();
		}
	});

	test("connect() without a chat says how to open the page", async () => {
		await expect(connect()).rejects.toThrow("open this page from a chat");
	});
});

describe("the guide (docs/custom-ui.md)", () => {
	test("its checklist works as written: the AI adds, you tick, the view is served", async () => {
		const guide = await Bun.file(join(import.meta.dir, "../../../docs/custom-ui.md")).text();
		const block = (after: string, lang: string) => {
			const start = guide.indexOf(`\`\`\`${lang}`, guide.indexOf(after)) + lang.length + 4;
			return guide.slice(start, guide.indexOf("```", start));
		};
		const folder = join(fx.config.assistantDir, "checklist");
		cpSync(join(fx.config.assistantDir, "canvas"), folder, { recursive: true });
		writeFileSync(join(folder, "state.ts"), block("**2. The state**", "ts"));
		writeFileSync(join(folder, "index.html"), block("**3. The view**", "html"));
		fx.config.ui = "checklist";
		fx.faux.setResponses([
			fauxAssistantMessage([call("add", { text: "groceries" }), call("add", { text: "gym" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Added."),
		]);
		service = await fx.open();
		const session = await service.createSession({ text: "Plan my Saturday" });
		await toolResults(session.id, 2);
		const list = async () => {
			const { value, stop } = await service!.follow(session.id, () => {});
			stop();
			return value.docs["ui.list"] as unknown as { items: { id: string; text: string; done: boolean }[] };
		};
		const [first] = (await list()).items;
		expect((await list()).items.map((item) => item.text)).toEqual(["groceries", "gym"]);
		await service.act(session.id, "tick", { id: first!.id });
		expect((await list()).items[0]?.done).toBe(true);
		await expect(service.act(session.id, "tick", { id: "nope" })).rejects.toThrow("no item nope");

		const server = startServer(service);
		try {
			const page = await fetch(`http://127.0.0.1:${server.port}/ui/index.html?session=${session.id}`);
			expect(await page.text()).toContain('import { connect } from "/tiny.js"');
		} finally {
			await server.stop(true);
		}
	});
});

describe("the ui setting", () => {
	test("names a folder in the assistant folder that has a state.ts", () => {
		const folder = fx.config.assistantDir;
		expect(parseConfig("ui: canvas", {}, folder).ui).toBe("canvas");
		expect(parseConfig("", {}, folder).ui).toBeUndefined();
		for (const bad of ["../canvas", "/etc", "canvas/sub", "tools", ".hidden"]) {
			expect(() => parseConfig(`ui: "${bad}"`, {}, folder)).toThrow("ui: expected the name of a folder");
		}
		expect(() => parseConfig("ui: missing", {}, folder)).toThrow("needs a state.ts");
	});
});
