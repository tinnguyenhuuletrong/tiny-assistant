import type { ToolSummary } from "@tiny/core";
import { ChevronRight, Search } from "lucide";
import { fill, h, icon } from "../../lib/dom.ts";

/** Above this many tools the list gets a search field. */
const SEARCH_FROM = 8;

/**
 * Tools to check: each name opens to what the tool says it does. With many, a field filters them by name or
 * description.
 */
export function toolList(tools: readonly ToolSummary[], options: ToolListOptions = {}): HTMLElement {
	const shownName = (name: string) =>
		options.prefix && name.startsWith(options.prefix) ? name.slice(options.prefix.length) : name;
	const list = h("ul", { class: "tool-list" });
	const draw = (query: string) => {
		const words = query.trim().toLowerCase();
		const shown = words
			? tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(words))
			: tools;
		fill(
			list,
			shown.length === 0
				? h("li", { class: "faint small" }, "No tool matches.")
				: shown.map((tool) =>
						h(
							"li",
							null,
							h(
								"details",
								{ class: "tool-item" },
								h(
									"summary",
									{ title: tool.name },
									icon(ChevronRight, { size: 3.5, class: "tool-item-chevron" }),
									h("span", { class: "mono truncate" }, shownName(tool.name)),
								),
								h("p", { class: "muted small break" }, tool.description || "No description."),
							),
						),
					),
		);
	};
	draw("");
	if (tools.length <= SEARCH_FROM) return h("div", { class: "tool-list-box" }, list);
	const search = h("input", {
		type: "search",
		class: "tool-search",
		placeholder: `Search ${tools.length} tools`,
		"aria-label": "Search tools",
		oninput: () => draw(search.value),
	});
	if (options.focus) queueMicrotask(() => search.focus());
	return h(
		"div",
		{ class: "tool-list-box" },
		h("label", { class: "tool-search-box" }, icon(Search, { size: 3.5 }), search),
		list,
	);
}

/** `prefix`: left out of the names shown (`mcp__<server>__` in a server's own list); `focus`: on the search field. */
export type ToolListOptions = { prefix?: string; focus?: boolean };

/** "N tools" that opens and closes the list below it; `open` keeps the choice across redraws. */
export function toolsToggle(
	tools: readonly ToolSummary[],
	open: { value: boolean },
	options: Pick<ToolListOptions, "prefix"> = {},
): HTMLElement {
	const slot = h("div");
	const button = h("button", { type: "button", class: "tools-toggle small" });
	const draw = () => {
		button.setAttribute("aria-expanded", String(open.value));
		fill(
			button,
			icon(ChevronRight, { size: 3.5, class: open.value ? "tool-item-chevron open" : "tool-item-chevron" }),
			`${tools.length} ${tools.length === 1 ? "tool" : "tools"}`,
		);
		fill(slot, open.value && toolList(tools, { ...options, focus: opening }));
		opening = false;
	};
	let opening = false;
	button.onclick = () => {
		open.value = !open.value;
		opening = open.value;
		draw();
	};
	draw();
	return h("div", { class: "tools-toggle-box" }, button, slot);
}
