/**
 * The MCP servers of tiny.yaml in Claude Code chats: each is given to the Agent SDK as an in-process server, so Claude
 * Code's calls come through tiny's connection. Claude Code also loads its own servers, untouched; `duplicateServers`
 * finds the ones that are the same as ours.
 */
import type { McpSdkServerConfigWithInstance, McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpToolDetails } from "@tiny/core/protocol";
import type { McpServer } from "../config.ts";
import { UI_INSTRUCTIONS } from "../ui.ts";
import type { ChatTool } from "../vendors/types.ts";
import type { McpConnection } from "./connection.ts";
import { mcpToolPart } from "./naming.ts";
import { shownNote, signInResult, toolDescription } from "./tools.ts";

/** Called before Claude Code gets a tool's result, with the ID of its tool call and what the chat's entry should say. */
export type OnBridgedResult = (toolCallId: string, details: McpToolDetails) => void;

export function createMcpBridge(
	connection: McpConnection,
	onResult: OnBridgedResult = () => {},
): McpSdkServerConfigWithInstance {
	const { name, catalog } = connection;
	const tools = new Map(connection.modelTools().map((tool) => [mcpToolPart(name, tool.name), tool]));
	const server = new Server(
		{ name, version: "1" },
		{
			capabilities: { tools: {} },
			...(catalog.instructions ? { instructions: catalog.instructions } : {}),
		},
	);
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: [...tools].map(([part, tool]) => ({
			name: part,
			...(tool.title ? { title: tool.title } : {}),
			description: toolDescription(name, tool),
			inputSchema: { ...tool.inputSchema, type: "object" as const },
			...(tool.annotations ? { annotations: tool.annotations } : {}),
		})),
	}));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
		const tool = tools.get(params.name);
		if (!tool) throw new Error(`No tool "${params.name}"`);
		const toolCallId = params._meta?.["claudecode/toolUseId"];
		try {
			const result = await connection.callTool(tool.name, params.arguments ?? {}, { signal });
			const { content, structuredContent, isError } = result;
			if (typeof toolCallId !== "string") return { content, structuredContent, isError } as never;
			const details = await connection.describeResult(tool, result);
			onResult(toolCallId, details);
			return { content: [...content, ...shownNote(details)], structuredContent, isError } as never;
		} catch (error) {
			const signIn = signInResult(error, name, tool.name);
			if (signIn && typeof toolCallId === "string") onResult(toolCallId, signIn.details);
			const text = error instanceof Error ? error.message : String(error);
			return { content: [{ type: "text", text }], isError: true } satisfies CallToolResult as never;
		}
	});
	// The SDK types ask for its high-level `McpServer`; it only connects the instance, which `Server` does too.
	return { type: "sdk", name, instance: server as never };
}

/** tiny's own tools for a chat (the custom UI's) in a Claude Code chat: one in-process server, `tiny`. */
export function createChatToolsBridge(tools: readonly ChatTool[]): McpSdkServerConfigWithInstance {
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const server = new Server(
		{ name: CHAT_TOOLS_SERVER, version: "1" },
		{ capabilities: { tools: {} }, instructions: UI_INSTRUCTIONS },
	);
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: { ...tool.inputSchema, type: "object" as const },
		})),
	}));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		const tool = byName.get(params.name);
		if (!tool) throw new Error(`No tool "${params.name}"`);
		const result = await tool.call(params.arguments ?? {});
		return { content: [{ type: "text", text: result.text }], isError: result.isError } as never;
	});
	return { type: "sdk", name: CHAT_TOOLS_SERVER, instance: server as never };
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
	loaded: readonly McpServerStatus[],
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
