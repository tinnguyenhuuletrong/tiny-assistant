/**
 * The message box: text that survives a reload (a draft per chat), files, slash commands, and the send and stop
 * buttons. The text area is built once; what changes around it (busy, the toolbar, the engine's media) comes in
 * through `update`.
 */
import type { AttachmentInfo, MediaSupport, WorkflowInfo } from "@tiny/core";
import { ArrowUp, Square } from "lucide";
import { type Child, fill, h, icon, Scope, type View } from "../../lib/dom.ts";
import { coarsePointer } from "../../lib/media.ts";
import { visibleHeight } from "../../lib/phone.ts";
import { KEYS, load, save } from "../../lib/storage.ts";
import { toast } from "../../lib/toast.ts";
import { attachButton, PendingFiles, pendingFilesView } from "./Attachments.ts";

export type SlashCommand = { name: string; description: string; argHint?: string };

/** An image the browser made from clipboard data (no file behind it): named `image.png` and the like. */
function isClipboardPicture(file: File): boolean {
	return file.type.startsWith("image/") && /^image\.\w+$/i.test(file.name);
}

type Suggestion = { id: string; label: string; hint?: string; description: string; apply: () => void };

export type ComposerOptions = {
	/** Unsent text is kept per scope in localStorage. */
	draftKey: string;
	/** Return `false` to keep the text and files (e.g. the request failed). */
	onSubmit: (text: string, attachments: AttachmentInfo[]) => unknown;
	onStop?: () => void;
	onCommand?: (name: string, arg: string) => void;
	autoFocus?: boolean;
};

/** What the parent changes as its state changes. */
export type ComposerProps = {
	placeholder: string;
	/** What the engine takes besides text; absent: no attachments. */
	media?: MediaSupport | undefined;
	busy?: boolean;
	submitting?: boolean;
	commands?: readonly SlashCommand[];
	workflows?: readonly WorkflowInfo[];
	/** Controls on the left of the bottom bar (model, thinking, mode). */
	toolbar?: Child;
	/** A line above the input. */
	header?: Child;
};

export type ComposerView = View & { update(props: ComposerProps): void; focus(): void };

export function composer(options: ComposerOptions): ComposerView {
	const scope = new Scope();
	let props: ComposerProps = { placeholder: "" };
	let active = 0;
	let dismissed: string | null = null;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	let toolbarDrawn: Child;
	let headerDrawn: Child;

	const files = new PendingFiles(
		() => props.media,
		() => {
			fill(
				filesSlot,
				pendingFilesView(files.files, (key) => files.remove(key)),
			);
			drawActions();
		},
	);
	scope.add(() => {
		for (const file of files.files) if (file.preview) URL.revokeObjectURL(file.preview);
	});

	const area = h("textarea", {
		class: "composer-input scroll-thin",
		rows: 1,
		enterkeyhint: coarsePointer.matches() ? "enter" : "send",
	});
	area.value = load<string>(KEYS.draft(options.draftKey), "");

	const suggestionsBox = h("div", { class: "composer-suggestions", hidden: true });
	const headerSlot = h("div");
	const filesSlot = h("div");
	const attachSlot = h("span", { class: "composer-attach-slot" });
	const toolbarSlot = h("div", { class: "composer-toolbar" });
	const actions = h("div", { class: "composer-actions" });
	// A tap on a button around the text keeps the keyboard, and with it the button's place.
	const bar = h("div", { class: "composer-bar" }, attachSlot, toolbarSlot, actions);
	bar.addEventListener("mousedown", (event) => coarsePointer.matches() && event.preventDefault());
	const box = h("div", { class: "composer-box" }, headerSlot, filesSlot, area, bar);
	const el = h("div", { class: "composer" }, suggestionsBox, box);

	const setValue = (value: string) => {
		area.value = value;
		onInput();
	};
	const clear = () => {
		setValue("");
		clearTimeout(saveTimer);
		save(KEYS.draft(options.draftKey), null);
	};
	const resize = () => {
		area.style.height = "auto";
		area.style.height = `${Math.min(area.scrollHeight, Math.round(visibleHeight() * 0.4))}px`;
	};
	const onInput = () => {
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => save(KEYS.draft(options.draftKey), area.value || null), 300);
		resize();
		drawSuggestions();
		drawActions();
	};
	scope.add(() => clearTimeout(saveTimer));

	const runCommand = (name: string, arg: string) => {
		clear();
		options.onCommand?.(name, arg);
	};

	const suggestions = (): Suggestion[] => {
		const commands = props.commands ?? [];
		const value = area.value;
		if (!options.onCommand || commands.length === 0) return [];
		const run = /^\/run\s+(\S*)$/.exec(value);
		if (run && commands.some((command) => command.name === "run")) {
			const query = (run[1] ?? "").toLowerCase();
			return (props.workflows ?? [])
				.filter((workflow) => workflow.name.toLowerCase().includes(query))
				.slice(0, 8)
				.map((workflow) => ({
					id: `wf:${workflow.name}`,
					label: workflow.name,
					description: workflow.description,
					apply: () => runCommand("run", workflow.name),
				}));
		}
		const match = /^\/(\S*)$/.exec(value);
		if (!match) return [];
		const query = (match[1] ?? "").toLowerCase();
		return commands
			.filter((command) => command.name.startsWith(query))
			.map((command) => ({
				id: command.name,
				label: `/${command.name}`,
				...(command.argHint ? { hint: command.argHint } : {}),
				description: command.description,
				apply: () => {
					if (command.argHint) {
						setValue(`/${command.name} `);
						area.focus();
					} else runCommand(command.name, "");
				},
			}));
	};
	let shown: Suggestion[] = [];
	// Drawn again only when what they show changes: a chat redraws every frame while it streams, and a list rebuilt under
	// the pointer loses the click.
	let suggestionsDrawn = "";
	const drawSuggestions = () => {
		const list = suggestions();
		shown = list.length > 0 && dismissed !== area.value ? list : [];
		active = Math.min(active, Math.max(0, shown.length - 1));
		const signature = JSON.stringify([active, shown.map((suggestion) => [suggestion.label, suggestion.hint])]);
		if (signature === suggestionsDrawn) return;
		suggestionsDrawn = signature;
		suggestionsBox.hidden = shown.length === 0;
		fill(
			suggestionsBox,
			shown.map((suggestion, index) =>
				h(
					"button",
					{
						type: "button",
						class: ["composer-suggestion", index === active && "active"],
						onmousedown: (event: MouseEvent) => event.preventDefault(),
						onmouseenter: () => {
							if (active === index) return;
							active = index;
							drawSuggestions();
						},
						onclick: suggestion.apply,
					},
					h("span", { class: "composer-suggestion-label mono" }, suggestion.label),
					suggestion.hint && h("span", { class: "composer-suggestion-hint mono" }, suggestion.hint),
					h("span", { class: "composer-suggestion-description truncate" }, suggestion.description),
				),
			),
		);
	};

	/** A message is on its way: it stays here until it is sent, and is not sent twice. */
	let sending = false;
	const canSend = () =>
		(area.value.trim().length > 0 || files.ready.length > 0) &&
		!props.submitting &&
		!sending &&
		!files.uploading &&
		!files.failed;

	const submit = async () => {
		const text = area.value.trim();
		const attachments = files.ready;
		if ((!text && attachments.length === 0) || props.submitting || sending || files.uploading) return;
		if (files.failed) {
			toast("Remove the files that failed to upload first");
			return;
		}
		if (options.onCommand && text.startsWith("/") && files.files.length === 0) {
			const [, name = "", arg = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(text) ?? [];
			if ((props.commands ?? []).some((command) => command.name === name)) {
				runCommand(name, arg.trim());
				return;
			}
		}
		sending = true;
		drawActions();
		try {
			if ((await options.onSubmit(text, attachments)) === false) return;
			// What was typed while it waited stays.
			if (area.value.trim() === text) clear();
			files.clear();
		} finally {
			sending = false;
			drawActions();
		}
	};

	// Made once and only changed after: a button replaced while a reply streams would lose the click on it.
	const stopButton = h(
		"button",
		{
			type: "button",
			class: "composer-square composer-stop",
			"aria-label": "Stop",
			title: "Stop",
			hidden: true,
			onclick: () => options.onStop?.(),
		},
		icon(Square, { size: 3.5, class: "filled" }),
	);
	const sendButton = h(
		"button",
		{ type: "button", class: "composer-square composer-send", "aria-label": "Send", onclick: () => void submit() },
		icon(ArrowUp, { class: "bold" }),
	);
	actions.append(stopButton, sendButton);
	const drawActions = () => {
		const sendable = canSend();
		stopButton.hidden = !(props.busy && options.onStop);
		stopButton.classList.toggle("solid", !sendable);
		sendButton.hidden = Boolean(props.busy) && !sendable;
		sendButton.disabled = !sendable;
		sendButton.title = coarsePointer.matches() ? "Send" : "Send (Enter)";
	};

	area.addEventListener("input", () => {
		active = 0;
		onInput();
	});
	area.addEventListener("keydown", (event) => {
		if (event.isComposing) return;
		if (shown.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				active = (active + delta + shown.length) % shown.length;
				drawSuggestions();
				return;
			}
			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				event.preventDefault();
				shown[active]?.apply();
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				dismissed = area.value;
				drawSuggestions();
				return;
			}
		}
		if (event.key === "Enter" && !event.shiftKey && !coarsePointer.matches()) {
			event.preventDefault();
			void submit();
		}
	});
	/** Ctrl/Cmd+V with an image or files on the clipboard attaches them; plain text pastes as usual. */
	area.addEventListener("paste", (event) => {
		if (!props.media || !event.clipboardData) return;
		const list = Array.from(event.clipboardData.files);
		if (list.length === 0) return;
		// Excel, Numbers, Word, and PowerPoint put a picture of the selection next to its text: that is a text paste.
		// Their picture is an unnamed clipboard image; files copied in Finder keep their names.
		const text = event.clipboardData.getData("text/plain");
		if (text.trim() && list.every((file) => isClipboardPicture(file))) return;
		event.preventDefault();
		files.add(list);
	});
	box.addEventListener("dragover", (event) => {
		if (!props.media || !event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault();
		box.classList.add("dragging");
	});
	box.addEventListener("dragleave", (event) => {
		if (!box.contains(event.relatedTarget as Node | null)) box.classList.remove("dragging");
	});
	box.addEventListener("drop", (event) => {
		if (!props.media || !event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault();
		box.classList.remove("dragging");
		files.add(Array.from(event.dataTransfer.files));
	});
	scope.add(
		coarsePointer.onChange(() => {
			area.enterKeyHint = coarsePointer.matches() ? "enter" : "send";
			drawActions();
		}),
	);

	let media: MediaSupport | undefined | null = null;
	const update = (next: ComposerProps) => {
		props = next;
		area.placeholder = next.placeholder;
		if (next.media !== media) {
			media = next.media;
			fill(attachSlot, next.media && attachButton(next.media, (list) => files.add(list)));
		}
		if (next.toolbar !== toolbarDrawn) {
			toolbarDrawn = next.toolbar;
			fill(toolbarSlot, next.toolbar);
		}
		if (next.header !== headerDrawn) {
			headerDrawn = next.header;
			fill(headerSlot, next.header);
		}
		drawSuggestions();
		drawActions();
	};

	// Size and focus once in the page.
	requestAnimationFrame(() => {
		resize();
		if (options.autoFocus && !coarsePointer.matches()) area.focus();
	});

	return { el, update, focus: () => area.focus(), dispose: () => scope.dispose() };
}
