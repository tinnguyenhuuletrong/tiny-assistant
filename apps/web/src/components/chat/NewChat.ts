/** The empty state: pick a project, type, and a chat is created on submit. */
import { type AttachmentInfo, modelsForEngine, pickEngineDefaults, type ThinkingLevel } from "@tiny/core";
import { ChevronRight, PanelLeft, Workflow } from "lucide";
import { client } from "../../lib/client.ts";
import { type Child, fill, h, icon, Scope, type View } from "../../lib/dom.ts";
import { chatTitle } from "../../lib/format.ts";
import { hrefFor, navigate } from "../../lib/router.ts";
import { KEYS, load, save } from "../../lib/storage.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt } from "../../lib/toast.ts";
import { ui } from "../../lib/ui.ts";
import { buddy, helperColor } from "../ui/Buddy.ts";
import { iconButton } from "../ui/Button.ts";
import { parseRunArg } from "./ChatView.ts";
import { composer, type SlashCommand } from "./Composer.ts";
import { connectorsPicker, enginePicker, modelPicker, projectPicker, thinkingPicker } from "./Pickers.ts";

const COMMANDS: SlashCommand[] = [{ name: "run", description: "Run a workflow", argHint: "<workflow>" }];

/** How many chats that wait for an answer the screen offers. */
const WAITING_SHOWN = 2;

function greeting(): string {
	const hour = new Date().getHours();
	if (hour < 5) return "Up late?";
	if (hour < 12) return "Good morning";
	if (hour < 18) return "Good afternoon";
	return "Good evening";
}

export function newChat(initialProject?: string | null): View {
	const scope = new Scope();
	let chosenProject: string | null =
		initialProject !== undefined ? initialProject : load<string | null>(KEYS.lastProject, null);
	// Null until the user picks: then the daemon's remembered engine (the last one a chat started with) is preselected.
	let chosenEngine: string | null = null;
	let model: string | null = null;
	let thinking: ThinkingLevel | null = null;
	// Connectors switched here, before the first message; the others start as tiny.yaml says.
	let connectorChoice: Record<string, boolean> = {};
	let chromeChoice: boolean | null = null;
	let submitting = false;

	// What submit reads: the latest drawn choice.
	let chosen: { projectId: string | null; engine?: string; model: string | null } = { projectId: null, model: null };

	const input = composer({
		draftKey: "new",
		onSubmit: async (text: string, attachments: AttachmentInfo[]) => {
			submitting = true;
			draw();
			const { projectId, engine, model: modelValue } = chosen;
			const session = await attempt(() =>
				client.createSession({
					projectId,
					text,
					...(attachments.length > 0 ? { attachments: attachments.map((attachment) => attachment.id) } : {}),
					...(engine ? { engine } : {}),
					model: modelValue ?? undefined,
					thinking: thinking ?? undefined,
					...(Object.keys(connectorChoice).length > 0 ? { connectors: connectorChoice } : {}),
					...(chromeChoice !== null && engine === "claude-code" ? { chrome: chromeChoice } : {}),
				}),
			);
			submitting = false;
			draw();
			if (!session) return false;
			save(KEYS.lastProject, projectId);
			navigate({ name: "session", id: session.id });
			return true;
		},
		onCommand: (_, arg) => ui.openWorkflows({ ...parseRunArg(arg), projectId: chosen.projectId }),
		autoFocus: true,
	});
	scope.add(() => input.dispose());

	const waiting = h("div", { class: "newchat-waiting" });
	const note = h("p", { class: "newchat-note" });
	const extras = h("div", { class: "newchat-extras" });
	const el = h(
		"div",
		{ class: "newchat" },
		h(
			"header",
			{ class: "newchat-header pt-safe chat-mobile-only" },
			iconButton("Open sidebar", PanelLeft, () => ui.showSidebar(), { size: 5, class: "open-sidebar" }),
		),
		h(
			"div",
			{ class: "newchat-main" },
			h(
				"div",
				{ class: "newchat-hello" },
				buddy({ class: "newchat-mark" }),
				h("h1", { class: "newchat-greeting" }, greeting()),
			),
			waiting,
			input.el,
			note,
			extras,
		),
	);

	let drawnState: unknown;
	let drawnChoice = "";
	let drawnToolbar = "";
	let toolbar: Child = null;
	function draw() {
		const state = client.state;
		const choice = JSON.stringify([
			chosenProject,
			chosenEngine,
			model,
			thinking,
			connectorChoice,
			chromeChoice,
			submitting,
		]);
		if (state === drawnState && choice === drawnChoice) return;
		drawnState = state;
		drawnChoice = choice;

		const projects = state?.projects ?? [];
		const projectId = projects.some((project) => project.id === chosenProject) ? chosenProject : null;
		const engines = state?.engines ?? [];
		const preset = state
			? pickEngineDefaults(engines, state.models, state.defaults, chosenEngine)
			: { engine: undefined, model: null };
		const engine = preset.engine;
		const models = modelsForEngine(engine, state?.models ?? []);
		const modelValue = model && models.some((item) => `${item.provider}/${item.id}` === model) ? model : preset.model;
		const currentModel = models.find((item) => `${item.provider}/${item.id}` === modelValue);
		const thinkingValue = thinking ?? state?.defaults.thinking ?? "off";
		chosen = { projectId, ...(engine ? { engine: engine.id } : {}), model: modelValue };

		const showThinking = !currentModel || currentModel.reasoning;
		const connectors = (state?.mcp ?? []).map((server) => ({
			server,
			on: connectorChoice[server.name] ?? server.defaultOn,
		}));
		const chrome = engine?.id === "claude-code" ? (chromeChoice ?? engine.chrome ?? false) : undefined;
		const toolbarSignature = JSON.stringify([
			connectors.map(({ server, on }) => [server.name, server.tools, server.description, on]),
			chrome,
			projects.map((project) => [project.id, project.name, project.path]),
			projectId,
			engines.map((item) => [item.id, item.name, item.note, item.available, item.reason]),
			engine?.id,
			models.map((item) => [item.provider, item.id, item.name, item.reasoning]),
			modelValue,
			showThinking && thinkingValue,
		]);
		if (toolbarSignature !== drawnToolbar) {
			drawnToolbar = toolbarSignature;
			toolbar = [
				projectPicker(
					projectId,
					projects,
					(id) => {
						chosenProject = id;
						draw();
					},
					() => ui.openAddProject(),
				),
				enginePicker(engine?.id ?? null, engines, (id) => {
					chosenEngine = id;
					model = null;
					draw();
				}),
				modelPicker(modelValue, models, (key) => {
					model = key;
					draw();
				}),
				showThinking &&
					thinkingPicker(thinkingValue, (level) => {
						thinking = level;
						draw();
					}),
				connectorsPicker(
					connectors,
					chrome,
					(name, on) => {
						connectorChoice = { ...connectorChoice, [name]: on };
						draw();
					},
					(on) => {
						chromeChoice = on;
						draw();
					},
				),
			];
		}
		input.update({
			placeholder: "How can I help you today?",
			media: engine?.media,
			submitting,
			commands: engine?.workflows === false ? [] : COMMANDS,
			workflows: state?.workflows,
			toolbar,
		});

		const asking = (state?.sessions ?? []).filter((session) => session.waitingForInput && !session.archived);
		fill(
			waiting,
			asking
				.slice(0, WAITING_SHOWN)
				.map((session, index) =>
					h(
						"a",
						{ class: "newchat-waiting-chat", href: hrefFor({ name: "session", id: session.id }) },
						buddy({ size: 40, mood: "asks", color: helperColor(index) }),
						h(
							"span",
							{ class: "grow" },
							h("span", { class: "newchat-waiting-title truncate" }, chatTitle(session)),
							h("span", { class: "muted small" }, "Needs your answer"),
						),
						icon(ChevronRight, { class: "faint" }),
					),
				),
		);

		note.hidden = !(engine && engines.length > 1);
		fill(note, engine && engines.length > 1 && [h("span", { class: "muted" }, `${engine.name}:`), ` ${engine.note}`]);
		fill(
			extras,
			(state?.workflows.length ?? 0) > 0 &&
				engine?.workflows !== false &&
				h(
					"button",
					{ type: "button", class: "newchat-workflows", onclick: () => ui.openWorkflows({ projectId }) },
					icon(Workflow, { size: 3.5 }),
					"Run a workflow",
				),
		);
	}

	scope.add(watchClient(draw));
	draw();
	return { el, dispose: () => scope.dispose() };
}
