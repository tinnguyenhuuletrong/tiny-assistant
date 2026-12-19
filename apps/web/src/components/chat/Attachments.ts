import { type AttachmentInfo, describeMedia, formatBytes, isImage, isViewable, type MediaSupport } from "@tiny/core";
import { CircleAlert, FileText, Paperclip, X } from "lucide";
import { client } from "../../lib/client.ts";
import { h, icon } from "../../lib/dom.ts";
import { toast } from "../../lib/toast.ts";
import { spinner } from "../ui/Spinner.ts";

/** A file picked for the next message: uploading, uploaded, or failed. */
export type PendingFile = {
	key: string;
	name: string;
	size: number;
	mimeType: string;
	/** Object URL of an image, for its thumbnail. */
	preview?: string;
	status: "uploading" | "done" | "error";
	info?: AttachmentInfo;
	error?: string;
};

/**
 * Files for the next message. Each one uploads as soon as it is added (paste, drop, or the picker), so sending is
 * instant; the message carries their upload IDs. `onChange` runs after every change.
 */
export class PendingFiles {
	files: PendingFile[] = [];

	constructor(
		readonly media: () => MediaSupport | undefined,
		readonly onChange: () => void,
	) {}

	get uploading(): boolean {
		return this.files.some((file) => file.status === "uploading");
	}

	get failed(): boolean {
		return this.files.some((file) => file.status === "error");
	}

	get ready(): AttachmentInfo[] {
		return this.files.flatMap((file) => (file.status === "done" && file.info ? [file.info] : []));
	}

	add(list: readonly File[]): void {
		for (const file of list) {
			const name = file.name || (isImage(file.type) ? `pasted-image.${file.type.split("/")[1] ?? "png"}` : "file");
			const max = this.media()?.maxFileBytes;
			if (max && file.size > max) {
				toast(`${name} is ${formatBytes(file.size)}; the limit is ${formatBytes(max)}`);
				continue;
			}
			const key = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			this.files = [
				...this.files,
				{
					key,
					name,
					size: file.size,
					mimeType: file.type || "application/octet-stream",
					...(isImage(file.type) ? { preview: URL.createObjectURL(file) } : {}),
					status: "uploading",
				},
			];
			const named = file.name ? file : new File([file], name, { type: file.type });
			const update = (change: Partial<PendingFile>) => {
				this.files = this.files.map((item) => (item.key === key ? { ...item, ...change } : item));
				this.onChange();
			};
			client.upload([named]).then(
				([info]) => update({ status: "done", ...(info ? { info } : {}) }),
				(error: unknown) => update({ status: "error", error: error instanceof Error ? error.message : String(error) }),
			);
		}
		this.onChange();
	}

	remove(key: string): void {
		const gone = this.files.find((item) => item.key === key);
		if (gone?.preview) URL.revokeObjectURL(gone.preview);
		this.files = this.files.filter((item) => item.key !== key);
		this.onChange();
	}

	clear(): void {
		for (const item of this.files) if (item.preview) URL.revokeObjectURL(item.preview);
		this.files = [];
		this.onChange();
	}
}

/** The picked files, above the text box. */
export function pendingFilesView(files: readonly PendingFile[], onRemove: (key: string) => void): HTMLElement | null {
	if (files.length === 0) return null;
	return h(
		"div",
		{ class: "composer-files" },
		files.map((file) =>
			h(
				"div",
				{
					title: file.error ?? `${file.name} · ${formatBytes(file.size)}`,
					class: ["composer-file", file.status === "error" && "error", file.preview ? "image" : "doc"],
				},
				file.preview
					? h("img", { src: file.preview, alt: file.name })
					: [
							icon(FileText, { size: 5, class: "muted" }),
							h(
								"div",
								{ class: "grow" },
								h("div", { class: "composer-file-name truncate" }, file.name),
								h("div", { class: "faint" }, file.status === "error" ? "Upload failed" : formatBytes(file.size)),
							),
						],
				file.status === "uploading" && h("div", { class: "composer-file-cover" }, spinner(4)),
				file.status === "error" &&
					file.preview &&
					h("div", { class: "composer-file-cover" }, icon(CircleAlert, { class: "danger-text" })),
				h(
					"button",
					{
						type: "button",
						class: "composer-file-remove",
						"aria-label": `Remove ${file.name}`,
						onclick: () => onRemove(file.key),
					},
					icon(X, { size: 3 }),
				),
			),
		),
	);
}

/** The paperclip: opens the file picker. Its tooltip says what the engine takes natively. */
export function attachButton(media: MediaSupport | undefined, onFiles: (files: File[]) => void): HTMLElement {
	const input = h("input", {
		type: "file",
		multiple: true,
		hidden: true,
		onchange: () => {
			const files = Array.from(input.files ?? []);
			input.value = "";
			if (files.length > 0) onFiles(files);
		},
	});
	const title = `Attach files or paste images (${describeMedia(media)} go to the model directly; other files as paths it can open)`;
	return h(
		"span",
		{ class: "composer-attach" },
		h(
			"button",
			{ type: "button", class: "composer-square", "aria-label": "Attach files", title, onclick: () => input.click() },
			icon(Paperclip),
		),
		input,
	);
}

/** Files attached to a sent message: image thumbnails that open full size, other files as download links. */
export function sentAttachments(attachments: readonly AttachmentInfo[]): HTMLElement | null {
	if (attachments.length === 0) return null;
	// Only what the daemon serves inline renders as a picture; other images (BMP, AVIF, SVG, HEIC, ...) are download chips.
	const images = attachments.filter((attachment) => isImage(attachment.mimeType) && isViewable(attachment.mimeType));
	const others = attachments.filter((attachment) => !images.includes(attachment));
	return h(
		"div",
		{ class: "chat-sent-files" },
		images.length > 0 &&
			h(
				"div",
				{ class: "chat-sent-row" },
				images.map((image) =>
					h(
						"a",
						{ href: client.uploadUrl(image.id), target: "_blank", rel: "noreferrer", title: image.name },
						h("img", { src: client.uploadUrl(image.id), alt: image.name, loading: "lazy", class: "chat-sent-image" }),
					),
				),
			),
		others.length > 0 &&
			h(
				"div",
				{ class: "chat-sent-row" },
				others.map((file) =>
					h(
						"a",
						{
							href: client.uploadUrl(file.id, { download: file.mimeType !== "application/pdf" }),
							target: "_blank",
							rel: "noreferrer",
							class: "chat-sent-file",
						},
						icon(FileText, { class: "muted" }),
						h(
							"span",
							{ class: "grow" },
							h("span", { class: "chat-sent-file-name truncate" }, file.name),
							h("span", { class: "faint" }, formatBytes(file.size)),
						),
					),
				),
			),
	);
}
