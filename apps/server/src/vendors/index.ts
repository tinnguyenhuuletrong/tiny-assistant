/**
 * The engines this daemon offers. `pi` is built in (the Harness runs it); the rest are vendor CLIs, one module each:
 * `claude-code/` (the JSON lines of `claude -p`) and `agy/` (ACP). A new one (Codex, Gemini CLI, ...) is added in `createEngines`.
 */
import { join } from "node:path";
import type { EngineInfo, MediaSupport } from "@tiny/core/protocol";
import { INLINE_IMAGE_TYPES } from "../attachments.ts";
import type { Config } from "../config.ts";
import { createAgyEngine } from "./agy/index.ts";
import { createClaudeCodeEngine } from "./claude-code/index.ts";
import type { Engine, EngineEvents } from "./types.ts";

export type { Engine } from "./types.ts";

export const PI_ENGINE = "pi";

const PI_NOTE =
	"tiny's own agent loop on pi-durable: every model turn and tool call is committed and picks up after a restart. Uses tiny's tools (read, write, edit, bash, assistant/tools), workflows, and any configured model provider.";

/** pi gives the model images (when the model takes them); other files reach it as paths. */
export const PI_MEDIA = { inline: INLINE_IMAGE_TYPES };

export function createEngines(config: Config): Engine[] {
	const engines: Engine[] = [];
	if (config.engines.includes("claude-code"))
		engines.push(
			createClaudeCodeEngine({
				...config.claude,
				idleMs: config.cliIdleMs,
				runningDir: join(config.dataDir, "running"),
				secretNames: config.secretNames,
			}),
		);
	if (config.engines.includes("agy"))
		engines.push(
			createAgyEngine({
				command: config.agy.command,
				chatsDir: join(config.dataDir, "agy"),
				idleMs: config.cliIdleMs,
				secretNames: config.secretNames,
			}),
		);
	return engines;
}

export class EngineRegistry {
	readonly #engines = new Map<string, Engine>();

	constructor(
		engines: readonly Engine[],
		/** The daemon's upload limit, the default for each engine's `maxFileBytes`. */
		readonly maxFileBytes: number,
		/** Whether the pi engine is offered at all. */
		readonly pi = true,
	) {
		for (const engine of engines) this.#engines.set(engine.id, engine);
	}

	connect(events: EngineEvents): void {
		for (const engine of this.#engines.values()) engine.connect?.(events);
	}

	/** End the CLIs that outlived an earlier daemon, before any chat goes on. */
	async endLeftovers(): Promise<void> {
		for (const engine of this.#engines.values()) {
			const ended = (await engine.endLeftovers?.()) ?? 0;
			if (ended > 0) console.warn(`[engine] ended ${ended} ${engine.name} left running by an earlier tiny`);
		}
	}

	/** The daemon is about to stop: the turns that end now are cut off (`Engine.stopping`). */
	stopping(): void {
		for (const engine of this.#engines.values()) engine.stopping?.();
	}

	/** End the CLIs kept open: the daemon is stopping. */
	close(): void {
		for (const engine of this.#engines.values()) engine.close?.();
	}

	/** An external engine by id; undefined for `pi` and unknown ids. */
	get(id: string): Engine | undefined {
		return this.#engines.get(id);
	}

	has(id: string): boolean {
		return (id === PI_ENGINE && this.pi) || this.#engines.has(id);
	}

	/** What an engine takes besides text (pi: images, when `model` takes images). */
	media(id: string, model?: { input?: string[] }): MediaSupport {
		const engine = this.#engines.get(id);
		if (!engine) {
			const images = !model?.input || model.input.includes("image");
			return { inline: images ? [...PI_MEDIA.inline] : [], maxFileBytes: this.maxFileBytes };
		}
		return {
			inline: [...engine.media.inline],
			maxFileBytes: Math.min(engine.media.maxFileBytes ?? this.maxFileBytes, this.maxFileBytes),
		};
	}

	/** Ask every engine for its current models; true when any list changed. Failures keep the list it had. */
	async refreshModels(): Promise<boolean> {
		const changed = await Promise.all(
			[...this.#engines.values()].map((engine) =>
				(engine.refreshModels?.() ?? Promise.resolve(false)).catch((error: unknown) => {
					console.warn(`[models] ${engine.name}: ${error instanceof Error ? error.message : error}`);
					return false;
				}),
			),
		);
		return changed.some(Boolean);
	}

	list(piAvailable: boolean): EngineInfo[] {
		const list: EngineInfo[] = [];
		if (this.pi) {
			list.push({
				id: PI_ENGINE,
				name: "Tiny",
				note: PI_NOTE,
				available: piAvailable,
				...(piAvailable ? {} : { reason: "No model provider is available" }),
				steer: true,
				compact: true,
				workflows: true,
				media: this.media(PI_ENGINE),
			});
		}
		for (const engine of this.#engines.values()) {
			const { available, reason } = engine.availability();
			list.push({
				id: engine.id,
				name: engine.name,
				note: engine.note,
				available,
				...(reason ? { reason } : {}),
				...(engine.modelProviders ? { modelProviders: engine.modelProviders } : {}),
				...(engine.models ? { models: engine.models() } : {}),
				steer: engine.steer ?? false,
				...(engine.chrome !== undefined ? { chrome: engine.chrome } : {}),
				compact: true,
				workflows: false,
				media: this.media(engine.id),
			});
		}
		return list;
	}
}
