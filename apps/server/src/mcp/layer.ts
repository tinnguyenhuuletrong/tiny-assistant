/**
 * The MCP servers of tiny.yaml, one connection each, shared by every chat of both engines. Servers connect in the
 * background: a slow or broken one delays nothing and affects no other.
 */
import type { McpServerInfo } from "@tiny/core/protocol";
import type { Config } from "../config.ts";
import type { AppDb } from "../db.ts";
import { MCP_TIMING, McpConnection, type McpTiming, serverFingerprint } from "./connection.ts";

export class McpLayer {
	readonly #connections = new Map<string, McpConnection>();
	readonly #db: AppDb;
	readonly #onChange: () => void;
	/** The last line logged per server, so a server that keeps failing the same way is logged once. */
	readonly #logged = new Map<string, string>();
	#closed = false;

	constructor(
		config: Pick<Config, "mcpServers">,
		options: { db: AppDb; version: string; onChange: () => void; timing?: Partial<McpTiming> | undefined },
	) {
		this.#db = options.db;
		this.#onChange = options.onChange;
		this.#db.forgetMcpServers(Object.keys(config.mcpServers));
		for (const [name, server] of Object.entries(config.mcpServers)) {
			const fingerprint = serverFingerprint(server);
			const connection = new McpConnection(name, server, {
				version: options.version,
				timing: { ...MCP_TIMING, ...options.timing },
				remembered: this.#db.mcpCatalog(name, fingerprint),
				onChange: (change) => {
					this.#log(connection);
					if (change === "catalog") this.#remember(connection, fingerprint);
					this.#onChange();
				},
			});
			this.#connections.set(name, connection);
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

	#log(connection: McpConnection): void {
		const { name, state, reason, tools } = connection.info();
		const line = `${name}: ${state}${state === "ready" ? `, ${tools} tools` : ""}${reason ? ` (${reason})` : ""}`;
		if (state === "connecting" || this.#logged.get(name) === line) return;
		this.#logged.set(name, line);
		console.log(`[mcp] ${line}`);
	}

	/** After a macrotask, when no pi-durable transaction can be open on this thread (see `outsideDurableCommit`). */
	#remember(connection: McpConnection, fingerprint: string): void {
		setImmediate(() => {
			if (!this.#closed) this.#db.rememberMcpServer(connection.name, fingerprint, connection.catalog);
		});
	}
}
