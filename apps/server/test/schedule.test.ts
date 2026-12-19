import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextRun, parseCron } from "../src/schedule.ts";
import type { AssistantService } from "../src/service.ts";
import { type Fixture, fixture, until } from "./helpers.ts";

/** A local time: the schedule is in the daemon's time zone. */
const at = (year: number, month: number, day: number, hour = 0, minute = 0) =>
	new Date(year, month - 1, day, hour, minute).getTime();
const next = (cron: string, after: number) => nextRun(parseCron(cron), after);

describe("cron", () => {
	test("the next time, strictly after", () => {
		// 2027-01-01 is a Friday.
		expect(next("0 8 * * 1-5", at(2027, 1, 1, 7, 59))).toBe(at(2027, 1, 1, 8, 0));
		expect(next("0 8 * * 1-5", at(2027, 1, 1, 8, 0))).toBe(at(2027, 1, 4, 8, 0)); // the weekend skipped
		expect(next("*/15 * * * *", at(2027, 1, 1, 10, 7))).toBe(at(2027, 1, 1, 10, 15));
		expect(next("30 23 31 12 *", at(2027, 1, 1))).toBe(at(2027, 12, 31, 23, 30));
		expect(next("0 0 29 2 *", at(2027, 1, 1))).toBe(at(2028, 2, 29)); // the next leap day
		expect(next("0 9 * * 0", at(2027, 1, 1))).toBe(at(2027, 1, 3, 9, 0)); // Sunday as 0
		expect(next("0 9 * * 7", at(2027, 1, 1))).toBe(at(2027, 1, 3, 9, 0)); // and as 7
		// Both day fields set: either one.
		expect(next("0 0 15 * 1", at(2027, 1, 1))).toBe(at(2027, 1, 4));
		expect(next("0 12 1,15 1-3 *", at(2027, 1, 15, 12))).toBe(at(2027, 2, 1, 12));
	});

	test("what is wrong, said", () => {
		expect(() => parseCron("0 8 * *")).toThrow("five fields");
		expect(() => parseCron("60 8 * * *")).toThrow("out of range for minute");
		expect(() => parseCron("0 8 * * mon")).toThrow('"mon" is not a valid day of week');
		expect(() => parseCron("0 8-6 * * *")).toThrow("out of range");
	});
});

let fx: Fixture | undefined;
let service: AssistantService | undefined;

afterEach(async () => {
	await service?.close();
	fx?.cleanup();
	service = undefined;
	fx = undefined;
});

describe("scheduled workflows", () => {
	test("a run missed while tiny was away runs once when it is back", async () => {
		fx = fixture();
		writeFileSync(
			join(fx.config.assistantDir, "workflows", "morning.ts"),
			`export default { kind: "tiny.workflow", name: "morning", description: "m", schedule: "0 8 * * *",
				async run() { return "ok"; } };`,
		);
		writeFileSync(
			join(fx.config.assistantDir, "workflows", "broken.ts"),
			`export default { kind: "tiny.workflow", name: "broken", description: "b", schedule: "0 8 * *",
				async run() { return "ok"; } };`,
		);
		service = await fx.open();
		const runs = () => service!.sessions().filter((session) => session.title === "⚙ morning").length;
		const day = (n: number, hour: number) => new Date(2027, 0, n, hour).getTime();

		// Opening saw it now (a new schedule counts from when it is first seen); say that was at 7:00 on the 4th.
		const saved = JSON.parse(service.db.meta("schedule:morning")!);
		expect(saved.cron).toBe("0 8 * * *");
		// A changed schedule counts from now too: nothing runs for times before.
		service.db.setMeta("schedule:morning", JSON.stringify({ cron: "0 7 * * *", last: day(1, 0) }));
		await service.runDueWorkflows(day(4, 7));
		expect(runs()).toBe(0);
		await service.runDueWorkflows(day(4, 9)); // 8:00 passed
		await until("the run", () => runs() === 1);
		await service.runDueWorkflows(day(4, 9) + 60_000);
		expect(runs()).toBe(1);
		await service.runDueWorkflows(day(7, 10)); // three mornings missed: one run
		await until("the second run", () => runs() === 2);
		await service.runDueWorkflows(day(7, 11));
		expect(runs()).toBe(2);

		const listed = service.state().workflows;
		expect(listed.find((workflow) => workflow.name === "morning")?.schedule).toEqual({
			cron: "0 8 * * *",
			next: day(8, 8),
		});
		// A bad schedule is dropped, the workflow kept.
		expect(listed.find((workflow) => workflow.name === "broken")).not.toHaveProperty("schedule");
	});
});
