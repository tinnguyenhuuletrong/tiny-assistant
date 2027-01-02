/**
 * A race: the course, where you want to be when, what you eat and drink, and what to do before. Only facts are stored.
 * Arrival times, paces, and what you need to carry are worked out by the view, so a new goal changes all of them.
 */
import { action, arr, bool, defineUI, doc, int, num, obj, oneOf, opt, str } from "tiny-assistant/define";

export type Race = { title: string; date: string; start: string; goal: number; course: number[][] };
export type Point = {
	name: string;
	kind: string;
	km: number;
	up: number;
	down: number;
	stop: number;
	cutoff: string;
	note: string;
};
export type Needs = { carbs: number; water: number; sodium: number };
export type Fuel = { name: string; icon: string; at: number; carbs: number; water: number; sodium: number };
export type Task = { group: string; text: string; done: boolean };

const ID = str({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const CLOCK = str({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "Like 07:30" });
const MINUTES = int({ minimum: 0, maximum: 3000 });
const AMOUNT = int({ minimum: 0, maximum: 5000 });
const GOAL = int({ minimum: 10, maximum: 3000, description: "Minutes from start to finish, stops included" });

export default defineUI({
	docs: {
		race: doc<Race>({ version: 1, initial: () => ({ title: "", date: "", start: "07:00", goal: 60, course: [] }) }),
		points: doc<Record<string, Point>>({ version: 1, initial: () => ({}) }),
		needs: doc<Needs>({ version: 1, initial: () => ({ carbs: 0, water: 0, sodium: 0 }) }),
		fuel: doc<Record<string, Fuel>>({ version: 1, initial: () => ({}) }),
		tasks: doc<Record<string, Task>>({ version: 1, initial: () => ({}) }),
	},
	actions: {
		setRace: action({
			args: obj({
				title: str(),
				date: str({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }),
				start: CLOCK,
				goal: GOAL,
				course: arr(arr(num(), { minItems: 2, maxItems: 2 }), { minItems: 2, maxItems: 150 }),
			}),
			model:
				"Set the race. Do this first. `course` is its profile, [km, height in m] from 0 to the finish: from the GPX file if there is one, a point about every 300 m. `goal` is a time this runner can hold on this course now: count 100 m of climbing as 1 km more, and look at their training of the last weeks, not only at their best races.",
			run: ({ race }, a) => {
				for (const [index, [km]] of a.course.entries())
					if (index === 0 ? km !== 0 : km! <= a.course[index - 1]![0]!)
						throw new Error("the km of `course` start at 0 and go up");
				Object.assign(race, a);
			},
		}),
		setGoal: action({
			args: obj({ goal: GOAL }),
			model: "Change the goal time. The view works out every arrival and pace again.",
			run: ({ race }, a) => {
				race.goal = a.goal;
			},
		}),
		addPoint: action({
			args: obj({
				id: ID,
				name: str(),
				kind: oneOf(["aid", "water", "top", "finish"]),
				km: num({ minimum: 0 }),
				up: AMOUNT,
				down: AMOUNT,
				stop: opt(int({ minimum: 0, maximum: 120 })),
				cutoff: opt(CLOCK),
				note: opt(str()),
			}),
			model:
				"Add an aid station, a water point, a top, or the finish, which every race needs. `up` and `down` are the meters climbed and lost since the point before, as the organizer gives them. `stop` is how many minutes to stay there. `note` says in at most 12 words how to run up to it, such as a heart rate to stay under. Never write arrival times or paces: the view works them out.",
			run: ({ race, points }, { id, stop, cutoff, note, ...point }) => {
				if (Object.hasOwn(points, id)) throw new Error(`there is already a point "${id}"`);
				const end = race.course.at(-1)?.[0] ?? 0;
				if (point.km > end) throw new Error(`the course is ${end} km`);
				points[id] = { ...point, stop: stop ?? 0, cutoff: cutoff ?? "", note: note ?? "" };
			},
		}),
		changePoint: action({
			args: obj({ id: ID, stop: opt(int({ minimum: 0, maximum: 120 })), note: opt(str()) }),
			model: "Change how long to stop at a point, or the note for the way to it.",
			run: ({ points }, a) => {
				const point = find<Point>(points, a.id);
				if (a.stop !== undefined) point.stop = a.stop;
				if (a.note !== undefined) point.note = a.note;
			},
		}),
		setNeeds: action({
			args: obj({ carbs: AMOUNT, water: AMOUNT, sodium: AMOUNT }),
			model:
				"What this runner should take in per hour: carbs in g, water in ml, sodium in mg. Go by how long the race is, the heat, their weight, and what they are used to.",
			run: ({ needs }, a) => {
				Object.assign(needs, a);
			},
		}),
		addFuel: action({
			args: obj({
				id: ID,
				name: str(),
				icon: str(),
				at: MINUTES,
				carbs: AMOUNT,
				water: opt(AMOUNT),
				sodium: opt(AMOUNT),
			}),
			model:
				"Add something to eat or drink, `at` minutes after the start. `icon` is one emoji, `name` at most three words. Spread them evenly, one every 20 to 30 minutes, so that each hour comes to what `setNeeds` says; none in the last 15 minutes.",
			run: ({ race, fuel }, { id, water, sodium, ...item }) => {
				if (Object.hasOwn(fuel, id)) throw new Error(`there is already a fuel "${id}"`);
				if (item.at > race.goal) throw new Error(`the goal is ${race.goal} minutes`);
				fuel[id] = { ...item, water: water ?? 0, sodium: sodium ?? 0 };
			},
		}),
		moveFuel: action({
			args: obj({ id: ID, at: MINUTES }),
			model: "Take one thing earlier or later.",
			run: ({ fuel }, a) => {
				find<Fuel>(fuel, a.id).at = a.at;
			},
		}),
		shiftFuel: action({
			args: obj({ from: MINUTES, by: int({ minimum: -600, maximum: 600 }) }),
			model: "Move everything from minute `from` on by some minutes, in one step.",
			run: ({ fuel }, { from, by }) => {
				const later = Object.values<Fuel>(fuel).filter((item) => item.at >= from);
				if (later.some((item) => item.at + by < 0)) throw new Error("that is before the start");
				for (const item of later) item.at += by;
			},
		}),
		removeFuel: action({
			args: obj({ id: ID }),
			model: "Take something out of the fuel plan.",
			run: ({ fuel }, a) => {
				find(fuel, a.id);
				delete fuel[a.id];
			},
		}),
		addTask: action({
			args: obj({ id: ID, group: str(), text: str() }),
			model:
				"Add something to do before the race, one short sentence. `group` is its heading: a day, such as Thu 7 Jan, or Bag for the gear. Groups show in the order they are added.",
			run: ({ tasks }, { id, ...task }) => {
				if (Object.hasOwn(tasks, id)) throw new Error(`there is already a task "${id}"`);
				tasks[id] = { ...task, done: false };
			},
		}),
		removeTask: action({
			args: obj({ id: ID }),
			model: "Remove a task.",
			run: ({ tasks }, a) => {
				find(tasks, a.id);
				delete tasks[a.id];
			},
		}),
		tick: action({
			args: obj({ id: ID, done: bool() }),
			model: "Mark a task done, or not.",
			run: ({ tasks }, a) => {
				find<Task>(tasks, a.id).done = a.done;
			},
		}),
	},
});

function find<T>(items: Record<string, T>, id: string): T {
	const item = Object.hasOwn(items, id) ? items[id] : undefined;
	if (!item) throw new Error(`there is no "${id}"`);
	return item;
}
