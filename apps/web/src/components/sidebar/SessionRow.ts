import type { SessionInfo } from "@tiny/core";
import { Archive, ArchiveRestore, Ellipsis, FolderInput, Pencil, Pin, PinOff, Trash2, Workflow } from "lucide";
import { client } from "../../lib/client.ts";
import { append, h, icon } from "../../lib/dom.ts";
import { withoutWorkflowMark } from "../../lib/format.ts";
import { hrefFor, navigate } from "../../lib/router.ts";
import { attempt } from "../../lib/toast.ts";
import { openMenu } from "../ui/Menu.ts";
import { spinner } from "../ui/Spinner.ts";

export type SessionRowOptions = {
	active: boolean;
	onNavigate: () => void;
	onMove: (session: SessionInfo) => void;
	/** Renaming started (`true`) or ended (`false`): the sidebar holds its redraws meanwhile, so the input stays. */
	onRenaming: (renaming: boolean) => void;
};

/** One chat in the sidebar: its link, whether it works or waits for you, and its menu. */
export function sessionRow(session: SessionInfo, options: SessionRowOptions): HTMLElement {
	const title =
		(session.workflow ? withoutWorkflowMark(session.title) : session.title) || session.preview || "New chat";
	const row = h("div", { class: ["sidebar-row", options.active && "active"] });

	const rename = () => {
		options.onRenaming(true);
		let done = false;
		const commit = (value: string | null) => {
			if (done) return;
			done = true;
			const next = value?.trim();
			if (next && next !== session.title) void attempt(() => client.updateSession(session.id, { title: next }));
			options.onRenaming(false);
		};
		const input = h("input", {
			class: "sidebar-rename",
			value: session.title,
			onfocus: () => input.select(),
			onblur: () => commit(input.value),
			onkeydown: (event: KeyboardEvent) => {
				// Enter that ends an IME composition (Vietnamese, Japanese, ...) is not a commit.
				if (event.key === "Enter" && !event.isComposing) commit(input.value);
				if (event.key === "Escape") commit(null);
			},
		});
		row.replaceChildren(input);
		input.focus();
	};

	const remove = () => {
		if (!window.confirm(`Delete “${title}”? This cannot be undone.`)) return;
		void attempt(async () => {
			await client.deleteSession(session.id);
			if (options.active) navigate({ name: "home" }, { replace: true });
		});
	};

	const menuButton: HTMLButtonElement = h(
		"button",
		{
			type: "button",
			class: "sidebar-row-menu",
			"aria-label": "Chat options",
			onclick: () =>
				openMenu(
					menuButton,
					[
						{ label: "Rename", icon: icon(Pencil), onSelect: rename },
						{
							label: session.pinned ? "Unpin" : "Pin",
							icon: icon(session.pinned ? PinOff : Pin),
							onSelect: () => void attempt(() => client.updateSession(session.id, { pinned: !session.pinned })),
						},
						{ label: "Move to project…", icon: icon(FolderInput), onSelect: () => options.onMove(session) },
						{
							label: session.archived ? "Unarchive" : "Archive",
							icon: icon(session.archived ? ArchiveRestore : Archive),
							onSelect: () => void attempt(() => client.updateSession(session.id, { archived: !session.archived })),
						},
						{ kind: "separator" },
						{ label: "Delete", icon: icon(Trash2), danger: true, onSelect: remove },
					],
					{ align: "end" },
				),
		},
		icon(Ellipsis),
	);

	append(
		row,
		h(
			"a",
			{
				class: "sidebar-row-link",
				href: hrefFor({ name: "session", id: session.id }),
				title,
				onclick: options.onNavigate,
			},
			session.workflow && icon(Workflow, { size: 3.5, class: "faint" }),
			h("span", { class: "truncate" }, title),
		),
		session.waitingForInput
			? h("span", { class: "sidebar-needs-you", title: "A workflow is waiting for your answer" }, "needs you")
			: session.busy && h("span", { class: "sidebar-busy", title: "Working" }, spinner(3.5)),
		menuButton,
	);
	return row;
}
