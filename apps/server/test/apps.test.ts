// The three apps of examples/apps: each is driven by the AI's tools and by you, on the same documents.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AssistantService } from "../src/service.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

type Call = [name: string, args?: object];

let fx: Fixture;
let service: AssistantService;

beforeEach(() => {
	fx = fixture();
});
afterEach(async () => {
	await service.close();
	fx.cleanup();
});

async function open(app: string): Promise<number> {
	cpSync(join(import.meta.dir, "../../../examples/apps", app), join(fx.config.assistantDir, app), { recursive: true });
	fx.config.ui = app;
	service = await fx.open();
	expect(service.state().ui).toMatchObject({ folder: app, view: true, problem: null });
	return (await service.createSession({})).id;
}

/** The AI makes these calls, each answer after the other; the errors it got. */
async function ai(id: number, ...steps: Call[][]): Promise<string[]> {
	const results = async () => {
		const { items } = await service.entries(id, undefined, 200);
		return items
			.filter((entry) => entry.kind === "pi.tool-result")
			.map((entry) => entry.model?.[0] as { isError: boolean; content: { text: string }[] });
	};
	const before = (await results()).length;
	fx.faux.setResponses([
		...steps.map((calls) =>
			fauxAssistantMessage(
				calls.map(([name, args]) => fauxToolCall(`ui_${name}`, (args ?? {}) as never)),
				{ stopReason: "toolUse" },
			),
		),
		fauxAssistantMessage("Done."),
	]);
	await service.send(id, "Go on", "followUp", crypto.randomUUID());
	const all = await until("the AI's work", async () => {
		const now = await results();
		return now.length === before + steps.flat().length && !service.session(id)?.busy && now;
	});
	return all
		.slice(before)
		.filter((result) => result.isError)
		.map((result) => result.content[0]!.text);
}

// biome-ignore lint/suspicious/noExplicitAny: each app has its own documents
async function docs(id: number): Promise<any> {
	const { value, stop } = await service.follow(id, () => {});
	stop();
	return Object.fromEntries(Object.entries(value.docs).map(([key, doc]) => [key.replace("ui.", ""), doc]));
}

test("trip: swapping days moves every place at once, and never undoes a move of yours", async () => {
	const id = await open("trip");
	const place = (name: string, day: number): Call => [
		"addPlace",
		{ id: name, name, icon: "🌷", lat: 11.9, lon: 108.4, day, time: "09:00" },
	];
	const errors = await ai(
		id,
		[["setTrip", { title: "Da Lat", days: ["Town", "Falls", "Gardens"] }]],
		[
			[
				"drawArea",
				{
					id: "lake",
					kind: "lake",
					points: [
						[11.9, 108.4],
						[11.91, 108.41],
						[11.9, 108.42],
					],
				},
			],
			place("market", 1),
			place("datanla", 2),
			place("valley", 3),
			place("late", 4),
		],
	);
	expect(errors).toEqual(["the trip has 3 days"]);

	// You move a place the swap would move too: the AI must read first. Another place of yours is no reason to wait.
	await service.act(id, "movePlace", { id: "valley", day: 2 });
	expect(await ai(id, [["swapDays", { a: 2, b: 3 }]])).toEqual([expect.stringContaining('"places/valley/day":2')]);
	expect((await docs(id)).trip.days).toEqual(["Town", "Falls", "Gardens"]);
	expect(await ai(id, [["movePlace", { id: "market", time: "19:00" }]])).toEqual([]);
	expect(await ai(id, [["read"]], [["swapDays", { a: 2, b: 3 }]])).toEqual([]);

	const { trip, places } = await docs(id);
	expect(trip.days).toEqual(["Town", "Gardens", "Falls"]);
	expect([places.market.day, places.datanla.day, places.valley.day]).toEqual([1, 3, 3]);
	expect(places.market.time).toBe("19:00");
});

test("pixel: you paint one row while the AI paints others; on the same row yours stays", async () => {
	const id = await open("pixel");
	expect(await ai(id, [["fill", { x: 0, y: 0, width: 32, height: 20, color: "s" }]])).toEqual([]);
	await service.act(id, "paint", { x: 3, y: 2, rows: ["r"] });
	const errors = await ai(id, [
		["fill", { x: 0, y: 20, width: 40, height: 12, color: "g" }],
		["fill", { x: 0, y: 20, width: 32, height: 12, color: "g" }],
		["paint", { x: 0, y: 2, rows: ["wwwww"] }],
		["addFrame", { copyOf: 0 }],
		["paint", { x: 30, y: 31, rows: ["kkk", "kkk"], frame: 1 }],
		["paint", { x: 0, y: 0, rows: ["?"] }],
		["play"],
	]);
	expect(errors).toHaveLength(3);
	expect(errors.filter((error) => error.includes("art/frames/0/2"))).toHaveLength(1);
	const { art } = await docs(id);
	expect(art.playing).toBe(true);
	expect(art.frames[0][2]).toBe(`sssr${"s".repeat(28)}`);
	expect(art.frames[0][31]).toBe("g".repeat(32));
	expect(art.frames[1][31]).toBe(`${"g".repeat(30)}kk`);
	expect(art.frames.flat().every((row: string) => row.length === 32)).toBe(true);
});

test("shop: the state has what was sold; a correction of yours stays", async () => {
	const id = await open("shop");
	const errors = await ai(
		id,
		[["setDays", { days: ["Sat", "Sun"] }]],
		[
			["addProduct", { id: "brew", name: "Cold brew", price: 4, sold: [66, 62], before: [50, 48] }],
			["addProduct", { id: "cake", name: "Lemon cake", price: 3.5, sold: [1], before: [1] }],
			["addTile", { id: "orders", show: "number", title: "Orders" }],
			["addTile", { id: "table", show: "table", title: "Every number" }],
			["addTask", { id: "sunday", text: "Ask two people to help on Sunday" }],
			["removeTile", { id: "table" }],
		],
	);
	expect(errors).toEqual(["give 2 numbers, one for each day"]);
	await service.act(id, "setSold", { id: "brew", day: 1, count: 70 });
	await service.act(id, "tick", { id: "sunday", done: true });
	expect(
		await ai(id, [
			["setSold", { id: "brew", day: 1, count: 60 }],
			["setSold", { id: "brew", day: 0, count: 65 }],
		]),
	).toHaveLength(1);
	await expect(service.act(id, "setSold", { id: "brew", day: 2, count: 1 })).rejects.toThrow("there are 2 days");
	await expect(service.act(id, "setSold", { id: "brew", day: 0, count: -1 })).rejects.toThrow();

	const { sales, board, tasks } = await docs(id);
	expect(sales.products.brew.sold).toEqual([65, 70]);
	expect(board).toEqual({
		title: "",
		order: ["orders"],
		tiles: { orders: { show: "number", of: "orders", title: "Orders" } },
	});
	expect(tasks.sunday.done).toBe(true);
});
