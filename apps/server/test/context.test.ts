import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { AssistantService } from "../src/service.ts";
import { type Engine, emptyUsage } from "../src/vendors/types.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

let fx: Fixture;
let service: AssistantService;

beforeEach(async () => {
	fx = fixture();
	service = await fx.open();
});

afterEach(async () => {
	await service.close();
	fx.cleanup();
});

/** A project folder with an AGENTS.md, and a chat in it that has answered once. */
async function chatInProject() {
	const path = join(fx.root, "repo");
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "AGENTS.md"), "Always answer in haiku.");
	const project = service.createProject({ path });
	fx.faux.setResponses([fauxAssistantMessage("Hello there.")]);
	const session = await service.createSession({ projectId: project.id, text: "hi" });
	await until("the answer", () => service.session(session.id)?.preview?.includes("Hello"));
	return session;
}

/** The system prompt's text in the chat's next request. */
async function systemText(id: number) {
	const conversation = await service.harness.conversation(id as never, BACKGROUND_CONTEXT);
	const view = await conversation!.context(BACKGROUND_CONTEXT);
	return JSON.stringify(view.messages.filter((message) => message.role === "system"));
}

describe("the context view", () => {
	test("a Tiny chat: one row per section, its tools, its messages; the project's file switches", async () => {
		const session = await chatInProject();
		const report = await service.contextReport(session.id);
		expect(report.source).toBe("estimate");
		const labels = report.rows.map((row) => row.label);
		expect(labels).toEqual(["Tiny's instructions", "Environment", "Project files", "Tools", "Messages"]);
		expect(report.rows.find((row) => row.label === "Tools")?.tools?.map((tool) => tool.name)).toEqual([
			"read",
			"write",
			"edit",
			"bash",
		]);
		expect(report.rows.find((row) => row.label === "Messages")?.detail).toBe("2 messages");
		expect(report.total).toBe(report.rows.reduce((sum, row) => sum + row.tokens, 0));
		expect(report.switches).toEqual([
			{ kind: "projectFiles", name: "AGENTS.md", on: true, tokens: expect.any(Number) },
		]);
		expect(await systemText(session.id)).toContain("Always answer in haiku.");

		// Off: the next request drops the file (pi-durable sends the section's removal).
		await service.updateSession(session.id, { projectFiles: false });
		expect((await service.contextReport(session.id)).switches[0]).toMatchObject({ on: false });
		fx.faux.setResponses([fauxAssistantMessage("Plain prose.")]);
		await service.send(session.id, "again", "followUp", crypto.randomUUID(), []);
		await until("the second answer", () => service.session(session.id)?.preview?.includes("Plain"));
		expect((await service.contextReport(session.id)).rows.map((row) => row.label)).not.toContain("Project files");

		await service.updateSession(session.id, { projectFiles: true });
		expect((await service.contextReport(session.id)).switches[0]).toMatchObject({ on: true });
	});

	test("an engine chat shows what the engine reported, and its turns follow the project's switch", async () => {
		await service.close();
		const seen: (boolean | undefined)[] = [];
		const engine: Engine = {
			id: "fake",
			name: "Fake",
			note: "",
			modelProviders: ["faux"],
			media: { inline: [] },
			availability: () => ({ available: true }),
			async *run(input) {
				seen.push(input.projectFiles);
				yield {
					type: "context",
					context: { total: 21_000, window: 200_000, rows: [{ label: "Messages", tokens: 21_000 }], at: 1 },
				};
				yield {
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Done." }],
						api: "fake",
						provider: "fake",
						model: "fake-1",
						usage: emptyUsage(),
						stopReason: "stop",
						timestamp: Date.now(),
					},
				};
				yield { type: "done", usage: emptyUsage() };
			},
		};
		service = await fx.open({ engines: [engine] });
		const path = join(fx.root, "repo");
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "CLAUDE.md"), "Be brief.");
		const project = service.createProject({ path });
		const session = await service.createSession({ engine: "fake", projectId: project.id });
		expect(await service.contextReport(session.id)).toMatchObject({ source: "none", rows: [] });

		await service.updateSession(session.id, { projectFiles: false });
		await service.send(session.id, "hi", "followUp", crypto.randomUUID(), []);
		await until("the answer", () => service.session(session.id)?.preview?.includes("Done."));
		expect(seen).toEqual([false]);
		expect(await service.contextReport(session.id)).toEqual({
			source: "engine",
			total: 21_000,
			window: 200_000,
			rows: [{ label: "Messages", tokens: 21_000 }],
			switches: [{ kind: "projectFiles", name: "CLAUDE.md", on: false, tokens: 3 }],
		});
	});
});
