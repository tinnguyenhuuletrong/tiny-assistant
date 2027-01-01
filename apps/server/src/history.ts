/**
 * A chat's saved messages as text, for a vendor CLI whose own session is gone: it starts a new one with them. Newest
 * messages matter most, so older ones are left out when there are too many.
 */
import { AGENT_ENTRY_KINDS, type ViewEntry } from "@tiny/core/protocol";

const MAX_HISTORY = 100_000;
const MAX_TOOL_TEXT = 1000;

type Block = { type: string; text?: string; name?: string; arguments?: unknown };

const clip = (text: string) => (text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}…` : text);

function textOf(entry: ViewEntry): string | undefined {
	const content = (entry.model?.[0] as { content?: string | Block[] } | undefined)?.content;
	if (!content) return undefined;
	const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
	const result = entry.kind === AGENT_ENTRY_KINDS.toolResult;
	const text = blocks
		.flatMap((block) => {
			if (block.type === "text") return [result ? clip(block.text ?? "") : (block.text ?? "")];
			return block.type === "toolCall" ? [`[used ${block.name}: ${clip(JSON.stringify(block.arguments))}]`] : [];
		})
		.join("\n");
	if (!text) return undefined;
	const who = result ? "Tool result" : entry.kind === AGENT_ENTRY_KINDS.user ? "User" : "You";
	return `${who}: ${text}`;
}

/** `newestFirst`: the messages before the one being answered. */
export async function historyText(newestFirst: AsyncIterable<ViewEntry>): Promise<string> {
	const parts: string[] = [];
	let left = MAX_HISTORY;
	for await (const entry of newestFirst) {
		const text = textOf(entry);
		if (!text) continue;
		left -= text.length;
		if (left < 0) break;
		parts.unshift(text);
	}
	if (parts.length === 0) return "";
	return [
		"<earlier_conversation>",
		"Your own record of this chat is gone. This is what was saved of it, oldest first. Go on from there.",
		...parts,
		"</earlier_conversation>",
		"",
		"",
	].join("\n");
}
