/**
 * The host side of MCP Apps: what a view (a chart from an MCP server) may say to tiny, and the answers. Our own small
 * part of the protocol, version 2026-01-26; anything else gets a proper "not supported". The official package is
 * `@modelcontextprotocol/ext-apps` (`app-bridge`): see docs/design/mcp-and-packaging.md, section 10, for when to switch.
 *
 * View and host exchange JSON-RPC 2.0 messages through the sandbox page (apps/server/src/mcp/sandbox.ts).
 */
import type { McpViewData } from "@tiny/core";

const PROTOCOL = "2026-01-26";

type Json = Record<string, unknown>;
type Message = { jsonrpc?: unknown; id?: string | number; method?: unknown; params?: Json };

export type HostOptions = {
	data: McpViewData;
	/** The arguments of the tool call the result belongs to. */
	args: Json;
	theme: "light" | "dark";
	/** Send a message to the sandbox. */
	post: (message: Json) => void;
	/** The view's content is this tall. */
	onHeight: (height: number) => void;
	/** Open a web page for the user; false: they declined. */
	openLink: (url: string) => boolean;
	/** Call a tool of the view's server; rejects when it is not allowed or fails. */
	callTool: (name: string, args: Json) => Promise<object>;
};

export class McpViewHost {
	readonly #options: HostOptions;
	#theme: "light" | "dark";
	#ready = false;

	constructor(options: HostOptions) {
		this.#options = options;
		this.#theme = options.theme;
	}

	receive(data: unknown): void {
		const message = data as Message | null;
		if (typeof message !== "object" || message?.jsonrpc !== "2.0" || typeof message.method !== "string") return;
		const params = message.params ?? {};
		if (message.id === undefined) this.#notified(message.method, params);
		else this.#requested(message.id, message.method, params);
	}

	setTheme(theme: "light" | "dark"): void {
		if (theme === this.#theme) return;
		this.#theme = theme;
		if (this.#ready) this.#notify("ui/notifications/host-context-changed", { theme });
	}

	/** The view is about to be removed. */
	close(): void {
		if (this.#ready) this.#send({ id: "teardown", method: "ui/resource-teardown", params: { reason: "closed" } });
		this.#ready = false;
	}

	#notified(method: string, params: Json): void {
		const { data, args, onHeight } = this.#options;
		switch (method) {
			case "ui/notifications/sandbox-proxy-ready":
				this.#notify("ui/notifications/sandbox-resource-ready", { html: data.page.html, csp: data.page.csp });
				return;
			case "ui/notifications/initialized":
				if (this.#ready) return;
				this.#ready = true;
				this.#notify("ui/notifications/tool-input", { arguments: args });
				this.#notify("ui/notifications/tool-result", data.result as Json);
				return;
			case "ui/notifications/size-changed":
				if (typeof params.height === "number" && params.height > 0) onHeight(params.height);
				return;
		}
	}

	#requested(id: string | number, method: string, params: Json): void {
		switch (method) {
			case "ui/initialize":
				this.#answer(id, {
					protocolVersion: PROTOCOL,
					hostInfo: { name: "tiny-assistant", version: "1" },
					hostCapabilities: { openLinks: {}, serverTools: {} },
					hostContext: {
						toolInfo: { tool: this.#options.data.tool },
						theme: this.#theme,
						displayMode: "inline",
						availableDisplayModes: ["inline"],
						locale: navigator.language,
						timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
						platform: "web",
					},
				});
				return;
			case "tools/call": {
				const args = typeof params.arguments === "object" && params.arguments ? (params.arguments as Json) : {};
				this.#options.callTool(String(params.name), args).then(
					(result) => this.#answer(id, result as Json),
					(error) => this.#refuse(id, -32000, error instanceof Error ? error.message : String(error)),
				);
				return;
			}
			case "ping":
				this.#answer(id, {});
				return;
			case "ui/request-display-mode":
				this.#answer(id, { mode: "inline" });
				return;
			case "ui/open-link": {
				const url = typeof params.url === "string" && /^https?:\/\//i.test(params.url) ? params.url : undefined;
				if (url && this.#options.openLink(url)) this.#answer(id, {});
				else this.#refuse(id, -32000, url ? "The user declined" : "Only http and https links can be opened");
				return;
			}
			default:
				this.#refuse(id, -32601, `${method} is not supported`);
		}
	}

	#notify(method: string, params: Json): void {
		this.#send({ method, params });
	}

	#answer(id: string | number, result: Json): void {
		this.#send({ id, result });
	}

	#refuse(id: string | number, code: number, message: string): void {
		this.#send({ id, error: { code, message } });
	}

	#send(message: Json): void {
		this.#options.post({ jsonrpc: "2.0", ...message });
	}
}
