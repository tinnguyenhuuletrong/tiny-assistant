/** MCP content blocks, as apps in the chat send them, turned into what tiny has: text and files. */

type Resource = { uri?: unknown; mimeType?: unknown; text?: unknown; blob?: unknown };

export type ContentBlock = {
	type?: unknown;
	text?: unknown;
	data?: unknown;
	mimeType?: unknown;
	uri?: unknown;
	name?: unknown;
	resource?: Resource;
};

/** A message an app wants to send in the user's name. */
export type Message = { text: string; files: File[] };

/** A file the app has, or the address of one. */
export type Download = File | { uri: string; name: string };

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function blocks(value: unknown): ContentBlock[] {
	const list = Array.isArray(value) ? value : [value];
	return list.filter((block): block is ContentBlock => typeof block === "object" && block !== null);
}

function bytes(base64: unknown): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(String(base64)), (char) => char.charCodeAt(0));
}

/** The last part of an address as a file name, without anything that means a folder or is hidden. */
export function fileName(uri: string | undefined, otherwise: string): string {
	const last = (uri ?? "").split(/[?#]/)[0]!.split("/").at(-1) ?? "";
	let name = last;
	try {
		name = decodeURIComponent(last);
	} catch {
		// Not encoded after all.
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: they have no place in a file name
	name = name.replace(/[/\\:\u0000-\u001f]/g, "_").replace(/^\.+/, "");
	return name.slice(0, 150) || otherwise;
}

function resourceFile(resource: Resource): File | undefined {
	const type = str(resource.mimeType) ?? "application/octet-stream";
	const name = fileName(str(resource.uri), "file");
	if (typeof resource.text === "string") return new File([resource.text], name, { type });
	return resource.blob === undefined ? undefined : new File([bytes(resource.blob)], name, { type });
}

export function messageOf(content: unknown): Message {
	const text: string[] = [];
	const files: File[] = [];
	for (const block of blocks(content)) {
		if (block.type === "text") text.push(String(block.text ?? ""));
		else if (block.type === "image" || block.type === "audio") {
			const type = str(block.mimeType) ?? (block.type === "image" ? "image/png" : "audio/wav");
			const extension = /^\w+\/([a-z0-9]+)/i.exec(type)?.[1] ?? "bin";
			files.push(new File([bytes(block.data)], `${block.type}-${files.length + 1}.${extension}`, { type }));
		} else if (block.type === "resource" && block.resource) {
			const file = resourceFile(block.resource);
			if (file) files.push(file);
		} else if (block.type === "resource_link" && str(block.uri))
			text.push([str(block.name), str(block.uri)].filter(Boolean).join(": "));
	}
	return { text: text.join("\n"), files };
}

export function downloadsOf(contents: unknown): Download[] {
	return blocks(contents).flatMap((block): Download[] => {
		if (block.type === "resource" && block.resource) {
			const file = resourceFile(block.resource);
			return file ? [file] : [];
		}
		const uri = block.type === "resource_link" ? str(block.uri) : undefined;
		return uri ? [{ uri, name: str(block.name) ?? fileName(uri, "file") }] : [];
	});
}

/** What `ui/update-model-context` says, as text for the model. Pictures are not offered, so none come. */
export function contextText(content: unknown, structured: unknown): string {
	const { text } = messageOf(content);
	const data = structured && typeof structured === "object" ? JSON.stringify(structured) : "";
	return [text, data === "{}" ? "" : data].filter(Boolean).join("\n\n");
}
