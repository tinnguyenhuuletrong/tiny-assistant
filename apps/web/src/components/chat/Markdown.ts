/** Markdown as an element: the HTML of `lib/markdown.ts`, and a copy button on each code block. */
import { cn } from "../../lib/dom.ts";
import { markdownHtml } from "../../lib/markdown.ts";
import { copyButton } from "../ui/CopyButton.ts";

/** Finished texts are parsed once: a chat that is drawn again does not parse its old messages again. */
const rendered = new Map<string, string>();
const KEEP = 300;

function html(text: string, streaming: boolean): string {
	const known = rendered.get(text);
	if (known !== undefined) return known;
	const out = markdownHtml(text);
	if (!streaming) {
		if (rendered.size >= KEEP) rendered.delete(rendered.keys().next().value!);
		rendered.set(text, out);
	}
	return out;
}

/** Markdown as an element; `streaming` shows the caret after it. */
export function markdown(text: string, options: { streaming?: boolean; class?: string } = {}): HTMLElement {
	const root = document.createElement("div");
	root.className = cn("markdown", options.streaming && "streaming", options.class);
	root.innerHTML = html(text, options.streaming === true);
	for (const block of root.querySelectorAll<HTMLElement>(".code-block")) {
		const pre = block.querySelector("pre");
		block.querySelector(".code-block-head")?.append(copyButton(() => pre?.textContent ?? "", { showLabel: true }));
	}
	return root;
}
