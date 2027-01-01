/**
 * What a chat's CLI does beside its answer: subagents, commands, and schedules. A line above the message box counts
 * them, and opens the list (a bottom sheet on phones), where each can be stopped and its step in the chat is a tap away.
 */
import { type AgentBackground, buildDisplay, chatHash, durationText, summarizeLive, type ToolState } from "@tiny/core";
import { ChevronUp } from "lucide";
import { client } from "../../lib/client.ts";
import { fill, h, icon, Scope, syncList } from "../../lib/dom.ts";
import { formatTokens } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt, toast } from "../../lib/toast.ts";
import { buddy, helperColorOf } from "../ui/Buddy.ts";
import { button } from "../ui/Button.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";

type Work = readonly AgentBackground[];

/** How long a step may take to be drawn after going to it. */
const FIND_MS = 3000;
/** Messages to load at once while looking for a step that began long ago. */
const FIND_PAGE = 200;

const helper = (work: AgentBackground, size: number) =>
	buddy({ size, mood: work.kind === "schedule" ? "rests" : "works", color: helperColorOf(work.callId ?? work.id) });

function countText(work: Work): string {
	const later = work.filter(({ kind }) => kind === "schedule").length;
	const now = work.length - later;
	return [now > 0 && `${now} running`, later > 0 && `${later} scheduled`].filter(Boolean).join(", ");
}

/** The line above the message box while something runs, in reach of a thumb: how much, and what. It opens the list. */
export function runningLine(work: Work, open: () => void): HTMLElement {
	return h(
		"button",
		{ type: "button", class: "running-line", onclick: open },
		h(
			"span",
			{ class: "running-buddies" },
			work.slice(0, 3).map((item) => helper(item, 24)),
		),
		h("span", { class: "running-count" }, countText(work)),
		h("span", { class: "running-names truncate" }, work.map((item) => item.text).join(", ")),
		icon(ChevronUp),
	);
}

function row(work: AgentBackground, sessionId: number, stopping: Set<string>, show: (callId: string) => void) {
	const { id, callId, startedAt } = work;
	const facts = [
		work.agent,
		work.kind === "schedule" && "Runs later",
		work.steps && `${work.steps} ${work.steps === 1 ? "step" : "steps"}`,
		work.tokens && `${formatTokens(work.tokens)} tokens`,
	].filter(Boolean);
	const text = h(
		callId ? "button" : "div",
		{
			class: "running-text",
			...(callId ? { type: "button", title: "Show it in the chat", onclick: () => show(callId) } : {}),
		},
		h("span", { class: "running-title" }, work.text),
		work.step && h("span", { class: "running-step truncate" }, work.step),
		h(
			"span",
			{ class: "running-facts" },
			startedAt && work.kind !== "schedule" && h("span", { "data-since": startedAt }, since(startedAt)),
			facts.length > 0 && h("span", null, facts.join(" · ")),
		),
	);
	const stop = button(
		{
			class: "running-stop",
			"aria-label": `Stop ${work.text}`,
			disabled: stopping.has(id),
			onclick: async () => {
				stopping.add(id);
				stop.disabled = true;
				stop.textContent = "Stopping…";
				await attempt(() => client.stopWork(sessionId, id));
				stopping.delete(id);
				stop.disabled = false;
				stop.textContent = "Stop";
			},
		},
		stopping.has(id) ? "Stopping…" : "Stop",
	);
	return h("div", { class: "running-row" }, helper(work, 36), text, work.stoppable && stop);
}

const since = (at: number) => durationText(Date.now() - at);

/** The list. It follows the chat while it is open. */
export function openRunning(sessionId: number): DialogHandle {
	const scope = new Scope();
	const stopping = new Set<string>();
	const list = h("div", { class: "running-list" });
	const empty = h("p", { class: "running-empty", hidden: true }, "Nothing is running.");
	const title = h("span");
	const footer = h("div", { class: "running-footer" });
	const show = (callId: string) => {
		dialog.close();
		void attempt(() => showCall(sessionId, callId));
	};

	const dialog = openDialog({
		title,
		body: h("div", { class: "running" }, list, empty),
		footer,
		class: "running-dialog",
		onClose: () => scope.dispose(),
	});

	let drawn: unknown;
	const draw = () => {
		const docs = client.views.get(sessionId)?.value.docs;
		if (!docs || docs === drawn) return;
		drawn = docs;
		const { background: work, busy } = summarizeLive(docs);
		title.textContent = countText(work) || "Running";
		empty.hidden = work.length > 0;
		syncList(
			list,
			work,
			(item) => item.id,
			(item) => JSON.stringify(item),
			(item) => row(item, sessionId, stopping, show),
		);
		// Ending the CLI ends all of it; agy can stop its work only this way.
		dialog.footer!.hidden = work.every((item) => item.foreground);
		fill(
			footer,
			busy
				? h("p", { class: "muted small" }, "To stop everything, stop the answer first.")
				: button({ onclick: () => void attempt(() => client.stopBackground(sessionId)) }, "Stop everything"),
		);
	};
	draw();
	scope.add(watchClient(draw));
	const timer = setInterval(() => {
		for (const el of list.querySelectorAll<HTMLElement>("[data-since]"))
			el.textContent = since(Number(el.dataset.since));
	}, 1000);
	scope.add(() => clearInterval(timer));
	return dialog;
}

/** The calls to open one after the other to get to this one: the subagents it works for, then itself. */
function pathTo(calls: readonly ToolState[], callId: string): string[] | undefined {
	for (const call of calls) {
		if (call.callId === callId) return [callId];
		const inside = pathTo(call.steps ?? [], callId);
		if (inside) return [call.callId, ...inside];
	}
	return undefined;
}

/** The same in a chat, as far as its messages are loaded. */
function pathInChat(sessionId: number, callId: string): string[] | undefined {
	const view = client.views.get(sessionId);
	if (!view) return undefined;
	const items = buildDisplay(client.entries(sessionId), view.value.docs);
	const parts = items.flatMap((item) => (item.type === "assistant" ? item.parts : []));
	return pathTo(
		parts.flatMap((part) => (part.type === "tool" ? [part.tool] : [])),
		callId,
	);
}

/** Open a call's card, once it is drawn. */
async function openCard(callId: string): Promise<void> {
	for (const until = Date.now() + FIND_MS; Date.now() < until; await new Promise((done) => setTimeout(done, 50))) {
		const head = document.querySelector<HTMLElement>(`[data-call="${CSS.escape(callId)}"] > .tool-head`);
		if (!head) continue;
		if (head.getAttribute("aria-expanded") !== "true") head.click();
		return;
	}
}

/** Go to a tool call in the chat, and open it. */
async function showCall(sessionId: number, callId: string): Promise<void> {
	let path = pathInChat(sessionId, callId);
	for (let known = -1; !path && client.views.get(sessionId)?.hasEarlier; path = pathInChat(sessionId, callId)) {
		const now = client.entries(sessionId).length;
		if (now === known) break;
		known = now;
		await client.loadEarlier(sessionId, FIND_PAGE);
	}
	if (!path) {
		toast("Its step is not in the chat.");
		return;
	}
	// Going to the same place twice is not a change of the address, and the list would stay where it is.
	if (location.hash === chatHash(sessionId, callId)) navigate({ name: "session", id: sessionId }, { replace: true });
	navigate({ name: "session", id: sessionId, callId });
	for (const call of path) await openCard(call);
	// A subagent's own call is only there now that the cards around it are open.
	if (path.length > 1) window.dispatchEvent(new HashChangeEvent("hashchange"));
}
