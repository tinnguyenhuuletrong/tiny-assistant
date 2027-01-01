/**
 * A trip: days, places on a map, and the map itself, which the AI draws. Each place is a part of its own, so you can
 * move one while the AI moves another.
 */
import { action, arr, defineUI, doc, int, num, obj, oneOf, opt, str } from "tiny-assistant/define";

export type Place = { name: string; icon: string; lat: number; lon: number; day: number; time: string; note: string };
export type Area = { kind: string; points: number[][] };
export type Trip = { title: string; days: string[] };

const ID = str({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const TIME = str({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "Like 09:30" });
const DAY = int({ minimum: 1, maximum: 7 });
const LAT = num({ minimum: -90, maximum: 90 });
const LON = num({ minimum: -180, maximum: 180 });

export default defineUI({
	docs: {
		trip: doc<Trip>({ version: 1, initial: () => ({ title: "", days: [] }) }),
		places: doc<Record<string, Place>>({ version: 1, initial: () => ({}) }),
		map: doc<Record<string, Area>>({ version: 1, initial: () => ({}) }),
	},
	actions: {
		setTrip: action({
			args: obj({ title: str(), days: arr(str(), { minItems: 1, maxItems: 7 }) }),
			model: "Name the trip and its days, each in one or two words, such as Gardens. Do this first.",
			run: ({ trip }, a) => {
				trip.title = a.title;
				trip.days = a.days;
			},
		}),
		drawArea: action({
			args: obj({
				id: ID,
				kind: oneOf(["lake", "forest", "town"]),
				points: arr(arr(num(), { minItems: 2, maxItems: 2 }), { minItems: 3, maxItems: 40 }),
			}),
			model:
				"Draw a lake, a forest, or the town on the map behind the places: 6 to 12 points [lat, lon] around it, in order, as it really is. 3 to 6 areas make a good map. The same id draws it again.",
			run: ({ map }, { id, ...area }) => {
				map[id] = area;
			},
		}),
		addPlace: action({
			args: obj({ id: ID, name: str(), icon: str(), lat: LAT, lon: LON, day: DAY, time: TIME, note: opt(str()) }),
			model:
				"Put a place on the map, in a day. `icon` is one emoji, `name` at most three words, `note` at most five. Keep the places of a day near each other.",
			run: ({ trip, places }, { id, note, ...place }) => {
				if (Object.hasOwn(places, id)) throw new Error(`there is already a place "${id}"`);
				checkDay(trip, place.day);
				places[id] = { ...place, note: note ?? "" };
			},
		}),
		movePlace: action({
			args: obj({ id: ID, day: opt(DAY), time: opt(TIME) }),
			model: "Move one place to another day or time.",
			run: ({ trip, places }, a) => {
				const place = find(places, a.id);
				if (a.day !== undefined) {
					checkDay(trip, a.day);
					place.day = a.day;
				}
				if (a.time !== undefined) place.time = a.time;
			},
		}),
		swapDays: action({
			args: obj({ a: DAY, b: DAY }),
			model: "Swap two days: their names and all their places, in one step.",
			run: ({ trip, places }, { a, b }) => {
				checkDay(trip, a);
				checkDay(trip, b);
				const names = [trip.days[a - 1]!, trip.days[b - 1]!];
				trip.days[a - 1] = names[1]!;
				trip.days[b - 1] = names[0]!;
				for (const place of Object.values<Place>(places)) {
					if (place.day === a) place.day = b;
					else if (place.day === b) place.day = a;
				}
			},
		}),
		removePlace: action({
			args: obj({ id: ID }),
			model: "Take a place off the trip.",
			run: ({ places }, a) => {
				find(places, a.id);
				delete places[a.id];
			},
		}),
	},
});

function find(places: Record<string, Place>, id: string): Place {
	const place = Object.hasOwn(places, id) ? places[id] : undefined;
	if (!place) throw new Error(`no place "${id}"`);
	return place;
}

function checkDay(trip: Trip, day: number): void {
	if (day > trip.days.length) throw new Error(`the trip has ${trip.days.length} days`);
}
