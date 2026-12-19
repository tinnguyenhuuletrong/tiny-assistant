/**
 * What the programs tiny starts may see of the daemon's environment. Secrets live in `assistant/.env`, which is loaded
 * into `process.env` for the model providers and the user's own tools; nothing else should get all of them.
 */

type Env = Record<string, string | undefined>;

/** Plain machine settings a local MCP server needs to start and reach the network. */
const SAFE = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"LANG",
	"TZ",
	"TMPDIR",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
]);

/** Claude Code reads its login, its cloud provider, and its telemetry settings from these. */
const CLAUDE_CODE = /^(ANTHROPIC_|CLAUDE_|OTEL_|AWS_|GOOGLE_APPLICATION_CREDENTIALS$|CLOUD_ML_REGION$)/;

/** The environment of a local MCP server: a short list, plus what its `env` in tiny.yaml sets. */
export function mcpServerEnv(own: Record<string, string> = {}, base: Env = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) {
		if (value !== undefined && (SAFE.has(name.toUpperCase()) || /^(LC_|XDG_)/.test(name))) env[name] = value;
	}
	return { ...env, ...own };
}

/** Overrides that hide `secretNames` from the commands a Tiny chat runs (an undefined value is not passed on). */
export function hiddenFromCommands(secretNames: readonly string[]): Env {
	return Object.fromEntries(secretNames.map((name) => [name, undefined]));
}

/** The daemon's environment without `secretNames`: for the commands that workflows run. */
export function withoutSecrets(secretNames: readonly string[], base: Env = process.env): Record<string, string> {
	const hidden = new Set(secretNames);
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) if (value !== undefined && !hidden.has(name)) env[name] = value;
	return env;
}

/** The environment of Claude Code: everything but `secretNames`, except those it reads itself. */
export function claudeCodeEnv(secretNames: readonly string[], base: Env = process.env): Env {
	const env = { ...base };
	for (const name of secretNames) if (!CLAUDE_CODE.test(name)) delete env[name];
	return env;
}
