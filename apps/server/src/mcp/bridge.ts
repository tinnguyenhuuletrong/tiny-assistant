/**
 * The MCP servers of tiny.yaml in Claude Code chats: each is given to Claude Code as a server inside tiny, so Claude
 * Code's calls come through tiny's connection. Claude Code also loads its own servers, untouched; `duplicateServers`
 * finds the ones that are the same as ours.
 */
import type { CallToolResult } from "@earendil-works/pi-mcp";
import type { McpToolDetails } from "@tiny/core/protocol";
import type { McpServer } from "../config.ts";
import { UI_INSTRUCTIONS } from "../ui.ts";
import type { ClaudeMcpStatus } from "../vendors/claude-code/wire.ts";
import type { ChatTool } from "../vendors/types.ts";
import type { McpConnection } from "./connection.ts";
import { LocalMcpServer } from "./local-server.ts";
import { mcpToolPart } from "./naming.ts";
import { shownNote, signInResult, toolDescription } from "./tools.ts";

/** Called before Claude Code gets a tool's result, with the ID of its tool call and what the chat's entry should say. */
export type OnBridgedResult = (toolCallId: string, details: McpToolDetails) => void;

export function createMcpBridge(connection: McpConnection, onResult: OnBridgedResult = () => {}): LocalMcpServer {
	const { name, catalog } = connection;
	const tools = new Map(connection.modelTools().map((tool) => [mcpToolPart(name, tool.name), tool]));
	return new LocalMcpServer(name, {
		instructions: catalog.instructions,
		tools: [...tools].map(([part, tool]) => ({
			name: part,
			...(tool.title ? { title: tool.title } : {}),
			description: toolDescription(name, tool),
			inputSchema: { ...tool.inputSchema, type: "object" },
			...(tool.annotations ? { annotations: tool.annotations } : {}),
		})),
		async call({ name: part, arguments: args, meta, signal }) {
			const tool = tools.get(part);
			if (!tool) throw new Error(`No tool "${part}"`);
			const toolCallId = meta["claudecode/toolUseId"];
			try {
				const result = await connection.callTool(tool.name, args, { signal });
				const { content, structuredContent, isError } = result;
				if (typeof toolCallId !== "string") return { content, structuredContent, isError };
				const details = await connection.describeResult(tool, result);
				onResult(toolCallId, details);
				return { content: [...content, ...shownNote(details)], structuredContent, isError };
			} catch (error) {
				const signIn = signInResult(error, name, tool.name);
				if (signIn && typeof toolCallId === "string") onResult(toolCallId, signIn.details);
				const text = error instanceof Error ? error.message : String(error);
				return { content: [{ type: "text", text }], isError: true } satisfies CallToolResult;
			}
		},
	});
}

/** tiny's own tools for a chat (the custom UI's) in a Claude Code chat: one in-process server, `tiny`. */
export function createChatToolsBridge(tools: readonly ChatTool[]): LocalMcpServer {
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	return new LocalMcpServer(CHAT_TOOLS_SERVER, {
		instructions: UI_INSTRUCTIONS,
		tools: tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: { ...tool.inputSchema, type: "object" },
		})),
		async call({ name, arguments: args }) {
			const tool = byName.get(name);
			if (!tool) throw new Error(`No tool "${name}"`);
			const result = await tool.call(args);
			return { content: [{ type: "text", text: result.text }], isError: result.isError };
		},
	});
}

/** The name of the MCP server that carries tiny's own tools for a chat. */
export const CHAT_TOOLS_SERVER = "tiny";

/** A server Claude Code loaded itself that is also in tiny.yaml. */
export type DuplicateServer = { ours: string; theirs: string; source: string };

/** Where a server is, for comparing: the URL without a trailing slash, or the whole command. */
function target(config: unknown): string | undefined {
	const { url, command, args } = (config ?? {}) as { url?: unknown; command?: unknown; args?: unknown };
	if (typeof url === "string") return url.replace(/\/+$/, "").toLowerCase();
	return typeof command === "string" ? JSON.stringify([command, args ?? []]) : undefined;
}

/**
 * The servers Claude Code loaded that are the same as one of ours: by name, by address, or by offering exactly the same
 * tools (two or more, so one common tool name is no match).
 */
export function duplicateServers(
	ours: readonly { name: string; server: McpServer; tools: readonly string[] }[],
	loaded: readonly ClaudeMcpStatus[],
): DuplicateServer[] {
	const found: DuplicateServer[] = [];
	for (const status of loaded) {
		if (!status.source || status.source === "sdk" || status.status === "disabled") continue;
		const theirTools = (status.tools ?? []).map((tool) => tool.name).sort();
		const match = ours.find(
			({ name, server, tools }) =>
				name === status.name ||
				(target(status.config) !== undefined && target(status.config) === target(server)) ||
				(theirTools.length > 1 && JSON.stringify(theirTools) === JSON.stringify([...tools].sort())),
		);
		if (match) found.push({ ours: match.name, theirs: status.name, source: status.source });
	}
	return found;
}

const SOURCES: Record<string, { where: string; fix: (name: string) => string }> = {
	user: { where: "your user settings", fix: (name) => `run \`claude mcp remove ${name} -s user\`` },
	local: {
		where: "your settings for this project",
		fix: (name) => `run \`claude mcp remove ${name} -s local\` in this project's folder`,
	},
	project: { where: "this project's `.mcp.json`", fix: (name) => `remove \`${name}\` from that file` },
	plugin: { where: "a plugin", fix: () => "turn the plugin off with `/plugin` in `claude`" },
	claudeai: { where: "your claude.ai connectors", fix: () => "disconnect it in claude.ai's settings" },
};

export function duplicateWarning({ ours, theirs, source }: DuplicateServer): string {
	const { where, fix } = SOURCES[source] ?? {
		where: `its ${source} settings`,
		fix: (name: string) => `remove \`${name}\` there`,
	};
	const alias = theirs === ours ? "" : ` as "${theirs}"`;
	return `The MCP server "${ours}" is set up in tiny.yaml and also in Claude Code${alias} (${where}). This chat may use that copy, without charts. To keep only tiny's: ${fix(theirs)}. Plain \`claude\` in a terminal then no longer has it.`;
}
