/**
 * The custom UI of the assistant (`ui: <folder>` in tiny.yaml; see docs/design/v2/custom-ui.md).
 *
 * `<folder>/state.ts` exports `defineUI({ docs, actions })`. Each document becomes a pi-durable conversation document
 * (kind `ui.<name>`), so every chat has its own, durable set. Actions are the only way to change them: you call them
 * from the view (`act`), the model calls those with a `model` text as the tools `ui_<action>`, and reads them with
 * `ui_read`. One action is one commit.
 *
 * You and the model may change the documents at the same time. Commits run one after the other, and the model's follow
 * "push without pull" part by part: per chat, `tiny.ui.unseen` has the paths you changed since the model's last
 * `ui_read` (`fuel/gel-1/at`). A write of the model that touches one of them is refused; the rest pass.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTool,
	type DocToken,
	type Registry,
	section,
	type Tx,
} from "@earendil-works/pi-durable";
import { compile, obj } from "@earendil-works/pi-schema";
import { isFile, isUI, type UIAction, type UICaller, type UIDefinition } from "@tiny/core/define";
import type { ToolInfo, UIInfo } from "@tiny/core/protocol";
import "./define-module.ts";
import type { ChatTool } from "./vendors/types.ts";

/** How often a document stores a whole copy, so that replaying its changes stays short (a drag is a change). */
const SNAPSHOT_EVERY = 100;
const EXTENSION = "tiny-ui";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** A file of the assistant, as actions store and views show them. */
export const FILE_REF = /^\/ui-files\/([0-9a-f]{64}\.(?:png|jpg|webp|gif))$/;

/** The image type of `bytes`, by their first bytes, or undefined. */
export function imageType(bytes: Uint8Array): "png" | "jpg" | "webp" | "gif" | undefined {
	const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
	if (at(0, 0xff, 0xd8, 0xff)) return "jpg";
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
	if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
	return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a UI document's type is the user's
type AnyDocToken = DocToken<any, any>;

/**
 * What the model of every engine is told. Claude Code sees only the names of its tools until it looks for one: without
 * this, "draw our mascot" became an SVG file, and the drawing app beside the chat stayed empty.
 */
export const UI_INSTRUCTIONS =
	"This assistant has a custom UI beside the chat: a screen the user looks at. When they ask you to make, draw, plan, or change something that it is for, do it there with the `ui_*` tools, not in a file or in your answer. The user also edits it: call `ui_read` before you rely on its state. Change it only with the `ui_*` tools; if one is refused because the user changed the same thing, call `ui_read` and redo your change.";

/** Where a value is in the documents: the document's name, then keys. `[]` is everything. */
export type Path = string[];
/** Past this many parts, whole documents are named instead. */
const MAX_UNSEEN = 200;

const UnseenDoc = defineDoc<{ paths: Path[] }>({
	kind: "tiny.ui.unseen",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ paths: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= SNAPSHOT_EVERY,
});

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The smallest parts that differ. */
export function changedPaths(before: unknown, after: unknown, at: Path = []): Path[] {
	if (Object.is(before, after)) return [];
	if (!isObject(before) || !isObject(after) || Array.isArray(before) !== Array.isArray(after)) return [at];
	return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
		Object.hasOwn(before, key) && Object.hasOwn(after, key)
			? changedPaths(before[key], after[key], [...at, key])
			: [[...at, key]],
	);
}

/** Whether one is the other, or holds it. */
function overlap(a: Path, b: Path): boolean {
	const [short, long] = a.length < b.length ? [a, b] : [b, a];
	return short.every((key, index) => key === long[index]);
}

function addPaths(known: readonly Path[], added: readonly Path[]): Path[] {
	const paths = [...known];
	for (const path of added) {
		if (paths.some((each) => each.length <= path.length && overlap(each, path))) continue;
		for (let i = paths.length - 1; i >= 0; i--) if (overlap(paths[i]!, path)) paths.splice(i, 1);
		paths.push(path);
	}
	return paths.length > MAX_UNSEEN ? [...new Set(paths.map((path) => path[0]!))].map((name) => [name]) : paths;
}

function valueAt(values: unknown, path: Path): unknown {
	let value = values;
	for (const key of path) value = isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
	return value;
}

type Loaded = {
	readonly folder: string;
	readonly definition: UIDefinition;
	/** By document name. */
	readonly tokens: ReadonlyMap<string, AnyDocToken>;
};

export class ActionError extends Error {}

export class CustomUI {
	#loaded: Loaded | undefined;
	#problem: string | undefined;

	constructor(
		/** The UI folder (`<assistant>/<ui>`), or undefined when tiny.yaml names none. */
		readonly dir: string | undefined,
		readonly registry: Registry,
		/** Where files of actions are kept (`<dataDir>/ui-files`), served at `/ui-files/`. */
		readonly filesDir: string,
	) {}

	/** What clients need to know: the UI's documents (as view keys) and actions; null without a UI. */
	info(): UIInfo | null {
		if (!this.dir) return null;
		const loaded = this.#loaded;
		return {
			folder: this.dir.split("/").pop() ?? "",
			docs: loaded ? [...loaded.tokens.keys()].map(viewKey) : [],
			actions: loaded
				? Object.entries(loaded.definition.actions).map(([name, action]) => ({
						name,
						model: action.model !== undefined,
					}))
				: [],
			view: existsSync(join(this.dir, "index.html")),
			problem: this.#problem ?? null,
		};
	}

	/** What the model gets, by name without `ui_`: `read`, and each action with a `model` text. */
	#modelTools(): { name: string; description: string; parameters: unknown }[] {
		const loaded = this.#loaded;
		if (!loaded) return [];
		return [
			{ name: "read", description: READ_DESCRIPTION, parameters: obj({}) },
			...Object.entries(loaded.definition.actions).flatMap(([name, action]) =>
				action.model ? [{ name, description: action.model, parameters: action.args }] : [],
			),
		];
	}

	/** The model's tools, for clients. */
	tools(): ToolInfo[] {
		return this.#modelTools().map((tool) => ({ name: `ui_${tool.name}`, description: tool.description, source: "ui" }));
	}

	/** The model's tools for a vendor CLI's chat (Claude Code, agy), committing with `commit` in that chat. */
	chatTools(commit: Commit): ChatTool[] {
		return this.#modelTools().map((tool) => ({
			name: `ui_${tool.name}`,
			description: tool.description,
			inputSchema: tool.parameters as Record<string, unknown>,
			call: (args) => callTool(this, tool.name, args, commit),
		}));
	}

	/**
	 * Check an action's arguments, and store its files: an image path from the model becomes a copy in the assistant's
	 * files (`/ui-files/<hash>.<ext>`). Done before the commit, so a commit holds no file work.
	 */
	async prepare(name: string, args: unknown, caller: UICaller): Promise<Record<string, unknown>> {
		const action = this.#action(name, caller);
		const parsed = compile(action.args as never, { coerce: true }).parse(args ?? {});
		if (!parsed.ok) {
			throw new ActionError(parsed.errors.map((error) => `${error.path || "args"}: ${error.message}`).join("; "));
		}
		const value = { ...(parsed.value as Record<string, unknown>) };
		const properties = (action.args as { properties?: Record<string, unknown> }).properties ?? {};
		for (const [key, schema] of Object.entries(properties)) {
			if (isFile(schema) && typeof value[key] === "string") value[key] = await this.#store(value[key], caller);
		}
		return value;
	}

	#action(name: string, caller: UICaller): UIAction {
		const loaded = this.#loaded;
		if (!loaded) {
			throw new ActionError(this.#problem ? `The UI is not loaded: ${this.#problem}` : "This assistant has no UI");
		}
		const action = loaded.definition.actions[name];
		if (!action || (caller === "model" && !action.model)) throw new ActionError(`No action "${name}"`);
		return action;
	}

	/** A file of the assistant (`/ui-files/...`) as it is; for the model, also an image path, copied in. */
	async #store(value: string, caller: UICaller): Promise<string> {
		const known = FILE_REF.exec(value);
		if (known) {
			if (!existsSync(join(this.filesDir, known[1]!))) throw new ActionError(`No file ${value}`);
			return value;
		}
		if (caller === "you") throw new ActionError(`Expected a file of the assistant (/ui-files/...), not ${value}`);
		if (!isAbsolute(value)) throw new ActionError(`Expected an absolute path to an image, not ${value}`);
		let bytes: Uint8Array;
		try {
			const info = statSync(value);
			if (!info.isFile()) throw new ActionError(`${value} is not a file`);
			if (info.size > MAX_FILE_BYTES) throw new ActionError(`${value} is larger than 20 MB`);
			bytes = new Uint8Array(readFileSync(value));
		} catch (error) {
			if (error instanceof ActionError) throw error;
			throw new ActionError(`Cannot read ${value}`);
		}
		const type = imageType(bytes);
		if (!type) throw new ActionError(`${value} is not a PNG, JPEG, WebP, or GIF image`);
		const name = `${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}.${type}`;
		mkdirSync(this.filesDir, { recursive: true });
		const target = join(this.filesDir, name);
		if (!existsSync(target)) writeFileSync(target, bytes);
		return `/ui-files/${name}`;
	}

	/** The documents to merge into each chat's view, as `[view key, token]`. */
	docs(): [string, AnyDocToken][] {
		return [...(this.#loaded?.tokens ?? [])].map(([name, token]) => [viewKey(name), token]);
	}

	/**
	 * (Re)load `state.ts`. A broken file keeps the last good UI running and reports the problem (`info().problem`); the
	 * standard chat keeps working either way.
	 */
	async load(reload = false): Promise<void> {
		if (!this.dir) return;
		const path = join(this.dir, "state.ts");
		try {
			if (!existsSync(path)) throw new Error(`${path} is missing`);
			const module = (await import(`${path}?v=${reload ? Date.now() : 0}`)) as Record<string, unknown>;
			const definition = module.default;
			if (!isUI(definition)) throw new Error("state.ts must `export default defineUI({ docs, actions })`");
			this.#install(definition);
			this.#problem = undefined;
			console.log(
				`[ui] ${reload ? "reloaded" : "loaded"} ${this.dir}: documents ${Object.keys(definition.docs).join(", ")}; actions ${Object.keys(definition.actions).join(", ") || "none"}`,
			);
		} catch (error) {
			this.#problem = error instanceof Error ? error.message : String(error);
			console.error(`[ui] ${this.dir}: ${this.#problem}`);
		}
	}

	#install(definition: UIDefinition): void {
		const tokens = new Map<string, AnyDocToken>();
		for (const [name, doc] of Object.entries(definition.docs)) {
			tokens.set(
				name,
				defineDoc({
					kind: `ui.${name}`,
					version: doc.version,
					scope: "conversation",
					history: "latest",
					fork: "current",
					initial: () => doc.initial() as never,
					...(doc.migrate ? { migrate: (value, from) => doc.migrate!(value, from) as never } : {}),
					checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= SNAPSHOT_EVERY,
				}),
			);
		}
		const loaded: Loaded = { folder: this.dir!, definition, tokens };
		this.#loaded = loaded;
		const extension = defineExtension({
			name: EXTENSION,
			tools: this.#modelTools().map((tool) => piTool(this, tool.name, tool.description, tool.parameters)) as never,
			sections: [section("custom_ui", () => UI_INSTRUCTIONS)],
		});
		// Installing under the same name replaces it in place: calls in flight finish on the old code.
		this.registry.install(extension);
	}

	/** The documents of one chat, as plain values. */
	async values(tx: Tx, conversationId: ConversationId): Promise<Record<string, unknown>> {
		const values: Record<string, unknown> = {};
		for (const [name, token] of this.#loaded?.tokens ?? []) {
			values[name] = structuredCopy(await tx.doc(token as never, conversationId));
		}
		return values;
	}

	/**
	 * Run an action in `tx`, with arguments from `prepare`. Throws, and so stores nothing, when the model changes a part
	 * that you changed and it has not read. Yours always run: the view shows the newest state. Returns what the model
	 * should know.
	 */
	async run(
		tx: Tx,
		conversationId: ConversationId,
		name: string,
		args: unknown,
		caller: UICaller,
	): Promise<string | undefined> {
		const action = this.#action(name, caller);
		const before = await this.values(tx, conversationId);
		const docs: Record<string, unknown> = {};
		for (const [docName, token] of this.#loaded!.tokens) docs[docName] = await tx.doc(token as never, conversationId);
		await action.run(docs as never, args as never, caller);
		const changed = changedPaths(before, structuredCopy(docs));
		const unseen = await tx.doc(UnseenDoc, conversationId);
		if (caller === "you") {
			unseen.paths = addPaths(unseen.paths, changed);
			return undefined;
		}
		const theirs = unseen.paths.filter((path) => changed.some((each) => overlap(each, path)));
		if (theirs.length > 0) {
			const now = Object.fromEntries(theirs.map((path) => [path.join("/"), valueAt(before, path) ?? null]));
			throw new ActionError(
				`Refused, nothing was changed: the user changed this since you last read it. It is now ${JSON.stringify(now)} (null: removed). Call ui_read, then redo your change on what is there.`,
			);
		}
		if (unseen.paths.length === 0) return undefined;
		const places = unseen.paths.slice(0, 10).map((path) => path.join("/"));
		return `The user changed other parts since you last read them (${places.join(", ")}${unseen.paths.length > 10 ? ", ..." : ""}): call ui_read before you rely on them.`;
	}

	/** `ui_read`: the documents, and the model has now seen them. */
	async read(tx: Tx, conversationId: ConversationId): Promise<Record<string, unknown>> {
		const unseen = await tx.doc(UnseenDoc, conversationId);
		if (unseen.paths.length > 0) unseen.paths = [];
		return this.values(tx, conversationId);
	}

	/** Create a chat's documents if they are missing (or migrate them), so the feed can watch them. */
	async touch(tx: Tx, conversationId: ConversationId): Promise<void> {
		await tx.doc(UnseenDoc, conversationId);
		for (const token of this.#loaded?.tokens.values() ?? []) await tx.doc(token as never, conversationId);
	}
}

/** The key of a UI document in a chat's view (`docs["ui.board"]`). */
export function viewKey(name: string): string {
	return `ui.${name}`;
}

function structuredCopy(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value));
}

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError ? { isError: true } : {}) };
}

/** Run one of the model's tools in a commit. Never throws: a failure is the text the model gets back. */
async function callTool(
	ui: CustomUI,
	name: string,
	args: unknown,
	commit: Commit,
): Promise<{ text: string; isError: boolean }> {
	try {
		if (name === "read") {
			return { text: JSON.stringify(await commit((tx, id) => ui.read(tx, id))), isError: false };
		}
		const prepared = await ui.prepare(name, args, "model");
		const news = await commit((tx, id) => ui.run(tx, id, name, prepared, "model"));
		return { text: news ? `done. ${news}` : "done", isError: false };
	} catch (error) {
		return { text: error instanceof Error ? error.message : String(error), isError: true };
	}
}

/** A commit in the chat the tool runs in. */
export type Commit = <T>(change: (tx: Tx, conversationId: ConversationId) => Promise<T>) => Promise<T>;

const READ_DESCRIPTION = "Read the current state of the custom UI beside the chat (all its documents, as JSON).";

function piTool(ui: CustomUI, name: string, description: string, parameters: unknown) {
	return defineTool({
		name: `ui_${name}`,
		description,
		parameters: parameters as never,
		async execute(args: unknown, api: ToolApi, context: Context) {
			const result = await callTool(ui, name, args, (change) =>
				api.commit((tx) => change(tx, api.conversationId), context),
			);
			return text(result.text, result.isError);
		},
	});
}

type ToolApi = {
	conversationId: ConversationId;
	commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};
