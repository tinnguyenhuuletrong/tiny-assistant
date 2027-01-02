/**
 * The authoring API for code-driven tools and workflows. Files under `assistant/tools/` and `assistant/workflows/`
 * import it as `tiny-assistant/define`, which the daemon provides (`define-module.ts` in apps/server); the daemon
 * discovers them, installs them into the pi-durable registry, and reloads them when they change.
 *
 * Tools are plain pi-durable tools (`defineTool`), so they get durable execution, streaming output, and replay rules
 * for free. Workflows are durable tasks: every `step()` result is checkpointed, so a workflow interrupted by a crash or
 * restart resumes after its last finished step.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { type Schema, type Static, str } from "@earendil-works/pi-schema";

export type { JsonValue } from "@earendil-works/chord/json";
export { defineExtension, defineTool, hook, section, ToolTask, wrapTool } from "@earendil-works/pi-durable";
export { arr, bool, int, lit, num, obj, oneOf, opt, str, union, unknown } from "@earendil-works/pi-schema";

export type ExecResult = { exitCode: number; output: string };

/** How to revert a finished step. It gets the step's stored result, so it works after a restart too. */
export type StepOptions<T> = { undo?: (result: T) => Promise<void> | void };

export type WorkflowContext<I> = {
	readonly input: I;
	/** This run's id: stable across restarts, handy as an idempotency key for external calls. */
	readonly runId: number;
	/** The session the workflow runs in; its transcript shows the steps, logs, and agent turns. */
	readonly sessionId: number;
	/** The session's working directory (its project folder), when it has one. */
	readonly cwd: string | undefined;
	/** Aborted when the run is stopped. */
	readonly signal: AbortSignal;
	/**
	 * Run `fn` once. Its JSON result is checkpointed under `name`; after a restart the stored value is returned instead
	 * of running `fn` again. Names must be unique within one run.
	 *
	 * With `undo`, the step can be reverted: if the run later fails or is stopped, the undos of the finished steps run
	 * newest first (a saga). Each undo is checkpointed too, so a crash during the rollback never undoes a step twice.
	 * To find the finished steps, the rollback replays `run()` with their stored results, so `run()` must take the
	 * same path for the same results (no branching on time or randomness outside steps).
	 */
	step<T extends JsonValue>(name: string, fn: () => Promise<T> | T, options?: StepOptions<T>): Promise<T>;
	/**
	 * Ask the agent, in this session, and return its final answer text. The turn is a normal durable run: it streams in
	 * every client and may use tools. Checkpointed like a step (named by `options.step`, default `agent:<n>`).
	 */
	agent(prompt: string, options?: { step?: string }): Promise<string>;
	/** Run a shell command in the session's directory. Checkpointed like a step (default name `exec:<n>`). */
	exec(
		command: string,
		options?: {
			step?: string;
			cwd?: string;
			timeoutMs?: number;
			/** Fail the step (and the run) when the command exits non-zero. */
			check?: boolean;
			/** Shell command that reverts this one, run if the workflow later fails or is stopped. */
			undo?: string;
		},
	): Promise<ExecResult>;
	/** Append a log line to the session transcript. */
	log(text: string, level?: "info" | "warn" | "error"): Promise<void>;
	/**
	 * Ask the user and wait for the answer (human in the loop). The question appears in every client; the run holds no
	 * process while it waits, survives restarts, and continues with the answer. With `choices`, the answer is one of
	 * them. With `timeoutMs`, no answer in time fails the run (and rolls back its finished steps). Like steps, keys must
	 * be unique per run (default `ask-1`, `ask-2`, ...). Do not catch errors around `ask`: it parks the run by throwing.
	 */
	ask(question: string, options?: AskOptions): Promise<string>;
};

export type AskOptions = {
	key?: string;
	choices?: string[];
	placeholder?: string;
	timeoutMs?: number;
};

export type WorkflowDefinition<I = unknown> = {
	readonly kind: "tiny.workflow";
	readonly name: string;
	readonly description: string;
	/** JSON Schema of the input (pi-schema builders), shown as a form in clients and validated before a run starts. */
	readonly input?: Schema<I>;
	/** Ready-made inputs, shown as one-tap choices in the run dialog and `/run`. Checked against `input` at load. */
	readonly examples?: readonly WorkflowExample<I>[];
	/**
	 * Run it on a schedule: a cron expression in the daemon's local time (`"0 8 * * 1-5"`: 8:00 on weekdays), or one
	 * with the input to run with and the project to run in (a project's name or folder in tiny). A run missed while the
	 * computer slept or tiny was down runs once when it is back.
	 */
	readonly schedule?: WorkflowSchedule<I>;
	run(ctx: WorkflowContext<I>): Promise<unknown>;
};

export type WorkflowSchedule<I> = string | { readonly cron: string; readonly input?: I; readonly project?: string };

export type WorkflowExample<I> = { readonly label: string; readonly input: I };

export function defineWorkflow<S extends Schema<unknown>>(definition: {
	name: string;
	description: string;
	input: S;
	examples?: readonly WorkflowExample<Static<S>>[];
	schedule?: WorkflowSchedule<Static<S>>;
	run(ctx: WorkflowContext<Static<S>>): Promise<unknown>;
}): WorkflowDefinition<Static<S>>;
export function defineWorkflow(definition: {
	name: string;
	description: string;
	schedule?: string;
	run(ctx: WorkflowContext<undefined>): Promise<unknown>;
}): WorkflowDefinition<undefined>;
export function defineWorkflow(definition: {
	name: string;
	description: string;
	input?: Schema<unknown>;
	examples?: readonly WorkflowExample<unknown>[];
	schedule?: WorkflowSchedule<unknown>;
	run(ctx: WorkflowContext<unknown>): Promise<unknown>;
}): WorkflowDefinition<unknown> {
	if (!/^[a-z0-9][a-z0-9_-]*$/i.test(definition.name)) {
		throw new Error(`Workflow name "${definition.name}" must be letters, digits, '-' or '_'`);
	}
	return { kind: "tiny.workflow", ...definition };
}

/**
 * Quote a value for a POSIX shell (single quotes), for building `ctx.exec` commands from input. Never interpolate
 * user text into a command without it: `$(...)` and backticks inside double quotes still run.
 */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function isWorkflow(value: unknown): value is WorkflowDefinition<unknown> {
	return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "tiny.workflow";
}

// ---------------------------------------------------------------------------------------------------------------------
// The custom UI: `ui: <folder>` in tiny.yaml, and `<folder>/state.ts` exports `defineUI(...)`.
// Its documents hold all of the UI's state, one set per chat; actions are the only way to change them; the view in
// `<folder>/index.html` draws them. See docs/design/v2/custom-ui.md.

/** A document of the custom UI: one per chat, durable, the only place the UI's state lives. */
export type UIDoc<T extends object = object> = {
	readonly kind: "tiny.ui.doc";
	/** Raise it when the shape changes, and give `migrate`. Starts at 1. */
	readonly version: number;
	initial(): T;
	/** Turn a stored value of an older version into this one. Called the first time a chat's document is touched. */
	migrate?(value: Record<string, unknown>, fromVersion: number): T;
};

export function doc<T extends object>(definition: {
	version: number;
	initial(): T;
	migrate?(value: Record<string, unknown>, fromVersion: number): T;
}): UIDoc<T> {
	if (!Number.isInteger(definition.version) || definition.version < 1) {
		throw new Error(`A document's version must be a whole number from 1, not ${definition.version}`);
	}
	return { kind: "tiny.ui.doc", ...definition };
}

/** The values of a UI's documents, by name, as an action's `run` gets them (to change in place). */
export type UIDocValues<D> = { [K in keyof D]: D[K] extends UIDoc<infer T> ? T : never };

/** Who called an action: you (from the view) or the model (as a tool). */
export type UICaller = "you" | "model";

/**
 * A change to the UI's documents. `run` changes them in place; if it throws, nothing is stored and the caller gets the
 * error. With `model`, the AI gets the action as the tool `ui_<name>`, described by that text.
 */
export type UIAction<V = Record<string, unknown>, A = unknown> = {
	readonly kind: "tiny.ui.action";
	readonly args: Schema<A>;
	readonly model?: string;
	run(docs: V, args: A, caller: UICaller): void | Promise<void>;
};

export function action<S extends Schema<unknown>, V>(definition: {
	args: S;
	model?: string;
	run(docs: V, args: Static<S>, caller: UICaller): void | Promise<void>;
}): UIAction<V, Static<S>> {
	return { kind: "tiny.ui.action", ...definition } as UIAction<V, Static<S>>;
}

export type UIDefinition<D extends Record<string, UIDoc> = Record<string, UIDoc>> = {
	readonly kind: "tiny.ui";
	readonly docs: D;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own argument type
	readonly actions: Record<string, UIAction<UIDocValues<D>, any>>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the documents' types come from `docs`
export function defineUI<D extends Record<string, UIDoc<any>>>(definition: {
	docs: D;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own argument type
	actions: Record<string, UIAction<UIDocValues<D>, any>>;
}): UIDefinition<D> {
	const name = /^[a-zA-Z][a-zA-Z0-9_]*$/;
	for (const key of [...Object.keys(definition.docs), ...Object.keys(definition.actions)]) {
		if (!name.test(key)) throw new Error(`"${key}": names of documents and actions are letters, digits, and '_'`);
	}
	if (Object.keys(definition.docs).length === 0) throw new Error("A UI needs at least one document");
	return { kind: "tiny.ui", ...definition };
}

const FILES = new WeakSet<object>();

/**
 * An action argument that is an image file. The AI passes a path on this machine; before the action runs, tiny checks
 * the bytes are a PNG, JPEG, WebP, or GIF of at most 20 MB, copies it into the assistant's files, and `run` gets the
 * copy's address (`/ui-files/<hash>.png`), which the view can show as it is. The view passes such addresses too.
 */
export function file(): Schema<string> {
	const schema = str({
		minLength: 1,
		description: "Absolute path of an image file (PNG, JPEG, WebP, or GIF) on this machine",
	});
	FILES.add(schema);
	return schema;
}

export function isFile(schema: unknown): boolean {
	return typeof schema === "object" && schema !== null && FILES.has(schema);
}

export function isUI(value: unknown): value is UIDefinition {
	return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "tiny.ui";
}
