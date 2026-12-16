import { createHash } from "node:crypto";

/** The longest tool name every model provider takes. */
const MAX_NAME = 64;

/**
 * The tool part of `mcp__<server>__<tool>`. Both chat modes use these names: Claude Code adds the `mcp__<server>__`
 * prefix itself and replaces the same characters, so a name that is valid here stays as it is there. A long name is
 * cut and ends in a hash of the whole one.
 */
export function mcpToolPart(server: string, tool: string): string {
	const clean = tool.replace(/[^A-Za-z0-9_-]/g, "_");
	const room = MAX_NAME - `mcp__${server}__`.length;
	if (clean === tool && clean.length <= room) return clean;
	const hash = createHash("sha256").update(tool).digest("hex").slice(0, 8);
	return `${clean.slice(0, room - hash.length - 1)}_${hash}`;
}

export function mcpToolName(server: string, tool: string): string {
	return `mcp__${server}__${mcpToolPart(server, tool)}`;
}
