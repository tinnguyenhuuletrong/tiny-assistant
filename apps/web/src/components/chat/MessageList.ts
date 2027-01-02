import type { DisplayItem, ModelInfo, ToolState } from "@tiny/core";
import { ArrowDown } from "lucide";
import { client } from "../../lib/client.ts";
import { h, icon, Scope, syncList, type View } from "../../lib/dom.ts";
import { onRoute, route } from "../../lib/router.ts";
import { spinner } from "../ui/Spinner.ts";
import { chatItem, type ChatItemView, type ItemContext } from "./ChatItem.ts";
import { type McpView, mcpView } from "./McpView.ts";

type MessageListInput = {
	items: readonly DisplayItem[];
	models: readonly ModelInfo[] | undefined;
	hasEarlier: boolean;
	/** A turn runs: the last one is not over, so its steps stay in sight. */
	busy: boolean;
	/** Drawn after the last item (the live status line). */
	footer?: HTMLElement | null;
};

export type MessageListView = View & {
	update(input: MessageListInput): void;
	/** Jump to the bottom and stay there (after sending). */
	stick(): void;
};

const NEAR_BOTTOM = 80;
/** Space above the tool call that the page's address names. */
const TARGET_GAP = 16;

/** Steps that are worth folding away once their turn is answered. */
const FOLD_FROM = 3;

type Turn = { keys: string[]; calls: ToolState[]; first: string };

/** Whether one of these calls is this one, or a subagent's that made it. */
const includesCall = (calls: readonly ToolState[], callId: string): boolean =>
	calls.some((call) => call.callId === callId || includesCall(call.steps ?? [], callId));

/** The tool calls of each turn that has ended, by the keys of its messages. */
function endedTurns(items: readonly DisplayItem[], busy: boolean): Turn[] {
	const turns: Turn[] = [];
	let turn: Turn | undefined;
	for (const item of items) {
		if (item.type !== "assistant") {
			turn = undefined;
			continue;
		}
		if (!turn) {
			turn = { keys: [], calls: [], first: item.key };
			turns.push(turn);
		}
		turn.keys.push(item.key);
		for (const part of item.parts) {
			if (part.type !== "tool") continue;
			if (turn.calls.length === 0) turn.first = item.key;
			turn.calls.push(part.tool);
		}
	}
	if (busy && turn) turns.pop();
	return turns.filter(({ calls }) => calls.length >= FOLD_FROM);
}

function gap(item: DisplayItem, previous: DisplayItem | undefined): "" | "small" | "large" {
	if (!previous) return "";
	if (item.type === "workflow" && previous.type === "workflow") return "";
	if (item.type === "assistant" && previous.type === "assistant") return "small";
	return "large";
}

/**
 * The chat's messages. Stays at the bottom while the reader is there, keeps their place when earlier messages load, and
 * goes to the tool call the address names (`#/s/:id/c/:callId`). Items are kept per key and only what changed is drawn.
 */
/**
 * Links to files in the chat's text (`data-file`, from Markdown) open the file in a new tab, read from the chat's
 * folder by the daemon. Their tooltip shows the whole path when the chat has a project.
 */
function openFileLinks(el: HTMLElement, sessionId: number) {
	const fileOf = (event: Event) => (event.target as Element | null)?.closest<HTMLAnchorElement>("a[data-file]");
	el.addEventListener("click", (event) => {
		const link = fileOf(event);
		if (!link) return;
		event.preventDefault();
		window.open(client.fileUrl(sessionId, link.dataset.file ?? ""), "_blank", "noopener");
	});
	el.addEventListener("mouseover", (event) => {
		const link = fileOf(event);
		if (!link || link.title) return;
		link.title = `Open ${shownPath(link.dataset.file ?? "", sessionId)}`;
	});
}

/** A file link as people read it: the whole path, without `file://`, and its lines (`#L4-L9`) in words. */
function shownPath(link: string, sessionId: number): string {
	let path = link;
	if (path.startsWith("file://")) {
		try {
			path = decodeURIComponent(new URL(path).pathname) + new URL(path).hash;
		} catch {}
	}
	const [file = path, hash = ""] = path.split("#");
	const lines = /^L(\d+)(?:-L?(\d+))?$/.exec(hash);
	const folder = client.state?.sessions.find((session) => session.id === sessionId)?.cwd;
	const whole = file.startsWith("/") || !folder ? file : `${folder}/${file}`;
	return lines ? `${whole} (lines ${lines[1]}${lines[2] ? `–${lines[2]}` : ""})` : whole;
}

export function messageList(options: { sessionId: number; onLoadEarlier: () => Promise<void> }): MessageListView {
	const { sessionId, onLoadEarlier } = options;
	const scope = new Scope();

	let atBottom = true;
	let top = 0;
	/** The tool call of the page's address: kept in place while what is above it loads, until the reader scrolls. */
	let target: Element | null = null;
	let found: string | undefined;
	let loadingEarlier = false;
	/** Scroll height before prepending earlier entries, to keep the reader's place. */
	let anchor: { height: number; top: number } | null = null;
	let firstKey: string | undefined;
	let hasEarlier = false;
	let footer: HTMLElement | null = null;

	const earlier = h("div", { class: "msg-earlier", hidden: true });
	const itemsBox = h("div");
	const footerSlot = h("div");
	const content = h("div", { class: "msg-content" }, earlier, itemsBox, footerSlot);
	const scroller = h("div", { class: "msg-scroll scroll-thin" }, content);
	const jump = h(
		"button",
		{
			type: "button",
			"aria-label": "Jump to latest",
			class: "msg-jump hidden",
			onclick: () => {
				target = null;
				scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
			},
		},
		icon(ArrowDown),
	);
	const el = h("div", { class: "msg-list" }, scroller, jump);
	openFileLinks(el, options.sessionId);

	const setAtBottom = (value: boolean) => {
		atBottom = value;
		jump.classList.toggle("hidden", value);
	};

	const callId = () => {
		const current = route();
		return current.name === "session" && current.id === sessionId ? current.callId : undefined;
	};

	/** Keep the place: at the call of the address, or at the end. */
	const follow = () => {
		// A call that is folded away has no place to keep.
		if (target?.isConnected && target.getClientRects().length > 0) {
			scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - TARGET_GAP;
		} else if (atBottom) scroller.scrollTop = scroller.scrollHeight;
	};

	/** After the items or the address changed: find the call, keep the reader's place, or follow. */
	const place = (prepended: boolean) => {
		const wanted = callId();
		if (wanted !== found) {
			target = wanted ? scroller.querySelector(`[data-call="${CSS.escape(wanted)}"]`) : null;
			if (target || !wanted) found = wanted;
		}
		// The call may come with earlier messages: then go there instead of keeping the place.
		if (target) anchor = null;
		if (anchor && prepended) {
			scroller.scrollTop = anchor.top + (scroller.scrollHeight - anchor.height);
			anchor = null;
			return;
		}
		follow();
	};

	const release = () => {
		target = null;
	};
	for (const type of ["wheel", "touchmove", "pointerdown", "keydown"])
		scope.listen(scroller, type, release, { passive: true });

	scope.listen(scroller, "scroll", () => {
		// Content that grew a lot at once (an app) moves the end away, too; only the reader scrolls up.
		const up = scroller.scrollTop < top;
		top = scroller.scrollTop;
		setAtBottom(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM || (atBottom && !up));
	});

	// Keep pinned to the bottom while content grows (streaming, images, expanding markdown).
	const resize = new ResizeObserver(() => {
		if (anchor) {
			scroller.scrollTop = anchor.top + (scroller.scrollHeight - anchor.height);
			return;
		}
		follow();
	});
	resize.observe(content);
	// The keyboard takes room from the list: the last message stays in sight.
	resize.observe(scroller);
	scope.add(() => resize.disconnect());
	scope.add(onRoute(() => (drawnInput ? update(drawnInput) : place(false))));

	const loadEarlier = async () => {
		if (loadingEarlier) return;
		loadingEarlier = true;
		drawEarlier();
		anchor = { height: scroller.scrollHeight, top: scroller.scrollTop };
		try {
			await onLoadEarlier();
		} finally {
			loadingEarlier = false;
			drawEarlier();
			// If nothing changed, drop the anchor so it can't apply to a later update.
			requestAnimationFrame(() => {
				anchor = null;
			});
		}
	};

	const earlierButton = h("button", { type: "button", class: "msg-earlier-btn", onclick: () => void loadEarlier() });
	earlier.append(earlierButton);
	function drawEarlier() {
		earlier.hidden = !hasEarlier;
		earlierButton.disabled = loadingEarlier;
		earlierButton.replaceChildren(...(loadingEarlier ? [spinner(3)] : []), "Load earlier messages");
	}

	// ---- items ----

	const views = new Map<string, ChatItemView>();
	/** A call's app lives as long as its call is in the list, so a card built again keeps its page. */
	const apps = new Map<string, McpView>();
	const wantedApps = new Set<string>();
	const context: ItemContext = {
		sessionId,
		appFor: (tool: ToolState) => {
			wantedApps.add(tool.callId);
			let view = apps.get(tool.callId);
			if (!view) {
				view = mcpView(tool, sessionId);
				apps.set(tool.callId, view);
			}
			return view;
		},
	};

	/** The turns whose steps the reader opened, by the key of the message with the first one. */
	const opened = new Set<string>();
	/** The turns that were drawn as ended. */
	const ended = new Set<string>();
	/** Whether the reader has a card of this turn open. */
	const isRead = (turn: Turn) =>
		turn.keys.some((key) => views.get(key)?.el.querySelector(".tool-head[aria-expanded=true]"));
	let drawnInput: MessageListInput | undefined;
	const toggleSteps = (first: string) => {
		if (!opened.delete(first)) opened.add(first);
		// The reader looks at the line they clicked: the list must not run to its end as it grows.
		setAtBottom(false);
		if (drawnInput) update(drawnInput);
	};

	function update(input: MessageListInput) {
		drawnInput = input;
		if (input.hasEarlier !== hasEarlier) {
			hasEarlier = input.hasEarlier;
			drawEarlier();
		}

		const { items, models } = input;
		syncList(
			itemsBox,
			items,
			(item) => item.key,
			(item) => item.type,
			(item) => {
				views.get(item.key)?.dispose();
				const view = chatItem(item.type, context);
				views.set(item.key, view);
				return view.el;
			},
		);
		const lastAssistant = items.findLastIndex((item) => item.type === "assistant");
		const turnOf = new Map<string, Turn>();
		const wantedCall = callId();
		for (const turn of endedTurns(items, input.busy)) {
			// Steps do not fold away under the reader: not at the call they went to, nor a card they opened.
			const going = wantedCall !== found || target !== null;
			if (going && wantedCall && includesCall(turn.calls, wantedCall)) opened.add(turn.first);
			if (!ended.has(turn.first) && isRead(turn)) opened.add(turn.first);
			ended.add(turn.first);
			for (const key of turn.keys) turnOf.set(key, turn);
		}
		const keys = new Set<string>();
		wantedApps.clear();
		items.forEach((item, index) => {
			keys.add(item.key);
			const view = views.get(item.key);
			if (!view) return;
			const turn = turnOf.get(item.key);
			const spacing = gap(item, items[index - 1]);
			view.el.classList.toggle("msg-gap-small", spacing === "small");
			view.el.classList.toggle("msg-gap-large", spacing === "large");
			view.update({
				item,
				models,
				isLast: index === lastAssistant,
				endOfTurn: item.type === "assistant" && items[index + 1]?.type !== "assistant",
				folded: turn !== undefined && !opened.has(turn.first),
				steps:
					turn?.first === item.key
						? { count: turn.calls.length, open: opened.has(item.key), toggle: () => toggleSteps(item.key) }
						: undefined,
			});
		});
		for (const [key, view] of views)
			if (!keys.has(key)) {
				view.dispose();
				views.delete(key);
			}
		for (const [callId, view] of apps)
			if (!wantedApps.has(callId)) {
				view.dispose();
				view.el.remove();
				apps.delete(callId);
			}

		const nextFooter = input.footer ?? null;
		if (nextFooter !== footer) {
			footer = nextFooter;
			footerSlot.replaceChildren(...(footer ? [footer] : []));
		}

		const first = items[0]?.key;
		const prepended = first !== firstKey && firstKey !== undefined;
		firstKey = first;
		place(prepended);
	}

	return {
		el,
		update,
		stick() {
			target = null;
			scroller.scrollTop = scroller.scrollHeight;
			setAtBottom(true);
		},
		dispose() {
			for (const view of views.values()) view.dispose();
			views.clear();
			for (const view of apps.values()) view.dispose();
			apps.clear();
			scope.dispose();
		},
	};
}
