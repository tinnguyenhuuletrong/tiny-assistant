/**
 * The host side of MCP Apps: what an app (a page from an MCP server, shown in the chat) may say to tiny, and the
 * answers. Our own small module for version 2026-01-26; anything else gets a proper "not supported". The official package
 * is `@modelcontextprotocol/ext-apps` (`app-bridge`): see docs/design/mcp-and-packaging.md, section 10, for why not.
 *
 * App and host exchange JSON-RPC 2.0 messages through the sandbox page (apps/server/src/mcp/sandbox.ts). What needs the
 * user or the daemon is up to `HostActions`; a rejected promise becomes the error the app gets.
 */
import { MCP_APP_METHODS, type McpApp, type McpAppRequest } from "@tiny/core/protocol";
import { type ContentBlock, contextText, type Download, downloadsOf, type Message, messageOf } from "./mcpContent.ts";

const PROTOCOL = "2026-01-26";

/** How long an app may take to save its work before it is removed. */
const TEARDOWN_MS = 1000;

type Json = Record<string, unknown>;
type Id = string | number;
type Incoming = { jsonrpc?: unknown; id?: Id; method?: unknown; params?: Json };

export type DisplayMode = "inline" | "fullscreen" | "pip";
const MODES: readonly DisplayMode[] = ["inline", "fullscreen", "pip"];

/** The tool call an app belongs to, as far as it has come. */
export type AppCall = {
	args: Json;
	/** The model is still writing `args`. */
	writing?: boolean;
	result?: object;
	/** There will be no result, because of this. */
	cancelled?: string;
};

/** What the app knows about its surroundings; it hears about changes. */
export type HostContext = {
	theme: "light" | "dark";
	displayMode: DisplayMode;
	[key: string]: unknown;
};

export type HostActions = {
	/** The app's content is this tall. */
	onHeight(height: number): void;
	/** The app said which modes it can be shown in. */
	onModes(modes: DisplayMode[]): void;
	/** The app wants to be closed. */
	onClose(): void;
	/** Show the app in this mode; returns the mode it is in afterwards. */
	setMode(mode: DisplayMode): DisplayMode;
	openLink(url: string): Promise<void>;
	download(files: Download[]): Promise<void>;
	/** Send a message in the user's name. */
	sendMessage(message: Message): Promise<void>;
	/** Keep this for the model, for the user's next message. */
	setModelContext(text: string): Promise<void>;
	/** Ask the app's server. */
	askServer(method: McpAppRequest["method"], params: Json): Promise<object>;
};

export type HostOptions = {
	app: McpApp;
	callId: string;
	call: AppCall;
	context: HostContext;
	actions: HostActions;
	/** Send a message to the sandbox. */
	post: (message: Json) => void;
};

class Refusal extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

const isMode = (value: unknown): value is DisplayMode => MODES.includes(value as DisplayMode);

export class McpAppHost {
	readonly #options: HostOptions;
	#call: AppCall;
	#context: HostContext;
	/** Modes the app can be shown in; undefined when it did not say. */
	#modes: DisplayMode[] | undefined;
	#ready = false;
	/** What the app has been told of the call. */
	#told = { partial: "", input: false, end: false };
	#tornDown: (() => void) | undefined;

	constructor(options: HostOptions) {
		this.#options = options;
		this.#call = options.call;
		this.#context = options.context;
	}

	receive(data: unknown): void {
		const message = data as Incoming | null;
		if (typeof message !== "object" || message?.jsonrpc !== "2.0") return;
		if (typeof message.method !== "string") {
			if (message.id === "teardown") this.#tornDown?.();
			return;
		}
		const params = message.params ?? {};
		if (message.id === undefined) this.#notified(message.method, params);
		else void this.#requested(message.id, message.method, params);
	}

	/** The call went on. */
	update(call: AppCall): void {
		this.#call = call;
		this.#tell();
	}

	setContext(context: HostContext): void {
		const changed = Object.entries(context).filter(
			([key, value]) => JSON.stringify(value) !== JSON.stringify(this.#context[key]),
		);
		this.#context = context;
		if (this.#ready && changed.length > 0)
			this.#notify("ui/notifications/host-context-changed", Object.fromEntries(changed));
	}

	/** The app is about to be removed; resolves when it is done with its own work, or took too long. */
	async close(): Promise<void> {
		if (!this.#ready) return;
		this.#ready = false;
		await new Promise<void>((resolve) => {
			this.#tornDown = resolve;
			setTimeout(resolve, TEARDOWN_MS);
			this.#send({ id: "teardown", method: "ui/resource-teardown", params: { reason: "closed" } });
		});
	}

	/** Bring the app up to date with the call: arguments while they are written, then all of them, then the result. */
	#tell(): void {
		if (!this.#ready || this.#told.end) return;
		const { args, writing, result, cancelled } = this.#call;
		if (writing && !result && cancelled === undefined) {
			const partial = JSON.stringify(args);
			if (this.#told.input || partial === this.#told.partial || partial === "{}") return;
			this.#told.partial = partial;
			this.#notify("ui/notifications/tool-input-partial", { arguments: args });
			return;
		}
		if (!this.#told.input && !(writing && cancelled !== undefined)) {
			this.#told.input = true;
			this.#notify("ui/notifications/tool-input", { arguments: args });
		}
		if (!result && cancelled === undefined) return;
		this.#told.end = true;
		if (result) this.#notify("ui/notifications/tool-result", result as Json);
		else this.#notify("ui/notifications/tool-cancelled", { reason: cancelled });
	}

	#notified(method: string, params: Json): void {
		const { app, actions } = this.#options;
		switch (method) {
			case "ui/notifications/initialized":
				if (this.#ready) return;
				this.#ready = true;
				this.#tell();
				return;
			case "ui/notifications/size-changed":
				if (typeof params.height === "number" && params.height > 0) actions.onHeight(params.height);
				return;
			case "ui/notifications/request-teardown":
				actions.onClose();
				return;
			case "notifications/message":
				console.debug(`[${app.server}]`, params.level, params.data);
				return;
		}
	}

	async #requested(id: Id, method: string, params: Json): Promise<void> {
		try {
			this.#send({ id, result: await this.#answer(method, params) });
		} catch (error) {
			const code = error instanceof Refusal ? error.code : -32000;
			this.#send({ id, error: { code, message: error instanceof Error ? error.message : String(error) } });
		}
	}

	async #answer(method: string, params: Json): Promise<object> {
		const { app, callId, actions } = this.#options;
		if ((MCP_APP_METHODS as readonly string[]).includes(method))
			return actions.askServer(method as McpAppRequest["method"], params);
		switch (method) {
			case "ping":
				return {};
			case "ui/initialize": {
				const { availableDisplayModes: modes } = (params.appCapabilities ?? {}) as { availableDisplayModes?: unknown };
				this.#modes = Array.isArray(modes) ? modes.filter(isMode) : undefined;
				actions.onModes(this.#modes ?? []);
				return {
					protocolVersion: PROTOCOL,
					hostInfo: { name: "tiny-assistant", version: "1" },
					hostCapabilities: {
						openLinks: {},
						downloadFile: {},
						serverTools: {},
						serverResources: {},
						logging: {},
						updateModelContext: { text: {}, structuredContent: {} },
						message: { text: {}, image: {}, audio: {}, resource: {}, resourceLink: {} },
						sandbox: {
							csp: app.page.csp,
							permissions: Object.fromEntries(app.page.permissions.map((name) => [name, {}])),
						},
					},
					hostContext: {
						...this.#context,
						toolInfo: { id: callId, tool: app.tool },
						availableDisplayModes: MODES,
					},
				};
			}
			case "ui/request-display-mode": {
				const { mode } = params;
				// Many apps ask for a mode without having declared it; only a declaration that leaves it out forbids it.
				const known = isMode(mode) && (mode === "inline" || (this.#modes ?? MODES).includes(mode));
				return { mode: known ? actions.setMode(mode) : this.#context.displayMode };
			}
			case "ui/open-link": {
				if (typeof params.url !== "string" || !/^https?:\/\//i.test(params.url))
					throw new Refusal(-32602, "Only http and https links can be opened");
				await actions.openLink(params.url);
				return {};
			}
			case "ui/download-file": {
				const files = downloadsOf(params.contents);
				if (files.length === 0) throw new Refusal(-32602, "Nothing to download");
				await actions.download(files);
				return {};
			}
			case "ui/message": {
				const message = messageOf(params.content as ContentBlock | ContentBlock[] | undefined);
				if (params.role !== "user") throw new Refusal(-32602, 'Only messages with the role "user" can be sent');
				if (!message.text.trim() && message.files.length === 0) throw new Refusal(-32602, "The message is empty");
				await actions.sendMessage(message);
				return {};
			}
			case "ui/update-model-context":
				await actions.setModelContext(contextText(params.content, params.structuredContent));
				return {};
			default:
				throw new Refusal(-32601, `${method} is not supported`);
		}
	}

	#notify(method: string, params: Json): void {
		this.#send({ method, params });
	}

	#send(message: Json): void {
		this.#options.post({ jsonrpc: "2.0", ...message });
	}
}
