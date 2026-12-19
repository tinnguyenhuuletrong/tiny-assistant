/**
 * The custom UI of the assistant (`ui: <folder>` in tiny.yaml; see docs/design/v2/custom-ui.md).
 *
 * `<folder>/state.ts` exports `defineUI({ docs, actions })`. Each document becomes a pi-durable conversation document
 * (kind `ui.<name>`), so every chat has its own, durable set. Actions are the only way to change them: you call them
 * from the view (`act`), the model calls those with a `model` text as the tools `ui_<action>`, and reads them with
 * `ui_read`. One action is one commit.
 *
 * The model's writes follow "push without pull": per chat, `tiny.ui.meta` counts every change (`rev`) and remembers the
 * count the model last saw (`seen`, after its `ui_read` and after each of its own writes). A model write is refused
 * when someone else changed the documents since; the refusal carries the current documents so it can redo the change.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type DocToken,
	defineDoc,
	defineExtension,
	defineTool,
	type Extension,
	type Registry,
	section,
	type Tx,
} from "@earendil-works/pi-durable";
import { compile, obj } from "@earendil-works/pi-schema";
import { isUI, type UIAction, type UICaller, type UIDefinition } from "@tiny/core/define";
import type { ToolInfo, UIInfo } from "@tiny/core/protocol";
import "./define-module.ts";

/** How often a document stores a whole copy, so that replaying its changes stays short (a drag is a change). */
const SNAPSHOT_EVERY = 100;
const EXTENSION = "tiny-ui";

// biome-ignore lint/suspicious/noExplicitAny: a UI document's type is the user's
type AnyDocToken = DocToken<any, any>;

type Meta = { rev: number; seen: number };
const MetaDoc = defineDoc<Meta>({
	kind: "tiny.ui.meta",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ rev: 0, seen: 0 }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= SNAPSHOT_EVERY,
});

type Loaded = {
	readonly folder: string;
	readonly definition: UIDefinition;
	/** By document name. */
	readonly tokens: ReadonlyMap<string, AnyDocToken>;
};

export class ActionError extends Error {}

export class CustomUI {
	#loaded: Loaded | undefined;
	#extension: Extension | undefined;
	#problem: string | undefined;

	constructor(
		/** The UI folder (`<assistant>/<ui>`), or undefined when tiny.yaml names none. */
		readonly dir: string | undefined,
		readonly registry: Registry,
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

	/** The tools the model gets: `ui_read`, and `ui_<action>` for each action with a `model` text. */
	tools(): ToolInfo[] {
		const loaded = this.#loaded;
		if (!loaded) return [];
		return [
			{ name: "ui_read", description: "Read the custom UI's state", source: "ui" },
			...Object.entries(loaded.definition.actions).flatMap(([name, action]) =>
				action.model ? [{ name: `ui_${name}`, description: action.model, source: "ui" }] : [],
			),
		];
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
			tools: [
				readTool(this),
				...Object.entries(definition.actions).flatMap(([name, action]) =>
					action.model ? [actionTool(this, name, action)] : [],
				),
			] as never,
			sections: [
				section(
					"custom_ui",
					() =>
						"This assistant has a custom UI beside the chat. The user also edits it: call `ui_read` before you rely on its state. Change it only with the `ui_*` tools; if one is refused because the user changed something, redo your change on the state it returns.",
				),
			],
		});
		// Installing under the same name replaces it in place: calls in flight finish on the old code.
		this.registry.install(extension);
		this.#extension = extension;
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
	 * Run an action in `tx`. For the model, apply the last-seen rule first: a refusal is returned as text (and the
	 * model has now seen the current state); for you, there is no check, the view always has the newest state.
	 */
	async run(
		tx: Tx,
		conversationId: ConversationId,
		name: string,
		args: unknown,
		caller: UICaller,
	): Promise<{ ok: true } | { ok: false; refused: string }> {
		const loaded = this.#loaded;
		if (!loaded)
			throw new ActionError(this.#problem ? `The UI is not loaded: ${this.#problem}` : "This assistant has no UI");
		const action = loaded.definition.actions[name];
		if (!action || (caller === "model" && !action.model)) throw new ActionError(`No action "${name}"`);
		const parsed = compile(action.args as never, { coerce: true }).parse(args ?? {});
		if (!parsed.ok) {
			throw new ActionError(parsed.errors.map((error) => `${error.path || "args"}: ${error.message}`).join("; "));
		}
		const meta = await tx.doc(MetaDoc, conversationId);
		if (caller === "model" && meta.seen !== meta.rev) {
			meta.seen = meta.rev;
			return {
				ok: false,
				refused: `Refused: the user changed the UI since you last saw it. Its current state: ${JSON.stringify(await this.values(tx, conversationId))}. Redo your change on this state.`,
			};
		}
		const docs: Record<string, unknown> = {};
		for (const [docName, token] of loaded.tokens) docs[docName] = await tx.doc(token as never, conversationId);
		await action.run(docs as never, parsed.value as never, caller);
		meta.rev += 1;
		if (caller === "model") meta.seen = meta.rev;
		return { ok: true };
	}

	/** `ui_read`: the documents, and the model has now seen them. */
	async read(tx: Tx, conversationId: ConversationId): Promise<Record<string, unknown>> {
		const meta = await tx.doc(MetaDoc, conversationId);
		meta.seen = meta.rev;
		return this.values(tx, conversationId);
	}

	/** Create a chat's documents if they are missing (or migrate them), so the feed can watch them. */
	async touch(tx: Tx, conversationId: ConversationId): Promise<void> {
		await tx.doc(MetaDoc, conversationId);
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

function readTool(ui: CustomUI) {
	return defineTool({
		name: "ui_read",
		description: "Read the current state of the custom UI beside the chat (all its documents, as JSON).",
		parameters: obj({}),
		async execute(_args: unknown, api: ToolApi, context: Context) {
			const values = await api.commit((tx) => ui.read(tx, api.conversationId), context);
			return text(JSON.stringify(values));
		},
	});
}

function actionTool(ui: CustomUI, name: string, action: UIAction) {
	return defineTool({
		name: `ui_${name}`,
		description: action.model ?? name,
		parameters: action.args as never,
		async execute(args: unknown, api: ToolApi, context: Context) {
			try {
				const result = await api.commit((tx) => ui.run(tx, api.conversationId, name, args, "model"), context);
				return result.ok ? text("done") : text(result.refused, true);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
}

type ToolApi = {
	conversationId: ConversationId;
	commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};
