import { cn } from "../../lib/dom.ts";

/** What a buddy is up to: its eyes, its antenna, and how it moves say so. */
export type Mood = "idle" | "works" | "asks" | "rests";

/** The colors helpers take, in turn (tiny.css). */
const HELPERS = ["var(--tiny-helper-1)", "var(--tiny-helper-2)", "var(--tiny-helper-3)"];
export const helperColor = (index: number): string => HELPERS[index % HELPERS.length]!;
/** The color of one helper, by its id: the same wherever it is shown. */
export const helperColorOf = (id: string): string =>
	helperColor([...id].reduce((sum, char) => sum + char.charCodeAt(0), 0));

const NS = "http://www.w3.org/2000/svg";
/** Where the pupils look. */
const LOOK: Record<Exclude<Mood, "rests">, [number, number]> = { idle: [2, 0], works: [0, 3], asks: [0, -3] };

function shape(name: string, attributes: Record<string, string | number>, ...children: SVGElement[]): SVGElement {
	const element = document.createElementNS(NS, name);
	for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
	element.append(...children);
	return element;
}

/** tiny's character; in another `color` it is one of its helpers. Decoration: the text beside it says the same. */
export function buddy(
	options: { size?: number; mood?: Mood; color?: string | undefined; class?: string } = {},
): SVGElement {
	const { size = 32, mood = "idle", color, class: extra } = options;
	const eyes =
		mood === "rests"
			? [
					shape("path", {
						class: "buddy-closed",
						d: "M16 33q4.5 4 9 0M35 33q4.5 4 9 0",
						"stroke-width": 3,
						"stroke-linecap": "round",
						fill: "none",
					}),
				]
			: [20.5, 39.5].flatMap((x) => {
					const [dx, dy] = LOOK[mood];
					return [
						shape("circle", { class: "buddy-eye", cx: x, cy: 31, r: 7 }),
						shape("circle", { class: "buddy-pupil", cx: x + dx, cy: 31 + dy, r: 3.4 }),
					];
				});
	const svg = shape(
		"svg",
		{ viewBox: "0 0 60 60", width: size, height: size, class: cn("buddy", mood, extra), "aria-hidden": "true" },
		shape("path", { d: "M30 14V6", stroke: "currentColor", "stroke-width": 5, "stroke-linecap": "round" }),
		shape("circle", { class: "buddy-tip", cx: 30, cy: 5, r: 4.5, fill: "currentColor" }),
		shape("path", {
			d: "M30 11C48 11 56 22 56 37C56 51 47 57 30 57C13 57 4 51 4 37C4 22 12 11 30 11Z",
			fill: "currentColor",
		}),
		shape("g", { class: "buddy-eyes" }, ...eyes),
	);
	if (color) svg.style.color = color;
	return svg;
}
