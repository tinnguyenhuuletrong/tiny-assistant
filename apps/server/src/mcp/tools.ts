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
import type { McpConnection } from "./connection.ts";
import { mcpToolName } from "./naming.ts";

/** Whether the model may see a tool: servers can keep some for their views (MCP Apps `visibility`). */
export function isModelTool(tool: Tool): boolean {
	const ui = tool._meta?.ui as { visibility?: unknown } | undefined;
	const visible = !Array.isArray(ui?.visibility) || ui.visibility.includes("model");
	return visible && isMcpInputSchemaDeclarable(tool.inputSchema);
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
			description: tool.description ?? tool.title ?? tool.name,
			parameters: normalizeMcpInputSchema(tool.inputSchema),
			// After a crash only a tool that changes nothing may run again.
			replay: tool.annotations?.readOnlyHint ? "safe" : "unsafe",
			async execute(args, api, context) {
				const result = await connection.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
					signal: context.abortSignal,
					onProgress: ({ message }) => message && api.output(`${message}\n`),
				});
				return {
					output: await modelContent(name, result),
					details: await connection.describeResult(tool, result),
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
