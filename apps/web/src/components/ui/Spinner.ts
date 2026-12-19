import { LoaderCircle } from "lucide";
import { cn, h, icon } from "../../lib/dom.ts";

export function spinner(size = 4, extra?: string): SVGElement {
	return icon(LoaderCircle, { size, class: cn("spin", extra) });
}

/** Three pulsing dots: the model is about to say something. */
export function typingDots(): HTMLElement {
	return h(
		"span",
		{ class: "typing-dots", role: "status", "aria-label": "Working" },
		[0, 150, 300].map((delay) => h("span", { style: { animationDelay: `${delay}ms` } })),
	);
}
