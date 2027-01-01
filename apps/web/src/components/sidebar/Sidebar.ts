/**
 * The sidebar: the app's name, the main actions, and the chats grouped as pinned, by project, plain chats, and
 * archived. It draws itself from the server state and the route; a group's collapsed state is kept in storage.
 */
import type { ProjectInfo, ServerState, SessionInfo } from "@tiny/core";
import {
	ChevronRight,
	Ellipsis,
	Folder,
	FolderOpen,
	FolderPlus,
	KeyRound,
	Palette,
	PanelLeftClose,
	Pencil,
	Plug,
	Plus,
	Search,
	Trash2,
	Workflow,
	X,
} from "lucide";
import { client } from "../../lib/client.ts";
import { type Child, fill, h, icon, Scope, type View } from "../../lib/dom.ts";
import { onRoute, route } from "../../lib/router.ts";
import { KEYS, load, save } from "../../lib/storage.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { ui } from "../../lib/ui.ts";
import { openMoveDialog } from "../dialogs/MoveDialog.ts";
import { pageIsOld } from "../dialogs/UpdateDialog.ts";
import { buddy } from "../ui/Buddy.ts";
import { iconButton } from "../ui/Button.ts";
import { openMenu } from "../ui/Menu.ts";
import { sessionRow } from "./SessionRow.ts";

const PROJECT_PREVIEW = 5;
const DEFAULT_COLLAPSED: Record<string, boolean> = { archived: true };

const byRecent = (a: SessionInfo, b: SessionInfo) => b.updatedAt - a.updatedAt;

/** The chats, grouped as the sidebar shows them. */
function groupsOf(state: ServerState | undefined) {
	const sessions = state?.sessions ?? [];
	const projects = state?.projects ?? [];
	const projectIds = new Set(projects.map((project) => project.id));
	const live = sessions.filter((session) => !session.archived).sort(byRecent);
	const byProject = new Map<string, SessionInfo[]>();
	const chats: SessionInfo[] = [];
	for (const session of live) {
		if (session.pinned) continue;
		if (session.projectId && projectIds.has(session.projectId)) {
			const list = byProject.get(session.projectId) ?? [];
			list.push(session);
			byProject.set(session.projectId, list);
		} else chats.push(session);
	}
	const recency = (project: ProjectInfo) => Math.max(project.createdAt, byProject.get(project.id)?.[0]?.updatedAt ?? 0);
	return {
		pinned: live.filter((session) => session.pinned),
		projects: [...projects].sort((a, b) => recency(b) - recency(a)),
		byProject,
		chats,
		archived: sessions.filter((session) => session.archived).sort(byRecent),
	};
}

function navButton(options: {
	icon: Child;
	label: string;
	hint?: string;
	/** Something that needs attention. */
	status?: string | undefined;
	onClick: () => void;
}): HTMLElement {
	return h(
		"button",
		{ type: "button", class: "sidebar-nav-btn", onclick: options.onClick },
		h("span", { class: "sidebar-nav-icon" }, options.icon),
		h("span", { class: "grow" }, options.label),
		options.hint && h("span", { class: "sidebar-nav-hint" }, options.hint),
		options.status && h("span", { class: "sidebar-nav-status" }, options.status),
	);
}

function groupHeader(options: {
	label: string;
	icon?: Child;
	collapsed: boolean;
	onToggle: () => void;
	actions?: Child;
	title?: string;
}): HTMLElement {
	return h(
		"div",
		{ class: "sidebar-group-header" },
		h(
			"button",
			{
				type: "button",
				class: "sidebar-group-toggle",
				"aria-expanded": String(!options.collapsed),
				title: options.title,
				onclick: options.onToggle,
			},
			icon(ChevronRight, { size: 3.5, class: options.collapsed ? "chevron" : "chevron open" }),
			options.icon,
			h("span", { class: "truncate" }, options.label),
		),
		options.actions !== undefined && h("div", { class: "sidebar-group-actions" }, options.actions),
	);
}

function projectMenuButton(project: ProjectInfo): HTMLElement {
	const button: HTMLButtonElement = iconButton(
		"Project options",
		Ellipsis,
		() =>
			openMenu(
				button,
				[
					{ kind: "header", label: project.path },
					{
						label: "Rename",
						icon: icon(Pencil),
						onSelect: () => {
							const name = window.prompt("Project name", project.name)?.trim();
							if (name && name !== project.name) void attempt(() => client.updateProject(project.id, { name }));
						},
					},
					{
						label: "Remove project",
						icon: icon(Trash2),
						danger: true,
						onSelect: () => {
							if (window.confirm(`Remove “${project.name}”? Its folder on disk is left untouched.`))
								void attempt(() => client.deleteProject(project.id));
						},
					},
				],
				{ align: "end" },
			),
		{ size: 3.5, class: "sidebar-small-btn" },
	);
	return button;
}

export function sidebar(options: { mobile: boolean; onNavigate: () => void; onHide: () => void }): View {
	const scope = new Scope();
	let collapsedGroups = load<Record<string, boolean>>(KEYS.collapsedGroups, {});
	const expanded: Record<string, boolean> = {};
	let renaming = false;
	let drawnState: ServerState | undefined;
	let drawnStatus: string | undefined;

	const isCollapsed = (id: string) => collapsedGroups[id] ?? DEFAULT_COLLAPSED[id] ?? false;
	const toggle = (id: string) => {
		collapsedGroups = { ...collapsedGroups, [id]: !isCollapsed(id) };
		save(KEYS.collapsedGroups, collapsedGroups);
		drawList();
	};
	const newChat = (projectId?: string | null) => {
		ui.newChat(projectId);
		options.onNavigate();
	};

	const nav = h("nav", { class: "sidebar-nav" });
	const list = h("div", { class: "sidebar-list scroll-thin" });
	const footer = h("div", { class: "sidebar-footer" });
	const start = h("button", { type: "button", class: "sidebar-new", onclick: () => newChat() }, icon(Plus), "New chat");
	const el = h(
		"aside",
		{ class: "sidebar pt-safe" },
		h(
			"div",
			{ class: "sidebar-top" },
			h("button", { type: "button", class: "sidebar-brand", onclick: () => newChat() }, buddy({ size: 36 }), "tiny"),
			iconButton(
				options.mobile ? "Close sidebar" : "Collapse sidebar",
				options.mobile ? X : PanelLeftClose,
				options.onHide,
				{
					size: 5,
				},
			),
		),
		!options.mobile && start,
		list,
		h("div", { class: "sidebar-bottom pb-safe" }, nav, options.mobile && start, footer),
	);

	const drawNav = () => {
		const mcp = client.state?.mcp ?? [];
		const mcpDown = mcp.filter((server) => server.state === "failed" || server.state === "sign-in").length;
		fill(
			nav,
			navButton({ icon: icon(Search), label: "Search", hint: "⌘K", onClick: () => ui.openSearch() }),
			navButton({ icon: icon(Workflow), label: "Workflows", onClick: () => ui.openWorkflows() }),
			mcp.length > 0 &&
				navButton({
					icon: icon(Plug),
					label: options.mobile ? "MCP" : "MCP servers",
					status: mcpDown > 0 ? `${mcpDown} not connected` : undefined,
					onClick: () => ui.openMcp(),
				}),
			navButton({ icon: icon(KeyRound), label: "Accounts", onClick: () => ui.openAccounts() }),
			navButton({ icon: icon(Palette), label: "Colors", onClick: () => ui.openColors() }),
		);
	};

	// Each chat's row, kept while the chat's data stays the same; a changed row replaces itself in place. A streaming chat
	// changes often, and a list rebuilt each time would lose the hover, the focus, and an open menu's row.
	const drawnRows = new Map<number, { signature: string; el: HTMLElement }>();
	let activeId: number | null = null;
	const rowFor = (session: SessionInfo): HTMLElement => {
		const signature = JSON.stringify([session, session.id === activeId]);
		const drawn = drawnRows.get(session.id);
		if (drawn?.signature === signature) return drawn.el;
		const el = sessionRow(session, {
			active: session.id === activeId,
			onNavigate: options.onNavigate,
			onMove: (target) => openMoveDialog(target),
			onRenaming: (value) => {
				renaming = value;
				if (!value) drawList(true);
			},
		});
		if (drawn?.el.isConnected) drawn.el.replaceWith(el);
		drawnRows.set(session.id, { signature, el });
		return el;
	};

	// What the list's layout was drawn from: which chats sit where, not what each row says. The server state changes for
	// other reasons too (MCP, models), and those leave it be.
	let drawnFrom = "";
	const drawList = (force = false) => {
		// A rename in progress keeps its input: the list draws again when it ends.
		if (renaming) return;
		const state = client.state;
		const current = route();
		activeId = current.name === "session" ? current.id : null;
		const groups = groupsOf(state);
		const ids = (sessions: SessionInfo[]) => sessions.map((session) => session.id);
		const from = JSON.stringify([
			ids(groups.pinned),
			ids(groups.chats),
			ids(groups.archived),
			groups.projects.map((project) => [
				project.id,
				project.name,
				project.path,
				ids(groups.byProject.get(project.id) ?? []),
			]),
			collapsedGroups,
			expanded,
		]);
		if (from === drawnFrom && !force) {
			for (const session of state?.sessions ?? []) if (drawnRows.get(session.id)?.el.isConnected) rowFor(session);
			return;
		}
		drawnFrom = from;
		const live = new Set((state?.sessions ?? []).map((session) => session.id));
		for (const id of drawnRows.keys()) if (!live.has(id)) drawnRows.delete(id);
		const rows = (sessions: SessionInfo[]) => sessions.map(rowFor);
		const empty = () => h("div", { class: "sidebar-empty" }, "No chats yet");

		fill(
			list,
			groups.pinned.length > 0 &&
				h(
					"section",
					null,
					groupHeader({ label: "Pinned", collapsed: isCollapsed("pinned"), onToggle: () => toggle("pinned") }),
					!isCollapsed("pinned") && h("div", { class: "sidebar-rows" }, rows(groups.pinned)),
				),
			h(
				"section",
				null,
				h(
					"div",
					{ class: "sidebar-projects-header" },
					h("span", null, "Projects"),
					iconButton("Add project", FolderPlus, () => ui.openAddProject(), { size: 3.5, class: "sidebar-small-btn" }),
				),
				groups.projects.length === 0 &&
					h(
						"button",
						{ type: "button", class: "sidebar-hint-btn", onclick: () => ui.openAddProject() },
						"Add a folder as a project to work in it.",
					),
				h(
					"div",
					{ class: "sidebar-projects" },
					groups.projects.map((project) => {
						const id = `p:${project.id}`;
						const collapsed = isCollapsed(id);
						const sessions = groups.byProject.get(project.id) ?? [];
						const showAll = expanded[id] ?? false;
						const visible = showAll ? sessions : sessions.slice(0, PROJECT_PREVIEW);
						return h(
							"div",
							null,
							groupHeader({
								label: project.name,
								title: project.path,
								icon: icon(collapsed ? Folder : FolderOpen, { size: 3.5 }),
								collapsed,
								onToggle: () => toggle(id),
								actions: [
									iconButton(`New chat in ${project.name}`, Plus, () => newChat(project.id), {
										size: 3.5,
										class: "sidebar-small-btn",
									}),
									projectMenuButton(project),
								],
							}),
							!collapsed &&
								h(
									"div",
									{ class: "sidebar-project-rows" },
									visible.length === 0 && empty(),
									rows(visible),
									sessions.length > PROJECT_PREVIEW &&
										h(
											"button",
											{
												type: "button",
												class: "sidebar-more",
												onclick: () => {
													expanded[id] = !showAll;
													drawList();
												},
											},
											showAll ? "Show less" : `Show ${sessions.length - PROJECT_PREVIEW} more`,
										),
								),
						);
					}),
				),
			),
			h(
				"section",
				null,
				groupHeader({
					label: "Chats",
					collapsed: isCollapsed("chats"),
					onToggle: () => toggle("chats"),
					actions: iconButton("New chat without a project", Plus, () => newChat(null), {
						size: 3.5,
						class: "sidebar-small-btn",
					}),
				}),
				!isCollapsed("chats") &&
					h("div", { class: "sidebar-rows" }, groups.chats.length === 0 && empty(), rows(groups.chats)),
			),
			groups.archived.length > 0 &&
				h(
					"section",
					null,
					groupHeader({
						label: `Archived (${groups.archived.length})`,
						collapsed: isCollapsed("archived"),
						onToggle: () => toggle("archived"),
					}),
					!isCollapsed("archived") && h("div", { class: "sidebar-rows archived" }, rows(groups.archived)),
				),
		);
	};

	const drawFooter = () => {
		const connection = client.status;
		const update = client.state?.update;
		const old = pageIsOld();
		fill(
			footer,
			h("span", { class: ["sidebar-dot", connection] }),
			h("span", null, connection === "open" ? "Connected" : connection === "connecting" ? "Connecting…" : "Offline"),
			client.state?.version && h("span", { class: "sidebar-version" }, `v${client.state.version}`),
			update?.commit &&
				h(
					"button",
					{
						type: "button",
						class: ["sidebar-update", old && "ready"],
						title: old ? "tiny was updated: reload to get the new app" : `Version ${update.commit.slice(0, 7)}`,
						onclick: () => (old ? location.reload() : ui.openUpdate()),
					},
					old ? "Reload" : update.running ? "Updating…" : "Update",
				),
		);
	};

	const draw = () => {
		if (client.state !== drawnState) {
			drawnState = client.state;
			drawNav();
			drawList();
			drawFooter();
		}
		if (client.status !== drawnStatus) {
			drawnStatus = client.status;
			drawFooter();
		}
	};
	scope.add(watchClient(draw));
	scope.add(onRoute(() => drawList()));
	draw();
	return { el, dispose: () => scope.dispose() };
}
