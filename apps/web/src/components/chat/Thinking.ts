import { ChevronRight, Lightbulb } from "lucide";
import { cn, fill, h, icon } from "../../lib/dom.ts";
import { markdown } from "./Markdown.ts";

export type ThinkingProps = { text: string; redacted?: boolean | undefined; active: boolean };

/** A thinking block, collapsed by default; shimmers while the model is still thinking. Keeps its state across updates. */
export function thinking(): { el: HTMLElement; update(props: ThinkingProps): void } {
	let open = false;
	let props: ThinkingProps = { text: "", active: false };
	let drawn = "";
	const toggle = h("button", {
		type: "button",
		class: "thinking-toggle",
		onclick: () => {
			open = !open;
			draw(true);
		},
	});
	const body = h("div", { class: "thinking-body", hidden: true });
	const el = h("div", { class: "thinking" }, toggle, body);

	function draw(force = false) {
		const { text, redacted, active } = props;
		const signature = JSON.stringify([text, redacted, active, open]);
		if (!force && signature === drawn) return;
		drawn = signature;
		const empty = redacted === true && !text;
		const label = redacted ? "Thinking (redacted)" : active ? "Thinking…" : "Thought process";
		toggle.disabled = empty;
		toggle.setAttribute("aria-expanded", String(open));
		fill(
			toggle,
			icon(Lightbulb, { size: 3.5 }),
			h("span", { class: cn(active && "shimmer") }, label),
			!empty && icon(ChevronRight, { size: 3.5, class: cn("thinking-chevron", open && "open") }),
		);
		const show = open && Boolean(text);
		body.hidden = !show;
		if (show) fill(body, markdown(text));
		else body.replaceChildren();
	}

	return {
		el,
		update(next) {
			props = next;
			draw();
		},
	};
}
