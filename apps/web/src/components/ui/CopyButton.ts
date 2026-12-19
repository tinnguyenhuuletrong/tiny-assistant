import { Check, Copy } from "lucide";
import { copyText } from "../../lib/clipboard.ts";
import { cn, fill, h, icon } from "../../lib/dom.ts";

export function copyButton(
	getText: () => string,
	options: { label?: string; showLabel?: boolean; class?: string } = {},
): HTMLButtonElement {
	const label = options.label ?? "Copy";
	const draw = (copied: boolean) =>
		fill(
			element,
			icon(copied ? Check : Copy, { size: 3.5 }),
			options.showLabel && h("span", null, copied ? "Copied" : label),
		);
	const element = h("button", {
		type: "button",
		class: cn("copy-btn", options.class),
		"aria-label": label,
		title: label,
		onclick: async (event: MouseEvent) => {
			event.stopPropagation();
			if (await copyText(getText())) {
				draw(true);
				setTimeout(() => draw(false), 1500);
			}
		},
	});
	draw(false);
	return element;
}
