import { X } from "lucide";
import { type Child, cn, h, icon } from "../../lib/dom.ts";
import { onBack } from "../../lib/phone.ts";

export type DialogHandle = {
	/** The scrolling body: fill it, or redraw it as state changes. */
	body: HTMLElement;
	/** The footer, when one was asked for. */
	footer: HTMLElement | undefined;
	close(): void;
};

/**
 * A modal: a bottom sheet on phones, a centered card on larger screens. Escape, the backdrop, and the close button
 * close it; `onClose` runs once, however it closed.
 */
export function openDialog(options: {
	title: Child;
	body?: Child;
	footer?: Child | true;
	class?: string;
	/** Hide the header (the body brings its own, e.g. a search field). */
	bare?: boolean;
	/** Align to the top on desktop (command palette) instead of centering. */
	top?: boolean;
	onClose?: () => void;
}): DialogHandle {
	let closed = false;
	// Focus goes back where it was when the dialog closes (the button that opened it, the message box).
	const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const close = () => {
		if (closed) return;
		closed = true;
		document.removeEventListener("keydown", onKey);
		stopBack();
		root.remove();
		options.onClose?.();
		if (opener?.isConnected && !document.querySelector(".dialog-root")) opener.focus({ preventScroll: true });
	};
	const onKey = (event: KeyboardEvent) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		close();
	};
	const body = h("div", { class: "dialog-body scroll-thin" }, options.body);
	const footer = options.footer
		? h("div", { class: "dialog-footer" }, options.footer === true ? null : options.footer)
		: undefined;
	const root = h(
		"div",
		{ class: cn("dialog-root", options.top && "dialog-top") },
		h("button", { type: "button", class: "dialog-backdrop", "aria-label": "Close", tabindex: -1, onclick: close }),
		h(
			"div",
			{ class: cn("dialog", options.class), role: "dialog", "aria-modal": "true" },
			!options.bare &&
				h(
					"div",
					{ class: "dialog-header" },
					h("h2", null, options.title),
					h("button", { type: "button", class: "icon-btn", "aria-label": "Close", onclick: close }, icon(X)),
				),
			body,
			footer,
		),
	);
	document.addEventListener("keydown", onKey);
	document.body.append(root);
	const stopBack = onBack(close);
	return { body, footer, close };
}
