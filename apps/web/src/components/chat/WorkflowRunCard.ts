import type { WorkflowAskData, WorkflowRun, WorkflowStepStatus } from "@tiny/core";
import { ChevronRight, MessageCircleQuestion, Send, Workflow } from "lucide";
import { client } from "../../lib/client.ts";
import { cn, fill, h, icon, Scope, type View } from "../../lib/dom.ts";
import { attempt } from "../../lib/toast.ts";
import { markdown } from "./Markdown.ts";

const PHASES: Record<WorkflowRun["phase"], [string, string]> = {
	running: ["Running", "running"],
	waiting: ["Waiting for you", "waiting"],
	rolling_back: ["Rolling back", "warn"],
	completed: ["Completed", "success"],
	failed: ["Failed", "danger"],
	aborted: ["Stopped", "warn"],
};

const isActive = (phase: WorkflowRun["phase"]) =>
	phase === "running" || phase === "waiting" || phase === "rolling_back";

function phaseBadge(phase: WorkflowRun["phase"]): HTMLElement {
	const [label, tone] = PHASES[phase];
	return h(
		"span",
		{ class: cn("wf-run-badge", tone) },
		isActive(phase) && h("span", { class: "wf-run-badge-dot wf-run-pulse" }),
		label,
	);
}

function outcome(run: WorkflowRun): HTMLElement | null {
	if (isActive(run.phase)) return null;
	const result = run.result;
	return h(
		"div",
		{ class: "wf-run-outcome" },
		run.error && h("p", { class: "danger-text" }, run.error),
		run.rolledBack.length > 0 &&
			h(
				"p",
				{ class: "muted small" },
				`Rolled back ${run.rolledBack.length} step${run.rolledBack.length === 1 ? "" : "s"}: ${run.rolledBack.join(" ← ")}`,
			),
		run.phase === "completed" &&
			result !== undefined &&
			result !== null &&
			h(
				"div",
				null,
				typeof result === "string"
					? markdown(result)
					: h("pre", { class: "wf-run-json scroll-thin" }, JSON.stringify(result, null, 2)),
			),
	);
}

// ---- diagram ----

const STATUS: Record<WorkflowStepStatus, { label: string; color: string; live?: boolean; struck?: boolean }> = {
	running: { label: "running", color: "var(--tiny-accent)", live: true },
	waiting: { label: "waiting for your answer", color: "var(--tiny-accent)", live: true },
	done: { label: "done", color: "var(--tiny-success)" },
	failed: { label: "failed", color: "var(--tiny-danger)" },
	undoing: { label: "undoing", color: "var(--tiny-warn)", live: true },
	undone: { label: "undone", color: "var(--tiny-warn)", struck: true },
	undo_failed: { label: "undo failed", color: "var(--tiny-danger)" },
};

const ROW = 54; // vertical distance between nodes
const NODE_H = 42;
const RAIL_X = 14;
const NODE_X = 34;

type SvgChild = SVGElement | string | false | null | undefined;

/** An SVG element: attributes, as they are named in SVG. */
function svg(tag: string, attrs: Record<string, string | number | undefined>, ...children: SvgChild[]): SVGElement {
	const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
	for (const [name, value] of Object.entries(attrs)) if (value !== undefined) element.setAttribute(name, String(value));
	for (const child of children)
		if (child) element.append(typeof child === "string" ? document.createTextNode(child) : child);
	return element;
}

function fit(text: string, maxWidth: number, charWidth: number): string {
	const max = Math.max(4, Math.floor(maxWidth / charWidth));
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function statusDot(x: number, y: number, status: WorkflowStepStatus): SVGElement {
	const style = STATUS[status];
	const filled =
		status === "done" || status === "failed" || status === "undone" || status === "undo_failed" || status === "waiting";
	const mark = (text: string) =>
		svg(
			"text",
			{
				x,
				y: y + 0.5,
				"font-size": 9,
				"font-weight": 700,
				fill: "var(--tiny-surface)",
				"text-anchor": "middle",
				"dominant-baseline": "central",
			},
			text,
		);
	return svg(
		"g",
		{},
		style.live &&
			svg("circle", {
				cx: x,
				cy: y,
				r: 9,
				fill: style.color,
				opacity: 0.25,
				class: "wf-run-ping",
				style: `transform-origin: ${x}px ${y}px`,
			}),
		svg("circle", {
			cx: x,
			cy: y,
			r: 6,
			fill: filled ? style.color : "var(--tiny-surface)",
			stroke: style.color,
			"stroke-width": 2,
		}),
		status === "done" &&
			svg("path", {
				d: `M ${x - 3} ${y} l 2 2 l 4 -4`,
				stroke: "var(--tiny-surface)",
				"stroke-width": 1.6,
				fill: "none",
			}),
		(status === "failed" || status === "undo_failed") &&
			svg("path", {
				d: `M ${x - 2.5} ${y - 2.5} l 5 5 M ${x + 2.5} ${y - 2.5} l -5 5`,
				stroke: "var(--tiny-surface)",
				"stroke-width": 1.6,
			}),
		status === "waiting" && mark("?"),
		status === "undone" && mark("↺"),
	);
}

/**
 * The run as a diagram: a rail of step nodes (running ones pulse), and, when the run fails or is stopped, a rollback
 * lane with arrows back into every step that was undone.
 */
function stepGraph(run: WorkflowRun, width: number): SVGElement {
	const undoSteps = run.steps
		.map((step, index) => ({ step, index }))
		.filter(({ step }) => step.status === "undoing" || step.status === "undone" || step.status === "undo_failed");
	const rollback = run.phase === "rolling_back" || undoSteps.length > 0;
	const laneWidth = rollback ? 64 : 0;
	const nodeWidth = Math.max(160, Math.min(440, width - NODE_X - laneWidth - 4));
	// While running between steps (the last one finished), show where the next step will appear.
	const ghost = run.phase === "running" && run.steps.at(-1)?.status === "done";
	const count = run.steps.length + (ghost ? 1 : 0);
	const height = count * ROW - (ROW - NODE_H) + 4;
	const y = (index: number) => 2 + index * ROW;
	const center = (index: number) => y(index) + NODE_H / 2;

	// Where the rollback starts: the step that failed, or (after a stop) the newest step.
	const failedIndex = run.steps.findIndex((step) => step.status === "failed");
	const origin = failedIndex >= 0 ? failedIndex : run.steps.length - 1;
	const laneX = NODE_X + nodeWidth + 30;
	const topUndo = undoSteps.length > 0 ? Math.min(...undoSteps.map(({ index }) => index)) : origin;

	return svg(
		"svg",
		{
			width,
			height,
			viewBox: `0 0 ${width} ${height}`,
			role: "img",
			"aria-label": `Workflow ${run.name}: ${run.steps.map((step) => `${step.name} ${STATUS[step.status].label}`).join(", ")}`,
			class: "wf-run-graph",
		},
		svg(
			"defs",
			{},
			svg(
				"marker",
				{ id: "wf-arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" },
				svg("path", { d: "M0,0 L10,5 L0,10 z", fill: "var(--tiny-warn)" }),
			),
		),
		// rail segments: solid once the step above finished
		...Array.from({ length: Math.max(0, count - 1) }, (_, index) => {
			const above = run.steps[index];
			const solid = above && above.status !== "running" && above.status !== "failed";
			return svg("line", {
				x1: RAIL_X,
				x2: RAIL_X,
				y1: center(index) + 7,
				y2: center(index + 1) - 7,
				stroke: solid ? "var(--tiny-border-strong)" : "var(--tiny-border)",
				"stroke-width": 2,
				"stroke-dasharray": solid ? undefined : "3 4",
			});
		}),
		...run.steps.map((step, index) => {
			const style = STATUS[step.status];
			const secondary = step.summary ?? style.label;
			return svg(
				"g",
				{},
				statusDot(RAIL_X, center(index), step.status),
				svg("rect", {
					x: NODE_X,
					y: y(index),
					width: nodeWidth,
					height: NODE_H,
					rx: 10,
					fill: "var(--tiny-surface)",
					stroke: step.status === "done" ? "var(--tiny-border)" : style.color,
					"stroke-width": step.status === "done" ? 1 : 1.5,
					"stroke-dasharray": step.status === "undone" ? "4 3" : undefined,
					class: style.live ? "wf-run-pulse" : undefined,
				}),
				svg(
					"text",
					{
						x: NODE_X + 12,
						y: y(index) + 17,
						"font-size": 13,
						"font-weight": 500,
						fill: style.struck ? "var(--tiny-muted)" : "var(--tiny-fg)",
						"text-decoration": style.struck ? "line-through" : undefined,
					},
					fit(step.name, nodeWidth - 24, 7.4),
				),
				svg(
					"text",
					{ x: NODE_X + 12, y: y(index) + 33, "font-size": 11, fill: style.color },
					fit(secondary, nodeWidth - 24, 6.2),
				),
			);
		}),
		ghost &&
			svg(
				"g",
				{},
				svg("circle", {
					cx: RAIL_X,
					cy: center(count - 1),
					r: 5,
					fill: "none",
					stroke: "var(--tiny-border-strong)",
					"stroke-dasharray": "2 2",
				}),
				svg("rect", {
					x: NODE_X,
					y: y(count - 1),
					width: nodeWidth,
					height: NODE_H,
					rx: 10,
					fill: "none",
					stroke: "var(--tiny-border)",
					"stroke-dasharray": "4 4",
				}),
				svg("text", { x: NODE_X + 12, y: y(count - 1) + 26, "font-size": 12, fill: "var(--tiny-faint)" }, "…"),
			),
		rollback &&
			run.steps.length > 0 &&
			svg(
				"g",
				{},
				// from the failed step out to the lane, up the lane, and into each undone step
				svg("path", {
					d: `M ${NODE_X + nodeWidth} ${center(origin)} H ${laneX} V ${center(topUndo)}`,
					fill: "none",
					stroke: "var(--tiny-warn)",
					"stroke-width": 1.5,
					"stroke-dasharray": "5 4",
				}),
				...undoSteps.map(({ index }) =>
					svg("line", {
						x1: laneX,
						x2: NODE_X + nodeWidth + 3,
						y1: center(index),
						y2: center(index),
						stroke: "var(--tiny-warn)",
						"stroke-width": 1.5,
						"stroke-dasharray": "5 4",
						"marker-end": "url(#wf-arrow)",
					}),
				),
				svg(
					"text",
					{
						x: laneX + 8,
						y: (center(origin) + center(topUndo)) / 2,
						"font-size": 11,
						fill: "var(--tiny-warn)",
						"dominant-baseline": "middle",
					},
					"undo",
				),
			),
	);
}

function singleStep({ name, status, summary }: WorkflowRun["steps"][number]): HTMLElement {
	const style = STATUS[status];
	return h(
		"div",
		{ class: "wf-run-single" },
		svg("svg", { width: 20, height: 20, viewBox: "0 0 20 20", "aria-hidden": "true" }, statusDot(10, 10, status)),
		h("span", { class: cn("wf-run-single-name", style.struck && "struck") }, name),
		h("span", { class: "small", style: { color: style.color } }, summary ?? style.label),
	);
}

/** The question a waiting run asks: choices as buttons, otherwise a text answer. */
export function questionBox(question: WorkflowAskData, sessionId: number): HTMLElement {
	let sending: string | null = null;
	const choiceButtons: HTMLButtonElement[] = [];
	const input = h("input", {
		placeholder: question.placeholder ?? "Your answer",
		class: "wf-run-answer",
		oninput: () => sync(),
	});
	const submit = h(
		"button",
		{ type: "submit", "aria-label": "Send answer", class: "wf-run-send" },
		icon(Send, { size: 3.5 }),
		" Answer",
	);

	function sync() {
		submit.disabled = !input.value.trim() || sending !== null;
		for (const element of choiceButtons) {
			element.disabled = sending !== null;
			element.textContent = sending === element.dataset.choice ? "Sending…" : (element.dataset.choice ?? "");
		}
	}

	async function answer(value: string) {
		if (!value.trim() || sending) return;
		sending = value;
		sync();
		await attempt(() => client.answerWorkflow({ sessionId, runId: question.runId, key: question.key, value }));
		sending = null;
		sync();
	}

	const deadline = question.deadline ? new Date(question.deadline) : null;
	const choices = question.choices?.length
		? h(
				"div",
				{ class: "wf-run-choices" },
				question.choices.map((choice, index) => {
					const element = h(
						"button",
						{
							type: "button",
							"data-choice": choice,
							class: cn("wf-run-choice", index === 0 && "first"),
							onclick: () => void answer(choice),
						},
						choice,
					);
					choiceButtons.push(element);
					return element;
				}),
			)
		: h(
				"form",
				{
					class: "wf-run-form",
					onsubmit: (event: SubmitEvent) => {
						event.preventDefault();
						void answer(input.value);
					},
				},
				input,
				submit,
			);
	sync();
	return h(
		"div",
		{ class: "wf-run-question" },
		h(
			"div",
			{ class: "wf-run-question-head" },
			icon(MessageCircleQuestion, { class: "wf-run-accent" }),
			h(
				"div",
				{ class: "grow" },
				h("p", { class: "wf-run-question-text" }, question.question),
				deadline &&
					h("p", { class: "faint small" }, `Answer by ${deadline.toLocaleString()}, or the run is rolled back.`),
			),
		),
		choices,
	);
}

export type WorkflowRunCardView = View & { update(run: WorkflowRun): void };

/**
 * A workflow run as a live diagram. Keep it and update it as the run goes on: what the user opened or typed stays.
 */
export function workflowRunCard(sessionId: number): WorkflowRunCardView {
	const scope = new Scope();
	let run: WorkflowRun | undefined;
	let drawn = "";
	let showLogs = false;
	let width = 560;
	let question: { key: string; el: HTMLElement } | undefined;

	const head = h("div", { class: "wf-run-head" });
	const graph = h("div", { class: "wf-run-steps" });
	const questionSlot = h("div");
	const logs = h("div", { class: "wf-run-logs", hidden: true });
	const outcomeSlot = h("div");
	const el = h("div", { class: "wf-run" }, head, graph, questionSlot, logs, outcomeSlot);

	const observer = new ResizeObserver(([entry]) => {
		const next = Math.round(entry!.contentRect.width);
		if (next === width || !next) return;
		width = next;
		drawGraph();
	});
	observer.observe(graph);
	scope.add(() => observer.disconnect());

	// Drawn again only when the steps or the phase change: a redraw restarts the running step's pulse.
	let graphDrawn = "";
	function drawGraph() {
		if (!run) return;
		const signature = JSON.stringify([run.steps, run.phase, width]);
		if (signature === graphDrawn) return;
		graphDrawn = signature;
		const active = isActive(run.phase);
		if (run.steps.length >= 2 || (run.steps.length >= 1 && run.phase === "rolling_back"))
			fill(graph, stepGraph(run, width));
		else if (run.steps.length === 1) fill(graph, singleStep(run.steps[0]!));
		else fill(graph, h("p", { class: "wf-run-empty" }, active ? "Starting…" : "No steps ran."));
	}

	// The toggle and the list are made once; new lines are appended, so a reader scrolled into a live run's logs keeps
	// their place (and one at the end follows it).
	const logsToggle = h("button", {
		type: "button",
		class: "wf-run-logs-toggle",
		onclick: () => {
			showLogs = !showLogs;
			drawLogs();
		},
	});
	const logsList = h("div", { class: "wf-run-log-list scroll-thin", hidden: true });
	logs.append(logsToggle, logsList);
	let logsShown = 0;
	function drawLogs() {
		if (!run || run.logs.length === 0) {
			logs.hidden = true;
			logsList.replaceChildren();
			logsShown = 0;
			return;
		}
		logs.hidden = false;
		fill(
			logsToggle,
			icon(ChevronRight, { size: 3, class: cn("wf-run-chevron", showLogs && "open") }),
			`Logs (${run.logs.length})`,
		);
		logsList.hidden = !showLogs;
		if (run.logs.length < logsShown) {
			logsList.replaceChildren();
			logsShown = 0;
		}
		const atEnd = logsList.scrollHeight - logsList.scrollTop - logsList.clientHeight < 8;
		logsList.append(
			...run.logs.slice(logsShown).map((log) => h("div", { class: cn("wf-run-log", log.level) }, log.text)),
		);
		logsShown = run.logs.length;
		if (atEnd && showLogs) logsList.scrollTop = logsList.scrollHeight;
	}

	return {
		el,
		update(next) {
			run = next;
			const signature = JSON.stringify(next);
			if (signature === drawn) return;
			drawn = signature;
			fill(
				head,
				icon(Workflow, { class: "wf-run-accent" }),
				h("span", { class: "wf-run-name truncate" }, next.name),
				h("span", { class: "faint small" }, `run ${next.runId}`),
				phaseBadge(next.phase),
			);
			drawGraph();
			// The question stays as it is while it is asked, with what the user typed.
			const key = next.question ? `${next.question.runId}:${next.question.key}` : undefined;
			if (key !== question?.key) {
				question = next.question && key ? { key, el: questionBox(next.question, sessionId) } : undefined;
				fill(questionSlot, question?.el);
			}
			drawLogs();
			fill(outcomeSlot, outcome(next));
		},
		dispose: () => scope.dispose(),
	};
}
