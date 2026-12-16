/**
 * The tools of an MCP server in Tiny chats: one pi-durable extension per server, installed from the remembered tool
 * list before any chat resumes and replaced when the list changes.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, defineTool, type Extension, section } from "@earendil-works/pi-durable";
import {
	type CallToolResult,
	isMcpInputSchemaDeclarable,
	limitMcpContent,
	normalizeMcpInputSchema,
	type Tool,
	toMcpModelContent,
} from "@earendil-works/pi-mcp";
import type { McpToolDetails } from "@tiny/core/protocol";
import { type McpConnection, McpSignInNeeded } from "./connection.ts";
import { mcpToolName, mcpToolPart } from "./naming.ts";
import { viewUri } from "./views.ts";

/** Whether the model may see a tool: servers can keep some for their views (MCP Apps `visibility`). */
export function isModelTool(tool: Tool): boolean {
	const ui = tool._meta?.ui as { visibility?: unknown } | undefined;
	const visible = !Array.isArray(ui?.visibility) || ui.visibility.includes("model");
	return visible && isMcpInputSchemaDeclarable(tool.inputSchema);
}

/** What the model reads about a tool. The note comes first, as long descriptions may be cut at the end. */
export function toolDescription(server: string, tool: Tool): string {
	const about = tool.description ?? tool.title ?? tool.name;
	const text = mcpToolPart(server, tool.name) === tool.name ? about : `${tool.name}: ${about}`;
	if (!viewUri(tool)) return text;
	return `The web app draws this tool's result in the chat for the user (a chart, a table, a page). Point to it; do not draw it again as text or repeat its data.\n\n${text}`;
}

/**
 * Added to a result that has a view. Models tend to see only the data in it, and tell the user that they cannot show it.
 */
export function shownNote(details: McpToolDetails) {
	if (!details.mcp.view) return [];
	const text = "[The web app shows this result to the user, drawn in the chat above your answer.]";
	return [{ type: "text" as const, text }];
}

/** A failed call that works once the user signed in; the chat shows them a button for it. Other errors stay errors. */
export function signInResult(error: unknown, server: string, tool: string) {
	if (!(error instanceof McpSignInNeeded)) return undefined;
	const details: McpToolDetails = { mcp: { server, tool, signIn: true } };
	return { output: [{ type: "text" as const, text: error.message }], details, isError: true };
}

/** What the model gets of a result: text and images. Text that is cut is kept whole in a file it can read. */
export async function modelContent(server: string, result: CallToolResult) {
	const saveOutput = async (data: string | Uint8Array, extension: string) => {
		const path = join(await mkdtemp(join(tmpdir(), "tiny-mcp-")), `output${extension}`);
		await writeFile(path, data);
		return path;
	};
	const { content } = await limitMcpContent(await toMcpModelContent(server, result, { saveOutput }), saveOutput);
	return content;
}

export function createMcpExtension(connection: McpConnection): Extension {
	const { name, catalog } = connection;
	const instructions = catalog.instructions?.trim();
	const tools = connection.modelTools().map((tool) =>
		defineTool({
			name: mcpToolName(name, tool.name),
			description: toolDescription(name, tool),
			parameters: normalizeMcpInputSchema(tool.inputSchema),
			// After a crash only a tool that changes nothing may run again.
			replay: tool.annotations?.readOnlyHint ? "safe" : "unsafe",
			async execute(args, api, context) {
				let result: CallToolResult;
				try {
					result = await connection.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
						signal: context.abortSignal,
						onProgress: ({ message }) => message && api.output(`${message}\n`),
					});
				} catch (error) {
					const signIn = signInResult(error, name, tool.name);
					if (signIn) return signIn;
					throw error;
				}
				const details = await connection.describeResult(tool, result);
				return {
					output: [...(await modelContent(name, result)), ...shownNote(details)],
					details,
					isError: result.isError === true,
				};
			},
		}),
	);
	return defineExtension({
		name: `mcp:${name}`,
		tools: tools as never,
		sections: instructions
			? [section(`mcp_${name.replaceAll("-", "_")}`, () => `How to use the mcp__${name}__* tools:\n\n${instructions}`)]
			: [],
	});
}
