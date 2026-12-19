import type { ContextReport, ContextSwitch } from "@tiny/core";
import { client } from "../../lib/client.ts";
import { fill, h } from "../../lib/dom.ts";
import { formatTokens } from "../../lib/format.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { spinner } from "../ui/Spinner.ts";
import { toolsToggle } from "../ui/ToolList.ts";

const SOURCES: Record<ContextReport["source"], string> = {
	estimate: "Counted by tiny from the next request, about four characters a token.",
	engine: "As the engine reported it after its last turn.",
	none: "The engine has not reported its context yet: it does after a turn.",
};

/**
 * What the chat's model sees, one row per block with its size, and what the chat can switch: its MCP servers and its
 * project's instructions file. A switch applies from the next turn. Loaded again when a turn ends.
 */
export function openContextDialog(sessionId: number): DialogHandle {
	let report: ContextReport | null = null;
	// Which rows' tool lists are open, by label: kept when the report loads again.
	const opened = new Map<string, { value: boolean }>();
	let closed = false;
	const box = h("div", { class: "context" });
	const busy = () => client.state?.sessions.find((session) => session.id === sessionId)?.busy ?? false;
	let wasBusy = busy();

	const load = () =>
		void attempt(async () => {
			const next = await client.context(sessionId);
			if (closed) return;
			report = next;
			draw();
		});

	const flip = async (item: ContextSwitch) => {
		await attempt(() =>
			client.updateSession(
				sessionId,
				item.kind === "mcp" ? { connectors: { [item.name]: !item.on } } : { projectFiles: !item.on },
			),
		);
		load();
	};

	const bar = (fraction: number, kind: "total" | "row") =>
		h("div", { class: ["context-bar", kind] }, h("div", { style: { width: `${Math.min(100, fraction * 100)}%` } }));

	const draw = () => {
		if (!report) return fill(box, h("div", { class: "dialog-loading" }, spinner()));
		const current = report;
		const scale = Math.max(current.window ?? 0, current.total, 1);
		fill(
			box,
			h(
				"div",
				null,
				h(
					"div",
					{ class: "context-head" },
					h(
						"span",
						{ class: "context-total" },
						`${formatTokens(current.total)} tokens`,
						current.window && h("span", { class: "muted" }, ` of ${formatTokens(current.window)}`),
					),
					current.window &&
						h("span", { class: "muted small" }, `${Math.round((current.total / current.window) * 100)}%`),
				),
				bar(current.total / scale, "total"),
				h("p", { class: "faint small context-source" }, SOURCES[current.source]),
			),
			current.rows.length > 0 &&
				h(
					"ul",
					{ class: "context-rows" },
					current.rows.map((row) =>
						h(
							"li",
							null,
							h(
								"div",
								{ class: "context-head" },
								h("span", { class: "truncate" }, row.label),
								h("span", { class: "muted small tabular" }, formatTokens(row.tokens)),
							),
							bar(Math.max(row.tokens / Math.max(current.total, 1), 0.005), "row"),
							row.detail && h("p", { class: "faint small" }, row.detail),
							row.tools &&
								row.tools.length > 0 &&
								toolsToggle(
									row.tools,
									opened.get(row.label) ?? opened.set(row.label, { value: false }).get(row.label)!,
								),
						),
					),
				),
			current.switches.length > 0 &&
				h(
					"div",
					null,
					h("h3", { class: "context-section" }, "In this chat"),
					h(
						"ul",
						{ class: "context-switches" },
						current.switches.map((item) =>
							h(
								"li",
								null,
								h(
									"label",
									{ class: "context-switch" },
									h("input", { type: "checkbox", checked: item.on, onchange: () => void flip(item) }),
									h(
										"span",
										{ class: ["grow truncate", !item.on && "muted"] },
										item.kind === "mcp" ? `MCP: ${item.name}` : `Project files: ${item.name}`,
									),
									item.tokens !== undefined &&
										h("span", { class: "faint small tabular" }, `~${formatTokens(item.tokens)}`),
								),
							),
						),
					),
					h("p", { class: "faint small" }, "A change applies from the next turn."),
				),
		);
	};

	// Again when a turn ends: the context changed.
	const unwatch = watchClient(() => {
		const now = busy();
		if (wasBusy && !now) load();
		wasBusy = now;
	});

	const dialog = openDialog({
		title: "Context",
		body: box,
		onClose: () => {
			closed = true;
			unwatch();
		},
	});
	draw();
	load();
	return dialog;
}
