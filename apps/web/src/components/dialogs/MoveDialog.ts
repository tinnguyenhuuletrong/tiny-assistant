import type { SessionInfo } from "@tiny/core";
import { Check, Folder, FolderPlus, MessageSquare } from "lucide";
import { client } from "../../lib/client.ts";
import { type Child, h, icon } from "../../lib/dom.ts";
import { attempt } from "../../lib/toast.ts";
import { ui } from "../../lib/ui.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";

/** Move a chat to a project, or out of one. */
export function openMoveDialog(session: SessionInfo): DialogHandle {
	const projects = client.state?.projects ?? [];
	const move = async (projectId: string | null) => {
		dialog.close();
		if (projectId !== session.projectId) await attempt(() => client.updateSession(session.id, { projectId }));
	};
	const row = (label: string, sub: string | null, glyph: Child, projectId: string | null) =>
		h(
			"button",
			{ type: "button", class: "dialog-row", onclick: () => void move(projectId) },
			h("span", { class: "muted" }, glyph),
			h(
				"span",
				{ class: "grow" },
				h("span", { class: "truncate block" }, label),
				sub && h("span", { class: "truncate block faint small" }, sub),
			),
			(session.projectId ?? null) === projectId && icon(Check, { class: "accent-text" }),
		);
	const dialog = openDialog({
		title: `Move “${session.title || "chat"}”`,
		body: h(
			"div",
			{ class: "dialog-list" },
			row("No project", "A plain chat", icon(MessageSquare), null),
			projects.map((project) => row(project.name, project.path, icon(Folder), project.id)),
			h(
				"button",
				{
					type: "button",
					class: "dialog-row muted",
					onclick: () => {
						dialog.close();
						ui.openAddProject();
					},
				},
				icon(FolderPlus),
				"Add project…",
			),
		),
	});
	return dialog;
}
