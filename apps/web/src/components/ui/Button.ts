import type { IconNode } from "lucide";
import { type Child, cn, h, icon, type Props } from "../../lib/dom.ts";

export type Variant = "primary" | "secondary" | "ghost" | "danger";

/** A text button: `button({ variant: "primary", onclick }, "Run")`. */
export function button(props: Props & { variant?: Variant }, ...children: Child[]): HTMLButtonElement {
	const { variant = "secondary", class: extra, ...rest } = props;
	return h(
		"button",
		{ type: "button", ...rest, class: cn("btn", `btn-${variant}`, ...(Array.isArray(extra) ? extra : [extra])) },
		...children,
	);
}

/** A square button with an icon; `label` is its tooltip and accessible name. */
export function iconButton(
	label: string,
	node: IconNode,
	onclick: (event: MouseEvent) => void,
	props: Props & { size?: number } = {},
): HTMLButtonElement {
	const { size = 4, class: extra, ...rest } = props;
	return h(
		"button",
		{
			type: "button",
			"aria-label": label,
			title: label,
			onclick,
			...rest,
			class: cn("icon-btn", ...(Array.isArray(extra) ? extra : [extra])),
		},
		icon(node, { size }),
	);
}
