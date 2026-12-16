/**
 * Apps in the chat (MCP Apps): a tool can name a page of its server (`ui://...`) that draws its results. The result is
 * kept whole in the app database; the chat's entry holds only its ID, so opening a chat does not load every app.
 */
import type { CallToolResult, ReadResourceResult, Tool } from "@earendil-works/pi-mcp";
import type { McpApp, McpAppPermission } from "@tiny/core/protocol";
import type { ViewCsp } from "./sandbox.ts";

/** Larger results are shown as text only. */
export const MAX_VIEW_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

export const VIEW_MIME = "text/html;profile=mcp-app";

/** What tiny tells servers it can show; some offer their views only then. */
export const UI_CAPABILITY = { "io.modelcontextprotocol/ui": { mimeTypes: [VIEW_MIME] } };

/** A stored result with its view. */
export type StoredView = { id: string; server: string; tool: string; uri: string; result: CallToolResult };

/** The page that draws a tool's results, if it has one. */
export function viewUri(tool: Tool): string | undefined {
	const ui = tool._meta?.ui as { resourceUri?: unknown } | undefined;
	// The second is the older spelling.
	const uri = ui?.resourceUri ?? tool._meta?.["ui/resourceUri"];
	return typeof uri === "string" && uri.startsWith("ui://") ? uri : undefined;
}

/** Whether a server offers a tool to its views. */
export function isAppTool(tool: Tool): boolean {
	const ui = tool._meta?.ui as { visibility?: unknown } | undefined;
	return !Array.isArray(ui?.visibility) || ui.visibility.includes("app");
}

/**
 * Whether a view may call a tool of its server: only tools the server offers to views, and without asking the user only
 * those that change nothing (the server says so) or that tiny.yaml lists.
 */
export function viewMayCall(tool: Tool | undefined, listed: readonly string[] = []): "yes" | "ask" | "no" {
	if (!tool || !isAppTool(tool)) return "no";
	return tool.annotations?.readOnlyHint === true || listed.includes(tool.name) ? "yes" : "ask";
}

export type ViewPage = Omit<McpApp["page"], "key" | "site"> & { html: string; csp: ViewCsp };

const PERMISSIONS: readonly McpAppPermission[] = ["camera", "microphone", "geolocation", "clipboardWrite"];

type PageMeta = { csp?: ViewCsp; permissions?: Record<string, unknown>; prefersBorder?: unknown };

/** What a resource's `_meta` says about showing it. */
export function pageMeta(resource: object | undefined): PageMeta | undefined {
	return (resource as { _meta?: { ui?: PageMeta } } | undefined)?._meta?.ui;
}

/** `listed` is what the server's resource list says about the page; the page itself comes first. */
export function viewPage(uri: string, { contents }: ReadResourceResult, listed?: PageMeta): ViewPage {
	const content = contents.find((item) => item.uri === uri) ?? contents[0];
	if (!content || content.mimeType?.replaceAll(" ", "") !== VIEW_MIME)
		throw new Error(`${uri} is not an MCP Apps view`);
	const html = "text" in content ? content.text : Buffer.from(content.blob, "base64").toString("utf8");
	if (html.length > MAX_PAGE_BYTES) throw new Error(`${uri} is too large to show`);
	const meta = { ...listed, ...pageMeta(content) };
	return {
		html,
		csp: meta.csp ?? {},
		permissions: PERMISSIONS.filter((name) => meta.permissions?.[name]),
		...(typeof meta.prefersBorder === "boolean" ? { border: meta.prefersBorder } : {}),
	};
}
