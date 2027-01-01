/**
 * The assistant folder is the user's whole project: `tiny.yaml` (settings), `.env` (secrets), `SYSTEM.md`, `tools/`,
 * and `workflows/`. Everything else in this repo is the library that runs it. Any text in the YAML may take a secret
 * with `${NAME}`. Both files are read once, at start.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { type McpHttpServerConfig, type McpStdioServerConfig, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import {
	mcpHttpServerProperties,
	mcpServerBaseProperties,
	mcpStdioServerProperties,
} from "@earendil-works/pi-mcp/config-schema";
import {
	arr,
	bool,
	compile,
	int,
	map,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	unknown,
} from "@earendil-works/pi-schema";
import { parseMasterKey } from "./mcp/logins.ts";

export type Config = {
	host: string;
	port: number;
	/** Where the apps of MCP servers run: a port of their own keeps them out of the web app's origin. */
	sandboxPort: number;
	/** Where browsers reach the daemon (`server.publicUrl`), without a path: logins of MCP servers return there. */
	publicUrl: string | undefined;
	/** Where the SQLite database and other state live. */
	dataDir: string;
	/** The assistant folder: `<dir>/tiny.yaml`, `<dir>/.env`, `<dir>/tools/*.ts`, `<dir>/workflows/*.ts`, optional `<dir>/SYSTEM.md`. */
	assistantDir: string;
	/** Built web app to serve; absent: API only. */
	webDir: string | undefined;
	/** The custom UI beside the chat: a subfolder of the assistant folder (`ui`); absent: the standard chat only. */
	ui: string | undefined;
	/** Model providers to enable (pi-ai provider ids); default `claude-code`. */
	providers: string[];
	/** `provider/modelId` for new sessions; absent: the first available model. */
	defaultModel: string | undefined;
	/** Largest file a message may carry (`uploads.maxMb`, default 30 MB). */
	maxUploadBytes: number;
	/** Engines offered for new sessions besides `pi` (always on): `claude-code` by default. */
	engines: string[];
	/** How long a chat's vendor CLI stays open after its last turn, when it has no background work (`cliIdleMinutes`). */
	cliIdleMs: number;
	/** The agy engine (`agy`, Google's Antigravity CLI). */
	agy: {
		/** `agy` executable, a name on the PATH or a path. */
		command: string;
	};
	/** The Claude Code engine (`claude-code`). */
	claude: {
		/** `claude` executable, a name on the PATH or a path. */
		command: string;
		/** What runs it: the Claude Agent SDK, or the plain CLI over its JSON lines. */
		driver: "sdk" | "cli";
		permissionMode: "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";
		/**
		 * `minimal`: Claude Code's own prompt and tools, the project's CLAUDE.md and settings, tiny's MCP servers.
		 * `full`: also your user settings (skills, plugins, hooks, MCP servers), as `claude` starts.
		 */
		setup: "minimal" | "full";
		/** Claude in Chrome: on, off, or undefined to follow your Claude Code settings. */
		chrome: boolean | undefined;
		/** Let the CLI use `ANTHROPIC_API_KEY` (API billing) instead of your Claude login. */
		useApiKey: boolean;
		/** Export Claude Code's OpenTelemetry metrics, events, and traces (`claude.telemetry`); absent: off. */
		otel: ClaudeTelemetry | undefined;
	};
	/** Folders the project picker may browse. */
	fsRoots: string[];
	/** The public file that says who tiny is to login servers (`mcp.clientMetadataUrl`). */
	clientMetadataUrl: string;
	/** MCP servers by name (`mcp.servers`), without the disabled ones. */
	mcpServers: Record<string, McpServer>;
	/** Variables that hold secrets: those in `.env`, and tiny's own. Programs tiny starts do not get them by default. */
	secretNames: string[];
	/** Encrypts the logins of MCP servers (`TINY_MASTER_KEY`); absent: they are forgotten when the daemon stops. */
	masterKey: Uint8Array | undefined;
	/** Optional shared secret (`TINY_TOKEN`). When set, clients must send it (Bearer header or `?token=`). */
	token: string | undefined;
	/** Tailscale logins allowed through `tailscale serve` (the `Tailscale-User-Login` header); empty: any tailnet user. */
	allowedLogins: string[];
	/** Extra `Host` names to accept (beyond IPs, localhost, this machine's own name, `.ts.net`). */
	allowedHosts: string[];
	/** Extra browser origins allowed to make changes, besides the daemon's own (with `server.publicUrl`'s). */
	allowedOrigins: string[];
	/** Accept connections from outside loopback and the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48). Off by default. */
	allowAnyNetwork: boolean;
	/** Spending limits (`limits`). */
	limits: {
		/** Most US dollars that runs may cost in one day (local time); absent: no limit. */
		dailyUsd: number | undefined;
	};
};

export type McpServer = (({ kind: "stdio" } & McpStdioServerConfig) | ({ kind: "http" } & McpHttpServerConfig)) & {
	/** Tools the server's apps may call without asking, besides those it marks as read-only. */
	viewTools?: string[];
	/** False: off in new chats (`default: off`); each chat can switch it. */
	defaultOn?: boolean;
};

export type ClaudeTelemetry = {
	/** OTLP/HTTP base URL (`/v1/metrics`, `/v1/logs`, `/v1/traces` are added), e.g. `http://127.0.0.1:7070`. */
	endpoint: string;
	/** Also export prompt and response text, tool arguments (Bash commands, file paths), and tool output. */
	content: boolean;
};

const repoRoot = resolve(import.meta.dir, "../../..");

const ConfigFile = obj({
	dataDir: opt(str({ minLength: 1 })),
	ui: opt(str({ minLength: 1 })),
	server: opt(
		obj({
			host: opt(str({ minLength: 1 })),
			port: opt(int({ minimum: 0, maximum: 65535 })),
			sandboxPort: opt(int({ minimum: 0, maximum: 65535 })),
			publicUrl: opt(str({ minLength: 1 })),
			webDir: opt(str({ minLength: 1 })),
		}),
	),
	access: opt(
		obj({
			allowedLogins: opt(arr(str())),
			allowedHosts: opt(arr(str())),
			allowedOrigins: opt(arr(str())),
			allowAnyNetwork: opt(bool()),
		}),
	),
	models: opt(obj({ providers: opt(arr(str())), default: opt(str()) })),
	engines: opt(arr(oneOf(["claude-code", "agy"]))),
	cliIdleMinutes: opt(num({ minimum: 0, maximum: 10_080 })),
	agy: opt(obj({ command: opt(str({ minLength: 1 })) })),
	claude: opt(
		obj({
			command: opt(str({ minLength: 1 })),
			driver: opt(oneOf(["sdk", "cli"])),
			permissionMode: opt(oneOf(["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"])),
			setup: opt(oneOf(["minimal", "full"])),
			chrome: opt(oneOf(["on", "off", "settings", true, false])),
			useApiKey: opt(bool()),
			telemetry: opt(obj({ endpoint: str({ pattern: "^https?://[^/]" }), content: opt(bool()) })),
		}),
	),
	uploads: opt(obj({ maxMb: opt(num({ exclusiveMinimum: 0 })) })),
	limits: opt(obj({ dailyUsd: opt(num({ exclusiveMinimum: 0 })) })),
	projects: opt(obj({ roots: opt(arr(str({ minLength: 1 }))) })),
	mcp: opt(obj({ clientMetadataUrl: opt(str({ pattern: "^https://[^/]+/." })), servers: opt(map(unknown())) })),
});
type ConfigFile = Static<typeof ConfigFile>;
const configFile = compile(ConfigFile);

/** Settings that were environment variables before `tiny.yaml`, and where each one lives now. */
const MOVED: Record<string, string> = {
	TINY_HOST: "server.host",
	TINY_PORT: "server.port",
	TINY_WEB_DIR: "server.webDir",
	TINY_DATA_DIR: "dataDir",
	TINY_PROVIDERS: "models.providers",
	TINY_DEFAULT_MODEL: "models.default",
	TINY_ENGINES: "engines",
	TINY_CLAUDE_COMMAND: "claude.command",
	TINY_CLAUDE_PERMISSION_MODE: "claude.permissionMode",
	TINY_CLAUDE_CHROME: "claude.chrome",
	TINY_CLAUDE_USE_API_KEY: "claude.useApiKey",
	TINY_CLAUDE_OTEL_ENDPOINT: "claude.telemetry.endpoint",
	TINY_CLAUDE_OTEL_CONTENT: "claude.telemetry.content",
	TINY_MAX_UPLOAD_MB: "uploads.maxMb",
	TINY_FS_ROOTS: "projects.roots",
	TINY_ALLOWED_LOGINS: "access.allowedLogins",
	TINY_ALLOWED_HOSTS: "access.allowedHosts",
	TINY_ALLOWED_ORIGINS: "access.allowedOrigins",
	TINY_ALLOW_ANY_NETWORK: "access.allowAnyNetwork",
};

type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
	constructor(source: string, problems: string[]) {
		super(
			`${source} has ${problems.length === 1 ? "a problem" : "problems"}:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
		);
		this.name = "ConfigError";
	}
}

/** `/mcp/servers/eye/args/0` as `mcp.servers.eye.args[0]`. */
function dotted(pointer: string): string {
	return pointer
		.split("/")
		.slice(1)
		.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
		.reduce((path, part) => (/^\d+$/.test(part) ? `${path}[${part}]` : path ? `${path}.${part}` : part), "");
}

/**
 * Fill in `${NAME}` from the environment, and drop keys without a value: a section whose lines are all commented out
 * is null in YAML, and means "the defaults". An MCP server without a value is a mistake, so it stays to be reported.
 */
function resolveValues(value: unknown, env: Env, path: string, problems: string[]): unknown {
	if (typeof value === "string") {
		return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
			if (!env[name]) problems.push(`${dotted(path)}: \${${name}} is not set in .env or the environment`);
			return env[name] ?? "";
		});
	}
	if (Array.isArray(value)) return value.map((item, index) => resolveValues(item, env, `${path}/${index}`, problems));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, item]) => item !== null || path === "/mcp/servers")
			.map(([key, item]) => [
				key,
				resolveValues(item, env, `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`, problems),
			]),
	);
}

/** Fields tiny adds to the usual server entry. */
const serverExtras = compile(
	obj({ viewTools: opt(arr(str({ minLength: 1 }))), default: opt(oneOf(["on", "off", true, false])) }),
);

/** Published from `site/` by the project. Anyone's tiny may use it: it says only where logins return on this machine. */
const CLIENT_METADATA_URL = "https://tinnguyenhuuletrong.github.io/tiny-assistant/oauth/client.json";

/** A shorter token could be guessed. */
const MIN_TOKEN_LENGTH = 16;

/** Tool names carry the server's name and have 64 characters in all. */
const MAX_SERVER_NAME = 32;

function mcpServers(entries: Record<string, unknown>, folder: string, problems: string[]): Record<string, McpServer> {
	const servers: Record<string, McpServer> = {};
	for (const [name, entry] of Object.entries(entries)) {
		const result = validateMcpServerConfig(name, entry, {
			// Checked at the sign-in, which reads the document.
			checkMetadataDocumentCallback: () => undefined,
		});
		if (result.kind !== "invalid") {
			const known = { ...mcpServerBaseProperties, ...mcpHttpServerProperties, ...mcpStdioServerProperties };
			const extras = Object.fromEntries(Object.entries(result.config).filter(([key]) => !Object.hasOwn(known, key)));
			for (const error of serverExtras.errors(extras))
				problems.push(`mcp.servers.${name}${error.path ? `.${dotted(error.path)}` : ""}: ${error.message}`);
			for (const key of ["callbackPort", "callbackUrl"])
				if (Object.hasOwn((result.config as McpHttpServerConfig).oauth ?? {}, key))
					problems.push(`mcp.servers.${name}.oauth.${key}: not used here; logins return to server.publicUrl`);
		}
		if (result.kind === "invalid") problems.push(`mcp.servers.${name}: ${result.error}`);
		else if (/^tiny(-\d+)?$/.test(name))
			problems.push(`mcp.servers.${name}: tiny and tiny-<number> are tiny's own servers; pick another name`);
		else if (name.length > MAX_SERVER_NAME)
			problems.push(`mcp.servers.${name}: a name can have at most ${MAX_SERVER_NAME} characters`);
		else if (result.config.enabled === false) continue;
		else {
			const { default: chats, ...config } = result.config as typeof result.config & { default?: unknown };
			const defaultOn = chats !== "off" && chats !== false;
			if (result.kind === "http") servers[name] = { ...(config as McpHttpServerConfig), kind: "http", defaultOn };
			else {
				const stdio = config as McpStdioServerConfig;
				servers[name] = { ...stdio, kind: "stdio", cwd: resolvePath(stdio.cwd ?? ".", folder), defaultOn };
			}
		}
	}
	return servers;
}

/**
 * `ui`: one plain folder name inside the assistant folder (its files are served to the browser, so nothing outside it,
 * and not `tools` or `workflows`, whose code is the daemon's).
 */
function uiFolder(value: string, folder: string, problems: string[]): string | undefined {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) || ["tools", "workflows", "node_modules"].includes(value)) {
		problems.push(`ui: expected the name of a folder in the assistant folder (like canvas), not "${value}"`);
		return undefined;
	}
	if (!existsSync(join(folder, value, "state.ts"))) {
		problems.push(`ui: ${join(folder, value)} needs a state.ts that exports defineUI(...)`);
		return undefined;
	}
	return value;
}

/** `~` and `~/...` in the home folder; anything else relative to `baseDir`. */
function resolvePath(value: string, baseDir: string): string {
	return value === "~" || value.startsWith("~/") ? join(homedir(), value.slice(1)) : resolve(baseDir, value);
}

/** The origin of `server.publicUrl`; null when logins cannot return there: they need HTTPS except on this machine. */
function publicOrigin(value: string): string | null {
	if (!URL.canParse(value)) return null;
	const url = new URL(value);
	const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	return (local || url.protocol === "https:") && url.href === `${url.origin}/` ? url.origin : null;
}

/** The settings in `text`, defaults for the rest. Relative paths start at `folder`; `source` names the file in errors. */
export function parseConfig(
	text: string,
	env: Env = {},
	folder = join(repoRoot, "assistant"),
	source = "tiny.yaml",
): Config {
	const problems = Object.entries(MOVED)
		.filter(([name]) => env[name] !== undefined)
		.map(([name, key]) => `the environment variable ${name} is no longer read; set ${key} here instead`);

	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(text) ?? {};
	} catch (error) {
		throw new ConfigError(source, [error instanceof Error ? error.message : String(error)]);
	}
	const file = resolveValues(parsed, env, "", problems) as ConfigFile;
	for (const error of configFile.errors(file)) {
		const path = dotted(error.path);
		const hint = path.startsWith("projects.roots[") ? ' (write the home folder as "~", in quotes)' : "";
		problems.push(`${path || "the file"}: ${error.message}${hint}`);
	}
	if (problems.length > 0) throw new ConfigError(source, problems);
	const servers = mcpServers(file.mcp?.servers ?? {}, folder, problems);
	const publicUrl = file.server?.publicUrl === undefined ? undefined : publicOrigin(file.server.publicUrl);
	if (publicUrl === null) {
		problems.push("server.publicUrl: expected https://<name>, without a path (http only for localhost or 127.0.0.1)");
	}
	const masterKey = env.TINY_MASTER_KEY ? parseMasterKey(env.TINY_MASTER_KEY) : undefined;
	if (env.TINY_TOKEN && env.TINY_TOKEN.length < MIN_TOKEN_LENGTH) {
		problems.push(
			`TINY_TOKEN in .env: use at least ${MIN_TOKEN_LENGTH} random characters, as \`openssl rand -hex 16\` prints`,
		);
	}
	if (env.TINY_MASTER_KEY && !masterKey) {
		problems.push("TINY_MASTER_KEY in .env: expected 32 random bytes in base64, as `openssl rand -base64 32` prints");
	}
	const ui = file.ui === undefined ? undefined : uiFolder(file.ui, folder, problems);
	if (problems.length > 0) throw new ConfigError(source, problems);

	const path = (value: string) => resolvePath(value, folder);
	const chrome = file.claude?.chrome ?? "off";
	const telemetry = file.claude?.telemetry;
	const port = file.server?.port ?? 7777;
	return {
		host: file.server?.host ?? "127.0.0.1",
		port,
		sandboxPort: file.server?.sandboxPort ?? (port === 0 ? 0 : port + 1),
		publicUrl: publicUrl ?? undefined,
		dataDir: path(file.dataDir ?? "~/.tiny-assistant"),
		assistantDir: folder,
		webDir: file.server?.webDir ? path(file.server.webDir) : join(repoRoot, "apps/web/dist"),
		ui,
		providers: file.models?.providers ?? ["claude-code"],
		defaultModel: file.models?.default || undefined,
		maxUploadBytes: Math.round((file.uploads?.maxMb ?? 30) * 1024 * 1024),
		engines: file.engines ?? ["claude-code"],
		cliIdleMs: (file.cliIdleMinutes ?? 30) * 60_000,
		agy: { command: file.agy?.command ?? "agy" },
		claude: {
			command: file.claude?.command ?? (env.PI_CLAUDE_CODE_COMMAND || "claude"),
			driver: file.claude?.driver ?? "sdk",
			permissionMode: file.claude?.permissionMode ?? "bypassPermissions",
			setup: file.claude?.setup ?? "minimal",
			chrome: chrome === "settings" ? undefined : chrome === "on" || chrome === true,
			useApiKey: file.claude?.useApiKey ?? false,
			otel: telemetry && {
				endpoint: telemetry.endpoint.replace(/\/+$/, ""),
				content: telemetry.content ?? false,
			},
		},
		fsRoots: (file.projects?.roots?.length ? file.projects.roots : ["~"]).map(path),
		clientMetadataUrl: file.mcp?.clientMetadataUrl ?? CLIENT_METADATA_URL,
		mcpServers: servers,
		secretNames: ["TINY_TOKEN", "TINY_MASTER_KEY"],
		masterKey,
		token: env.TINY_TOKEN || undefined,
		allowedLogins: file.access?.allowedLogins ?? [],
		allowedHosts: [
			...(file.access?.allowedHosts ?? []).map((host) => host.toLowerCase()),
			...(publicUrl ? [new URL(publicUrl).hostname] : []),
		],
		// A proxy in front needs no entry when it passes the browser's own Host: its origin is then the daemon's.
		allowedOrigins: [...(file.access?.allowedOrigins ?? []), ...(publicUrl ? [publicUrl] : [])],
		allowAnyNetwork: file.access?.allowAnyNetwork ?? false,
		limits: { dailyUsd: file.limits?.dailyUsd },
	};
}

/** The assistant folder: `TINY_ASSISTANT_DIR`, or `assistant/` in this repo. */
export function assistantFolder(env: Env = process.env): string {
	return env.TINY_ASSISTANT_DIR ? resolvePath(env.TINY_ASSISTANT_DIR, process.cwd()) : join(repoRoot, "assistant");
}

/**
 * Read the assistant folder's settings. Its `.env` is added to `env` (variables already set win), so model providers
 * find their keys there too. Without a `tiny.yaml` everything has its default.
 */
export function loadConfig(env: Env = process.env): Config {
	const folder = assistantFolder(env);
	if (!existsSync(folder))
		throw new ConfigError(folder, [
			"the assistant folder does not exist; copy an example to start: cp -R examples/basic assistant",
		]);
	const secrets = join(folder, ".env");
	const fromFile = existsSync(secrets) ? parseEnv(readFileSync(secrets, "utf8")) : {};
	for (const [name, value] of Object.entries(fromFile)) env[name] ??= value;
	const path = join(folder, "tiny.yaml");
	const config = parseConfig(existsSync(path) ? readFileSync(path, "utf8") : "", env, folder, path);
	return { ...config, secretNames: [...new Set([...config.secretNames, ...Object.keys(fromFile)])] };
}
