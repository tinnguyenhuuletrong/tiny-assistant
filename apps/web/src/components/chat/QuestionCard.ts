import type { AgentQuestion } from "@tiny/core";
import { MessageCircleQuestion, Send } from "lucide";
import { client } from "../../lib/client.ts";
import { cn, h, icon } from "../../lib/dom.ts";
import { attempt } from "../../lib/toast.ts";
import { markdown } from "./Markdown.ts";

/**
 * What a vendor CLI asks in the middle of its turn: each question with its options and a field for another answer. A
 * single question is answered by a click on its option; else the choices are sent together.
 */
export function questionCard(question: AgentQuestion, sessionId: number): HTMLElement {
	const quick = question.questions.length === 1 && !question.questions[0]!.multiSelect;
	const answers = new Map<string, string>();
	let sending = false;

	async function send() {
		if (sending || answers.size < question.questions.length) return;
		sending = true;
		sync();
		await attempt(() => client.answerQuestion(sessionId, question.id, Object.fromEntries(answers)));
		sending = false;
		sync();
	}

	const submit = h(
		"button",
		{ type: "submit", class: "wf-run-send" },
		icon(Send, { size: 3.5 }),
		question.questions.length === 1 ? " Answer" : " Send answers",
	);
	const sections = question.questions.map((item) => {
		const chosen = new Set<string>();
		const input = h("input", {
			class: "wf-run-answer",
			placeholder: item.options.length > 0 ? "Or type another answer" : "Your answer",
			"aria-label": `Your answer: ${item.question}`,
			oninput: () => {
				if (!item.multiSelect && input.value.trim()) chosen.clear();
				update();
			},
		});
		const buttons = item.options.map(({ label, description }) => {
			const element = h(
				"button",
				{
					type: "button",
					class: cn("wf-run-choice", "question-option"),
					onclick: () => {
						if (item.multiSelect && chosen.has(label)) chosen.delete(label);
						else {
							if (!item.multiSelect) {
								chosen.clear();
								input.value = "";
							}
							chosen.add(label);
						}
						update();
						if (quick) void send();
					},
				},
				h("span", null, label),
				description && h("span", { class: "question-option-note" }, description),
			);
			return { label, element };
		});
		const update = () => {
			const answer = [...chosen, ...(input.value.trim() ? [input.value.trim()] : [])].join(", ");
			if (answer) answers.set(item.question, answer);
			else answers.delete(item.question);
			sync();
		};
		return {
			sync: () => {
				input.disabled = sending;
				for (const { label, element } of buttons) {
					element.disabled = sending;
					element.setAttribute("aria-pressed", String(chosen.has(label)));
				}
			},
			el: h(
				"div",
				{ class: "question-item" },
				item.header && h("p", { class: "faint small" }, item.header),
				h("p", { class: "wf-run-question-text" }, item.question),
				item.options.length > 0 &&
					h(
						"div",
						{ class: "question-options" },
						buttons.map(({ element }) => element),
					),
				input,
			),
		};
	});
	const sync = () => {
		submit.disabled = sending || answers.size < question.questions.length;
		for (const section of sections) section.sync();
	};
	sync();

	return h(
		"form",
		{
			class: "wf-run-question question-card",
			onsubmit: (event: SubmitEvent) => {
				event.preventDefault();
				void send();
			},
		},
		h(
			"div",
			{ class: "wf-run-question-head" },
			icon(MessageCircleQuestion, { class: "wf-run-accent" }),
			h("p", { class: "wf-run-question-text grow" }, question.title),
		),
		question.detail && h("div", { class: "question-detail scroll-thin" }, markdown(question.detail)),
		sections.map(({ el }) => el),
		h("div", { class: "question-send" }, submit),
	);
}
