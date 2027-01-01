#!/usr/bin/env bun
/**
 * tiny TUI: a terminal client for the tiny-assistant daemon. Same API, same live state as the web app.
 *
 *   bun apps/tui/src/main.ts [http://host:7777] [--token T] [--continue | --session ID] [--project NAME]
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	Editor,
	hyperlink,
	Markdown,
	matchesKey,
	ProcessTerminal,
	ScrollView,
	type SelectItem,
	SelectList,
	type SlashCommand,
	Text,
	TuiAltScreen,
	truncateToWidth,
	VStack,
} from "@earendil-works/pi-tui";
import {
	type AgentQuestion,
	AssistantClient,
	type AssistantPart,
	type AttachmentInfo,
	buildDisplay,
	chatChrome,
	chatConnectors,
	chatHash,
	type DisplayItem,
	durationText,
	type EngineInfo,
	failureText,
	formatBytes,
	isImage,
	type McpServerInfo,
	type McpToolDetails,
	modelsForEngine,
	type ProjectInfo,
	pickEngineDefaults,
	providerName,
	type SessionInfo,
	scheduleText,
	sessionUsage,
	summarizeLive,
	type ThinkingLevel,
	type ToolState,
	toolSummary,
	type WorkflowRun,
	type WorkflowStepStatus,
} from "@tiny/core";
import { type LocalFile, pastedPaths, readClipboardFiles, readLocalFiles } from "./attach.ts";
import { terminalSafe, terminalSafeDeep } from "./safe.ts";
import { c, editorTheme, markdownTheme, selectListTheme } from "./theme.ts";

// ---- arguments ----

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
	const index = args.indexOf(name);
	if (index < 0) return undefined;
	const value = args[index + 1];
	args.splice(index, 2);
	return value;
}
function bool(...names: string[]): boolean {
	const index = args.findIndex((arg) => names.includes(arg));
	if (index < 0) return false;
	args.splice(index, 1);
	return true;
}
if (bool("-h", "--help")) {
	console.log(`tiny: terminal client for tiny-assistant

Usage: bun apps/tui/src/main.ts [URL] [options]

  URL               daemon address (default $TINY_URL or http://127.0.0.1:7777)
  --token T         access token (default $TINY_TOKEN)
  -c, --continue    open the most recent session
  --session ID      open a session
  --project NAME    start new chats in this project`);
	process.exit(0);
}
const token = flag("--token") ?? process.env.TINY_TOKEN;
const sessionArg = flag("--session");
const projectArg = flag("--project");
const continueLast = bool("-c", "--continue");
const baseUrl = (args[0] ?? process.env.TINY_URL ?? "http://127.0.0.1:7777").replace(/\/$/, "");

// ---- client ----

const client = new AssistantClient({ baseUrl, token, client: "tui", name: process.env.USER });
try {
	await client.loadState();
} catch (error) {
	console.error(
		`Cannot reach the tiny-assistant daemon at ${baseUrl}: ${error instanceof Error ? error.message : error}`,
	);
	console.error("Start it with `make start` (or `bun run start`), or pass its address: bun tui http://host:7777");
	process.exit(1);
}
client.connect();

type UiState = {
	sessionId: number | null;
	/** Project for the next new chat. */
	draftProject: string | null;
	/** Engine for the next new chat; null: the daemon's remembered default. */
	draftEngine: string | null;
	draftModel: string | null;
	draftThinking: ThinkingLevel;
	/** Files uploaded for the next message. */
	pending: AttachmentInfo[];
	/** Files still uploading. */
	uploading: number;
	expanded: boolean;
	notice: { text: string; level: "info" | "error" } | null;
	spinner: number;
};

const ui: UiState = {
	sessionId: null,
	draftProject: null,
	draftEngine: null,
	draftModel: null,
	draftThinking: "medium",
	pending: [],
	uploading: 0,
	expanded: false,
	notice: null,
	spinner: 0,
};

function sessions(): SessionInfo[] {
	return client.state?.sessions ?? [];
}
function projects(): ProjectInfo[] {
	return client.state?.projects ?? [];
}
function current(): SessionInfo | undefined {
	return sessions().find((session) => session.id === ui.sessionId);
}
/** The engine and model the next new chat starts with: the user's picks, else what the daemon remembers. */
function draftChoice(): { engine: EngineInfo | undefined; model: string | null } {
	const state = client.state;
	if (!state) return { engine: undefined, model: ui.draftModel };
	const preset = pickEngineDefaults(state.engines, state.models, state.defaults, ui.draftEngine);
	const allowed = modelsForEngine(preset.engine, state.models).map((model) => `${model.provider}/${model.id}`);
	return {
		engine: preset.engine,
		model: ui.draftModel && allowed.includes(ui.draftModel) ? ui.draftModel : preset.model,
	};
}

/** The engine of the open session, or of the next new chat. */
function currentEngine(): EngineInfo | undefined {
	const session = current();
	if (!session) return draftChoice().engine;
	return client.engines().find((engine) => engine.id === session.engine);
}

function projectName(id: string | null | undefined): string | null {
	return id ? (projects().find((project) => project.id === id)?.name ?? null) : null;
}

{
	const cwdProject = projects().find((project) => project.path === process.cwd());
	const named = projectArg ? projects().find((project) => project.name === projectArg) : undefined;
	ui.draftProject = named?.id ?? cwdProject?.id ?? null;
	if (sessionArg) ui.sessionId = Number(sessionArg);
	else if (continueLast) ui.sessionId = sessions()[0]?.id ?? null;
}

// ---- rendering ----

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function indent(lines: string[], prefix: string, rest = "  "): string {
	return lines.map((line, index) => (index === 0 ? prefix : rest) + line).join("\n");
}

function toolText(tool: ToolState, expanded: boolean): string {
	const icon =
		tool.status === "done"
			? c.green("⏺")
			: tool.status === "error"
				? c.red("⏺")
				: tool.status === "parked"
					? c.yellow("⏸")
					: tool.status === "stopped"
						? c.dim("⏹")
						: c.yellow(SPINNER[ui.spinner % SPINNER.length]!);
	const summary = toolSummary(tool);
	const head = `${icon} ${c.bold(tool.name)}${summary ? c.dim(`(${summary})`) : ""}`;
	const app = appLine(tool);
	const steps = stepLines(tool, expanded);
	const output = (tool.report ?? tool.output).replace(/\s+$/, "");
	if (!output) return head + steps + app;
	const lines = output.split("\n");
	const limit = expanded ? 400 : tool.status === "running" ? 6 : 3;
	const shown = tool.status === "running" ? lines.slice(-limit) : lines.slice(0, limit);
	const more = lines.length > shown.length ? c.dim(`  … ${lines.length - shown.length} more lines (ctrl+o)`) : "";
	const body = indent(
		shown.map((line) => c.dim(line.slice(0, 400))),
		"  ⎿ ",
		"    ",
	);
	return `${head}${steps}\n${body}${more ? `\n${more}` : ""}${app}`;
}

/** What a subagent did, under its call: the last steps, or all of them. */
function stepLines(tool: ToolState, expanded: boolean): string {
	const steps = tool.steps ?? [];
	const shown = expanded ? steps : steps.slice(-3);
	const hidden = steps.length - shown.length + (tool.dropped ?? 0);
	const lines = shown.map((step) => {
		const mark = step.status === "running" ? "…" : step.status === "done" ? "✓" : step.status === "error" ? "✗" : "⏹";
		return c.dim(`    ${mark} ${step.name} ${toolSummary(step)}`.slice(0, 200));
	});
	if (hidden > 0) lines.unshift(c.dim(`    … ${hidden} earlier steps`));
	return lines.map((line) => `\n${line}`).join("");
}

/** Where to see the app of a tool's result: only the web app can draw it. */
function appLine(tool: ToolState): string {
	const view = (tool.details as Partial<McpToolDetails> | undefined)?.mcp?.view;
	if (!view || ui.sessionId === null || !client.state?.sandboxPort) return "";
	const url = `${baseUrl}/${chatHash(ui.sessionId, tool.callId)}`;
	return `\n  ${c.accent("▣")} Open the app in the web app: ${hyperlink(c.cyan(url), url)}`;
}

function workflowRunText(run: WorkflowRun, expanded: boolean): string {
	const spin = SPINNER[ui.spinner % SPINNER.length]!;
	const phase: Record<WorkflowRun["phase"], string> = {
		running: c.accent(`${spin} running`),
		waiting: c.inverse(c.accent(" waiting for you ")),
		rolling_back: c.yellow(`${spin} rolling back`),
		completed: c.green("✓ completed"),
		failed: c.red("✗ failed"),
		aborted: c.yellow("■ stopped"),
	};
	const lines = [`${c.accent("⚙")} ${c.bold(run.name)} ${c.dim(`run ${run.runId}`)}  ${phase[run.phase]}`];
	const icon = (status: WorkflowStepStatus): string =>
		({
			running: c.accent(spin),
			waiting: c.accent("?"),
			done: c.green("✓"),
			failed: c.red("✗"),
			undoing: c.yellow(spin),
			undone: c.yellow("↺"),
			undo_failed: c.red("✗"),
		})[status];
	run.steps.forEach((step, index) => {
		const last = index === run.steps.length - 1;
		const struck = step.status === "undone" ? c.strike(c.dim(step.name)) : step.name;
		const note = step.summary
			? c.dim(` ${step.summary}`)
			: step.status === "undone" || step.status === "undoing"
				? c.dim(` ${step.status}`)
				: "";
		lines.push(`  ${c.dim(last ? "└─" : "├─")} ${icon(step.status)} ${struck}${note}`);
	});
	if (run.question) {
		const { question, choices } = run.question;
		lines.push(`  ${c.accent("?")} ${c.bold(question)}`);
		lines.push(`    ${c.dim(choices?.length ? `${choices.join(" / ")}  · /answer to pick` : "/answer <your answer>")}`);
	}
	if (run.rollbackReason)
		lines.push(`  ${c.yellow("↩ undo")} ${c.dim(`finished steps, newest first (${run.rollbackReason})`)}`);
	const logs = expanded ? run.logs : run.logs.slice(-3);
	for (const log of logs) {
		const text = log.text.split("\n")[0]!.slice(0, 200);
		lines.push(
			`  ${c.dim("│")} ${log.level === "error" ? c.red(text) : log.level === "warn" ? c.yellow(text) : c.dim(text)}`,
		);
	}
	if (run.error) lines.push(`  ${c.red(run.error)}`);
	if (run.phase === "completed" && typeof run.result === "string") lines.push(`  ${run.result.split("\n")[0]}`);
	return lines.join("\n");
}

/** One display item as pi-tui components, cached by key and rebuilt only when its content changes. */
class ItemView {
	signature = "";
	readonly container = new Container();
	readonly markdowns: Markdown[] = [];

	update(daemonItem: DisplayItem, expanded: boolean): void {
		const item = terminalSafeDeep(daemonItem);
		const running =
			(item.type === "assistant" &&
				item.parts.some(
					(part) => part.type === "tool" && (part.tool.status === "running" || part.tool.status === "pending"),
				)) ||
			(item.type === "workflow-run" && (item.run.phase === "running" || item.run.phase === "rolling_back"));
		const signature = `${expanded}:${running ? ui.spinner : ""}:${JSON.stringify(item)}`;
		if (signature === this.signature) return;
		this.signature = signature;
		this.container.clear();
		let markdownIndex = 0;
		const markdown = (text: string): Markdown => {
			let component = this.markdowns[markdownIndex];
			if (!component) {
				component = new Markdown(text, 1, 0, markdownTheme);
				this.markdowns[markdownIndex] = component;
			} else component.setText(text);
			markdownIndex++;
			return component;
		};
		switch (item.type) {
			case "user": {
				const files = item.attachments.map(
					(file) => `[${isImage(file.mimeType) ? "image" : "file"}: ${file.name}, ${formatBytes(file.size)}]`,
				);
				const text =
					item.text +
					(item.images.length > 0 ? c.dim(` [${item.images.length} image(s)]`) : "") +
					(files.length > 0 ? `${item.text ? "\n" : ""}${c.dim(files.join(" "))}` : "");
				this.container.addChild(new Text(indent(text.split("\n"), c.accent("› ")), 0, 1));
				break;
			}
			case "assistant": {
				for (const part of item.parts) this.#part(part, expanded, markdown);
				if (item.streaming && item.parts.length === 0) this.container.addChild(new Text(c.dim("…"), 1, 0));
				if (item.error) this.container.addChild(new Text(c.red(`✗ ${item.error}`), 1, 0));
				if (expanded && item.usage) {
					const usage = item.usage;
					this.container.addChild(
						new Text(
							c.dim(
								`${item.model ?? ""} · in ${usage.input + usage.cacheRead + usage.cacheWrite} · out ${usage.output}${usage.cost ? ` · $${usage.cost.toFixed(4)}` : ""}`,
							),
							1,
							0,
						),
					);
				}
				this.container.addChild(new Text("", 0, 0));
				break;
			}
			case "compaction":
				this.container.addChild(
					new Text(c.dim(`── compacted ──${expanded ? `\n${item.summary}` : " (ctrl+o for summary)"}`), 1, 1),
				);
				break;
			case "reset":
				this.container.addChild(new Text(c.dim("── context reset ──"), 1, 1));
				break;
			case "workflow": {
				const event = item.event;
				const text =
					event.kind === "started"
						? `${c.accent("⚙")} ${c.bold(`workflow ${event.name}`)} ${c.dim(`run ${event.runId}`)}`
						: event.kind === "step"
							? `  ${event.status === "done" ? c.green("✓") : c.red("✗")} ${event.step}${event.summary ? c.dim(` ${event.summary}`) : ""}`
							: event.kind === "log"
								? `  ${c.dim("│")} ${event.level === "error" ? c.red(event.text) : event.level === "warn" ? c.yellow(event.text) : event.text}`
								: `${event.status === "completed" ? c.green("⚙ done") : event.status === "aborted" ? c.yellow("⚙ stopped") : c.red("⚙ failed")} ${c.dim(event.name)}${event.error ? ` ${c.red(event.error)}` : ""}`;
				this.container.addChild(new Text(text, 1, 0));
				break;
			}
			case "workflow-run":
				this.container.addChild(new Text(workflowRunText(item.run, expanded), 1, 1));
				break;
			case "notice":
				this.container.addChild(
					new Text(
						item.level === "error"
							? c.red(`✗ ${item.text}`)
							: item.level === "warn"
								? c.yellow(`■ ${item.text}`)
								: c.dim(`ℹ ${item.text}`),
						1,
						1,
					),
				);
				break;
		}
	}

	#part(part: AssistantPart, expanded: boolean, markdown: (text: string) => Markdown): void {
		if (part.type === "text") this.container.addChild(markdown(part.text));
		else if (part.type === "thinking") {
			const lines = part.redacted ? ["(redacted)"] : part.text.trim().split("\n");
			const shown = expanded ? lines : lines.slice(0, 1);
			const suffix = !expanded && lines.length > 1 ? c.dim(" …") : "";
			this.container.addChild(new Text(c.dim(c.italic(`✻ ${shown.join("\n  ")}`)) + suffix, 1, 0));
		} else this.container.addChild(new Text(toolText(part.tool, expanded), 1, 0));
	}
}

class Transcript extends Container {
	readonly #views = new Map<string, ItemView>();

	sync(items: DisplayItem[], header: string | undefined): void {
		this.clear();
		if (header) this.addChild(new Text(header, 1, 0));
		const keep = new Set<string>();
		for (const item of items) {
			keep.add(item.key);
			let view = this.#views.get(item.key);
			if (!view) {
				view = new ItemView();
				this.#views.set(item.key, view);
			}
			view.update(item, ui.expanded);
			this.addChild(view.container);
		}
		for (const key of this.#views.keys()) if (!keep.has(key)) this.#views.delete(key);
	}

	reset(): void {
		this.#views.clear();
		this.clear();
	}
}

const terminal = new ProcessTerminal();
const tui = new TuiAltScreen(terminal, undefined, undefined, {
	// Links may come from the model or a tool: only web pages, nothing that starts a program.
	openUrl: (url) => {
		if (/^https?:\/\//i.test(url) && !openInBrowser(url)) notify(`Open it in a browser: ${url}`);
	},
});
const header = new Text("", 1, 0);
const transcript = new Transcript();
const scroll = new ScrollView(transcript, { follow: "end", primary: true });
const status = new Text("", 1, 0);
const editor = new Editor(tui, editorTheme, { paddingX: 1 });
const footer = new Text("", 1, 0);

tui.setLayoutRoot(
	new VStack([
		{ component: header, basis: "auto" },
		{ component: scroll, basis: 0, grow: 1, minSize: 1 },
		{ component: status, basis: "auto" },
		{ component: editor, basis: "auto", shrink: 1, minSize: 1 },
		{ component: footer, basis: "auto" },
	]),
);

function engineLines(): string[] {
	const engine = draftChoice().engine;
	if (!engine || client.engines().length < 2) return [];
	return [`Runs with ${c.bold(engine.name)} ${c.dim("(/engine to change)")}`, c.dim(engine.note)];
}

function welcome(): string {
	const project = projectName(ui.draftProject);
	return [
		c.bold(c.accent("✻ tiny")) + c.dim(` connected to ${baseUrl}`),
		"",
		project ? `New chat in ${c.bold(project)}` : `New chat ${c.dim("(no project, /project to pick one)")}`,
		...engineLines(),
		c.dim("Type a message, or /help for commands. ctrl+p switches sessions."),
		"",
	].join("\n");
}

function render(): void {
	const session = current();
	// An engine session without a model runs the engine's default; the next chat's draft model does not apply.
	const model = session
		? (session.model ?? (session.engine === "pi" ? "no model" : "default model"))
		: (draftChoice().model ?? "default model");
	const engine = currentEngine();
	const project = terminalSafe(projectName(session ? session.projectId : ui.draftProject) ?? "");
	const title = session ? terminalSafe(session.title) : "New chat";
	const conn = client.status === "open" ? c.green("●") : client.status === "connecting" ? c.yellow("●") : c.red("●");
	header.setText(
		truncateToWidth(
			`${conn} ${c.bold(title)}${project ? c.dim(` · ${project}`) : ""}${engine && engine.id !== "pi" ? c.dim(` · ${engine.name}`) : ""}${c.dim(` · ${model.replace(/^claude-code\//, "")}`)}`,
			Math.max(20, (process.stdout.columns ?? 80) - 2),
		),
	);

	const view = ui.sessionId !== null ? client.views.get(ui.sessionId) : undefined;
	if (ui.sessionId === null) transcript.sync([], welcome());
	else if (!view) transcript.sync([], c.dim("loading…"));
	else {
		const items = buildDisplay(client.entries(ui.sessionId), view.value.docs);
		transcript.sync(items, view.hasEarlier ? c.dim("↑ earlier messages: /earlier") : undefined);
	}

	const live = view ? summarizeLive(view.value.docs) : undefined;
	const workflowBusy = Boolean(session?.workflowRunning) && !live?.busy;
	const asked = live?.question;
	if (!ui.notice && (asked || session?.waitingForInput)) {
		status.setText(
			`${c.inverse(c.accent(" ? "))} ${c.bold(asked ? terminalSafe(asked.title) : "A workflow is waiting for your answer")} ${c.dim("· /answer")}`,
		);
	} else if (ui.notice) {
		status.setText(ui.notice.level === "error" ? c.red(ui.notice.text) : c.cyan(ui.notice.text));
	} else if (live?.busy || workflowBusy) {
		const spin = c.accent(SPINNER[ui.spinner % SPINNER.length]!);
		const what = live?.retry
			? `retrying: ${terminalSafe(live.retry.error).slice(0, 60)}`
			: live?.compacting
				? "compacting…"
				: workflowBusy
					? "workflow running…"
					: live?.generating
						? "thinking…"
						: "running tools…";
		const queued = live?.queued ? c.dim(` · ${live.queued} queued`) : "";
		status.setText(`${spin} ${what}${queued} ${c.dim("· esc to stop · messages queue as follow-ups")}`);
	} else if (live?.failure) {
		const failure = terminalSafe(failureText(live.failure.reason, live.failure.detail));
		status.setText(c.dim(`last run: ${failure} · /continue to resume`));
	} else if (live?.background.length) {
		const work = live.background.map((item) => terminalSafe(item.text)).join("; ");
		status.setText(c.dim(`in the background: ${work.slice(0, 100)} · /running · /stop ends it`));
	} else status.setText("");

	const usage = view ? sessionUsage(view.value.docs) : undefined;
	const cost = usage && usage.cost > 0 ? ` · $${usage.cost.toFixed(3)}` : "";
	const waiting = waitingSessions().filter((s) => s.id !== ui.sessionId);
	const elsewhere =
		waiting.length > 0
			? `${c.inverse(c.accent(` ? ${waiting.length} question${waiting.length === 1 ? "" : "s"} waiting for you `))} ${c.dim("ctrl+g to answer · ")}`
			: "";
	const hints = elsewhere
		? "/ commands · ctrl+p sessions"
		: "/ commands · ctrl+p sessions · ctrl+n new · ctrl+v paste image · ctrl+o expand · ctrl+c quit";
	const attached =
		ui.pending.length > 0 || ui.uploading > 0
			? `${c.accent(`📎 ${[...ui.pending.map((file) => file.name), ...(ui.uploading > 0 ? [`${ui.uploading} uploading…`] : [])].join(", ")}`)} ${c.dim("(/detach clears) · ")}`
			: "";
	footer.setText(
		truncateToWidth(
			`${elsewhere}${attached}${c.dim(`${hints}${cost}`)}`,
			Math.max(20, (process.stdout.columns ?? 80) - 2),
		),
	);
	tui.requestRender();
}

/** Sessions with a workflow waiting for an answer, oldest question first-ish (most recently updated last). */
function waitingSessions(): SessionInfo[] {
	return sessions()
		.filter((session) => session.waitingForInput)
		.sort((a, b) => a.updatedAt - b.updatedAt);
}

/** Open the next session that is waiting for an answer (cycling past the current one). */
function goToWaiting(): boolean {
	const waiting = waitingSessions();
	if (waiting.length === 0) return false;
	const index = waiting.findIndex((session) => session.id === ui.sessionId);
	openSession(waiting[(index + 1) % waiting.length]!.id);
	return true;
}

// Ring the bell and say where, when a question shows up in a session (on this or another screen).
let knownWaiting = new Set(waitingSessions().map((session) => session.id));
client.subscribe(() => {
	const now = waitingSessions();
	const fresh = now.filter((session) => !knownWaiting.has(session.id));
	knownWaiting = new Set(now.map((session) => session.id));
	if (fresh.length === 0) return;
	process.stdout.write("\x07");
	const here = fresh.find((session) => session.id === ui.sessionId);
	notify(
		here
			? "This chat is asking you something: /answer"
			: `"${fresh[0]!.title}" is waiting for your answer: ctrl+g to go there`,
	);
});

client.subscribe(render);
client.onError((message) => notify(message, "error"));

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
/** Open a web page in the browser of this computer; false when there is none to start (over SSH, say). */
function openInBrowser(url: string): boolean {
	try {
		Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], { stdout: "ignore", stderr: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function notify(text: string, level: "info" | "error" = "info", ms = 4000): void {
	ui.notice = { text: terminalSafe(text), level };
	clearTimeout(noticeTimer);
	noticeTimer = setTimeout(() => {
		ui.notice = null;
		render();
	}, ms);
	render();
}

setInterval(() => {
	const session = current();
	const view = ui.sessionId !== null ? client.views.get(ui.sessionId) : undefined;
	if (session?.busy || (view && summarizeLive(view.value.docs).busy)) {
		ui.spinner++;
		render();
	}
}, 100);

// ---- actions ----

function openSession(id: number | null): void {
	if (ui.sessionId !== null && ui.sessionId !== id) client.unfollow(ui.sessionId);
	ui.sessionId = id;
	transcript.reset();
	if (id !== null) client.follow(id);
	scroll.scrollToEnd();
	render();
}

function newChat(projectId?: string | null): void {
	if (projectId !== undefined) ui.draftProject = projectId;
	else if (current()) ui.draftProject = current()!.projectId;
	openSession(null);
}

/** Upload files and keep them for the next message. */
async function attach(files: LocalFile[]): Promise<void> {
	if (files.length === 0) return;
	const max = currentEngine()?.media.maxFileBytes;
	const fitting = files.filter((file) => {
		if (max && file.bytes.length > max) {
			notify(`${file.name} is ${formatBytes(file.bytes.length)}; the limit is ${formatBytes(max)}`, "error");
			return false;
		}
		return true;
	});
	if (fitting.length === 0) return;
	ui.uploading += fitting.length;
	render();
	// One request per file, so a few big files never exceed the daemon's request size together.
	const attached: string[] = [];
	for (const file of fitting) {
		try {
			const [uploaded] = await client.upload([
				new File([file.bytes as Uint8Array<ArrayBuffer>], file.name, { type: file.type }),
			]);
			if (uploaded) {
				ui.pending.push(uploaded);
				attached.push(uploaded.name);
			}
		} catch (error) {
			notify(`Upload of ${file.name} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		} finally {
			ui.uploading--;
			render();
		}
	}
	if (attached.length > 0) notify(`Attached ${attached.join(", ")}`);
}

/** Read files from paths (dragged in or given to /attach) and attach them; unreadable ones are reported. */
function attachPaths(paths: readonly string[]): void {
	const { files, errors } = readLocalFiles(paths, currentEngine()?.media.maxFileBytes);
	if (errors.length > 0) notify(errors.join("; "), "error");
	void attach(files);
}

/** Ctrl+V: attach the image or the files on the clipboard. */
function pasteFromClipboard(): boolean {
	let found: ReturnType<typeof readClipboardFiles>;
	try {
		found = readClipboardFiles(currentEngine()?.media.maxFileBytes);
	} catch (error) {
		notify(`Could not read the clipboard: ${error instanceof Error ? error.message : String(error)}`, "error");
		return true;
	}
	if (found.errors.length > 0) notify(found.errors.join("; "), "error");
	if (found.files.length === 0) return found.errors.length > 0;
	void attach(found.files);
	return true;
}

async function submit(text: string): Promise<void> {
	const trimmed = text.trim();
	if (!trimmed && ui.pending.length === 0) return;
	if (trimmed.startsWith("/")) {
		await command(trimmed);
		return;
	}
	if (ui.uploading > 0) {
		editor.setText(text);
		notify("Wait for the files to finish uploading", "error");
		return;
	}
	const attachments = ui.pending.map((file) => file.id);
	ui.pending = [];
	if (ui.sessionId === null) {
		const { engine, model } = draftChoice();
		const session = await client.createSession({
			projectId: ui.draftProject,
			text: trimmed,
			...(attachments.length > 0 ? { attachments } : {}),
			...(engine ? { engine: engine.id } : {}),
			...(model ? { model } : {}),
			thinking: ui.draftThinking,
		});
		openSession(session.id);
		return;
	}
	void client.send(ui.sessionId, trimmed, current()?.busy && steerNext ? "steer" : "followUp", attachments);
	steerNext = false;
	render();
}

let steerNext = false;

function pick(items: SelectItem[], onSelect: (item: SelectItem) => void | Promise<void>, title?: string): void {
	if (items.length === 0) {
		notify("Nothing to pick from");
		return;
	}
	// Labels hold titles and names from the daemon.
	const list = new SelectList(terminalSafeDeep(items), Math.min(14, items.length), selectListTheme);
	const box = new Container();
	if (title) box.addChild(new Text(c.bold(title), 1, 0));
	box.addChild(list);
	const handle = tui.showOverlay(
		Object.assign(box, {
			handleInput: (data: string) => list.handleInput(data),
		}) as Component,
		{ width: "80%", maxHeight: "70%", anchor: "center" },
	);
	list.onSelect = (item) => {
		handle.hide();
		tui.setFocus(editor);
		void Promise.resolve()
			.then(() => onSelect(item))
			.catch((error) => notify(error instanceof Error ? error.message : String(error), "error"));
	};
	list.onCancel = () => {
		handle.hide();
		tui.setFocus(editor);
	};
}

function pickSession(): void {
	const ordered = [...waitingSessions(), ...sessions().filter((session) => !session.waitingForInput)];
	const items = ordered.map((session) => ({
		value: String(session.id),
		label: `${session.waitingForInput ? "? " : session.busy ? "● " : ""}${session.pinned ? "★ " : ""}${session.title}`,
		description: [
			session.waitingForInput ? "needs your answer" : null,
			projectName(session.projectId),
			new Date(session.updatedAt).toLocaleString(),
		]
			.filter(Boolean)
			.join(" · "),
	}));
	pick(items, (item) => openSession(Number(item.value)), "Sessions");
}

/** What runs beside the chat's answer; picking one stops it. */
function pickWork(sessionId: number): void {
	const view = client.views.get(sessionId);
	const work = view ? summarizeLive(view.value.docs).background : [];
	if (work.length === 0) {
		notify("Nothing is running");
		return;
	}
	const items = work.map((item) => ({
		value: item.id,
		label: item.text,
		description: [
			item.kind === "schedule" ? "runs later" : item.startedAt && durationText(Date.now() - item.startedAt),
			item.step,
			!item.stoppable && "ends with /stop",
		]
			.filter(Boolean)
			.join(" · "),
	}));
	pick(
		items,
		async ({ value }) => {
			const item = work.find(({ id }) => id === value);
			if (item?.stoppable) await client.stopWork(sessionId, item.id);
			else notify("This one ends with the chat's whole background work: /stop");
		},
		"Running (enter stops it)",
	);
}

function pickProject(then: (project: ProjectInfo | null) => void): void {
	const items: SelectItem[] = [
		{ value: "", label: "No project", description: "plain chat" },
		...projects().map((project) => ({ value: project.id, label: project.name, description: project.path })),
	];
	pick(items, (item) => then(projects().find((project) => project.id === item.value) ?? null), "Projects");
}

/** What was answered so far of a vendor CLI's question, by its id. */
let answering: { id: string; answers: Record<string, string> } = { id: "", answers: {} };

/** Answer a vendor CLI's question, one of its questions after the other. `typed` answers the next one. */
function answerQuestion(sessionId: number, asked: AgentQuestion, typed: string): void {
	if (answering.id !== asked.id) answering = { id: asked.id, answers: {} };
	const { answers } = answering;
	const unanswered = () => asked.questions.find(({ question }) => !(question in answers));
	const next = (): void => {
		const item = unanswered();
		if (!item) {
			client.answerQuestion(sessionId, asked.id, answers).then(
				() => notify("Answered"),
				(error) => notify(error instanceof Error ? error.message : String(error), "error"),
			);
			return;
		}
		const detail = asked.detail ? `\n${terminalSafe(asked.detail).slice(0, 2000)}` : "";
		const title = `${terminalSafe(asked.title)}${detail}\n${terminalSafe(item.question)}`;
		if (item.options.length === 0) {
			notify(`Type /answer <your answer> to: ${terminalSafe(item.question)}`);
			return;
		}
		const chosen = new Set<string>();
		const choose = (): void =>
			pick(
				[
					...(chosen.size > 0 ? [{ value: "", label: "Done", description: [...chosen].join(", ") }] : []),
					...item.options
						.filter(({ label }) => !chosen.has(label))
						.map(({ label, description }) => ({ value: label, label, ...(description ? { description } : {}) })),
				],
				(picked) => {
					if (picked.value) chosen.add(picked.value);
					if (item.multiSelect && picked.value && chosen.size < item.options.length) return choose();
					answers[item.question] = [...chosen].join(", ");
					next();
				},
				`${title}\n${c.dim("esc, then /answer <text> for another answer")}`,
			);
		choose();
	};
	const first = unanswered();
	if (typed && first) answers[first.question] = typed;
	next();
}

async function command(line: string): Promise<void> {
	const [name, ...rest] = line.slice(1).split(" ");
	const arg = rest.join(" ").trim();
	const id = ui.sessionId;
	const needSession = (): number => {
		if (id === null) throw new Error("No session open");
		return id;
	};
	switch (name) {
		case "help":
			notify(
				"/new /sessions /project [path] /engine /model /mcp /chrome /context /accounts /attach /detach /thinking <lvl> /run <wf> [json] /answer /rename /archive /pin /compact /reset /continue /steer /earlier /running /stop /quit",
			);
			return;
		case "new":
			if (arg) {
				const project = projects().find((p) => p.name === arg);
				newChat(project?.id ?? null);
			} else newChat();
			return;
		case "sessions":
		case "s":
			pickSession();
			return;
		case "project":
			if (arg) {
				const path = arg.startsWith("/") || arg.startsWith("~") ? arg : `${process.cwd()}/${arg === "." ? "" : arg}`;
				const project = await client.createProject({ path });
				notify(`Project ${project.name} ready`);
				if (id !== null) await client.updateSession(id, { projectId: project.id });
				else ui.draftProject = project.id;
				render();
				return;
			}
			pickProject(async (project) => {
				if (id !== null) await client.updateSession(id, { projectId: project?.id ?? null });
				else ui.draftProject = project?.id ?? null;
				render();
			});
			return;
		case "accounts": {
			notify("Asking the CLIs…");
			const report = await client.accounts();
			const lines: string[] = [];
			for (const engine of report.engines) {
				const account = engine.account;
				const state = !engine.available
					? `not available: ${engine.reason ?? "unknown reason"}`
					: account?.signedIn
						? [account.who, account.plan && `${account.plan} plan`].filter(Boolean).join(", ") || "signed in"
						: `not signed in${account?.error ? ` (${account.error})` : ""}`;
				lines.push(`${engine.name}: ${state}`);
				for (const detail of account?.details ?? []) lines.push(`  ${detail.label}: ${detail.value}`);
				if (account) lines.push(`  ${account.signedIn ? "Switch accounts" : "Sign in"}: run \`${account.signIn}\``);
			}
			for (const server of client.mcpServers())
				if (server.signedIn || server.state === "sign-in" || server.wantsSignIn)
					lines.push(
						`MCP ${server.name}: ${server.signedIn ? `signed in${server.signedIn === "kept" ? "" : " until tiny restarts"}` : "needs a sign-in (/mcp <server>)"}`,
					);
			notify(lines.join("\n") || "Nothing to sign in to", "info", 60_000);
			return;
		}
		case "mcp": {
			const line = (server: McpServerInfo) =>
				`${server.name}: ${server.state}, ${server.tools} tools${server.reason ? ` (${server.reason})` : ""}`;
			const [server = "", action] = arg.split(/\s+/);
			const docs = ui.sessionId !== null ? client.views.get(ui.sessionId)?.value.docs : undefined;
			if ((server === "on" || server === "off") && action) {
				await client.updateSession(needSession(), { connectors: { [action]: server === "on" } });
				notify(`${action} is ${server} in this chat, from its next turn`);
			} else if (/^https?:/.test(arg)) notify(line(await client.finishMcpSignIn(arg)));
			else if (action === "json") {
				const path = join(
					process.cwd(),
					`mcp-${server}-${new Date().toISOString().slice(0, 19).replace(/\D/g, "")}.json`,
				);
				const text = JSON.stringify(await client.exportMcpServer(server), null, 2);
				await writeFile(path, `${text}\n`, { flag: "wx" });
				notify(`Saved what ${server} offers: ${path}`, "info", 60_000);
			} else if (client.mcpServers().find((server) => server.name === arg)?.state === "sign-in") {
				const { url } = await client.signInToMcpServer(arg);
				if (url) {
					const where = openInBrowser(url) ? "in the page that opened" : "in a browser";
					const text = `Sign in to ${arg} ${where}: ${url}\nIf it ends on a page that does not load: /mcp <its address>`;
					notify(text, "info", 5 * 60_000);
				} else notify(`Signed in to ${arg}`);
			} else if (arg) {
				const server = await client.reconnectMcpServer(arg);
				notify(line(server), server.state === "ready" ? "info" : "error");
			} else
				notify(
					chatConnectors(docs, client.mcpServers())
						.map(({ server, on }) => `${line(server)}${ui.sessionId !== null && !on ? " (off in this chat)" : ""}`)
						.join(" · ") || "No MCP servers in assistant/tiny.yaml",
				);
			return;
		}
		case "chrome": {
			const id = needSession();
			const engine = client.engines().find((candidate) => candidate.id === current()?.engine);
			if (engine?.id !== "claude-code") throw new Error("Claude in Chrome is for Claude Code chats");
			const on = arg ? arg === "on" : !chatChrome(client.views.get(id)?.value.docs, engine);
			await client.updateSession(id, { chrome: on });
			notify(`Claude in Chrome is ${on ? "on" : "off"} in this chat, from its next turn`);
			return;
		}
		case "engine": {
			const engines = client.engines();
			const choose = (engine: EngineInfo) => {
				if (!engine.available) throw new Error(`${engine.name} is not available: ${engine.reason ?? "unknown reason"}`);
				ui.draftEngine = engine.id;
				ui.draftModel = null;
				notify(
					id !== null
						? `New chats run with ${engine.name}. This chat keeps its engine: /new to start one.`
						: `Runs with ${engine.name}`,
				);
				render();
			};
			const named = arg
				? engines.find((engine) => engine.id === arg || engine.name.toLowerCase() === arg.toLowerCase())
				: undefined;
			if (arg && !named)
				throw new Error(`No engine "${arg}". Engines: ${engines.map((engine) => engine.id).join(", ")}`);
			if (named) choose(named);
			else
				pick(
					engines.map((engine) => ({
						value: engine.id,
						label: `${engine.id === draftChoice().engine?.id ? "● " : ""}${engine.name}${engine.available ? "" : " (unavailable)"}`,
						description: engine.available ? engine.note : (engine.reason ?? "not available"),
					})),
					(item) => choose(engines.find((engine) => engine.id === item.value)!),
					"Run new chats with",
				);
			return;
		}
		case "model":
			pick(
				modelsForEngine(currentEngine(), client.models()).map((model) => ({
					value: `${model.provider}/${model.id}`,
					label: model.name,
					description: `${providerName(model.provider)}${model.contextWindow ? ` · ${Math.round(model.contextWindow / 1000)}k` : ""}`,
				})),
				async (item) => {
					if (id !== null) await client.updateSession(id, { model: item.value });
					else ui.draftModel = item.value;
					render();
				},
				"Model",
			);
			return;
		case "thinking": {
			const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
			const apply = async (level: ThinkingLevel) => {
				if (id !== null) await client.updateSession(id, { thinking: level });
				else ui.draftThinking = level;
				notify(`Thinking: ${level}`);
			};
			if (levels.includes(arg as ThinkingLevel)) await apply(arg as ThinkingLevel);
			else
				pick(
					levels.map((level) => ({ value: level, label: level })),
					(item) => void apply(item.value as ThinkingLevel),
					"Thinking",
				);
			return;
		}
		case "run": {
			const [workflow, ...json] = arg.split(" ");
			const start = async (wfName: string, input: unknown) => {
				const result = await client.runWorkflow({
					name: wfName,
					input,
					...(id !== null ? { sessionId: id } : { projectId: ui.draftProject }),
				});
				openSession(result.sessionId);
			};
			// Without JSON, offer the workflow's own examples (declared in its definition file).
			const chooseInput = (wfName: string) => {
				const examples = client.workflows().find((wf) => wf.name === wfName)?.examples ?? [];
				if (examples.length === 0) return start(wfName, {});
				pick(
					examples.map((example, index) => ({
						value: String(index),
						label: example.label,
						description: JSON.stringify(example.input),
					})),
					(item) => start(wfName, examples[Number(item.value)]!.input),
					`${wfName}: start from an example (or type /run ${wfName} {json})`,
				);
			};
			if (!workflow) {
				pick(
					client.workflows().map((wf) => ({ value: wf.name, label: wf.name, description: wf.description })),
					(item) => chooseInput(item.value),
					"Workflows",
				);
				return;
			}
			if (json.length === 0) await chooseInput(workflow);
			else await start(workflow, JSON.parse(json.join(" ")));
			return;
		}
		case "answer": {
			if (id === null) {
				if (!goToWaiting()) notify("Nothing is waiting for an answer");
				return;
			}
			const sessionId = id;
			const view = client.views.get(sessionId);
			const asked = view ? summarizeLive(view.value.docs).question : null;
			if (asked) {
				answerQuestion(sessionId, asked, arg);
				return;
			}
			const pending = view
				? buildDisplay(client.entries(sessionId), view.value.docs)
						.flatMap((item) => (item.type === "workflow-run" && item.run.question ? [item.run.question] : []))
						.at(-1)
				: undefined;
			if (!pending) {
				if (goToWaiting()) notify("Opened the session that is waiting: /answer again to reply");
				else notify("Nothing is waiting for an answer");
				return;
			}
			const send = async (value: string) => {
				await client.answerWorkflow({ sessionId, runId: pending.runId, key: pending.key, value });
				notify(`Answered: ${value}`);
			};
			if (arg) await send(arg);
			else if (pending.choices?.length) {
				pick(
					pending.choices.map((choice) => ({ value: choice, label: choice })),
					(item) => send(item.value),
					pending.question,
				);
			} else notify(`Type /answer <your answer> to: ${pending.question}`);
			return;
		}
		case "rename":
			await client.updateSession(needSession(), { title: arg });
			return;
		case "archive":
			await client.updateSession(needSession(), { archived: true });
			newChat();
			return;
		case "pin":
			await client.updateSession(needSession(), { pinned: !current()?.pinned });
			return;
		case "open": {
			const ui = client.state?.ui;
			if (!ui?.view) {
				notify("This assistant has no custom UI (ui: in tiny.yaml)", "error");
				return;
			}
			const url = `${baseUrl}/ui/index.html?session=${needSession()}`;
			if (!openInBrowser(url)) notify(`Open it in a browser: ${url}`, "info", 15_000);
			return;
		}
		case "context": {
			const id = needSession();
			const [what, value] = arg.split(/\s+/);
			if (what === "project" && (value === "on" || value === "off")) {
				await client.updateSession(id, { projectFiles: value === "on" });
				notify(`Project files are ${value} in this chat, from its next turn`);
				return;
			}
			const report = await client.context(id);
			const size = (tokens: number) => (tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens));
			const head = `${size(report.total)} tokens${report.window ? ` of ${size(report.window)} (${Math.round((report.total / report.window) * 100)}%)` : ""}`;
			const rows = report.rows.map(
				(row) => `  ${row.label}: ${size(row.tokens)}${row.detail ? ` (${row.detail})` : ""}`,
			);
			const switches = report.switches.map(
				(item) =>
					`  [${item.on ? "x" : " "}] ${item.kind === "mcp" ? `MCP ${item.name}` : `project files (${item.name})`}${item.tokens !== undefined ? ` ~${size(item.tokens)}` : ""}`,
			);
			const note =
				report.source === "estimate"
					? "counted by tiny"
					: report.source === "engine"
						? "as the engine reported after its last turn"
						: "not reported yet";
			notify(
				[
					`Context: ${head}, ${note}`,
					...rows,
					...(switches.length ? ["Switches (/mcp on|off, /context project on|off):", ...switches] : []),
				].join("\n"),
				"info",
				60_000,
			);
			return;
		}
		case "compact":
			await client.compact(needSession(), arg || undefined);
			notify("Compacting…");
			return;
		case "reset":
			await client.reset(needSession());
			return;
		case "continue":
			void client.send(needSession(), arg || "Continue.", "followUp");
			return;
		case "steer":
			if (currentEngine()?.steer === false) {
				notify(`${currentEngine()!.name} takes no steering: messages sent mid-turn run next`);
				if (arg) void client.send(needSession(), arg, "followUp");
				return;
			}
			if (arg) void client.send(needSession(), arg, "steer");
			else {
				steerNext = true;
				notify("Next message steers the running turn");
			}
			return;
		case "earlier":
			await client.loadEarlier(needSession());
			return;
		case "attach": {
			if (!arg) {
				if (!pasteFromClipboard()) notify("No image or files on the clipboard. Usage: /attach <path> [more paths]");
				return;
			}
			const paths =
				pastedPaths(arg) ??
				pastedPaths(
					arg
						.split(/\s+/)
						.map((part) => (/^[./~]/.test(part) ? part : `./${part}`))
						.join(" "),
				);
			if (!paths) throw new Error(`Not a file: ${arg}`);
			attachPaths(paths);
			return;
		}
		case "detach":
			ui.pending = [];
			notify("Attachments cleared");
			render();
			return;
		case "running":
			pickWork(needSession());
			return;
		case "stop": {
			const sessionId = needSession();
			const view = client.views.get(sessionId);
			const live = view ? summarizeLive(view.value.docs) : undefined;
			if (live && !live.busy && live.background.length > 0) await client.stopBackground(sessionId);
			else client.abort(sessionId);
			return;
		}
		case "quit":
		case "exit":
			quit();
			return;
		default:
			notify(`Unknown command /${name}. Try /help`, "error");
	}
}

const commands: SlashCommand[] = [
	{ name: "new", description: "Start a new chat", argumentHint: "[project]" },
	{ name: "sessions", description: "Switch session" },
	{ name: "project", description: "Pick or add a project folder", argumentHint: "[path]" },
	{
		name: "engine",
		description: "What runs new chats: tiny, Claude Code, ...",
		argumentHint: "[engine]",
		getArgumentCompletions: (prefix) =>
			client
				.engines()
				.filter((engine) => engine.id.startsWith(prefix))
				.map((engine) => ({ value: engine.id, label: engine.name, description: engine.note })),
	},
	{ name: "model", description: "Change model" },
	{ name: "chrome", description: "Claude in Chrome in this Claude Code chat", argumentHint: "[on|off]" },
	{ name: "accounts", description: "The accounts the engines' CLIs and the MCP servers are signed in to" },
	{
		name: "mcp",
		description:
			"MCP servers and their state; on|off <server>: switch one in this chat; a name: reconnect or sign in; json: save what it offers",
		argumentHint: "[on|off] [server] [json]",
		getArgumentCompletions: (prefix) =>
			client
				.mcpServers()
				.filter((server) => server.name.startsWith(prefix))
				.map((server) => ({ value: server.name, label: server.name, description: server.state })),
	},
	{ name: "thinking", description: "Thinking level", argumentHint: "off|low|medium|high|xhigh" },
	{
		name: "run",
		description: "Run a workflow",
		argumentHint: "<workflow> [json]",
		getArgumentCompletions: (prefix) =>
			client
				.workflows()
				.filter((wf) => wf.name.startsWith(prefix))
				.map((wf) => ({
					value: wf.name,
					label: wf.name,
					description: [wf.description, scheduleText(wf.schedule)].filter(Boolean).join(" · "),
				})),
	},
	{ name: "answer", description: "Answer the question this chat is waiting on", argumentHint: "[answer]" },
	{ name: "rename", description: "Rename this session", argumentHint: "<title>" },
	{ name: "pin", description: "Pin / unpin this session" },
	{ name: "archive", description: "Archive this session" },
	{ name: "open", description: "Open this chat's custom UI in the browser" },
	{
		name: "context",
		description: "What the model sees, block by block; project on|off switches the project's file",
		argumentHint: "[project on|off]",
	},
	{ name: "compact", description: "Summarize older context", argumentHint: "[instructions]" },
	{ name: "reset", description: "Start a fresh context in this session" },
	{ name: "continue", description: "Resume after a failed or stopped run" },
	{ name: "steer", description: "Steer the running turn", argumentHint: "<message>" },
	{ name: "earlier", description: "Load earlier messages" },
	{
		name: "attach",
		description: "Attach files (or the clipboard's image); ctrl+v pastes images too",
		argumentHint: "[path…]",
	},
	{ name: "detach", description: "Drop the files attached to the next message" },
	{ name: "running", description: "What runs beside the answer; stop one of it" },
	{ name: "stop", description: "Stop the running turn, or the background work" },
	{ name: "help", description: "Show commands" },
	{ name: "quit", description: "Exit" },
];
editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, process.cwd()));

editor.onSubmit = (text) => {
	editor.setText("");
	void submit(text).catch((error) => notify(error instanceof Error ? error.message : String(error), "error"));
};

let lastCtrlC = 0;
function quit(): void {
	client.close();
	tui.stop();
	process.exit(0);
}

tui.addInputListener((data) => {
	if (tui.hasOverlay()) return undefined;
	if (matchesKey(data, "ctrl+c")) {
		if (editor.getText()) {
			editor.setText("");
			return { consume: true };
		}
		if (Date.now() - lastCtrlC < 1500) quit();
		lastCtrlC = Date.now();
		notify("Press ctrl+c again to quit");
		return { consume: true };
	}
	if (matchesKey(data, "escape") && ui.sessionId !== null && current()?.busy) {
		client.abort(ui.sessionId);
		notify("Stopping…");
		return { consume: true };
	}
	if (matchesKey(data, "ctrl+p")) {
		pickSession();
		return { consume: true };
	}
	if (matchesKey(data, "ctrl+g")) {
		if (!goToWaiting()) notify("Nothing is waiting for an answer");
		return { consume: true };
	}
	if (matchesKey(data, "ctrl+n")) {
		newChat();
		return { consume: true };
	}
	if (matchesKey(data, "ctrl+o")) {
		ui.expanded = !ui.expanded;
		render();
		return { consume: true };
	}
	if (matchesKey(data, "ctrl+v")) {
		if (!pasteFromClipboard()) notify("No image or files on the clipboard (text pastes with your terminal's paste)");
		return { consume: true };
	}
	// Files dragged into the terminal arrive as a pasted path: attach them instead of typing the path.
	const start = "\x1b[200~";
	const end = "\x1b[201~";
	const paste = data.startsWith(start) && data.endsWith(end) ? [data, data.slice(start.length, -end.length)] : null;
	if (paste) {
		const paths = pastedPaths(paste[1]!);
		if (paths) {
			attachPaths(paths);
			return { consume: true };
		}
	}
	return undefined;
});

if (ui.sessionId !== null) client.follow(ui.sessionId);
tui.setFocus(editor);
tui.start();
render();
