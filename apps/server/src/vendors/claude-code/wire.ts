/**
 * What tiny reads and writes of Claude Code's JSON lines (`claude -p --output-format=stream-json`), and the options it
 * starts it with. Claude Code sends more kinds of messages and more fields; only the ones tiny uses are here.
 */
import type { LocalMcpServer } from "../../mcp/local-server.ts";

type McpServerState = "connected" | "failed" | "needs-auth" | "pending" | "disabled";

/** An MCP server as Claude Code loaded it. `source` says where it was set up. */
export type ClaudeMcpStatus = {
	name: string;
	status: McpServerState;
	source?: string;
	config?: unknown;
	tools?: { name: string }[];
};

/** A message to Claude Code. */
export type ClaudeUserMessage = {
	type: "user";
	message: { role: "user"; content: unknown };
	parent_tool_use_id: string | null;
	origin?: { kind: string };
	uuid: string;
};

export type ClaudeInit = {
	type: "system";
	subtype: "init";
	session_id: string;
	claude_code_version: string;
	model: string;
	permissionMode: string;
	tools?: string[];
	mcp_servers?: { name: string; status: string }[];
	skills?: string[];
	plugins?: unknown[];
};

/** A message of Claude Code. */
export type ClaudeMessage =
	| ClaudeInit
	| { type: "system"; subtype: "api_retry"; retry_delay_ms: number; error: unknown }
	| {
			type: "system";
			subtype: "compact_boundary";
			compact_metadata: { pre_tokens: number; post_tokens?: number };
	  }
	| { type: "stream_event"; event: Record<string, unknown> }
	| { type: "assistant"; message: { id: string; model: string; content: unknown[] }; error?: unknown }
	| { type: "user"; message: { content: unknown } }
	| {
			type: "result";
			subtype: string;
			is_error: boolean;
			result?: string;
			errors?: string[];
			total_cost_usd: number;
			usage: Record<string, unknown>;
	  };

export type PermissionMode = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";

export type PermissionResult =
	{ behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string };

/** Claude Code asks: may it use this tool? Its questions to the user come this way too. */
export type CanUseTool = (
	tool: string,
	input: Record<string, unknown>,
	about: { signal: AbortSignal; title?: string; description?: string },
) => Promise<PermissionResult>;

/** What the Stop hook is told when a turn ends. */
export type StopHookInput = {
	session_crons?: { id: string; schedule: string; recurring?: boolean; prompt: string }[];
};

export type ClaudeOptions = {
	/** The `claude` executable. */
	command: string;
	cwd?: string;
	env: Record<string, string | undefined>;
	permissionMode: PermissionMode;
	/** Which settings files it reads; none of them: []. */
	settingSources: ("user" | "project" | "local")[];
	/** Only tiny's MCP servers. */
	strictMcpConfig?: boolean;
	chrome?: boolean;
	model?: string;
	effort?: string;
	thinkingOff?: boolean;
	resume?: string;
	additionalDirectories?: string[];
	/** MCP servers that live in tiny. */
	mcpServers?: LocalMcpServer[];
	canUseTool?: CanUseTool;
	onStop?: (input: StopHookInput) => void;
	stderr?: (text: string) => void;
};

export type ClaudeContextUsage = {
	totalTokens: number;
	rawMaxTokens: number;
	categories: { kind: string; name: string; tokens: number }[];
};

/** Settings of a running Claude Code that tiny changes. */
export type ClaudeFlagSettings = {
	effortLevel?: string | null;
	permissions?: { additionalDirectories: string[] };
};
