import { type ToolState, toolSummary } from "@tiny/core";
import {
	ChevronRight,
	CircleCheck,
	CircleSlash,
	CircleX,
	Clock,
	FilePen,
	FileText,
	Folder,
	Globe,
	type IconNode,
	Search,
	Terminal,
	Wrench,
} from "lucide";
import { type Child, cn, fill, h, icon, syncList, type View } from "../../lib/dom.ts";
import { buddy, helperColorOf } from "../ui/Buddy.ts";
import { copyButton } from "../ui/CopyButton.ts";
import { spinner } from "../ui/Spinner.ts";
import { markdown } from "./Markdown.ts";
import { hasApp, type McpView, signInHint, signInHintServer } from "./McpView.ts";

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function toolIcon(name: string): SVGElement {
	const n = name.toLowerCase();
	let node: IconNode = Wrench;
	if (n === "bash" || n.includes("shell") || n.includes("exec")) node = Terminal;
	else if (n === "edit" || n === "write" || n.includes("patch")) node = FilePen;
	else if (n === "read" || n.includes("cat")) node = FileText;
	else if (n === "grep" || n === "find" || n.includes("search")) node = Search;
	else if (n === "ls" || n.includes("dir")) node = Folder;
	else if (n.includes("fetch") || n.includes("web") || n.includes("http")) node = Globe;
	return icon(node, { size: 3.5 });
}

/** Tools that start a subagent: a helper in the chat. */
const SUBAGENTS = new Set(["agent", "task"]);

function statusIcon({ callId, name, status }: ToolState): SVGElement {
	const running = status === "running" || status === "pending";
	if (SUBAGENTS.has(name.toLowerCase()) && (running || status === "done"))
		return buddy({ size: 22, mood: running ? "works" : "rests", color: helperColorOf(callId) });
	switch (status) {
		case "running":
		case "pending":
			return spinner(3.5, "muted");
		case "parked":
			return icon(Clock, { size: 3.5, class: "tool-warn" });
		case "done":
			return icon(CircleCheck, { size: 3.5, class: "tool-success" });
		case "stopped":
			return icon(CircleSlash, { size: 3.5, class: "tool-stopped" });
		case "error":
			return icon(CircleX, { size: 3.5, class: "tool-danger" });
	}
}

function output(text: string, extra?: string | false): HTMLPreElement {
	return h("pre", { class: cn("tool-output scroll-thin", extra) }, text);
}

/** A unified diff (or old/new text pair) with added and removed lines tinted. */
function diff(text: string): HTMLPreElement {
	return h(
		"pre",
		{ class: "tool-diff scroll-thin" },
		text.split("\n").map((line) => {
			const tone =
				line.startsWith("+") && !line.startsWith("+++")
					? "add"
					: line.startsWith("-") && !line.startsWith("---")
						? "del"
						: line.startsWith("@@")
							? "hunk"
							: "";
			return h("div", { class: cn("tool-diff-line", tone) }, line || " ");
		}),
	);
}

function editDiff(args: Record<string, unknown>, details: unknown): string | null {
	const fromDetails = str((details as { diff?: unknown } | undefined)?.diff);
	if (fromDetails) return fromDetails;
	const pairs: { oldText: string; newText: string }[] = [];
	const single = {
		oldText: str(args.oldText) ?? str(args.old_string),
		newText: str(args.newText) ?? str(args.new_string),
	};
	if (single.oldText !== undefined && single.newText !== undefined)
		pairs.push({ oldText: single.oldText, newText: single.newText });
	if (Array.isArray(args.edits)) {
		for (const edit of args.edits as Record<string, unknown>[]) {
			const oldText = str(edit?.oldText) ?? str(edit?.old_string);
			const newText = str(edit?.newText) ?? str(edit?.new_string);
			if (oldText !== undefined && newText !== undefined) pairs.push({ oldText, newText });
		}
	}
	if (pairs.length === 0) return null;
	return pairs
		.map(({ oldText, newText }) =>
			[...oldText.split("\n").map((l) => `-${l}`), ...newText.split("\n").map((l) => `+${l}`)].join("\n"),
		)
		.join("\n@@\n");
}

function section(label: string, content: Child, copy?: string): HTMLElement {
	return h(
		"div",
		{ class: "tool-section" },
		h("div", { class: "tool-section-head" }, h("span", null, label), copy !== undefined && copyButton(() => copy)),
		content,
	);
}

/** The call's input and output, for the open card. Returns the live output, to follow it. */
function toolBody(tool: ToolState, steps?: HTMLElement): { nodes: Child[]; live: HTMLPreElement | null } {
	const name = tool.name.toLowerCase();
	const args = tool.args;
	const path = str(args.path) ?? str(args.file_path);
	const error = tool.status === "error";
	const outputPre = tool.output ? output(tool.output, error && "tool-danger") : null;
	const outputSection = outputPre ? section(error ? "Error" : "Output", outputPre, tool.output) : null;
	const live = tool.status === "running" ? outputPre : null;

	if (name === "bash") {
		const command = str(args.command) ?? "";
		return {
			nodes: [
				section(
					"Command",
					h("pre", { class: "tool-command scroll-thin" }, h("span", { class: "tool-prompt" }, "$ "), command),
					command,
				),
				outputSection,
			],
			live,
		};
	}
	if (name === "edit" || name === "write") {
		const changes = name === "edit" ? editDiff(args, tool.details) : null;
		const content = name === "write" ? str(args.content) : undefined;
		return {
			nodes: [
				path && h("div", { class: "tool-path" }, path),
				changes && section("Changes", diff(changes)),
				content !== undefined && section("Content", output(content), content),
				error || (!changes && content === undefined) ? outputSection : null,
			],
			live,
		};
	}
	if (SUBAGENTS.has(name)) {
		const prompt = str(args.prompt);
		const report = tool.report ?? tool.output;
		return {
			nodes: [
				prompt && section("Task", h("div", { class: "tool-prompt-text scroll-thin" }, prompt), prompt),
				steps && (tool.steps?.length ?? 0) > 0 && section("Steps", steps),
				report &&
					(error
						? outputSection
						: section("Report", h("div", { class: "tool-report msg-text" }, markdown(report)), report)),
			],
			live: null,
		};
	}
	const argsJson = Object.keys(args).length > 0 ? JSON.stringify(args, null, 2) : "";
	return { nodes: [argsJson && section("Input", output(argsJson, "muted")), outputSection], live };
}

function lastLine(text: string): string {
	const trimmed = text.trimEnd();
	return trimmed.slice(trimmed.lastIndexOf("\n") + 1).slice(0, 200);
}

/** What a running subagent does now: the line under its closed card. */
function currentStep(steps: readonly ToolState[]): string {
	const step = steps.findLast(({ status }) => status === "running") ?? steps[steps.length - 1];
	return step ? `${step.name} ${toolSummary(step)}`.slice(0, 200) : "";
}

/** Where a call's app comes from: the message list keeps one per call, so it lives on when its card is built again. */
export type AppSource = (tool: ToolState) => McpView;

export type ToolCardView = View & { update(tool: ToolState): void };

/** A tool call: one compact line that expands to its input and output, with the call's app under it when it has one. */
export function toolCard(appFor: AppSource): ToolCardView {
	let tool: ToolState | undefined;
	let open = false;
	/** Once there, the app stays until its call ended without a result. */
	let app = false;
	let drawnHead = "";
	let drawnBody: ToolState | undefined;
	let hint: { name: string; view: View } | undefined;

	/** A subagent's steps, each a card that stays as it is while others come. */
	const steps = new Map<string, ToolCardView>();
	const stepsList = h("div");
	const stepsDropped = h("div", { class: "tool-steps-dropped", hidden: true });
	const stepsBox = h("div", { class: "tool-steps" }, stepsDropped, stepsList);

	function drawSteps(next: ToolState) {
		const list = next.steps ?? [];
		stepsDropped.hidden = !next.dropped;
		stepsDropped.textContent = next.dropped ? `${next.dropped} earlier steps are not shown` : "";
		syncList(
			stepsList,
			list,
			(step) => step.callId,
			() => "",
			(step) => {
				const card = toolCard(appFor);
				steps.set(step.callId, card);
				return card.el;
			},
		);
		for (const step of list) steps.get(step.callId)?.update(step);
		const shown = new Set(list.map((step) => step.callId));
		for (const [callId, card] of steps) {
			if (shown.has(callId)) continue;
			card.dispose();
			steps.delete(callId);
		}
	}

	const head = h("button", {
		type: "button",
		class: "tool-head",
		onclick: () => {
			open = !open;
			if (tool) draw(tool);
		},
	});
	const tail = h("div", { class: "tool-tail truncate", hidden: true });
	const appSlot = h("div");
	const hintSlot = h("div");
	const body = h("div", { class: "tool-body", hidden: true });
	const el = h("div", { class: "tool-card" }, head, tail, appSlot, hintSlot, body);

	function draw(next: ToolState) {
		tool = next;
		el.dataset.call = next.callId;
		el.classList.toggle("error", next.status === "error");

		const summary = toolSummary(next);
		const running = next.status === "running" || next.status === "pending";
		const subagent = SUBAGENTS.has(next.name.toLowerCase());
		const count = next.steps ? next.steps.length + (next.dropped ?? 0) : 0;
		const tailText =
			!running || open
				? ""
				: next.steps
					? currentStep(next.steps)
					: // In the background, the result says only that it began.
						next.args.run_in_background
						? ""
						: lastLine(next.output);
		const headSignature = JSON.stringify([next.status, next.name, summary, open, tailText, count]);
		if (headSignature !== drawnHead) {
			drawnHead = headSignature;
			head.setAttribute("aria-expanded", String(open));
			fill(
				head,
				statusIcon(next),
				h("span", { class: "tool-name" }, !subagent && toolIcon(next.name), next.name),
				h("span", { class: cn("tool-summary truncate", subagent && "words") }, summary),
				count > 0 && h("span", { class: "tool-count" }, `${count} ${count === 1 ? "step" : "steps"}`),
				next.status === "parked" && h("span", { class: "tool-waiting" }, "waiting"),
				next.status === "stopped" && h("span", { class: "tool-stopped" }, "stopped"),
				icon(ChevronRight, { class: cn("tool-chevron", open && "open") }),
			);
			tail.hidden = !tailText;
			tail.textContent = tailText;
		}

		const has = hasApp(next);
		const ended = next.status === "error" || next.status === "done";
		if (app !== has && (has || ended)) app = has;
		el.classList.toggle("has-app", app);
		if (app) {
			const view = appFor(next);
			view.update(next);
			if (view.el.parentElement !== appSlot) {
				// Moving a frame reloads it, unless the browser can move it as it is.
				const slot = appSlot as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
				if (slot.moveBefore && view.el.isConnected && slot.isConnected) slot.moveBefore(view.el, null);
				else appSlot.replaceChildren(view.el);
			}
		} else if (appSlot.firstChild) appSlot.replaceChildren();

		const hintName = signInHintServer(next);
		if (hintName !== hint?.name) {
			hint?.view.dispose();
			hint = hintName ? { name: hintName, view: signInHint(hintName) } : undefined;
			fill(hintSlot, hint?.view.el);
		}

		body.hidden = !open;
		if (!open) {
			drawnBody = undefined;
			body.replaceChildren();
			return;
		}
		if (next.steps) drawSteps(next);
		if (!drawnBody || !sameTool(drawnBody, next)) {
			drawnBody = next;
			const { nodes, live } = toolBody(next, stepsBox);
			fill(body, nodes);
			// Follow live output while the tool runs.
			if (live) live.scrollTop = live.scrollHeight;
		}
	}

	return {
		el,
		update: draw,
		dispose: () => {
			hint?.view.dispose();
			for (const card of steps.values()) card.dispose();
		},
	};
}

/** Steps aside. View data is immutable and structurally shared, so unchanged parts are the same references. */
function sameTool(x: ToolState, y: ToolState): boolean {
	return (
		x.callId === y.callId &&
		x.status === y.status &&
		x.output === y.output &&
		x.name === y.name &&
		x.args === y.args &&
		x.details === y.details &&
		x.writing === y.writing &&
		x.report === y.report &&
		!x.steps?.length === !y.steps?.length
	);
}
