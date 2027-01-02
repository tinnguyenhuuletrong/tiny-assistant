// The race's view. The documents (state.ts) have the course, the goal, and what you take; every time, pace, and amount
// is worked out here, each time something changes.
import { connect } from "/tiny.js";

const byId = (id) => document.getElementById(id);
const ui = await connect().catch((error) => showError(error.message));

const el = (tag, props, ...children) => {
	const element = Object.assign(document.createElement(tag), props);
	element.append(...children);
	return element;
};
const svg = (tag, attributes, text = "") => {
	const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	element.textContent = text;
	return element;
};
const two = (number) => String(number).padStart(2, "0");
/** Minutes as 3:40. */
const long = (minutes) => `${Math.floor(Math.round(minutes) / 60)}:${two(Math.round(minutes) % 60)}`;
const minutesOf = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const clockOf = (minutes) => `${two(Math.floor(Math.round(minutes) / 60) % 24)}:${two(Math.round(minutes) % 60)}`;
const paceOf = (minutes) => `${Math.floor(Math.round(minutes * 60) / 60)}:${two(Math.round(minutes * 60) % 60)}`;
const ICONS = { aid: "⛺", water: "💧", top: "⛰️", finish: "🏁" };

/** Where `x` is between the rows of `track`, for the value `to`. */
function between(track, from, x, to) {
	const next = track.findIndex((each) => each[from] >= x);
	if (next === -1) return track.at(-1)[to];
	if (next === 0) return track[0][to];
	const [a, b] = [track[next - 1], track[next]];
	return b[from] === a[from] ? b[to] : a[to] + ((x - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
}

/**
 * The run at an even effort, where 100 m of climbing cost as much as 1 km: when you are where (`track`), and the way to
 * each point (`legs`). The climbing of a leg is what the organizer says; its profile only says where in the leg it is.
 */
function run({ race, points }) {
	const ways = Object.entries(points).sort(([, a], [, b]) => a.km - b.km);
	const course = race.course.map(([km, height]) => ({ km, height }));
	const effort = (leg) => leg.km + leg.up / 100;
	let [from, at] = [0, 0];
	const legs = ways.map(([id, point]) => {
		const leg = { id, point, from, km: point.km - from, up: point.up };
		from = point.km;
		return leg;
	});
	const resting = legs.slice(0, -1).reduce((sum, { point }) => sum + point.stop, 0);
	const pace =
		Math.max(0, race.goal - resting) /
		Math.max(
			0.1,
			legs.reduce((sum, leg) => sum + effort(leg), 0),
		);
	const track = [{ ...course[0], at }];
	for (const leg of legs) {
		const end = { km: leg.point.km, height: between(course, "km", leg.point.km, "height") };
		const steps = [...course.filter(({ km }) => km > leg.from && km < end.km), end];
		const costs = steps.map((step, index) => {
			const before = steps[index - 1] ?? track.at(-1);
			return step.km - before.km + Math.max(0, step.height - before.height) / 100;
		});
		const all = costs.reduce((sum, cost) => sum + cost, 0) || 1;
		leg.minutes = effort(leg) * pace;
		for (const [index, step] of steps.entries()) {
			at += (costs[index] / all) * leg.minutes;
			track.push({ ...step, at });
		}
		leg.at = at;
		at += leg.point.stop;
		if (leg.point.stop) track.push({ ...end, at });
	}
	return { legs, track, pace };
}

function draw(docs) {
	if (!docs.race) return;
	const { race, needs } = docs;
	const ready = race.course.length > 0;
	byId("hint").hidden = ready;
	byId("plan").hidden = !ready;
	if (!ready) return;
	const plan = run(docs);
	const fuel = Object.entries(docs.fuel).sort(([, a], [, b]) => a.at - b.at);
	const day = new Date(`${race.date}T00:00`).toLocaleDateString("en", {
		weekday: "short",
		day: "numeric",
		month: "short",
	});
	byId("title").textContent = race.title;
	byId("when").textContent =
		`${day}, ${race.start} to ${clockOf(minutesOf(race.start) + race.goal)} · like ${paceOf(plan.pace)} /km on the flat`;
	byId("time").textContent = long(race.goal);
	byId("faster").onclick = () => act("setGoal", { goal: race.goal - 5 });
	byId("slower").onclick = () => act("setGoal", { goal: race.goal + 5 });
	drawHill(race, plan, fuel);
	byId("legs").replaceChildren(...plan.legs.map((leg) => drawLeg(race, needs, leg)));
	drawFood(race, needs, plan, fuel);
	drawTasks(Object.entries(docs.tasks));
}

/** The course from the side, with the points and what you eat where. */
function drawHill({ course }, { legs, track }, fuel) {
	const hill = byId("hill");
	const [width, height] = [hill.clientWidth, hill.clientHeight];
	const heights = course.map((point) => point[1]);
	const [low, high] = [Math.min(...heights), Math.max(...heights)];
	const end = course.at(-1)[0];
	const x = (km) => 14 + (km / end) * (width - 36);
	const y = (at) => height - 46 - ((at - low) / Math.max(50, high - low)) * (height - 112);
	const line = course.map(([km, at]) => `${x(km)} ${y(at)}`).join("L");
	const on = (km) => [x(km), y(between(track, "km", km, "height"))];
	const trees = Array.from({ length: Math.floor(width / 26) }, (_, index) => {
		const km = ((index + 0.3 + ((index * 7) % 5) / 9) * 26 * end) / width;
		const [left, top] = on(Math.min(km, end));
		return svg("path", {
			class: "tree",
			d: "M0-13 7 2H-7zM-1.2 2h2.4v5h-2.4z",
			transform: `translate(${left} ${Math.min(height - 30, top + 26 + ((index * 5) % 4) * 7)})`,
		});
	});
	hill.setAttribute("viewBox", `0 0 ${width} ${height}`);
	hill.replaceChildren(
		svg("circle", { class: "sun", cx: width - 46, cy: 34, r: 17 }),
		svg("path", {
			class: "ground",
			d: `M0 ${height}V${y(heights[0])}L${line}L${width} ${y(heights.at(-1))}V${height}Z`,
		}),
		...trees,
		svg("path", { class: "way", d: `M${line}` }),
		...[0, 1, 2, 3, 4].map((part) => {
			const km = Math.round((end * part) / 4);
			const anchor = part === 0 ? "start" : part === 4 ? "end" : "middle";
			return svg("text", { x: x(Math.min(km, end)), y: height - 8, "text-anchor": anchor }, `${km} km`);
		}),
		...fuel.map(([, item]) => {
			const [left, top] = on(between(track, "at", item.at, "km"));
			return svg("text", { class: "bite", x: left, y: top + 7, "text-anchor": "middle" }, item.icon);
		}),
		...legs.flatMap(({ point, at }) => {
			const [left, top] = on(point.km);
			const text = { x: Math.min(left, width - 20), "text-anchor": "middle" };
			return [
				svg("path", { class: "pole", d: `M${left} ${top}V${top - 24}` }),
				svg("text", { ...text, class: "sign", y: top - 26 }, ICONS[point.kind]),
				svg("text", { ...text, class: "clock", y: top - 48 }, long(at)),
			];
		}),
	);
}

/** One leg: when you arrive, how fast that is, and what to have in your bottles when you leave for it. */
function drawLeg(race, needs, { point, km, minutes, at }) {
	const arrive = minutesOf(race.start) + at;
	const spare = point.cutoff ? minutesOf(point.cutoff) - (arrive % 1440) : undefined;
	return el(
		"article",
		{ className: "leg" },
		el("i", { textContent: ICONS[point.kind] }),
		el(
			"div",
			{},
			el("h2", { textContent: point.name }),
			el("p", {
				textContent: `km ${point.km} · ${km.toFixed(1)} km, ↑${point.up} ↓${point.down} m · ${paceOf(minutes / Math.max(0.1, km))} /km${needs.water ? ` · drink ${((needs.water * minutes) / 60000).toFixed(1)} L` : ""}`,
			}),
			...(point.note ? [el("p", { className: "note", textContent: point.note })] : []),
		),
		el(
			"div",
			{ className: "arrive" },
			el("strong", { textContent: clockOf(arrive) }),
			...(point.stop ? [el("span", { textContent: `stop ${point.stop} min` })] : []),
			...(spare === undefined
				? []
				: [
						el("span", {
							className: spare < 30 ? "late" : "safe",
							textContent: spare < 0 ? `past the cut-off ${point.cutoff}` : `cut-off ${point.cutoff}`,
						}),
					]),
		),
	);
}

function drawFood(race, needs, { track }, fuel) {
	const sum = (of, items) => items.reduce((total, [, item]) => total + item[of], 0);
	const hours = race.goal / 60;
	byId("food").hidden = fuel.length === 0;
	byId("hours").replaceChildren(
		...Array.from({ length: Math.ceil(hours) }, (_, hour) => {
			const part = Math.min(1, hours - hour);
			const carbs = sum(
				"carbs",
				fuel.filter(([, { at }]) => at >= hour * 60 && at < (hour + 1) * 60),
			);
			const need = Math.round(needs.carbs * part);
			const bar = el("b", {});
			bar.style.width = `${Math.min(100, (carbs / Math.max(1, needs.carbs * 1.3)) * 100)}%`;
			const mark = el("u", {});
			mark.style.left = `${Math.min(100, (need / Math.max(1, needs.carbs * 1.3)) * 100)}%`;
			return el(
				"div",
				{ className: "hour" },
				el("span", { textContent: part < 1 ? `Last ${Math.round(part * 60)} min` : `Hour ${hour + 1}` }),
				el("div", {}, bar, mark),
				el("span", { textContent: `${carbs} of ${need} g` }),
			);
		}),
	);
	const each = (of, unit) => `${Math.round(sum(of, fuel) / hours)} of ${needs[of]} ${unit}`;
	byId("total").textContent =
		`Per hour: ${each("carbs", "g carbs")} · ${each("water", "ml water")} · ${each("sodium", "mg sodium")}`;
	byId("fuel").replaceChildren(
		...fuel.map(([id, item]) => {
			const button = (text, label, name, args) =>
				el("button", { type: "button", textContent: text, ariaLabel: label, onclick: () => act(name, args) });
			const late = item.at > race.goal;
			return el(
				"article",
				{ className: late ? "item late" : "item" },
				el("time", {
					textContent: late
						? `${long(item.at)}, after the finish`
						: `${long(item.at)} · km ${between(track, "at", item.at, "km").toFixed(1)}`,
				}),
				el("h2", { textContent: `${item.icon} ${item.name}` }),
				el("p", {
					textContent: [
						item.carbs && `${item.carbs} g`,
						item.water && `${item.water} ml`,
						item.sodium && `${item.sodium} mg Na`,
					]
						.filter(Boolean)
						.join(" · "),
				}),
				el(
					"div",
					{},
					button("‹", `${item.name} 5 minutes earlier`, "moveFuel", { id, at: Math.max(0, item.at - 5) }),
					button("›", `${item.name} 5 minutes later`, "moveFuel", { id, at: item.at + 5 }),
					button("×", `Remove ${item.name}`, "removeFuel", { id }),
				),
			);
		}),
	);
}

function drawTasks(tasks) {
	const groups = [...new Set(tasks.map(([, { group }]) => group))];
	byId("tasks").replaceChildren(
		...groups.map((group) =>
			el(
				"div",
				{},
				el("h2", { textContent: group }),
				...tasks
					.filter(([, task]) => task.group === group)
					.map(([id, { text, done }]) => {
						const box = el("input", { type: "checkbox", checked: done });
						box.onchange = () => act("tick", { id, done: box.checked });
						return el("label", {}, box, el("span", { textContent: text }));
					}),
			),
		),
	);
}

async function act(name, args) {
	try {
		await ui.act(name, args);
		byId("error").hidden = true;
	} catch (error) {
		showError(error.message);
	}
}

function showError(message) {
	byId("error").textContent = message;
	byId("error").hidden = false;
}

ui?.watch(draw);
addEventListener("resize", () => ui && draw(ui.docs()));
