import { CircleAlert, Info, X } from "lucide";
import { fill, h, icon } from "../../lib/dom.ts";
import { currentToasts, dismissToast, onToasts } from "../../lib/toast.ts";

/** The toasts, top center, above everything. Mounted once by the app. */
export function mountToasts(): void {
	const host = h("div", { class: "toasts" });
	document.body.append(host);
	const draw = () =>
		fill(
			host,
			currentToasts().map((toast) =>
				h(
					"div",
					{ class: ["toast", toast.level === "error" && "toast-error"], role: "status" },
					icon(toast.level === "error" ? CircleAlert : Info, { class: "toast-icon" }),
					h("p", null, toast.text),
					h(
						"button",
						{ type: "button", class: "toast-close", "aria-label": "Dismiss", onclick: () => dismissToast(toast.id) },
						icon(X, { size: 3.5 }),
					),
				),
			),
		);
	onToasts(draw);
	draw();
}
