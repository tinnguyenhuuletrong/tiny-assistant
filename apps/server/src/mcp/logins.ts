/**
 * The logins of MCP servers (OAuth clients and tokens), one per server URL. With `TINY_MASTER_KEY` they are kept in the
 * app database, encrypted with AES-256-GCM and bound to their URL, so a row cannot be moved to another server. Without
 * it they live in memory until the daemon stops.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { McpOAuthServerStore, McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { type AppDb, outsideDurableCommit } from "../db.ts";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The 32 bytes of a `TINY_MASTER_KEY` made with `openssl rand -base64 32`; undefined when it is not one. */
export function parseMasterKey(text: string): Uint8Array | undefined {
	return /^[A-Za-z0-9+/]{43}=$/.test(text) ? Buffer.from(text, "base64") : undefined;
}

export function encryptLogin(key: Uint8Array, serverUrl: string, state: McpOAuthState): Uint8Array {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(serverUrl));
	const text = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), text]);
}

/** Throws when the key or the URL is another one, or the data was changed. */
export function decryptLogin(key: Uint8Array, serverUrl: string, data: Uint8Array): McpOAuthState {
	const iv = data.subarray(0, IV_BYTES);
	const tag = data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
	const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES })
		.setAAD(Buffer.from(serverUrl))
		.setAuthTag(tag);
	const text = Buffer.concat([decipher.update(data.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
	return JSON.parse(text.toString("utf8")) as McpOAuthState;
}

/** The login of one server. Servers of tiny.yaml with the same URL share it. */
export class McpLogin implements McpOAuthServerStore {
	readonly #db: AppDb;
	readonly #key: Uint8Array | undefined;
	readonly #id: string;
	#state: McpOAuthState | undefined;
	#refreshes: Promise<unknown> = Promise.resolve();

	constructor(
		readonly serverUrl: string,
		db: AppDb,
		key: Uint8Array | undefined,
	) {
		this.#db = db;
		this.#key = key;
		this.#id = createHash("sha256").update(serverUrl).digest("hex");
		const stored = key && db.mcpLogin(this.#id);
		if (!stored) return;
		try {
			this.#state = decryptLogin(key, serverUrl, stored);
		} catch {
			console.warn(`[mcp] TINY_MASTER_KEY does not open the login of ${new URL(serverUrl).origin}: sign in again`);
		}
	}

	/** Whether there is a login, and whether it outlives the daemon. */
	get signedIn(): "kept" | "until-restart" | undefined {
		if (!this.#state?.tokens) return undefined;
		return this.#key ? "kept" : "until-restart";
	}

	load(): McpOAuthState | undefined {
		return this.#state;
	}

	/** pi-mcp waits for this before it uses new tokens: a server may cancel a login whose old token is used twice. */
	async save(state: McpOAuthState): Promise<void> {
		this.#state = state;
		if (!this.#key) return;
		await outsideDurableCommit();
		// Of two saves that wait, the last state wins; `forget` may have come in between.
		if (this.#state) this.#db.saveMcpLogin(this.#id, encryptLogin(this.#key, this.serverUrl, this.#state));
	}

	async forget(): Promise<void> {
		this.#state = undefined;
		await outsideDurableCommit();
		if (!this.#state) this.#db.deleteMcpLogin(this.#id);
	}

	/** One refresh at a time. The daemon is the only process that uses its database, so a queue is enough. */
	withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#refreshes.then(fn);
		this.#refreshes = run.catch(() => {});
		return run;
	}
}

export class McpLogins {
	readonly #logins = new Map<string, McpLogin>();
	readonly #db: AppDb;
	readonly #key: Uint8Array | undefined;

	constructor(db: AppDb, key: Uint8Array | undefined) {
		this.#db = db;
		this.#key = key;
	}

	of(serverUrl: string): McpLogin {
		const known = this.#logins.get(serverUrl);
		if (known) return known;
		const login = new McpLogin(serverUrl, this.#db, this.#key);
		this.#logins.set(serverUrl, login);
		return login;
	}
}
