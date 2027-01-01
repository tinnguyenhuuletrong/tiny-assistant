import { Check } from "lucide";
import { type Child, cn, h, icon } from "../../lib/dom.ts";
import { desktop } from "../../lib/media.ts";
import { onBack } from "../../lib/phone.ts";

export type MenuItem =
	| {
			kind?: "item";
			label: string;
			icon?: Child;
			hint?: string;
			/** A second, muted line under the label, wrapped. */
			description?: string;
			onSelect: () => void;
			danger?: boolean;
			checked?: boolean;
			disabled?: boolean;
	  }
	| { kind: "header"; label: string }
	| { kind: "separator" };

export type MenuOptions = { align?: "start" | "end"; minWidth?: number; maxWidth?: number };

const open = new WeakMap<HTMLElement, () => void>();

/**
 * A menu anchored to an element, or a sheet at the bottom on phones. Closed by a choice, a click outside, Escape, a resize, or its anchor leaving the page
 * (a redraw). Opening it again from the same anchor closes it instead (a toggle).
 */
export function openMenu(anchor: HTMLElement, items: readonly MenuItem[], options: MenuOptions = {}): () => void {
	const existing = open.get(anchor);
	if (existing) {
		existing();
		return () => {};
	}
	const { align = "start", minWidth = 200, maxWidth } = options;
	const close = () => {
		open.delete(anchor);
		anchor.removeAttribute("aria-expanded");
		document.removeEventListener("pointerdown", onPointer, true);
		document.removeEventListener("keydown", onKey, true);
		window.removeEventListener("resize", onResize);
		stopBack();
		clearInterval(anchorWatch);
		menu.remove();
		backdrop?.remove();
	};
	const sheet = !desktop.matches();
	const backdrop = sheet ? h("div", { class: "menu-backdrop", onclick: () => close() }) : undefined;
	// A sheet stays through the keyboard's coming and going; a menu beside its anchor would be left behind.
	const onResize = () => {
		if (!sheet || desktop.matches()) close();
	};
	const menu = h(
		"div",
		{
			class: cn("menu scroll-thin", sheet && "sheet"),
			role: "menu",
			// Measured with its width limit, so the placement below sees the height it will have.
			...(sheet
				? {}
				: {
						style: { visibility: "hidden", top: "0", left: "0", ...(maxWidth ? { maxWidth: `${maxWidth}px` } : {}) },
					}),
		},
		items.map((item) => {
			if (item.kind === "separator") return h("div", { class: "menu-separator" });
			if (item.kind === "header") return h("div", { class: "menu-header" }, item.label);
			return h(
				"button",
				{
					type: "button",
					role: item.checked === undefined ? "menuitem" : "menuitemradio",
					...(item.checked !== undefined ? { "aria-checked": String(item.checked) } : {}),
					class: cn("menu-item", item.danger && "danger"),
					disabled: item.disabled,
					onclick: () => {
						close();
						item.onSelect();
					},
				},
				item.icon !== undefined && h("span", { class: "menu-icon" }, item.icon),
				item.description
					? h(
							"span",
							{ class: "menu-label" },
							h("span", { class: "truncate" }, item.label),
							h("span", { class: "menu-description" }, item.description),
						)
					: h("span", { class: "menu-label truncate" }, item.label),
				item.hint && h("span", { class: "menu-hint" }, item.hint),
				item.checked && icon(Check, { class: "menu-check" }),
			);
		}),
	);
	const onPointer = (event: PointerEvent) => {
		const target = event.target as Node;
		// The backdrop closes on the click, which would else land on what is under it.
		if (menu.contains(target) || target === backdrop) return;
		// A click on the anchor toggles: its own handler closes the menu.
		if (anchor.contains(target)) return;
		close();
	};
	const onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
			return;
		}
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
		if (buttons.length === 0) return;
		const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
		const next = event.key === "ArrowDown" ? index + 1 : index - 1;
		buttons[(next + buttons.length) % buttons.length]?.focus();
	};
	/** Once it has a size: below the anchor if it fits there, else on the side with more room. */
	const place = () => {
		const rect = anchor.getBoundingClientRect();
		const margin = 8;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const width = Math.min(Math.max(menu.offsetWidth, minWidth), maxWidth ?? Number.POSITIVE_INFINITY, vw - margin * 2);
		const below = vh - rect.bottom - margin;
		const above = rect.top - margin;
		const placeBelow = below >= menu.scrollHeight || below >= above;
		const maxHeight = Math.max(120, (placeBelow ? below : above) - 4);
		let left = align === "end" ? rect.right - width : rect.left;
		left = Math.min(Math.max(margin, left), vw - width - margin);
		Object.assign(menu.style, {
			visibility: "",
			left: `${left}px`,
			minWidth: `${width}px`,
			maxWidth: `${width}px`,
			maxHeight: `${maxHeight}px`,
			...(placeBelow ? { top: `${rect.bottom + 4}px` } : { top: "", bottom: `${vh - rect.top + 4}px` }),
		});
	};
	if (backdrop) document.body.append(backdrop);
	document.body.append(menu);
	const stopBack = onBack(close);
	if (!sheet) place();
	// A long list opens at the current choice.
	menu.querySelector<HTMLElement>('[aria-checked="true"]')?.scrollIntoView({ block: "nearest" });
	document.addEventListener("pointerdown", onPointer, true);
	document.addEventListener("keydown", onKey, true);
	window.addEventListener("resize", onResize);
	const anchorWatch = setInterval(() => {
		if (!anchor.isConnected) close();
	}, 250);
	open.set(anchor, close);
	anchor.setAttribute("aria-expanded", "true");
	return close;
}
