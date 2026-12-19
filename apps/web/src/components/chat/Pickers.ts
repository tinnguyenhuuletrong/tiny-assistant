/**
 * The small controls under the message box: model, thinking, project, engine, connectors. Each is a pill that opens a
 * menu; the caller draws it again with the new value after a choice.
 */
import { type EngineInfo, type ModelInfo, type ProjectInfo, providerName, type ThinkingLevel } from "@tiny/core";
import { Bot, Brain, ChevronDown, Folder, FolderPlus, Plug } from "lucide";
import { h, icon } from "../../lib/dom.ts";
import { modelKey, modelName } from "../../lib/format.ts";
import { type MenuItem, openMenu } from "../ui/Menu.ts";

const chevron = () => icon(ChevronDown, { size: 3 });

function pill(
	title: string | undefined,
	items: () => MenuItem[],
	options: Parameters<typeof openMenu>[2],
	...content: (Node | string)[]
) {
	const element: HTMLButtonElement = h(
		"button",
		{ type: "button", class: "pill", title, onclick: () => openMenu(element, items(), options) },
		...content,
	);
	return element;
}

export function modelPicker(
	value: string | null,
	models: readonly ModelInfo[],
	onChange: (key: string) => void,
): HTMLElement {
	const items = (): MenuItem[] => {
		const list: MenuItem[] = [];
		let provider = "";
		// "reasoning" tells models apart only when some lack it.
		const mixed = models.some((model) => !model.reasoning);
		for (const model of models) {
			if (model.provider !== provider) {
				provider = model.provider;
				list.push({ kind: "header", label: providerName(provider) });
			}
			const key = modelKey(model);
			list.push({
				label: model.name || model.id,
				...(mixed && model.reasoning ? { hint: "reasoning" } : {}),
				checked: key === value,
				onSelect: () => onChange(key),
			});
		}
		if (list.length === 0) list.push({ label: "No models available", disabled: true, onSelect: () => {} });
		return list;
	};
	return pill("Model", items, { minWidth: 240 }, h("span", { class: "truncate" }, modelName(models, value)), chevron());
}

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

export function thinkingPicker(value: ThinkingLevel, onChange: (level: ThinkingLevel) => void): HTMLElement {
	return pill(
		"Thinking level",
		() => [
			{ kind: "header", label: "Thinking" },
			...THINKING_LEVELS.map((level) => ({ label: level, checked: level === value, onSelect: () => onChange(level) })),
		],
		{ minWidth: 160 },
		icon(Brain, { size: 3.5 }),
		h("span", { class: value === "off" ? "faint" : undefined }, value === "off" ? "No thinking" : value),
		chevron(),
	);
}

export function projectPicker(
	value: string | null,
	projects: readonly ProjectInfo[],
	onChange: (projectId: string | null) => void,
	onAddProject: () => void,
): HTMLElement {
	const current = projects.find((project) => project.id === value);
	return pill(
		current?.path,
		() => [
			{ label: "No project", checked: value === null, onSelect: () => onChange(null) },
			...(projects.length > 0 ? [{ kind: "header" as const, label: "Projects" }] : []),
			...projects.map((project) => ({
				label: project.name,
				icon: icon(Folder, { class: "muted" }),
				checked: project.id === value,
				onSelect: () => onChange(project.id),
			})),
			{ kind: "separator" },
			{ label: "Add project…", icon: icon(FolderPlus, { class: "muted" }), onSelect: onAddProject },
		],
		{ minWidth: 240 },
		icon(Folder, { size: 3.5 }),
		h("span", { class: "truncate" }, "Work in: ", h("span", { class: "picker-value" }, current?.name ?? "No project")),
		chevron(),
	);
}

/** What runs the chat's turns: tiny's own loop, Claude Code, ... Each choice carries its note. */
export function enginePicker(
	value: string | null,
	engines: readonly EngineInfo[],
	onChange: (engineId: string) => void,
): HTMLElement | null {
	if (engines.length < 2) return null;
	const current = engines.find((engine) => engine.id === value);
	return pill(
		current?.note,
		() => [
			{ kind: "header", label: "Run with" },
			...engines.map((engine) => ({
				label: engine.name,
				// The note's first part ("Runs Claude Code itself in the project"); the whole note shows under the box.
				description: engine.available ? engine.note.split(":")[0] : (engine.reason ?? "Not available"),
				disabled: !engine.available,
				checked: engine.id === value,
				onSelect: () => onChange(engine.id),
			})),
		],
		{ minWidth: 300, maxWidth: 380 },
		icon(Bot, { size: 3.5 }),
		h("span", { class: "truncate" }, current?.name ?? "Engine"),
		chevron(),
	);
}

/**
 * The chat's connectors: its MCP servers, each on or off, and Claude in Chrome in a Claude Code chat. A change applies
 * from the chat's next turn.
 */
export function connectorsPicker(
	servers: readonly { server: { name: string; tools: number; description?: string }; on: boolean }[],
	/** Shown for Claude Code chats only. */
	chrome: boolean | undefined,
	onToggle: (name: string, on: boolean) => void,
	onChrome: (on: boolean) => void,
): HTMLElement | null {
	if (servers.length === 0 && chrome === undefined) return null;
	const on = servers.filter((entry) => entry.on).length + (chrome ? 1 : 0);
	const all = servers.length + (chrome === undefined ? 0 : 1);
	return pill(
		"Connectors in this chat",
		() => [
			{ kind: "header", label: "Connectors in this chat" },
			...servers.map(({ server, on }) => ({
				label: server.name,
				hint: `${server.tools} tools`,
				...(server.description ? { description: server.description } : {}),
				checked: on,
				onSelect: () => onToggle(server.name, !on),
			})),
			...(chrome === undefined
				? []
				: [{ label: "Claude in Chrome", hint: "browser", checked: chrome, onSelect: () => onChrome(!chrome) }]),
		],
		{ minWidth: 240, maxWidth: 340 },
		icon(Plug, { size: 3.5 }),
		h("span", null, `${on}/${all}`),
		chevron(),
	);
}
