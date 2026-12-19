/**
 * Cron schedules for workflows (`schedule: "0 8 * * 1-5"`), in the daemon's local time. Five fields: minute, hour,
 * day of month, month, day of week (0 or 7 is Sunday); each `*`, a number, a range `a-b`, a list `a,b`, or a step
 * `*\/n` / `a-b/n`. As in cron, when both day fields are set, either one matching is enough.
 */

export type Cron = {
	readonly source: string;
	readonly minute: ReadonlySet<number>;
	readonly hour: ReadonlySet<number>;
	readonly day: ReadonlySet<number>;
	readonly month: ReadonlySet<number>;
	readonly weekday: ReadonlySet<number>;
	/** Whether the day-of-month and day-of-week fields are `*`. */
	readonly anyDay: boolean;
	readonly anyWeekday: boolean;
};

const FIELDS = [
	{ name: "minute", min: 0, max: 59 },
	{ name: "hour", min: 0, max: 23 },
	{ name: "day of month", min: 1, max: 31 },
	{ name: "month", min: 1, max: 12 },
	{ name: "day of week", min: 0, max: 7 },
] as const;

/** Parse a cron expression; throws with what is wrong. */
export function parseCron(source: string): Cron {
	const parts = source.trim().split(/\s+/);
	if (parts.length !== 5)
		throw new Error(`Schedule "${source}" needs five fields: minute hour day-of-month month day-of-week`);
	const sets = parts.map((part, index) => field(part, FIELDS[index]!, source));
	const weekday = new Set([...sets[4]!].map((day) => day % 7));
	return {
		source,
		minute: sets[0]!,
		hour: sets[1]!,
		day: sets[2]!,
		month: sets[3]!,
		weekday,
		anyDay: parts[2] === "*",
		anyWeekday: parts[4] === "*",
	};
}

function field(text: string, range: (typeof FIELDS)[number], source: string): Set<number> {
	const values = new Set<number>();
	for (const item of text.split(",")) {
		const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
		if (!match) throw new Error(`Schedule "${source}": "${item}" is not a valid ${range.name}`);
		const step = match[4] ? Number(match[4]) : 1;
		const from = match[1] === "*" ? range.min : Number(match[2]);
		const to = match[1] === "*" ? range.max : match[3] ? Number(match[3]) : match[4] ? range.max : from;
		if (step < 1 || from < range.min || to > range.max || from > to)
			throw new Error(`Schedule "${source}": "${item}" is out of range for ${range.name} (${range.min}-${range.max})`);
		for (let value = from; value <= to; value += step) values.add(value);
	}
	return values;
}

/** The first time the schedule fires strictly after `after` (ms), to the minute. Undefined if never within 5 years. */
export function nextRun(cron: Cron, after: number): number | undefined {
	const at = new Date(after);
	at.setSeconds(0, 0);
	at.setMinutes(at.getMinutes() + 1);
	const limit = after + 5 * 366 * 24 * 60 * 60_000;
	while (at.getTime() <= limit) {
		if (!cron.month.has(at.getMonth() + 1)) {
			at.setMonth(at.getMonth() + 1, 1);
			at.setHours(0, 0);
			continue;
		}
		if (!dayMatches(cron, at)) {
			at.setDate(at.getDate() + 1);
			at.setHours(0, 0);
			continue;
		}
		if (!cron.hour.has(at.getHours())) {
			at.setHours(at.getHours() + 1, 0);
			continue;
		}
		if (!cron.minute.has(at.getMinutes())) {
			at.setMinutes(at.getMinutes() + 1);
			continue;
		}
		return at.getTime();
	}
	return undefined;
}

function dayMatches(cron: Cron, at: Date): boolean {
	const day = cron.day.has(at.getDate());
	const weekday = cron.weekday.has(at.getDay());
	if (cron.anyDay) return weekday;
	if (cron.anyWeekday) return day;
	return day || weekday;
}
