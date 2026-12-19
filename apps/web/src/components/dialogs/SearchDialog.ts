import type { SearchHit } from "@tiny/core";
import { Bot, MessageSquare, Search, User, Workflow } from "lucide";
import { client } from "../../lib/client.ts";
import { type Child, fill, h, icon } from "../../lib/dom.ts";
import { hasWorkflowMark, relativeTime, withoutWorkflowMark } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { spinner } from "../ui/Spinner.ts";

type Result = {
	key: string;
	sessionId: number;
	title: string;
	workflow: boolean;
	snippet?: string;
	role?: SearchHit["role"];
	at: number;
};

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Highlights `<b>`/`<mark>` markers when the server sends them, otherwise the query's words. */
function highlight(snippet: string, query: string): Child[] {
	const mark = (part: string, index: number) => (index % 2 === 1 ? h("mark", { class: "search-mark" }, part) : part);
	if (/<(b|mark)>/i.test(snippet)) return snippet.split(/<(?:b|mark)>([\s\S]*?)<\/(?:b|mark)>/i).map(mark);
	const words = query.split(/\s+/).filter((word) => word.length > 1);
	if (words.length === 0) return [snippet];
	const pattern = new RegExp(`(${words.map(escapeRegExp).join("|")})`, "gi");
	return snippet.split(pattern).map(mark);
}

/** Search all chats (full text on the daemon), or pick a recent one. Arrows and Enter work from the field. */
export function openSearchDialog(): DialogHandle {
	let hits: SearchHit[] | null = null;
	let loading = false;
	let error: string | null = null;
	let active = 0;
	let request = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let results: Result[] = [];

	const status = h("span", { class: "search-status" });
	const list = h("div", { class: "search-list" });
	const input = h("input", {
		class: "search-input",
		placeholder: "Search chats…",
		oninput: () => {
			active = 0;
			query();
		},
		onkeydown: (event: KeyboardEvent) => {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				active = (active + delta + results.length) % Math.max(1, results.length);
				draw();
				list.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
			} else if (event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				open(results[active]);
			}
		},
	});

	const open = (result: Result | undefined) => {
		if (!result) return;
		dialog.close();
		navigate({ name: "session", id: result.sessionId });
	};

	const query = () => {
		const q = input.value.trim();
		const id = ++request;
		clearTimeout(timer);
		if (q.length < 2) {
			hits = null;
			loading = false;
			draw();
			return;
		}
		loading = true;
		draw();
		timer = setTimeout(async () => {
			try {
				const result = await client.search(q);
				if (id !== request) return;
				hits = result;
				error = null;
			} catch (failure) {
				if (id !== request) return;
				error = failure instanceof Error ? failure.message : String(failure);
			} finally {
				if (id === request) {
					loading = false;
					draw();
				}
			}
		}, 200);
	};

	const draw = () => {
		const q = input.value.trim();
		results = hits
			? hits.map((hit) => ({
					key: `${hit.sessionId}:${hit.entryId}`,
					sessionId: hit.sessionId,
					title: withoutWorkflowMark(hit.title) || "Untitled",
					workflow: hasWorkflowMark(hit.title),
					snippet: hit.snippet,
					role: hit.role,
					at: hit.at,
				}))
			: [...(client.state?.sessions ?? [])]
					.filter(
						(session) => !session.archived && (!q || (session.title || "").toLowerCase().includes(q.toLowerCase())),
					)
					.sort((a, b) => b.updatedAt - a.updatedAt)
					.slice(0, 8)
					.map((session) => ({
						key: `s${session.id}`,
						sessionId: session.id,
						title: withoutWorkflowMark(session.title) || session.preview || "New chat",
						workflow: Boolean(session.workflow),
						at: session.updatedAt,
					}));
		active = Math.min(active, Math.max(0, results.length - 1));
		fill(status, loading ? spinner(4, "muted") : icon(Search, { class: "muted" }));
		fill(
			list,
			!hits && results.length > 0 && h("div", { class: "search-section faint small" }, "Recent"),
			results.map((result, index) =>
				h(
					"button",
					{
						type: "button",
						"data-index": index,
						class: ["search-result", index === active && "active"],
						onmousemove: () => {
							if (active === index) return;
							active = index;
							for (const element of list.querySelectorAll(".search-result"))
								element.classList.toggle("active", element.getAttribute("data-index") === String(index));
						},
						onclick: () => open(result),
					},
					h(
						"span",
						{ class: "search-result-icon" },
						icon(
							result.workflow
								? Workflow
								: result.role === "user"
									? User
									: result.role === "assistant"
										? Bot
										: MessageSquare,
						),
					),
					h(
						"span",
						{ class: "grow" },
						h(
							"span",
							{ class: "search-result-head" },
							h("span", { class: "truncate search-result-title" }, result.title),
							h("span", { class: "faint small search-result-time" }, relativeTime(result.at)),
						),
						result.snippet && h("span", { class: "search-snippet muted small" }, highlight(result.snippet, q)),
					),
				),
			),
			error && h("p", { class: "dialog-message danger-text" }, error),
			hits && hits.length === 0 && !error && h("p", { class: "dialog-message faint" }, `No results for “${q}”`),
		);
	};

	const dialog = openDialog({
		title: "Search",
		bare: true,
		top: true,
		class: "dialog-wide",
		body: [
			h("div", { class: "search-bar dialog-sticky" }, status, input, h("kbd", { class: "search-kbd" }, "esc")),
			list,
		],
		onClose: () => {
			clearTimeout(timer);
			request++;
		},
	});
	draw();
	input.focus();
	return dialog;
}
