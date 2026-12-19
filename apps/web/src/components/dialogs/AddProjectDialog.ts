import type { DirListing, ProjectInfo } from "@tiny/core";
import { ChevronRight, CornerLeftUp, Folder, FolderPlus, HardDrive } from "lucide";
import { client } from "../../lib/client.ts";
import { fill, h, icon } from "../../lib/dom.ts";
import { basename } from "../../lib/format.ts";
import { attempt } from "../../lib/toast.ts";
import { button } from "../ui/Button.ts";
import { type DialogHandle, openDialog } from "../ui/Dialog.ts";
import { spinner } from "../ui/Spinner.ts";

function separatorOf(path: string): string {
	return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

function joinPath(dir: string, name: string): string {
	const sep = separatorOf(dir);
	return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/** Breadcrumb segments with the path each one opens. */
function crumbs(path: string): { label: string; path: string }[] {
	const sep = separatorOf(path);
	const parts = path.split(sep).filter(Boolean);
	const out: { label: string; path: string }[] = [];
	const absolute = path.startsWith(sep);
	if (absolute) out.push({ label: sep, path: sep });
	let current = "";
	for (const [index, part] of parts.entries()) {
		current = index === 0 && !absolute ? part : `${current}${sep}${part}`;
		out.push({ label: part, path: index === 0 && !absolute ? `${part}${sep}` : current });
	}
	return out;
}

/** Browse the daemon's filesystem and register a folder as a project. */
export function openAddProjectDialog(onCreated: (project: ProjectInfo) => void): DialogHandle {
	let listing: DirListing | null = null;
	let loading = true;
	let error: string | null = null;
	let showHidden = false;
	let busy = false;
	let request = 0;

	// Inputs live across redraws, so what is typed stays put.
	const nameInput = h("input", { class: "input grow" });
	const filterInput = h("input", { class: "input grow", placeholder: "Filter folders", oninput: () => drawList() });
	const newFolderInput = h("input", {
		class: "input grow",
		placeholder: "New folder name",
		oninput: () => syncCreate(),
	});
	const createButton = button({ type: "submit", variant: "primary" }, "Create project");
	const syncCreate = () => {
		createButton.disabled = !newFolderInput.value.trim() || busy;
	};
	let newFolderOpen = false;

	const header = h("div", { class: "dialog-sticky dialog-stack" });
	const list = h("div", { class: "dialog-list folder-list" });
	const footerBox = h("div", { class: "dialog-stack" });

	const existing = () =>
		listing ? client.state?.projects.find((project) => project.path === listing?.path) : undefined;

	const open = async (path?: string) => {
		const id = ++request;
		loading = true;
		error = null;
		drawList();
		try {
			const next = await client.listDir(path);
			if (id !== request) return;
			listing = next;
			nameInput.value = basename(next.path);
			filterInput.value = "";
		} catch (failure) {
			if (id !== request) return;
			error = failure instanceof Error ? failure.message : String(failure);
		} finally {
			if (id === request) loading = false;
		}
		draw();
	};

	const create = async (path: string, projectName: string, createFolder: boolean) => {
		busy = true;
		drawFooter();
		syncCreate();
		const project = await attempt(() =>
			client.createProject({ path, name: projectName.trim() || basename(path), create: createFolder || undefined }),
		);
		busy = false;
		drawFooter();
		syncCreate();
		if (project) onCreated(project);
	};

	const drawHeader = () => {
		if (!listing) return fill(header);
		const current = listing;
		const all = crumbs(current.path);
		fill(
			header,
			current.roots.length > 1 &&
				h(
					"div",
					{ class: "folder-roots" },
					current.roots.map((root) =>
						h(
							"button",
							{
								type: "button",
								class: ["folder-root", current.path.startsWith(root) && "active"],
								onclick: () => void open(root),
							},
							icon(HardDrive, { size: 3 }),
							root,
						),
					),
				),
			h(
				"div",
				{ class: "folder-crumbs scroll-thin" },
				all.map((crumb, index) =>
					h(
						"span",
						{ class: "folder-crumb" },
						index > 0 && index > (all[0]?.label === "/" ? 1 : 0) && icon(ChevronRight, { size: 3.5, class: "faint" }),
						h(
							"button",
							{
								type: "button",
								class: ["folder-crumb-btn", index === all.length - 1 && "current"],
								onclick: () => void open(crumb.path),
							},
							crumb.label,
						),
					),
				),
			),
			h(
				"div",
				{ class: "dialog-inline" },
				filterInput,
				h(
					"label",
					{ class: "dialog-check small muted" },
					h("input", {
						type: "checkbox",
						checked: showHidden,
						onchange: (event: Event) => {
							showHidden = (event.target as HTMLInputElement).checked;
							drawList();
						},
					}),
					"Hidden",
				),
			),
			newFolderOpen &&
				h(
					"form",
					{
						class: "dialog-inline",
						onsubmit: (event: SubmitEvent) => {
							event.preventDefault();
							const folder = newFolderInput.value.trim();
							if (folder && !busy) void create(joinPath(current.path, folder), folder, true);
						},
					},
					newFolderInput,
					createButton,
				),
		);
	};

	const drawList = () => {
		if (!listing) {
			fill(
				list,
				loading && h("div", { class: "dialog-loading" }, spinner(5)),
				error && h("p", { class: "dialog-message danger-text" }, error),
			);
			return;
		}
		const query = filterInput.value.trim().toLowerCase();
		const dirs = listing.dirs.filter(
			(dir) => (showHidden || !dir.name.startsWith(".")) && (!query || dir.name.toLowerCase().includes(query)),
		);
		const parent = listing.parent;
		list.classList.toggle("loading", loading);
		fill(
			list,
			error && h("p", { class: "dialog-message danger-text" }, error),
			parent &&
				h(
					"button",
					{ type: "button", class: "dialog-row muted", onclick: () => void open(parent) },
					icon(CornerLeftUp),
					"..",
				),
			dirs.map((dir) =>
				h(
					"button",
					{ type: "button", class: "dialog-row", onclick: () => void open(dir.path) },
					icon(Folder, { class: dir.isProject ? "accent-text" : "muted" }),
					h("span", { class: "grow truncate" }, dir.name),
					dir.isProject && h("span", { class: "folder-badge" }, "project"),
					icon(ChevronRight, { class: "faint" }),
				),
			),
			dirs.length === 0 &&
				!loading &&
				h("p", { class: "dialog-message faint" }, query ? "No matching folders" : "No folders here"),
		);
	};

	const drawFooter = () => {
		if (!listing) return fill(footerBox);
		const current = listing;
		const project = existing();
		fill(
			footerBox,
			project
				? h("p", { class: "small muted" }, "This folder is already the project ", h("strong", null, project.name), ".")
				: h("label", { class: "dialog-inline small" }, h("span", { class: "muted" }, "Name"), nameInput),
			h(
				"div",
				{ class: "dialog-inline" },
				button(
					{
						variant: "ghost",
						onclick: () => {
							newFolderOpen = !newFolderOpen;
							newFolderInput.value = "";
							syncCreate();
							drawHeader();
							if (newFolderOpen) newFolderInput.focus();
						},
					},
					icon(FolderPlus),
					"New folder",
				),
				h("div", { class: "grow" }),
				button({ variant: "secondary", onclick: () => dialog.close() }, "Cancel"),
				project
					? button({ variant: "primary", onclick: () => onCreated(project) }, "Open")
					: button(
							{ variant: "primary", disabled: busy, onclick: () => void create(current.path, nameInput.value, false) },
							busy && spinner(3.5),
							"Use this folder",
						),
			),
		);
	};

	const draw = () => {
		drawHeader();
		drawList();
		drawFooter();
	};

	const dialog = openDialog({
		title: "Add project",
		class: "dialog-medium",
		body: [header, list],
		footer: footerBox,
	});
	void open();
	return dialog;
}
