import type { AssistantPart, DisplayItem, ModelInfo, WorkflowEvent } from "@tiny/core";
import {
	Check,
	ChevronRight,
	CircleAlert,
	CircleCheck,
	CircleX,
	type IconNode,
	Info,
	Layers,
	Play,
	RotateCcw,
	TriangleAlert,
} from "lucide";
import { client } from "../../lib/client.ts";
import { type Child, cn, fill, h, icon, syncList, type View } from "../../lib/dom.ts";
import { modelName, usageText } from "../../lib/format.ts";
import { copyButton } from "../ui/CopyButton.ts";
import { typingDots } from "../ui/Spinner.ts";
import { sentAttachments } from "./Attachments.ts";
import { markdown } from "./Markdown.ts";
import { thinking } from "./Thinking.ts";
import { type AppSource, toolCard } from "./ToolCard.ts";
import { workflowRunCard } from "./WorkflowRunCard.ts";

export type ItemProps = {
	item: DisplayItem;
	models: readonly ModelInfo[] | undefined;
	/** The last assistant message keeps its action row visible. */
	isLast: boolean;
	/** Last assistant message of a turn: the one that gets the action row. */
	endOfTurn: boolean;
	/** The turn has ended and its steps are folded away. */
	folded?: boolean;
	/** On the message with the turn's first step: the line that folds them. */
	steps?: Steps | undefined;
};

export type Steps = { count: number; open: boolean; toggle: () => void };

export type ItemContext = { sessionId: number; appFor: AppSource };

/** One item of the chat. Keep it per item and update it: it draws again only what changed, and keeps what the user opened. */
export type ChatItemView = View & { update(props: ItemProps): void };

type Content = { el: HTMLElement; update(props: ItemProps): void; dispose(): void };

/** A part that is drawn again from scratch whenever `signature` changes; its own state lives in the closure. */
function simple(signature: (props: ItemProps) => string, draw: (props: ItemProps, el: HTMLElement) => void): Content {
	const el = h("div");
	let drawn: string | undefined;
	return {
		el,
		update(props) {
			const next = signature(props);
			if (next === drawn) return;
			drawn = next;
			draw(props, el);
		},
		dispose() {},
	};
}

// ---- user ----

function userMessage(): Content {
	let expanded = false;
	let last: Extract<DisplayItem, { type: "user" }> | undefined;
	const content = simple(
		({ item }) => {
			const user = item as Extract<DisplayItem, { type: "user" }>;
			return JSON.stringify([user.key, user.text, user.images.length, user.attachments.length, user.apps.length]);
		},
		({ item }, el) => {
			last = item as Extract<DisplayItem, { type: "user" }>;
			draw(el);
		},
	);
	function draw(el: HTMLElement) {
		const item = last;
		if (!item) return;
		const long = item.text.length > 1200 || item.text.split("\n").length > 16;
		el.className = "msg-user";
		fill(
			el,
			sentAttachments(item.attachments),
			item.images.length > 0 &&
				h(
					"div",
					{ class: "msg-user-images" },
					item.images.map((image) =>
						h("img", { src: `data:${image.mimeType};base64,${image.data}`, alt: "", class: "msg-user-image" }),
					),
				),
			item.text &&
				h(
					"div",
					{ class: "msg-user-bubble" },
					h("div", { class: cn("msg-user-text", long && !expanded && "clamped") }, item.text),
					long &&
						h(
							"button",
							{
								type: "button",
								class: "msg-user-more",
								onclick: () => {
									expanded = !expanded;
									draw(el);
								},
							},
							expanded ? "Show less" : "Show more",
						),
				),
			item.apps.length > 0 &&
				h(
					"details",
					{ class: "msg-user-apps" },
					h("summary", null, `With what ${item.apps.map(({ server }) => server).join(", ")} shows`),
					h("pre", { class: "scroll-thin" }, item.apps.map(({ text }) => text).join("\n\n")),
				),
			h(
				"div",
				{ class: "msg-actions" },
				copyButton(() => item.text),
			),
		);
	}
	return content;
}

// ---- assistant ----

function partsText(parts: readonly AssistantPart[]): string {
	return parts
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n\n");
}

type Part = { part: AssistantPart | { type: "steps"; steps: Steps }; index: number; streaming: boolean; last: boolean };
type PartView = { el: HTMLElement; update(part: Part): void; dispose(): void };

const partKey = ({ part, index }: Part) => (part.type === "tool" ? part.tool.callId : `${part.type}${index}`);

function partView(part: Part, context: ItemContext): PartView {
	if (part.part.type === "tool") {
		const card = toolCard(context.appFor);
		return {
			el: card.el,
			// Always: the card also follows the server's state (apps, sign-ins), and draws only what changed.
			update: ({ part }) => part.type === "tool" && card.update(part.tool),
			dispose: () => card.dispose(),
		};
	}
	if (part.part.type === "thinking") {
		const view = thinking();
		return {
			el: view.el,
			update({ part, streaming, last }) {
				if (part.type === "thinking")
					view.update({ text: part.text, redacted: part.redacted, active: streaming && last });
			},
			dispose() {},
		};
	}
	if (part.part.type === "steps") {
		const button = h("button", { type: "button", class: "steps-toggle" });
		return {
			el: h("div", null, button),
			update({ part }) {
				if (part.type !== "steps") return;
				const { count, open, toggle } = part.steps;
				button.onclick = toggle;
				button.setAttribute("aria-expanded", String(open));
				fill(
					button,
					icon(Check, { size: 4 }),
					`Did ${count} things`,
					icon(ChevronRight, { size: 4, class: cn("msg-chevron", open && "open") }),
				);
			},
			dispose() {},
		};
	}
	const el = h("div", { class: "msg-text" });
	let drawn = "";
	return {
		el,
		update({ part, streaming, last }) {
			if (part.type !== "text") return;
			const live = streaming && last;
			const signature = `${live ? 1 : 0}${part.text}`;
			if (signature === drawn) return;
			drawn = signature;
			fill(el, markdown(part.text, { streaming: live }));
		},
		dispose() {},
	};
}

function assistantMessage(context: ItemContext): Content {
	let showMeta = false;
	let current: ItemProps | undefined;
	const parts = new Map<string, PartView>();
	const partsBox = h("div");
	const dots = h("div", { hidden: true }, typingDots());
	const error = h("div", { hidden: true });
	const meta = h("div", { class: "msg-meta-wrap", hidden: true });
	let metaDrawn = "";
	let errorDrawn: string | null = null;
	const el = h(
		"div",
		{
			class: "msg-assistant",
			onclick: (event: MouseEvent) => {
				const target = event.target as HTMLElement;
				if (target.closest("a,button,pre,input,summary") || !window.getSelection()?.isCollapsed) return;
				// Tap to see the details on touch devices; hover and focus show them elsewhere.
				showMeta = !showMeta;
				if (current) drawMeta(current);
			},
		},
		partsBox,
		dots,
		error,
		meta,
	);

	function drawMeta({ item, models, isLast, endOfTurn }: ItemProps) {
		if (item.type !== "assistant") return;
		const show = !item.streaming && endOfTurn;
		meta.hidden = !show;
		meta.classList.toggle("shown", isLast || showMeta);
		if (!show) return;
		const text = partsText(item.parts);
		const model = item.model ? modelName(models, item.model) : "";
		const usage = item.usage ? usageText(item.usage) : "";
		const signature = JSON.stringify([text, model, usage]);
		if (signature === metaDrawn) return;
		metaDrawn = signature;
		fill(
			meta,
			h(
				"div",
				{ class: "msg-meta" },
				text && copyButton(() => text),
				model && h("span", null, model),
				usage && h("span", { title: "Tokens for this message" }, usage),
			),
		);
	}

	return {
		el,
		update(props) {
			current = props;
			const item = props.item;
			if (item.type !== "assistant") return;
			const last = item.parts.length - 1;
			const list: Part[] = item.parts.map((part, index) => ({
				part,
				index,
				streaming: item.streaming,
				last: index === last,
			}));
			if (props.steps) {
				const first = list.findIndex(({ part }) => part.type === "tool");
				list.splice(Math.max(first, 0), 0, {
					part: { type: "steps", steps: props.steps },
					index: -1,
					streaming: false,
					last: false,
				});
			}
			el.classList.toggle("folded", Boolean(props.folded));
			const seen = new Set<string>();
			syncList(
				partsBox,
				list,
				partKey,
				({ part }) => part.type,
				(part) => {
					const key = partKey(part);
					parts.get(key)?.dispose();
					const view = partView(part, context);
					parts.set(key, view);
					return view.el;
				},
			);
			for (const part of list) {
				const key = partKey(part);
				seen.add(key);
				parts.get(key)?.update(part);
			}
			for (const [key, view] of parts)
				if (!seen.has(key)) {
					view.dispose();
					parts.delete(key);
				}

			dots.hidden = !(item.streaming && item.parts[last]?.type !== "text");
			if (item.error !== errorDrawn) {
				errorDrawn = item.error;
				error.hidden = !item.error;
				fill(
					error,
					item.error && h("div", { class: "msg-error" }, icon(CircleAlert), h("span", { class: "grow" }, item.error)),
				);
			}
			drawMeta(props);
		},
		dispose() {
			for (const view of parts.values()) view.dispose();
			parts.clear();
		},
	};
}

// ---- dividers ----

function divider(node: IconNode, label: string, detail: string | null, el: HTMLElement) {
	let open = false;
	const draw = () =>
		fill(
			el,
			h(
				"div",
				{ class: "msg-divider" },
				h("div", { class: "msg-divider-line" }),
				h(
					"button",
					{
						type: "button",
						class: "msg-divider-label",
						disabled: !detail,
						onclick: () => {
							open = !open;
							draw();
						},
					},
					icon(node, { size: 3 }),
					label,
					detail && icon(ChevronRight, { size: 3, class: cn("msg-chevron", open && "open") }),
				),
				h("div", { class: "msg-divider-line" }),
			),
			open && detail && h("div", { class: "msg-divider-detail" }, markdown(detail)),
		);
	draw();
}

// ---- workflow timeline ----

function workflowRow(event: WorkflowEvent, el: HTMLElement) {
	let open = false;
	let mark: SVGElement;
	let body: Child;
	let detail: string | null = null;
	switch (event.kind) {
		case "started":
			mark = icon(Play, { size: 3, class: "msg-accent" });
			body = h("span", null, "Started workflow ", h("span", { class: "msg-strong" }, event.name));
			if (event.input !== undefined && event.input !== null) detail = JSON.stringify(event.input, null, 2);
			break;
		case "step":
			mark =
				event.status === "done"
					? icon(CircleCheck, { size: 3, class: "msg-success" })
					: icon(CircleX, { size: 3, class: "msg-danger" });
			body = h(
				"span",
				null,
				h("span", { class: "msg-strong" }, event.step),
				event.summary && h("span", { class: "muted" }, ` — ${event.summary}`),
			);
			break;
		case "log":
			mark =
				event.level === "error"
					? icon(CircleAlert, { size: 3, class: "msg-danger" })
					: event.level === "warn"
						? icon(TriangleAlert, { size: 3, class: "msg-warn" })
						: icon(Info, { size: 3, class: "faint" });
			body = h("span", { class: cn("msg-log", event.level) }, event.text);
			break;
		case "finished":
			mark =
				event.status === "completed"
					? icon(CircleCheck, { size: 3, class: "msg-success" })
					: event.status === "aborted"
						? icon(TriangleAlert, { size: 3, class: "msg-warn" })
						: icon(CircleX, { size: 3, class: "msg-danger" });
			body = h(
				"span",
				null,
				"Workflow ",
				h("span", { class: "msg-strong" }, event.name),
				` ${event.status}`,
				event.error && h("span", { class: "msg-danger" }, `: ${event.error}`),
			);
			if (event.result !== undefined && event.result !== null)
				detail = typeof event.result === "string" ? event.result : JSON.stringify(event.result, null, 2);
			break;
	}
	const draw = () =>
		fill(
			el,
			h(
				"div",
				{ class: "msg-wf-row" },
				h("span", { class: "msg-wf-mark" }, mark),
				h(
					"div",
					{ class: "msg-wf-line" },
					h("div", { class: "grow" }, body),
					detail &&
						h(
							"button",
							{
								type: "button",
								class: "msg-wf-toggle",
								onclick: () => {
									open = !open;
									draw();
								},
							},
							open ? "hide" : event.kind === "started" ? "input" : "result",
						),
				),
				open && detail && h("pre", { class: "msg-wf-detail scroll-thin" }, detail),
			),
		);
	draw();
}

// ---- notice ----

function notice(item: Extract<DisplayItem, { type: "notice" }>, sessionId: number): HTMLElement {
	if (!item.resumable)
		return h(
			"div",
			{ class: cn("msg-notice", item.level) },
			icon(item.level === "info" ? Info : TriangleAlert, { size: 3.5 }),
			h("p", { class: "grow" }, item.text),
		);
	return h(
		"div",
		{ class: cn("msg-resume", item.level) },
		item.level === "info"
			? icon(Info, { class: "muted" })
			: icon(TriangleAlert, { class: item.level === "error" ? "msg-danger" : "msg-warn" }),
		h(
			"div",
			{ class: "grow" },
			h("p", null, item.text),
			h("p", { class: "muted small" }, "Send a message to pick up where it left off."),
		),
		h(
			"button",
			{ type: "button", class: "btn btn-secondary", onclick: () => void client.send(sessionId, "Continue") },
			"Continue",
		),
	);
}

// ---- item ----

function contentFor(type: DisplayItem["type"], context: ItemContext): Content {
	switch (type) {
		case "user":
			return userMessage();
		case "assistant":
			return assistantMessage(context);
		case "compaction":
		case "reset":
		case "workflow":
			// From committed entries, which never change.
			return simple(
				({ item }) => item.key,
				({ item }, el) => {
					if (item.type === "compaction") divider(Layers, "Context compacted", item.summary || null, el);
					else if (item.type === "reset") divider(RotateCcw, "Context reset", item.handoff, el);
					else if (item.type === "workflow") workflowRow(item.event, el);
				},
			);
		case "workflow-run": {
			const card = workflowRunCard(context.sessionId);
			return {
				el: card.el,
				update: ({ item }) => item.type === "workflow-run" && card.update(item.run),
				dispose: () => card.dispose(),
			};
		}
		case "notice":
			return simple(
				({ item }) => (item.type === "notice" ? JSON.stringify([item.text, item.level, item.resumable]) : ""),
				({ item }, el) => item.type === "notice" && fill(el, notice(item, context.sessionId)),
			);
	}
}

/** An item of the chat, of one type. */
export function chatItem(type: DisplayItem["type"], context: ItemContext): ChatItemView {
	const content = contentFor(type, context);
	const el = h("div", { class: "msg-item" }, content.el);
	return { el, update: (props) => content.update(props), dispose: () => content.dispose() };
}
