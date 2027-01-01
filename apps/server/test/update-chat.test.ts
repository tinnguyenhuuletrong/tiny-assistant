import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantClient } from "@tiny/core";
import type { UpdateResult, UpdateState } from "@tiny/core/protocol";
import { startServer } from "../src/server.ts";
import type { AssistantService } from "../src/service.ts";
import { checkVersion } from "../src/update/check.ts";
import type { Updater } from "../src/update/updater.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

let fx: Fixture;
let service: AssistantService | undefined;

afterEach(async () => {
	await service?.close();
	service = undefined;
	fx?.cleanup();
});

const idle: UpdateState = { commit: "a".repeat(40), running: null, last: null };

/** Stands in for the updater of one process of tiny. */
function updater(parts: Partial<Updater>): Updater {
	const none = { settled: Promise.resolve(), state: () => idle, onChange: () => () => {}, close: () => {} };
	return { ...none, ...parts } as Updater;
}

const transcript = async (id: number) => JSON.stringify((await service!.entries(id, undefined, 50)).items);

test("the chat that updates tiny goes on after the restart, with the result", async () => {
	fx = fixture();
	const to = "b".repeat(40);
	let id: string | undefined;
	fx.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("update_tiny", { commit: to }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done."),
	]);
	const start: Updater["start"] = (options) => {
		id = options.id;
		expect(options).toMatchObject({ to, testOnly: false });
		return new Promise(() => {});
	};
	service = await fx.open({ updater: updater({ start }) });
	const chat = await service.createSession({ text: "Update tiny, please" });
	await until("the update", () => id);
	expect(await service.updateWork()).toMatchObject([{ sessionId: chat.id, resumes: true }]);
	await service.close();

	let asked: string | undefined;
	const resultOf = async (wanted: string): Promise<UpdateResult> => {
		asked = wanted;
		return { id: wanted, from: idle.commit!, to, stage: "switch", ok: false, reason: "it hung", at: 1 };
	};
	const again = () => Promise.reject(new Error("started twice"));
	service = await fx.open({ updater: updater({ start: again, resultOf }) });
	await until("the answer", async () => (await transcript(chat.id)).includes("Done."));
	expect(asked).toBe(id);
	expect(await transcript(chat.id)).toContain("went back to aaaaaaa with the data from before the switch. it hung");
});

test("what you send while a new version is on trial waits until it stays", async () => {
	fx = fixture();
	const settled = Promise.withResolvers<void>();
	service = await fx.open({ updater: updater({ settled: settled.promise }) });
	const server = startServer(service);
	const url = `http://127.0.0.1:${server.port}/api`;
	try {
		const created = fetch(`${url}/projects`, {
			method: "POST",
			body: JSON.stringify({ path: join(fx.root, "project") }),
		});
		expect((await fetch(`${url}/state`)).ok).toBe(true);
		await Bun.sleep(50);
		expect(service.db.projects()).toEqual([]);
		settled.resolve();
		expect((await created).status).toBe(201);
	} finally {
		server.stop(true);
	}
});

test("what you send to a version on trial is not lost when tiny goes back", async () => {
	fx = fixture();
	fx.faux.setResponses([fauxAssistantMessage("Hi.")]);
	const running = { id: "1", from: idle.commit!, to: "b".repeat(40), step: "watch" as const };
	const never = new Promise<void>(() => {});
	service = await fx.open({ updater: updater({ settled: never, state: () => ({ ...idle, running }) }) });
	const chat = await service.createSession({ title: "Chat" });
	let server = startServer(service);
	const { port } = server;
	const client = new AssistantClient({ baseUrl: `http://127.0.0.1:${port}`, client: "web" });
	try {
		client.connect();
		await until("the trial", () => client.onTrial);
		const sent = client.send(chat.id, "Hello");

		server.stop(true);
		await service.close();
		fx.config.port = port!;
		service = await fx.open({ updater: updater({}) });
		server = startServer(service);
		expect(await sent).toBe(true);
		await until("the answer", async () => (await transcript(chat.id)).includes("Hi."));
		expect((await transcript(chat.id)).split("Hello")).toHaveLength(2);
	} finally {
		client.close();
		server.stop(true);
	}
});

test("a version is checked on a copy: it reads the chats, names broken tools, and runs nothing", async () => {
	fx = fixture();
	fx.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }),
	]);
	service = await fx.open();
	const chat = await service.createSession({ text: "Wait" });
	await until("the command to run", async () => (await transcript(chat.id)).includes("sleep 30"));
	writeFileSync(join(fx.root, "assistant/tools/broken.ts"), 'import "./nowhere.ts";');
	const webDir = join(fx.root, "web");
	const folder = join(fx.root, "check");
	for (const dir of [webDir, folder]) mkdirSync(dir);
	writeFileSync(join(webDir, "index.html"), "<p>tiny</p>");

	mkdirSync(join(fx.root, "assistant/canvas"));
	writeFileSync(join(fx.root, "assistant/canvas/state.ts"), 'import "./nowhere.ts";');
	const before = await transcript(chat.id);
	const config = { ...fx.config, ui: "canvas", providers: ["anthropic"], token: "0123456789abcdef" };
	await checkVersion({ ...config, webDir }, folder);
	const report = JSON.parse(readFileSync(join(folder, "report.json"), "utf8"));
	expect(report).toMatchObject({ failed: ["tools/broken.ts", "canvas"], chats: 1 });
	expect(report.database.from).toBe(report.database.to);
	expect(await transcript(chat.id)).toBe(before);
	expect(service.session(chat.id)?.busy).toBe(true);

	await expect(checkVersion({ ...config, webDir: undefined }, join(fx.root, "check2", ".."))).rejects.toThrow(
		"web app",
	);
});
