/**
 * An open chat: its header, its messages, what is going on now (the status line), and the message box. It follows the
 * chat's view from the client and draws again what changed: the list per message, the rest per part.
 */
import {
	type AgentBackground,
	type AttachmentInfo,
	buildDisplay,
	chatChrome,
	chatConnectors,
	modelsForEngine,
	type SendMode,
	sessionUsage,
	summarizeLive,
} from "@tiny/core";
import {
	Archive,
	ArchiveRestore,
	CircleAlert,
	Ellipsis,
	Gauge,
	Layers,
	PanelLeft,
	PanelRight,
	RotateCcw,
	SquarePen,
	Workflow,
} from "lucide";
import { client } from "../../lib/client.ts";
import { fill, h, icon, Scope, type View } from "../../lib/dom.ts";
import { chatTitle, formatCost, formatTokens } from "../../lib/format.ts";
import { watchClient } from "../../lib/store.ts";
import { attempt, toast } from "../../lib/toast.ts";
import { ui } from "../../lib/ui.ts";
import { buddy, helperColor } from "../ui/Buddy.ts";
import { button, iconButton } from "../ui/Button.ts";
import { openMenu } from "../ui/Menu.ts";
import { spinner } from "../ui/Spinner.ts";
import { composer, type SlashCommand } from "./Composer.ts";
import { type MessageListView, messageList } from "./MessageList.ts";
import { connectorsPicker, modelPicker, thinkingPicker } from "./Pickers.ts";
import { questionCard } from "./QuestionCard.ts";
import { questionBox } from "./WorkflowRunCard.ts";

export const CHAT_COMMANDS: SlashCommand[] = [
	{ name: "new", description: "Start a new chat" },
	{ name: "context", description: "What the model sees, block by block; switch MCP servers and project files" },
	{ name: "compact", description: "Summarize the conversation to free up context", argHint: "[instructions]" },
	{ name: "reset", description: "Clear the context, keeping a short handoff" },
	{ name: "run", description: "Run a workflow", argHint: "<workflow>" },
];

/** `/run name {json}` → name plus optional JSON input text. */
export function parseRunArg(arg: string): { name?: string; input?: string } {
	const match = /^(\S+)\s*([\s\S]*)$/.exec(arg.trim());
	if (!match) return {};
	return { name: match[1], input: match[2]?.trim() || undefined };
}

/** Draws a part again only when its signature changed since the last time; else returns what it drew then. */
function cached<T>(): (signature: string, draw: () => T) => T {
	let last: { signature: string; value: T } | undefined;
	return (signature, draw) => {
		if (last?.signature !== signature) last = { signature, value: draw() };
		return last.value;
	};
}

/** What the chat's CLI goes on with after its answer, and a button that ends it. */
function backgroundLine(work: readonly AgentBackground[], busy: boolean, sessionId: number): HTMLElement {
	const text = work.map((item) => item.text).join("; ");
	return h(
		"div",
		{ class: "chat-status-line chat-background" },
		work
			.slice(0, 3)
			.map((item, index) =>
				buddy({ size: 24, mood: item.kind === "schedule" ? "rests" : "works", color: helperColor(index) }),
			),
		h("span", { class: "truncate", title: text }, `In the background: ${text}`),
		button(
			{
				variant: "ghost",
				disabled: busy,
				title: busy ? "Stop the running turn first" : "End this chat's background work",
				onclick: () => void attempt(() => client.stopBackground(sessionId)),
			},
			"Stop",
		),
	);
}

export function chatView(sessionId: number): View {
	const scope = new Scope();
	let mode: SendMode = "followUp";
	let failed: string | null = null;
	let missing = false;
	let missingTimer: ReturnType<typeof setTimeout> | undefined;
	scope.add(() => clearTimeout(missingTimer));

	client.follow(sessionId);
	scope.add(() => client.unfollow(sessionId));
	scope.add(
		client.onError((message, id) => {
			if (id !== sessionId) return;
			failed = message;
			draw(true);
		}),
	);
	scope.add(() => {
		document.title = "Tiny Assistant";
	});

	// What the handlers read: the latest drawn values.
	let current = {
		busy: false,
		projectId: null as string | null,
		archived: false,
	};

	const onCommand = (name: string, arg: string) => {
		switch (name) {
			case "new":
				ui.newChat(current.projectId);
				break;
			case "context": {
				// It belongs to this chat: leaving the chat closes it.
				const handle = ui.openContext(sessionId);
				scope.add(() => handle.close());
				break;
			}
			case "compact":
				toast("Compacting context…", "info");
				void attempt(() => client.compact(sessionId, arg || undefined));
				break;
			case "reset":
				if (window.confirm("Reset this chat's context? The transcript stays, the model starts fresh.")) {
					void attempt(() => client.reset(sessionId));
				}
				break;
			case "run": {
				const { name: workflow, input } = parseRunArg(arg);
				ui.openWorkflows({ name: workflow, input, projectId: current.projectId, sessionId });
				break;
			}
		}
	};

	const moreButton = iconButton(
		"More",
		Ellipsis,
		() =>
			openMenu(
				moreButton,
				[
					{ label: "Run workflow…", icon: icon(Workflow), onSelect: () => onCommand("run", "") },
					{ label: "Context…", icon: icon(Gauge), onSelect: () => onCommand("context", "") },
					{ label: "Compact context", icon: icon(Layers), onSelect: () => onCommand("compact", "") },
					{ label: "Reset context", icon: icon(RotateCcw), onSelect: () => onCommand("reset", "") },
					{ kind: "separator" },
					current.archived
						? {
								label: "Unarchive",
								icon: icon(ArchiveRestore),
								onSelect: () => void attempt(() => client.updateSession(sessionId, { archived: false })),
							}
						: {
								label: "Archive",
								icon: icon(Archive),
								onSelect: () => void attempt(() => client.updateSession(sessionId, { archived: true })),
							},
				],
				{ align: "end" },
			),
		{ size: 5 },
	);

	const headerInfo = h("div", { class: "chat-header-info" });
	const headerStatus = h("div", { class: "chat-header-status" });
	const header = h(
		"header",
		{ class: "chat-header pt-safe" },
		h(
			"div",
			{ class: "chat-header-row" },
			iconButton("Open sidebar", PanelLeft, () => ui.showSidebar(), {
				size: 5,
				class: "open-sidebar chat-mobile-only",
			}),
			headerInfo,
			headerStatus,
			iconButton("New chat", SquarePen, () => ui.newChat(current.projectId), { size: 5, class: "chat-mobile-only" }),
			moreButton,
			// Shown only beside a custom UI on desktop; the app keeps its label in step with the panel.
			iconButton("Hide side panel (⌘.)", PanelRight, () => ui.toggleView(), { size: 5, class: "view-toggle" }),
		),
	);
	const body = h("div", { class: "chat-body" });

	let list: MessageListView | undefined;
	scope.add(() => list?.dispose());

	const input = composer({
		draftKey: String(sessionId),
		onSubmit: async (text: string, attachments: AttachmentInfo[]) => {
			list?.stick();
			// false keeps the text and files in the composer when the message could not be sent.
			return client.send(
				sessionId,
				text,
				current.busy ? mode : "followUp",
				attachments.map((attachment) => attachment.id),
			);
		},
		onStop: () => void client.abort(sessionId),
		onCommand,
		autoFocus: true,
	});
	scope.add(() => input.dispose());

	const el = h("div", { class: "chat" }, header, body, h("div", { class: "chat-composer" }, input.el));

	const headerPart = cached<void>();
	const footerPart = cached<HTMLElement | null>();
	const toolbarPart = cached<Node[]>();
	let drawnState: unknown;
	let drawnView: unknown;
	let drawnStatus: unknown;
	let bodyMode: "list" | "empty" | undefined;

	function draw(force = false) {
		const state = client.state;
		const view = client.views.get(sessionId);
		const connection = client.status;
		if (!force && state === drawnState && view === drawnView && connection === drawnStatus) return;
		drawnState = state;
		drawnView = view;
		drawnStatus = connection;

		const session = state?.sessions.find((item) => item.id === sessionId);
		const project = session?.projectId ? state?.projects.find((item) => item.id === session.projectId) : undefined;
		const docs = view?.value.docs;
		const live = docs ? summarizeLive(docs) : null;
		const usage = docs ? sessionUsage(docs) : null;
		const busy = Boolean(session?.busy || live?.busy);
		current = { busy, projectId: session?.projectId ?? null, archived: Boolean(session?.archived) };

		// A remembered or linked chat that no longer exists: no session in the list and no view after a while.
		const known = Boolean(view || session || !state);
		if (known) {
			clearTimeout(missingTimer);
			missingTimer = undefined;
			missing = false;
		} else if (!missingTimer && !missing)
			missingTimer = setTimeout(() => {
				missing = true;
				draw(true);
			}, 3000);

		const title = session ? chatTitle(session) : "New chat";
		document.title = `${title} · Tiny`;
		const usageText =
			usage && usage.input + usage.output > 0
				? `${formatTokens(usage.input + usage.output + usage.cacheRead)} tokens${usage.cost > 0 ? ` · ${formatCost(usage.cost)}` : ""}`
				: "";
		headerPart(JSON.stringify([title, busy, project?.name, project?.path, connection, usageText]), () => {
			fill(
				headerInfo,
				h(
					"div",
					{ class: "chat-title-row" },
					h("h1", { class: "chat-title truncate" }, title),
					busy && h("span", { class: "chat-busy-dot" }),
				),
				project && h("div", { class: "chat-project truncate faint", title: project.path }, project.name),
			);
			fill(
				headerStatus,
				connection !== "open" &&
					h(
						"span",
						{ class: "chat-connection" },
						h("span", { class: "chat-connection-dot" }),
						h("span", { class: "chat-wide-only" }, connection === "connecting" ? "Connecting…" : "Offline"),
					),
				usageText && h("span", { class: "chat-usage faint chat-wide-only", title: "Session usage" }, usageText),
			);
		});

		const engine = state?.engines.find((item) => item.id === (session?.engine ?? "pi"));
		const models = modelsForEngine(engine, state?.models ?? []);

		if (view) {
			const items = buildDisplay(client.entries(sessionId), view.value.docs);
			const questionIndex = items.findLastIndex((item) => item.type === "workflow-run" && item.run.question !== null);
			const questionItem = items[questionIndex];
			const pendingQuestion = questionItem?.type === "workflow-run" ? questionItem.run.question : null;
			const questionCardIsLast = questionIndex === items.length - 1;
			const lastItem = items[items.length - 1];
			const streamingNow = lastItem?.type === "assistant" && lastItem.streaming;
			const asked = live?.question ?? null;
			const waiting = Boolean(asked || (session?.waitingForInput && !live?.busy));
			const background = live?.background ?? [];
			const answerHere = waiting && pendingQuestion && !questionCardIsLast;
			const working = !waiting && busy && !streamingNow && !live?.retry && !live?.compacting;
			const footer = footerPart(
				JSON.stringify([
					live?.retry ?? null,
					live?.compacting ?? false,
					waiting,
					answerHere ? `${pendingQuestion.runId}:${pendingQuestion.key}` : null,
					asked?.id ?? null,
					working,
					live?.queued ?? 0,
					background,
					background.length > 0 && busy,
				]),
				() =>
					live &&
					h(
						"div",
						{ class: "chat-status" },
						live.retry &&
							h("div", { class: "chat-status-line warn" }, spinner(3), `Retrying after an error: ${live.retry.error}`),
						live.compacting && h("div", { class: "chat-status-line" }, spinner(3), "Compacting context…"),
						asked
							? h(
									"div",
									{ class: "chat-status-question" },
									buddy({ size: 48, mood: "asks" }),
									questionCard(asked, sessionId),
								)
							: waiting
								? answerHere
									? // The run card is further up (agent turns came after it): answer here, next to the composer.
										h(
											"div",
											{ class: "chat-status-question" },
											buddy({ size: 48, mood: "asks" }),
											questionBox(pendingQuestion, sessionId),
										)
									: h(
											"div",
											{ class: "chat-status-line" },
											buddy({ size: 32, mood: "asks" }),
											"Waiting for your answer",
										)
								: working && h("div", { class: "chat-status-line" }, buddy({ size: 32, mood: "works" }), "Working…"),
						live.queued > 0 && h("div", null, `${live.queued} message${live.queued === 1 ? "" : "s"} queued`),
						background.length > 0 && backgroundLine(background, busy, sessionId),
					),
			);
			if (bodyMode !== "list") {
				bodyMode = "list";
				list ??= messageList({
					sessionId,
					onLoadEarlier: () => client.loadEarlier(sessionId).catch((error) => toast(String(error))),
				});
				fill(body, list.el);
			}
			list?.update({ items, models: state?.models, hasEarlier: view.hasEarlier, busy, footer });
		} else {
			bodyMode = "empty";
			fill(
				body,
				h(
					"div",
					{ class: "chat-empty" },
					failed || missing
						? [
								icon(CircleAlert, { size: 6, class: "danger-text" }),
								h("p", null, failed ?? "This chat doesn't exist anymore."),
								button({ onclick: () => ui.newChat() }, "Start a new chat"),
							]
						: spinner(5),
				),
			);
		}

		// The bar under the message box.
		const modelValue = session?.model ?? (engine && engine.id !== "pi" ? null : (state?.defaults.model ?? null));
		const currentModel = models.find((model) => `${model.provider}/${model.id}` === modelValue);
		const thinking = session?.thinking ?? state?.defaults.thinking ?? "off";
		const connectors = chatConnectors(docs, state?.mcp ?? []);
		const chrome = engine?.id === "claude-code" ? chatChrome(docs, engine) : undefined;
		const showThinking = !currentModel || currentModel.reasoning;
		const steerable = busy && engine?.steer !== false;
		const toolbar = toolbarPart(
			JSON.stringify([
				modelValue,
				models.map((model) => [model.provider, model.id, model.name, model.reasoning]),
				showThinking && thinking,
				connectors.map(({ server, on }) => [server.name, server.tools, server.description, on]),
				chrome,
				engine?.id,
				engine?.name,
				engine?.note,
				steerable && mode,
			]),
			() => {
				const parts: (Node | null)[] = [
					modelPicker(modelValue, models, (model) => void attempt(() => client.updateSession(sessionId, { model }))),
					showThinking
						? thinkingPicker(
								thinking,
								(level) => void attempt(() => client.updateSession(sessionId, { thinking: level })),
							)
						: null,
					connectorsPicker(
						connectors,
						chrome,
						(name, on) => void attempt(() => client.updateSession(sessionId, { connectors: { [name]: on } })),
						(on) => void attempt(() => client.updateSession(sessionId, { chrome: on })),
					),
					engine && engine.id !== "pi"
						? h("span", { class: "chat-engine truncate faint", title: engine.note }, engine.name)
						: null,
					steerable
						? h(
								"button",
								{
									type: "button",
									class: ["pill", mode === "steer" && "active"],
									title:
										mode === "steer"
											? "Steer: delivered to the model mid-run, as soon as possible"
											: "Follow-up: queued until the current run finishes",
									onclick: () => {
										mode = mode === "followUp" ? "steer" : "followUp";
										draw(true);
									},
								},
								mode === "steer" ? "Steer" : "Follow-up",
							)
						: null,
				];
				return parts.filter((part): part is Node => part !== null);
			},
		);
		input.update({
			placeholder: busy ? "Send a follow-up…" : "Reply…",
			media: engine?.media,
			busy,
			commands: engine?.workflows === false ? CHAT_COMMANDS.filter((command) => command.name !== "run") : CHAT_COMMANDS,
			workflows: state?.workflows,
			toolbar,
		});
	}

	scope.add(watchClient(() => draw()));
	draw(true);
	return { el, dispose: () => scope.dispose() };
}
