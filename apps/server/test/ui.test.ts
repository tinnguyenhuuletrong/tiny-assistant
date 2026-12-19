// The custom UI (docs/design/v2/custom-ui.md), on the canvas example: documents per chat, actions as commits, the
// model's tools with "push without pull", and the documents in each chat's feed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantClient } from "@tiny/core";
import type { DeltaOp } from "@tiny/core/protocol";
import { parseConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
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
			actions: ["addNote", "editNote", "moveNote", "removeNote"].map((name) => ({ name, model: true })),
			view: false,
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

	test("each chat has its own board", async () => {
		service = await fx.open();
		const one = await service.createSession({});
		const two = await service.createSession({});
		await service.act(one.id, "addNote", { id: "a", text: "one", x: 0, y: 0 });
		expect(Object.keys((await board(one.id)).notes)).toEqual(["a"]);
		expect((await board(two.id)).notes).toEqual({});
	});

	test("the model's writes pass back to back, and are refused with the current board after yours", async () => {
		fx.faux.setResponses([
			fauxAssistantMessage([add("a"), add("b", 200)], { stopReason: "toolUse" }),
			fauxAssistantMessage("Added two notes."),
		]);
		service = await fx.open();
		const session = await service.createSession({ text: "Add two notes" });
		const [first, second] = await toolResults(session.id, 2);
		expect([first!.isError, second!.isError]).toEqual([false, false]);
		await until("the answer", () => service!.session(session.id)?.preview?.includes("Added"));

		// You move a note; the model, which has not seen that, moves it back: refused, with the board as it is now.
		await service.act(session.id, "moveNote", { id: "a", x: 500, y: 500 });
		fx.faux.setResponses([
			fauxAssistantMessage(call("moveNote", { id: "a", x: 0, y: 0 }), { stopReason: "toolUse" }),
			fauxAssistantMessage(call("editNote", { id: "b", text: "redone" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		await service.send(session.id, "Tidy up", "followUp", crypto.randomUUID());
		const results = await toolResults(session.id, 4);
		expect(results[2]!.isError).toBe(true);
		expect(results[2]!.content[0]!.text).toContain("the user changed the UI");
		expect(results[2]!.content[0]!.text).toContain('"x":500');
		// The refusal showed it the board: its next write passes.
		expect(results[3]!.isError).toBe(false);
		const now = await board(session.id);
		expect(now.notes.a).toMatchObject({ x: 500, y: 500 });
		expect(now.notes.b?.text).toBe("redone");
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

	test("a broken state.ts leaves the chat working and says why", async () => {
		writeFileSync(join(fx.config.assistantDir, "canvas/state.ts"), "export default { not: 'a ui' };");
		service = await fx.open();
		expect(service.state().ui?.problem).toContain("defineUI");
		const session = await service.createSession({});
		await expect(service.act(session.id, "addNote", {})).rejects.toThrow("The UI is not loaded");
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
