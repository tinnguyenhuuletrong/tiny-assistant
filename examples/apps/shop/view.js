// The shop board's view. The documents (state.ts) have what was sold and which tiles to show; every total and chart is
// worked out here, each time something changes.
import { connect } from "/tiny.js";

const byId = (id) => document.getElementById(id);
const board = byId("board");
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
const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);
const write = (of, value) =>
	value.toLocaleString("en", of === "money" ? { style: "currency", currency: "USD", maximumFractionDigits: 0 } : {});

function draw(docs) {
	if (!docs.board) return;
	byId("title").textContent = docs.board.title;
	byId("hint").hidden = docs.board.order.length > 0;
	const focused = document.activeElement?.id;
	board.replaceChildren(
		...docs.board.order.map((id) => {
			const tile = docs.board.tiles[id];
			return el(
				"section",
				{ className: `tile ${tile.show}` },
				el("h2", { textContent: tile.title }),
				...TILES[tile.show](docs, tile),
			);
		}),
	);
	// A redraw while you type: stay in the same field.
	if (focused) byId(focused)?.focus();
}

/** What the products brought in on each day, or in the period before. */
function byDay({ sales }, of, period) {
	const products = Object.values(sales.products);
	return sales.days.map((_, day) => sum(products.map((each) => each[period][day] * (of === "money" ? each.price : 1))));
}

const TILES = {
	number(docs, { of }) {
		const [now, before] = [sum(byDay(docs, of, "sold")), sum(byDay(docs, of, "before"))];
		const change = before ? Math.round((now / before - 1) * 100) : 0;
		return [
			el("strong", { textContent: write(of, now) }),
			el("span", {
				className: change < 0 ? "change down" : "change",
				textContent: `${change < 0 ? "↓" : "↑"} ${Math.abs(change)}% on the week before`,
			}),
		];
	},

	line(docs, { of }) {
		const { days } = docs.sales;
		const [now, before] = [byDay(docs, of, "sold"), byDay(docs, of, "before")];
		const [width, height, right] = [Math.min(innerWidth, 900) - 64, 130, 44];
		const top = Math.max(1, ...now, ...before);
		const x = (day) => 12 + (day * (width - right - 12)) / Math.max(1, days.length - 1);
		const y = (value) => height - (value / top) * (height - 12);
		const path = (values) => `M${values.map((value, day) => `${x(day)} ${y(value)}`).join("L")}`;
		const last = days.length - 1;
		const chart = svg("svg", { viewBox: `0 0 ${width} ${height + 20}`, role: "img", "aria-label": "Day by day" });
		chart.append(
			svg("path", { class: "base", d: `M12 ${height}H${width - right}` }),
			svg("path", { class: "before", d: path(before) }),
			svg("path", { class: "now", d: path(now) }),
			svg("circle", { class: "end", cx: x(last), cy: y(now[last] ?? 0), r: 5 }),
			svg("text", { x: x(last) + 9, y: y(now[last] ?? 0) + 4 }, write(of, now[last] ?? 0)),
			...days.map((day, index) => svg("text", { x: x(index), y: height + 16, "text-anchor": "middle" }, day)),
			...days.map((day, index) => {
				const spot = svg("rect", { class: "spot", x: x(index) - 16, y: 0, width: 32, height });
				spot.append(svg("title", {}, `${day}: ${write(of, now[index])}, the week before ${write(of, before[index])}`));
				return spot;
			}),
		);
		const key = el(
			"p",
			{ className: "key" },
			el("i", { className: "now" }),
			"this week",
			el("i", {}),
			"the week before",
		);
		return [key, chart];
	},

	bars({ sales }, { of }) {
		const totals = Object.values(sales.products)
			.map(({ name, price, sold }) => ({ name, total: sum(sold) * (of === "money" ? price : 1) }))
			.sort((a, b) => b.total - a.total);
		return totals.map(({ name, total }) => {
			const bar = el("i", {});
			bar.style.width = `${(total / Math.max(1, totals[0].total)) * 100}%`;
			return el(
				"div",
				{ className: "row" },
				el("span", { textContent: name }),
				el("div", {}, bar),
				el("b", { textContent: write(of, total) }),
			);
		});
	},

	table({ sales }) {
		const head = el("tr", {}, el("th", {}), ...sales.days.map((day) => el("th", { textContent: day })));
		const rows = Object.entries(sales.products).map(([id, { name, sold }]) =>
			el(
				"tr",
				{},
				el("th", { textContent: name }),
				...sold.map((count, day) => {
					const field = el("input", { id: `sold-${id}-${day}`, inputMode: "numeric", value: String(count) });
					field.ariaLabel = `${name}, ${sales.days[day]}`;
					field.onchange = () => act("setSold", { id, day, count: Number(field.value) });
					return el("td", {}, field);
				}),
			),
		);
		return [el("div", { className: "scroll" }, el("table", {}, head, ...rows))];
	},

	tasks({ tasks }) {
		return Object.entries(tasks).map(([id, { text, done }]) => {
			const box = el("input", { id: `task-${id}`, type: "checkbox", checked: done });
			box.onchange = () => act("tick", { id, done: box.checked });
			return el("label", {}, box, el("span", { textContent: text }));
		});
	},
};

async function act(name, args) {
	try {
		await ui.act(name, args);
		byId("error").hidden = true;
	} catch (error) {
		showError(error.message);
		// What you typed was not stored: show what is.
		draw(ui.docs());
	}
}

function showError(message) {
	byId("error").textContent = message;
	byId("error").hidden = false;
}

ui?.watch(draw);
addEventListener("resize", () => ui && draw(ui.docs()));
