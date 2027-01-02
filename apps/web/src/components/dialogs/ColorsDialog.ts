import { h } from "../../lib/dom.ts";
import { palette, PALETTES, pickPalette } from "../../lib/palette.ts";
import { buddy } from "../ui/Buddy.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";

/** Pick the app's colors. Each choice is drawn in its own palette, and shows at once behind the dialog. */
export function openColorsDialog(): DialogHandle {
	const choices = PALETTES.map(({ id, name }) =>
		h(
			"label",
			{ class: "palette", "data-palette": id },
			h("input", {
				type: "radio",
				name: "palette",
				value: id,
				checked: id === palette(),
				onchange: () => pickPalette(id),
			}),
			buddy({ size: 48 }),
			h("span", { class: "palette-name" }, name),
			h("span", { class: "palette-action" }),
		),
	);
	return openDialog({
		title: "Colors",
		body: h(
			"div",
			{ class: "palettes-body" },
			h("div", { class: "palettes", role: "radiogroup", "aria-label": "Colors" }, choices),
			h("p", { class: "muted small" }, "Saved on this device. Light or dark follows your system."),
		),
	});
}
