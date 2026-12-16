/**
 * The MCP servers of tiny.yaml, one connection each, shared by every chat of both engines. Servers connect in the
 * background: a slow or broken one delays nothing and affects no other.
 */
import type { Registry } from "@earendil-works/pi-durable";
import type { McpServerInfo, ToolInfo } from "@tiny/core/protocol";
import type { Config } from "../config.ts";
import { type AppDb, outsideDurableCommit } from "../db.ts";
import { MCP_TIMING, McpConnection, type McpTiming, serverFingerprint } from "./connection.ts";
import { McpLogins } from "./logins.ts";
import { mcpToolName } from "./naming.ts";
import { McpSignIns } from "./sign-in.ts";
import { createMcpExtension } from "./tools.ts";

export class McpLayer {
	readonly signIns = new McpSignIns();
	readonly #connections = new Map<string, McpConnection>();
	readonly #db: AppDb;
	readonly #registry: Registry;
	readonly #onChange: () => void;
	/** The last line logged per server, so a server that keeps failing the same way is logged once. */
	readonly #logged = new Map<string, string>();
	#closed = false;

	constructor(
		config: Pick<Config, "mcpServers" | "masterKey">,
		options: {
			db: AppDb;
			registry: Registry;
			version: string;
			onChange: () => void;
			timing?: Partial<McpTiming> | undefined;
		},
	) {
		this.#db = options.db;
		this.#registry = options.registry;
		this.#onChange = options.onChange;
		this.#db.forgetMcpServers(Object.keys(config.mcpServers));
		const logins = new McpLogins(this.#db, config.masterKey);
		for (const [name, server] of Object.entries(config.mcpServers)) {
			const fingerprint = serverFingerprint(server);
			const connection = new McpConnection(name, server, {
				version: options.version,
				timing: { ...MCP_TIMING, ...options.timing },
				remembered: this.#db.mcpCatalog(name, fingerprint),
				logins,
				saveView: async (view) => {
					await outsideDurableCommit();
					this.#db.insertMcpView(view);
				},
				onChange: (change) => {
					this.#log(connection);
					if (change === "catalog") {
						this.#registry.install(createMcpExtension(connection));
						void this.#remember(connection, fingerprint);
					}
					this.#onChange();
				},
			});
			this.#connections.set(name, connection);
			// From the last connection, so a chat that continues after a restart has its tools at once.
			this.#registry.install(createMcpExtension(connection));
		}
	}

	start(): void {
		for (const connection of this.#connections.values()) void connection.connect();
	}

	async close(): Promise<void> {
		this.#closed = true;
		await Promise.all([...this.#connections.values()].map((connection) => connection.close()));
	}

	get(name: string): McpConnection | undefined {
		return this.#connections.get(name);
	}

	connections(): McpConnection[] {
		return [...this.#connections.values()];
	}

	list(): McpServerInfo[] {
		return this.connections().map((connection) => connection.info());
	}

	tools(): ToolInfo[] {
		return this.connections().flatMap((connection) =>
			connection.modelTools().map((tool) => ({
				name: mcpToolName(connection.name, tool.name),
				description: tool.description ?? tool.title ?? "",
				source: `mcp:${connection.name}`,
			})),
		);
	}

	#log(connection: McpConnection): void {
		const { name, state, reason, tools } = connection.info();
		const line = `${name}: ${state}${state === "ready" ? `, ${tools} tools` : ""}${reason ? ` (${reason})` : ""}`;
		if (state === "connecting" || this.#logged.get(name) === line) return;
		this.#logged.set(name, line);
		console.log(`[mcp] ${line}`);
	}

	async #remember(connection: McpConnection, fingerprint: string): Promise<void> {
		await outsideDurableCommit();
		if (!this.#closed) this.#db.rememberMcpServer(connection.name, fingerprint, connection.catalog);
	}
}
