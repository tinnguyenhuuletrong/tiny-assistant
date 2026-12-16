import { createHash } from "node:crypto";

/** The longest tool name every model provider takes. Most take 64; the Claude login of Tiny chats (pi-claude-code) 50. */
const MAX_NAME = 50;

/**
 * The tool part of `mcp__<server>__<tool>`. Both chat modes use these names: Claude Code adds the `mcp__<server>__`
 * prefix itself and replaces the same characters, so a name that is valid here stays as it is there. A long name loses
 * its middle to a hash of the whole one: servers with many tools tell them apart at the end
 * (`issue-tracker__list_my_open_requests`). The description then has the whole name.
 */
export function mcpToolPart(server: string, tool: string): string {
	const clean = tool.replace(/[^A-Za-z0-9_-]/g, "_");
	const room = MAX_NAME - `mcp__${server}__`.length;
	if (clean === tool && clean.length <= room) return clean;
	const hash = createHash("sha256").update(tool).digest("hex").slice(0, 6);
	if (clean.length + 1 + hash.length <= room) return `${clean}_${hash}`;
	const keep = room - hash.length - 2;
	const start = clean.slice(0, Math.min(6, Math.floor(keep / 4))).replace(/(?<=[^_-])[_-]+[^_-]*$/, "");
	return `${start}_${hash}_${wholeWords(clean, keep - start.length)}`;
}

/** The end of a name, at most `length` long, without half a word at its start unless that would cost too much of it. */
function wholeWords(name: string, length: number): string {
	const end = name.slice(-length);
	const words = /[_-]/.test(name.at(-length - 1) ?? "_") ? end : end.replace(/^[^_-]*/, "");
	const trimmed = words.replace(/^[_-]+/, "");
	return trimmed.length * 2 >= length ? trimmed : end;
}

export function mcpToolName(server: string, tool: string): string {
	return `mcp__${server}__${mcpToolPart(server, tool)}`;
}
