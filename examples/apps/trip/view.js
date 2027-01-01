// The trip's view: draws the documents (state.ts) and calls actions. Only the day you look at is its own.
import { connect } from "/tiny.js";

const byId = (id) => document.getElementById(id);
const pins = byId("pins");
const ui = await connect().catch((error) => showError(error.message));

/** The day you look at; 0 is all of them. */
let shown = 0;

const el = (tag, props, ...children) => {
	const element = Object.assign(document.createElement(tag), props);
	element.append(...children);
	return element;
};

function draw({ trip, places, map }) {
	if (!trip) return;
	shown = Math.min(shown, trip.days.length);
	const all = Object.entries(places).sort(([, a], [, b]) => a.day - b.day || a.time.localeCompare(b.time));
	byId("hint").hidden = all.length > 0 || trip.title !== "";
	byId("title").textContent = trip.title;
	byId("days").replaceChildren(
		...(trip.days.length > 0 ? ["All", ...trip.days] : []).map((name, day) =>
			el("button", {
				type: "button",
				textContent: name,
				className: `day-${day}`,
				ariaPressed: String(day === shown),
				onclick: () => {
					shown = day;
					draw(ui.docs());
				},
			}),
		),
	);
	const at = projection(Object.values(places).map(({ lat, lon }) => [lat, lon]));
	drawMap(trip, all, Object.values(map), at);
	drawPins(trip, all, at);
	byId("cards").replaceChildren(
		...all.filter(([, place]) => !shown || place.day === shown).map(([id, place]) => card(trip, id, place)),
	);
}

/** From [lat, lon] to a point of the view that fits all places between the header and the cards. */
function projection(points) {
	if (points.length === 0) return () => [0, 0];
	const lats = points.map(([lat]) => lat);
	const lons = points.map(([, lon]) => lon);
	const [south, north, west, east] = [Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons)];
	const narrow = Math.cos((((south + north) / 2) * Math.PI) / 180);
	const box = { left: 50, top: 130, width: innerWidth - 110, height: Math.max(80, innerHeight - 330) };
	const wide = Math.max((east - west) * narrow, 0.002);
	const tall = Math.max(north - south, 0.002);
	const scale = Math.min(box.width / wide, box.height / tall);
	const left = box.left + (box.width - wide * scale) / 2;
	const top = box.top + (box.height - tall * scale) / 2;
	return ([lat, lon]) => [left + (lon - west) * narrow * scale, top + (north - lat) * scale];
}

const svg = (tag, attributes) => {
	const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	return element;
};

/** A soft line through the points. */
function curve(points, closed) {
	const count = points.length;
	if (count < 2) return "";
	const point = (index) => points[closed ? (index + count) % count : Math.max(0, Math.min(count - 1, index))];
	let path = `M${point(0)}`;
	for (let i = 0; i < (closed ? count : count - 1); i++) {
		const [before, from, to, after] = [point(i - 1), point(i), point(i + 1), point(i + 2)];
		const out = [from[0] + (to[0] - before[0]) / 6, from[1] + (to[1] - before[1]) / 6];
		const into = [to[0] - (after[0] - from[0]) / 6, to[1] - (after[1] - from[1]) / 6];
		path += `C${out} ${into} ${to}`;
	}
	return closed ? `${path}Z` : path;
}

const LAYERS = ["town", "forest", "lake"];

function drawMap(trip, all, areas, at) {
	const shapes = [];
	if (all.length > 0) {
		for (const area of areas.toSorted((a, b) => LAYERS.indexOf(a.kind) - LAYERS.indexOf(b.kind))) {
			const points = area.points.map(at);
			shapes.push(svg("path", { class: area.kind, d: curve(points, true) }));
			if (area.kind === "forest") shapes.push(...trees(points));
		}
	}
	trip.days.forEach((_, index) => {
		const day = index + 1;
		const points = all.filter(([, place]) => place.day === day).map(([, place]) => at([place.lat, place.lon]));
		const quiet = shown && shown !== day ? " quiet" : "";
		shapes.push(svg("path", { class: `route day-${day}${quiet}`, d: curve(points, false) }));
	});
	byId("map").replaceChildren(...shapes);
}

/** Trees spread evenly over a forest, the same ones each time. */
function trees(points) {
	const [x, y] = [0, 1].map((axis) => points.reduce((sum, point) => sum + point[axis], 0) / points.length);
	const reach = Math.min(...points.map((point) => Math.hypot(point[0] - x, point[1] - y))) * 0.9;
	const count = Math.max(1, Math.min(40, Math.round((reach / 14) ** 2)));
	return Array.from({ length: count }, (_, index) => {
		const [turn, far] = [index * 2.4, reach * Math.sqrt((index + 0.5) / count)];
		const at = `translate(${x + Math.cos(turn) * far} ${y + Math.sin(turn) * far})`;
		return svg("path", { class: "tree", d: "M0-11 7 2H-7zM-1.2 2h2.4v4h-2.4z", transform: at });
	});
}

/** Pins stay the same elements, so one that moves to another day changes color in place. */
function drawPins(trip, all, at) {
	const gone = new Set(pins.children);
	trip.days.forEach((_, index) => {
		const day = index + 1;
		all
			.filter(([, place]) => place.day === day)
			.forEach(([id, place], order) => {
				let pin = pins.querySelector(`[data-id="${CSS.escape(id)}"]`);
				if (!pin) {
					pin = el("div", {}, el("i", {}), el("u", {}), el("b", {}));
					pin.dataset.id = id;
					pins.append(pin);
				}
				gone.delete(pin);
				pin.className = `pin day-${day}${shown && shown !== day ? " quiet" : ""}${shown ? " named" : ""}`;
				const [x, y] = at([place.lat, place.lon]);
				pin.style.translate = `${x}px ${y}px`;
				pin.children[0].textContent = place.icon;
				pin.children[1].textContent = String(order + 1);
				pin.children[2].textContent = place.name;
			});
	});
	for (const pin of gone) pin.remove();
}

function card(trip, id, place) {
	const moves = trip.days.map((name, index) =>
		el("button", {
			type: "button",
			className: `move day-${index + 1}`,
			ariaPressed: String(place.day === index + 1),
			ariaLabel: `Move ${place.name} to ${name}`,
			title: name,
			onclick: () => act("movePlace", { id, day: index + 1 }),
		}),
	);
	const remove = el("button", {
		type: "button",
		className: "remove",
		textContent: "×",
		ariaLabel: `Remove ${place.name}`,
		onclick: () => act("removePlace", { id }),
	});
	return el(
		"article",
		{ className: `card day-${place.day}` },
		el("time", { textContent: place.time }),
		el("h2", { textContent: `${place.icon} ${place.name}` }),
		el("p", { textContent: place.note }),
		el("div", { className: "moves" }, ...moves, remove),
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
