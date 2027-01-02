/**
 * The daemon's heart: one pi-durable Harness over one SQLite file, the session catalog around it, and live feeds that
 * fan each conversation's committed changes out to every connected client.
 */
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
	AgentDoc as PiAgentDoc,
	type AgentState,
	type Conversation,
	type ConversationView,
	type ConversationWatch,
	createRegistry,
	defineExtension,
	Harness,
	LiveDoc,
	type Registry,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
	type AccountsReport,
	AGENT_DOC,
	AGENT_ENTRY_KINDS,
	type AgentBackground,
	type AgentLiveData,
	type AgentNoticeData,
	type AgentQuestion,
	type AgentSubagent,
	type AppContext,
	type AttachmentInfo,
	type ContextReport,
	type ContextSwitch,
	type ConversationViewValue,
	type DeltaOp,
	type EngineInfo,
	type ModelInfo,
	type ProjectInfo,
	type SendMode,
	type ServerState,
	type SessionChange,
	type SessionInfo,
	type SteerInput,
	type ThinkingLevel,
	type ToolSummary,
	type UpdateWork,
	USER_ENTRY_KIND,
	type ViewEntry,
} from "@tiny/core/protocol";
import {
	AgentDoc,
	agentDocOps,
	AgentNotice,
	AgentSubagentEntry,
	type AgentTaskDef,
	createAgentExtension,
	createAgentTask,
	type MidTurn,
	newAgentData,
	queueTurn,
	type Resumed,
} from "./agent.ts";
import {
	type Attachment,
	attachmentInfo,
	prepareAttachments,
	type PreparedAttachment,
	UploadStore,
	userContent,
	userEntryData,
} from "./attachments.ts";
import type { Config } from "./config.ts";
import { continuePrompt, cutOffAt, repeatPrompt } from "./continue.ts";
import { AppDb, type IndexedMessage, outsideDurableCommit, type ToolCallRecord } from "./db.ts";
import { historyText } from "./history.ts";
import { UserCodeLoader } from "./loader.ts";
import { MAX_APP_CONTEXT, withAppContext } from "./mcp/app-context.ts";
import type { McpTiming } from "./mcp/connection.ts";
import { hiddenFromCommands } from "./mcp/env.ts";
import { McpLayer } from "./mcp/layer.ts";
import { mcpToolName } from "./mcp/naming.ts";
import type { Sandbox } from "./mcp/sandbox.ts";
import { availableModels, createModelRegistry, parseModelKey, pickDefaultModel } from "./models.ts";
import { createProjectFilesExtension, createPromptExtension, PROJECT_FILES_EXTENSION, projectFile } from "./prompt.ts";
import { Questions } from "./questions.ts";
import { nextRun, parseCron } from "./schedule.ts";
import { ActionError, CustomUI } from "./ui.ts";
import { DATABASE } from "./update/switch.ts";
import { createUpdateExtension } from "./update/tools.ts";
import type { Updater } from "./update/updater.ts";
import { createEngines, type Engine, EngineRegistry, PI_ENGINE } from "./vendors/index.ts";
import type { ChatTool } from "./vendors/types.ts";
import {
	AnswersDoc,
	createWorkflowExtension,
	createWorkflowTask,
	QuestionTask,
	scheduleOf,
	WorkflowAsk,
	WorkflowCatalog,
	WorkflowStarted,
	type WorkflowTaskDef,
} from "./workflows.ts";

const context = BACKGROUND_CONTEXT;
export const VERSION = "0.1.0";

export type FeedListener = (message: { t: "ops"; ops: DeltaOp[] } | { t: "ended"; reason: string }) => void;

/**
 * One conversation watch shared by every client following the session, plus busy tracking. An engine session also
 * watches its `tiny.agent` document, merged into the view as `docs["tiny.agent"]`.
 */
type Feed = {
	readonly sessionId: number;
	readonly watch: ConversationWatch;
	agentWatch?: { stop(): Promise<unknown> };
	agent?: AgentLiveData;
	/** The custom UI's documents of this chat, by view key (`ui.board`), and their watches. */
	ui: Record<string, unknown>;
	uiWatches: { stop(): Promise<unknown> }[];
	/** (Re)watching the UI's documents, one run at a time. */
	uiQueue: Promise<void>;
	/** Set once the feed is let go: a (re)watch still running stops what it started. */
	released?: boolean;
	latest: ConversationView;
	readonly listeners: Set<FeedListener>;
	busy: boolean;
	runStartedAt: number;
	runInputs: number[];
	idleTimer?: ReturnType<typeof setTimeout>;
};

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const workText = (work: readonly AgentBackground[]) => work.map((item) => item.text).join("; ");

function titleFrom(text: string): string {
	const line = text.trim().split("\n")[0] ?? "";
	const clean = line
		.replace(/^[#>\s]+/, "")
		.replace(/[*`]/g, "")
		.trim();
	return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean || "New chat";
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => (part as { type?: string }).type === "text")
		.map((part) => (part as { text: string }).text)
		.join("");
}

export class AssistantService {
	readonly db: AppDb;
	readonly harness: Harness;
	readonly models: MutableModels;
	readonly registry: Registry;
	readonly workflows: WorkflowCatalog;
	readonly loader: UserCodeLoader;
	readonly engines: EngineRegistry;
	readonly mcp: McpLayer;
	readonly uploads: UploadStore;
	readonly images: ImageProcessor | undefined;
	readonly ui: CustomUI;
	/** Updates tiny itself; absent in tests and when a new version is only checked. */
	readonly updater: Updater | undefined;
	readonly #workflowTask: WorkflowTaskDef;
	readonly #agentTask: AgentTaskDef;
	/** The running turn of each vendor chat whose engine takes messages mid-turn. */
	readonly #midTurns: MidTurn;
	modelList: ModelInfo[] = [];
	defaultModel: string | null = null;
	/** Where the apps of MCP servers run, once the server has started it. */
	sandbox: Sandbox | undefined;

	/** Feeds being opened or open, by session. */
	readonly #feeds = new Map<number, Promise<Feed>>();
	/** The open feed of each session, so stale cleanup never removes a newer feed. */
	readonly #openFeeds = new Map<number, Feed>();
	/** Index runs per session, chained so two never read the same mark and insert the same rows. */
	readonly #indexing = new Map<number, Promise<void>>();
	readonly #busy = new Set<number>();
	readonly #runningWorkflows = new Map<number, Set<number>>();
	/** Questions waiting for an answer, per session, as `<runId>:<key>`. */
	readonly #waiting = new Map<number, Set<string>>();
	readonly #questions = new Questions((id, question) => this.#showQuestion(id, question));
	/** What each chat's CLI does, as far as it is not written yet. */
	readonly #works = new Map<number, { background?: AgentBackground[]; subagents: Map<string, AgentSubagent> }>();
	/** The writes of it that run. */
	readonly #workWrites = new Map<number, Promise<void>>();
	/** The turns that vendor engines work on, with their chat. */
	readonly #turnsRunning = new Map<symbol, number>();
	/** Lets the message of a chat go that waits for the restart of an update. */
	readonly #letGo = new Map<number, () => void>();
	/** What the restart ended in the background of each chat, for the turn that goes on there. */
	readonly #endedWork = new Map<number, AgentBackground[]>();
	/** Settles once the chats no longer show what the CLIs of the last tiny did. */
	readonly #clisForgotten = Promise.withResolvers<void>();
	readonly #sessionsListeners = new Set<() => void>();
	readonly #registryListeners = new Set<() => void>();
	#sessionsTimer: ReturnType<typeof setTimeout> | undefined;
	#closing = false;
	readonly #closers: (() => void)[] = [];

	private constructor(
		readonly config: Config,
		parts: {
			db: AppDb;
			harness: Harness;
			models: MutableModels;
			registry: Registry;
			workflows: WorkflowCatalog;
			loader: UserCodeLoader;
			workflowTask: WorkflowTaskDef;
			engines: EngineRegistry;
			mcp: McpLayer;
			agentTask: AgentTaskDef;
			midTurns: MidTurn;
			uploads: UploadStore;
			images: ImageProcessor | undefined;
			ui: CustomUI;
			updater: Updater | undefined;
		},
	) {
		this.updater = parts.updater;
		this.ui = parts.ui;
		this.uploads = parts.uploads;
		this.images = parts.images;
		this.db = parts.db;
		this.harness = parts.harness;
		this.models = parts.models;
		this.registry = parts.registry;
		this.workflows = parts.workflows;
		this.loader = parts.loader;
		this.engines = parts.engines;
		this.mcp = parts.mcp;
		this.#workflowTask = parts.workflowTask;
		this.#agentTask = parts.agentTask;
		this.#midTurns = parts.midTurns;
	}

	/**
	 * `options.models` replaces the configured providers (tests pass pi-ai's faux provider); `options.engines` replaces
	 * the configured engines (tests pass scripted ones); `options.images` replaces the Photon image processor (`null`:
	 * none, images within the limits pass as they are); `options.mcpTiming` shortens the waits of the MCP layer.
	 * With `options.idle`, nothing works until `begin`.
	 */
	static async open(
		config: Config,
		options: {
			models?: MutableModels;
			engines?: Engine[];
			images?: ImageProcessor | null;
			mcpTiming?: Partial<McpTiming>;
			updater?: Updater;
			idle?: boolean;
		} = {},
	): Promise<AssistantService> {
		mkdirSync(config.dataDir, { recursive: true });
		const dbPath = join(config.dataDir, DATABASE);
		const db = new AppDb(dbPath);
		const models = options.models ?? createModelRegistry(config.providers);
		const registry = createRegistry();
		const workflows = new WorkflowCatalog();
		const cwdOf = (sessionId: number) => db.session(sessionId)?.cwd ?? undefined;
		let service: AssistantService | undefined;
		const midTurns: MidTurn = new Map();
		const workflowTask = createWorkflowTask(workflows, cwdOf, {
			waiting: (sessionId, runId, key, open) => service?.setWaiting(sessionId, `${runId}:${key}`, open),
			secretNames: config.secretNames,
		});

		const engines = new EngineRegistry(options.engines ?? createEngines(config), config.maxUploadBytes);
		const uploads = new UploadStore(join(config.dataDir, "uploads"), db, config.maxUploadBytes);
		const images =
			options.images === undefined
				? await createNodePhotonImages().catch((error) => {
						console.warn(`[images] no image processor, images pass as they are: ${error}`);
						return undefined;
					})
				: (options.images ?? undefined);
		const agentTask = createAgentTask(
			engines,
			(sessionId) => {
				const session = db.session(sessionId);
				return (
					session && { engine: session.engine, model: session.model, thinking: session.thinking, cwd: session.cwd }
				);
			},
			(sessionId, attachments) => service!.prepareFor(sessionId, attachments),
			async (sessionId) => {
				const off = (await service?.switchedOff(sessionId)) ?? new Set();
				return {
					mcp: (service?.mcp.connections() ?? []).filter((connection) => !off.has(mcpExtensionName(connection.name))),
					projectFiles: !off.has(PROJECT_FILES_EXTENSION),
				};
			},
			(sessionId) => service?.chatTools(sessionId) ?? [],
			(sessionId, all) => service!.engineHistory(sessionId, all),
			midTurns,
			{
				mayRun: (sessionId, selfStarted) => service!.mayRun(sessionId, selfStarted),
				running: (sessionId) => service!.turnRunning(sessionId),
				resume: (sessionId, since, input) => service!.resumeTurn(sessionId, since, input),
			},
		);

		registry.install(CodingTools);
		// Images from any tool (an MCP screenshot, say) must fit the model, or every later request would fail.
		if (images) registry.install(createFitImagesExtension(images));
		registry.install(createPromptExtension(config.assistantDir));
		registry.install(createProjectFilesExtension());
		registry.install(createWorkflowExtension(workflowTask));
		registry.install(createAgentExtension(agentTask));
		const { updater } = options;
		if (updater) registry.install(createUpdateExtension(updater, () => service!.updateWork()));

		const ui = new CustomUI(
			config.ui ? join(config.assistantDir, config.ui) : undefined,
			registry,
			join(config.dataDir, "ui-files"),
		);
		await ui.load();
		const loader = new UserCodeLoader(
			config.assistantDir,
			registry,
			workflows,
			() => service?.notifyRegistryChanged(),
			{
				dir: ui.dir,
				reload: async () => {
					await ui.load(true);
					await service?.reloadUi();
				},
			},
		);
		await loader.loadAll();

		const mcp = new McpLayer(config, {
			db,
			registry,
			version: VERSION,
			onChange: () => service?.notifyRegistryChanged(),
			timing: options.mcpTiming,
		});

		const storage = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				identity: {
					attribution: { name: "tiny-assistant", url: "https://github.com/tinnguyenhuuletrong/tiny-assistant" },
				},
				env: ({ cwd }) =>
					new NodeExecutionEnv({ cwd: cwd ?? homedir(), shellEnv: hiddenFromCommands(config.secretNames) }),
				settings: {
					retry: { maxRetries: 3 },
					toolExecution: "parallel",
					afterFailedRun: "continue",
				},
				onReport: (report) => {
					console.warn(
						`[durable] ${report.kind}: ${report.error instanceof Error ? report.error.message : report.error}`,
					);
				},
			},
			context,
		);

		service = new AssistantService(config, {
			db,
			harness,
			models,
			registry,
			workflows,
			loader,
			workflowTask,
			engines,
			mcp,
			agentTask,
			midTurns,
			uploads,
			images,
			ui,
			updater,
		});
		if (updater) {
			updater.failedCode = () => service.failedCode();
			updater.answering = () => service.#answering();
			service.onClose(() => updater.close());
		}
		await service.refreshModels();
		if (!options.idle) await service.begin();
		return service;
	}

	/** What of the user's own code this version cannot load. */
	failedCode(): string[] {
		return [...this.loader.failed(), ...(this.config.ui && this.ui.info()?.problem ? [this.config.ui] : [])];
	}

	/** Start working: continue what the last tiny left unfinished, connect MCP servers, run schedules. */
	async begin(): Promise<void> {
		this.loader.watch();
		this.mcp.start();
		this.#connectEngines();
		await this.engines.endLeftovers();
		this.harness.resume();
		await this.#reattachBusySessions().finally(() => this.#clisForgotten.resolve());
		// Scheduled workflows: what is due now (missed while tiny was down), then every 30 seconds. A computer that
		// slept wakes to a late tick, which runs a missed workflow once.
		void this.runDueWorkflows();
		const schedules = setInterval(() => void this.runDueWorkflows(), 30_000);
		this.onClose(() => clearInterval(schedules));
	}

	/** Run `callback` when the service closes. */
	onClose(callback: () => void): void {
		this.#closers.push(callback);
	}

	async close(): Promise<void> {
		this.#closing = true;
		for (const callback of this.#closers.splice(0)) callback();
		clearTimeout(this.#sessionsTimer);
		this.loader.close();
		for (const pending of this.#feeds.values()) {
			const feed = await pending.catch(() => undefined);
			await feed?.agentWatch?.stop();
			await feed?.watch.stop();
		}
		this.engines.stopping();
		await this.harness.close(context);
		this.engines.close();
		await this.mcp.close();
		this.db.close();
	}

	async refreshModels(): Promise<void> {
		try {
			this.modelList = await availableModels(this.models);
		} catch (error) {
			console.warn(`[models] discovery failed: ${error}`);
		}
		this.defaultModel = pickDefaultModel(this.modelList, this.config.defaultModel);
		console.log(`[models] ${this.modelList.length} available; default ${this.defaultModel ?? "(none)"}`);
		this.notifyRegistryChanged();
		// Vendor CLIs (agy) name their models when asked; that takes seconds, so it does not hold up the start.
		void this.engines.refreshModels().then((changed) => {
			if (changed && !this.#closing) this.notifyRegistryChanged();
		});
	}

	// ---- change notifications ----

	onSessionsChanged(listener: () => void): () => void {
		this.#sessionsListeners.add(listener);
		return () => this.#sessionsListeners.delete(listener);
	}

	onRegistryChanged(listener: () => void): () => void {
		this.#registryListeners.add(listener);
		return () => this.#registryListeners.delete(listener);
	}

	#sessionsChanged(): void {
		clearTimeout(this.#sessionsTimer);
		if (this.#closing) return;
		this.#sessionsTimer = setTimeout(() => {
			for (const listener of this.#sessionsListeners) listener();
		}, 30);
	}

	notifyRegistryChanged(): void {
		for (const listener of this.#registryListeners) listener();
	}

	// ---- state ----

	isBusy(sessionId: number): boolean {
		return this.#busy.has(sessionId) || (this.#runningWorkflows.get(sessionId)?.size ?? 0) > 0;
	}

	sessions(): SessionInfo[] {
		return this.db.sessions((id) => this.isBusy(id)).map((session) => this.#withActivity(session));
	}

	session(id: number): SessionInfo | undefined {
		const session = this.db.session(id, this.isBusy(id));
		return session && this.#withActivity(session);
	}

	#withActivity(session: SessionInfo): SessionInfo {
		const workflowRunning = (this.#runningWorkflows.get(session.id)?.size ?? 0) > 0;
		const waitingForInput = (this.#waiting.get(session.id)?.size ?? 0) > 0;
		return workflowRunning || waitingForInput ? { ...session, workflowRunning, waitingForInput } : session;
	}

	/** Called by the workflow engine when a question starts or stops waiting. */
	setWaiting(sessionId: number, question: string, open: boolean): void {
		let set = this.#waiting.get(sessionId);
		if (open) {
			if (!set) {
				set = new Set();
				this.#waiting.set(sessionId, set);
			}
			if (set.has(question)) return;
			set.add(question);
		} else if (!set?.delete(question)) return;
		this.#sessionsChanged();
	}

	state(): ServerState {
		return {
			projects: this.db.projects(),
			sessions: this.sessions(),
			models: this.modelList,
			engines: this.engineList(),
			workflows: this.workflows.list().map((workflow) => {
				if (!workflow.schedule) return workflow;
				const next = this.#nextScheduled(workflow.name, workflow.schedule.cron);
				return { ...workflow, schedule: { ...workflow.schedule, ...(next ? { next } : {}) } };
			}),
			tools: this.tools(),
			mcp: this.mcp.list(),
			sandboxPort: this.sandbox?.port ?? null,
			ui: this.ui.info(),
			defaults: {
				model: this.defaultModel,
				thinking: "medium",
				engine: this.defaultEngine(),
				engineModels: this.db.engineModels(),
			},
			version: VERSION,
			update: this.updater?.state() ?? null,
		};
	}

	engineList(): EngineInfo[] {
		return this.engines.list(this.modelList.length > 0);
	}

	/** The accounts the engines' CLIs are signed in to, asked of each CLI now. */
	async accounts(): Promise<AccountsReport> {
		const engines = this.engineList().filter((info) => info.id !== PI_ENGINE);
		return {
			engines: await Promise.all(
				engines.map(async ({ id, name, available, reason }) => {
					const account = available ? await this.engines.get(id)?.account?.() : undefined;
					return { id, name, available, ...(reason ? { reason } : {}), ...(account ? { account } : {}) };
				}),
			),
		};
	}

	/** The engine new chats start with: the last one picked, while it can still run here; else pi. */
	defaultEngine(): string {
		const remembered = this.db.defaultEngine();
		const usable = this.engineList().find((engine) => engine.id === remembered && engine.available);
		return usable ? usable.id : PI_ENGINE;
	}

	/** The models a session on `engine` may use, as `provider/modelId`. */
	#modelsFor(engine: string): string[] {
		const info = this.engineList().find((candidate) => candidate.id === engine);
		if (info?.models) return info.models.map((model) => `${model.provider}/${model.id}`);
		const providers = info?.modelProviders;
		return this.modelList
			.filter((model) => !providers || providers.includes(model.provider))
			.map((model) => `${model.provider}/${model.id}`);
	}

	tools() {
		const builtin = ["read", "write", "edit", "bash"].map((name) => ({
			name,
			description: `Built-in ${name} tool`,
			source: "builtin",
		}));
		return [...builtin, ...this.loader.tools(), ...this.ui.tools(), ...this.mcp.tools()];
	}

	/** What works now, and what a restart does to it. */
	async updateWork(): Promise<UpdateWork[]> {
		const found: UpdateWork[] = [];
		for (const session of this.sessions()) {
			const { id: sessionId, title, engine, waitingForInput } = session;
			const own = engine === PI_ENGINE;
			const resumes = own || this.engines.get(engine)?.continues === true;
			const add = (text: string, more?: Partial<UpdateWork>) =>
				found.push({ sessionId, title, engine, text, resumes, waits: false, ...more });
			if (session.workflowRunning) add(waitingForInput ? "a workflow that waits for an answer" : "a workflow");
			else if (session.busy)
				add(waitingForInput ? "waiting for an answer" : "answering", { waits: !own && !waitingForInput });
			if (own) continue;
			const agent = await this.harness.snapshot(AgentDoc, sessionId as never, context).catch(() => undefined);
			const background = agent?.background?.filter((work) => !work.foreground) ?? [];
			if (background.length > 0) add(`in the background: ${workText(background)}`, { resumes: false });
		}
		return found;
	}

	// ---- projects ----

	createProject(input: { path: string; name?: string; create?: boolean }): ProjectInfo {
		const path = resolve(input.path.startsWith("~") ? join(homedir(), input.path.slice(1)) : input.path);
		if (!this.isAllowedPath(path)) throw new HttpError(403, "That folder is outside the allowed roots");
		if (!existsSync(path)) {
			if (!input.create) throw new HttpError(404, "Folder does not exist");
			mkdirSync(path, { recursive: true });
		}
		if (!statSync(path).isDirectory()) throw new HttpError(400, "Not a folder");
		const existing = this.db.projectByPath(path);
		if (existing) return existing;
		const project: ProjectInfo = {
			id: crypto.randomUUID().slice(0, 8),
			name: input.name?.trim() || basename(path),
			path,
			createdAt: Date.now(),
		};
		this.db.insertProject(project);
		this.#sessionsChanged();
		return project;
	}

	renameProject(id: string, name: string): ProjectInfo {
		const project = this.db.project(id);
		if (!project) throw new HttpError(404, "No such project");
		this.db.renameProject(id, name.trim() || project.name);
		this.#sessionsChanged();
		return this.db.project(id)!;
	}

	deleteProject(id: string): void {
		this.db.deleteProject(id);
		this.#sessionsChanged();
	}

	/** Where a chat works: its project, else agy's folder for the chat, else the home folder (Tiny, Claude Code). */
	chatFolder(id: number): string {
		const session = this.db.session(id);
		if (!session) throw new HttpError(404, `No session ${id}`);
		if (session.cwd) return session.cwd;
		return session.engine === "agy" ? join(this.config.dataDir, "agy", String(id)) : homedir();
	}

	/**
	 * A file a chat's text links to: relative to the chat's folder, absolute, or a `file://` URL. Only inside the chat's
	 * folder or the folders the folder browser may open (`fsRoots`), after following links.
	 */
	chatFile(id: number, link: string): string {
		let path = link.trim();
		if (path.startsWith("file://")) path = decodeURIComponent(new URL(path).pathname);
		const folder = this.chatFolder(id);
		const target = resolve(folder, path);
		if (!existsSync(target) || !statSync(target).isFile()) throw new HttpError(404, `No file ${target}`);
		const real = realpathSync(target);
		const inFolder = existsSync(folder) && real.startsWith(`${realpathSync(folder)}/`);
		if (!inFolder && !this.isAllowedPath(real)) throw new HttpError(403, "That file is outside the allowed folders");
		return real;
	}

	isAllowedPath(path: string): boolean {
		const target = resolve(path);
		return this.config.fsRoots.some((root) => target === root || target.startsWith(`${root}/`));
	}

	// ---- sessions ----

	async #conversation(id: number): Promise<Conversation> {
		if (!this.db.session(id)) throw new HttpError(404, `No session ${id}`);
		const conversation = await this.harness.conversation(id as never, context);
		if (!conversation) throw new HttpError(404, `No conversation ${id}`);
		return conversation;
	}

	/**
	 * Start a session. `engine` picks what runs its turns (default: the remembered one). A session a user starts
	 * remembers its engine and model as the defaults for the next new chat; one a workflow starts does not.
	 */
	async createSession(input: {
		projectId?: string | null;
		title?: string;
		engine?: string;
		model?: string;
		thinking?: ThinkingLevel;
		text?: string;
		/** Upload IDs to attach to the first message. */
		attachments?: string[];
		/** MCP servers on or off from the first message; the rest as tiny.yaml's `default` says. */
		connectors?: Record<string, boolean>;
		/** Claude in Chrome, for a Claude Code chat. */
		chrome?: boolean;
		workflow?: string;
	}): Promise<SessionInfo> {
		const project = input.projectId ? this.db.project(input.projectId) : undefined;
		if (input.projectId && !project) throw new HttpError(404, "No such project");
		// Check the files before creating anything, so a stale upload ID leaves no half-made session behind.
		const firstFiles = this.#resolveUploads(input.attachments ?? []);
		const engine = input.engine ?? (input.workflow ? PI_ENGINE : this.defaultEngine());
		const info = this.engineList().find((candidate) => candidate.id === engine);
		if (!info) throw new HttpError(400, `No engine "${engine}"`);
		if (!info.available) throw new HttpError(503, `${info.name} is not available: ${info.reason ?? "unknown reason"}`);
		const allowed = this.#modelsFor(engine);
		if (input.model && !allowed.includes(input.model))
			throw new HttpError(400, `${info.name} cannot run the model ${input.model}`);
		const remembered = this.db.engineModels()[engine];
		const model =
			input.model ??
			(remembered && allowed.includes(remembered) ? remembered : undefined) ??
			(this.defaultModel && allowed.includes(this.defaultModel) ? this.defaultModel : undefined) ??
			allowed[0] ??
			null;
		// pi needs a model; an external engine without one uses its own default.
		if (!model && engine === PI_ENGINE)
			throw new HttpError(503, "No model available. Is Claude Code installed and logged in?");
		const thinking = input.thinking ?? "medium";
		// MCP servers off in the chat (its `pi.agent` leaves out their extensions): as asked, else as tiny.yaml says.
		const off = Object.entries(this.config.mcpServers).filter(
			([name, server]) => (input.connectors?.[name] ?? server.defaultOn !== false) === false,
		);
		if (input.chrome !== undefined && engine !== "claude-code")
			throw new HttpError(400, "Claude in Chrome is for Claude Code chats");
		const conversation = await this.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					...(model ? { model: parseModelKey(model) } : {}),
					thinkingLevel: thinking,
					...(project ? { cwd: project.path } : {}),
					...(off.length > 0 ? { extensions: { remove: off.map(([name]) => mcpExtension(name)) } } : {}),
				},
			},
			context,
		);
		const now = Date.now();
		const id = Number(conversation.id);
		if (engine !== PI_ENGINE) {
			await conversation.commit(async (tx) => {
				Object.assign(await tx.doc(AgentDoc, conversation.id), newAgentData(engine));
				if (input.chrome !== undefined) (await tx.doc(AgentDoc, conversation.id)).chrome = input.chrome;
			}, context);
		}
		await outsideDurableCommit();
		this.db.insertSession({
			id,
			projectId: project?.id ?? null,
			title:
				input.title?.trim() ||
				(input.text?.trim()
					? titleFrom(input.text)
					: firstFiles.length > 0
						? titleFrom(`📎 ${firstFiles[0]!.name}`)
						: "New chat"),
			createdAt: now,
			updatedAt: now,
			engine,
			model,
			thinking,
			cwd: project?.path ?? null,
			workflow: input.workflow ?? null,
		});
		if (!input.workflow) this.db.rememberEngine(engine, model, { asDefault: true });
		if (input.text?.trim() || input.attachments?.length)
			await this.send(id, input.text ?? "", "followUp", crypto.randomUUID(), input.attachments ?? []);
		this.#sessionsChanged();
		return this.session(id)!;
	}

	async updateSession(id: number, change: SessionChange): Promise<SessionInfo> {
		const conversation = await this.#conversation(id);
		const session = this.db.session(id)!;
		const agent: Record<string, unknown> = {};
		// A switch leaves an extension out of the chat's `pi.agent` (MCP servers, the project's file), or puts it back.
		const switches = new Map<string, boolean>();
		for (const [name, on] of Object.entries(change.connectors ?? {})) {
			if (!this.config.mcpServers[name]) throw new HttpError(400, `No MCP server "${name}" in tiny.yaml`);
			switches.set(mcpExtensionName(name), on);
		}
		if (change.projectFiles !== undefined) switches.set(PROJECT_FILES_EXTENSION, change.projectFiles);
		if (switches.size > 0) {
			const state = await this.harness.snapshot(PiAgentDoc, conversation.id, context);
			const off = new Set(removedExtensions(state));
			for (const [name, on] of switches) {
				if (on) off.delete(name);
				else off.add(name);
			}
			const added =
				typeof state?.extensions === "object" && !Array.isArray(state.extensions) ? state.extensions.add : [];
			agent.extensions =
				off.size > 0 || (added?.length ?? 0) > 0
					? {
							...(added?.length ? { add: added.map((name) => defineExtension({ name })) } : {}),
							...(off.size > 0 ? { remove: [...off].map((name) => defineExtension({ name })) } : {}),
						}
					: null;
		}
		if (change.chrome !== undefined) {
			if (session.engine !== "claude-code") throw new HttpError(400, "Claude in Chrome is for Claude Code chats");
			await conversation.commit(async (tx) => {
				(await tx.doc(AgentDoc, conversation.id)).chrome = change.chrome;
			}, context);
		}
		const row: Parameters<AppDb["updateSession"]>[1] = {};
		if (change.title !== undefined) row.title = change.title.trim() || "Untitled";
		if (change.archived !== undefined) row.archived = change.archived;
		if (change.pinned !== undefined) row.pinned = change.pinned;
		if (change.model !== undefined) {
			if (session.engine !== PI_ENGINE && !this.#modelsFor(session.engine).includes(change.model))
				throw new HttpError(400, `This session's engine cannot run the model ${change.model}`);
			agent.model = parseModelKey(change.model);
			row.model = change.model;
		}
		if (change.thinking !== undefined) {
			agent.thinkingLevel = change.thinking;
			row.thinking = change.thinking;
		}
		if (change.projectId !== undefined) {
			const project = change.projectId ? this.db.project(change.projectId) : undefined;
			if (change.projectId && !project) throw new HttpError(404, "No such project");
			row.projectId = project?.id ?? null;
			row.cwd = project?.path ?? null;
			agent.cwd = project?.path ?? null;
			if (session.engine !== PI_ENGINE && row.cwd !== session.cwd) {
				// Engines keep their sessions per folder (Claude Code under ~/.claude/projects/<cwd>): the old one cannot be
				// resumed from the new folder, so the next message starts a fresh engine session there.
				await conversation.commit(async (tx) => {
					const doc = await tx.doc(AgentDoc, conversation.id);
					if (doc.run || doc.queue.length > 0) throw new HttpError(409, "Stop the running turn first");
					if (doc.resume === null) return;
					doc.resume = null;
					doc.costSeen = 0;
					await tx.appendEntry(conversation.id, {
						kind: AgentNotice.kind,
						data: {
							level: "info",
							text: `Moved to ${project?.name ?? "no project"}: the next message starts a new engine session`,
						},
					});
				}, context);
				this.engines.get(session.engine)?.release?.(id);
			}
		}
		if (change.archived && !this.session(id)?.busy) this.engines.get(session.engine)?.release?.(id);
		if (Object.keys(agent).length > 0) await conversation.configure(agent as never, context);
		await outsideDurableCommit();
		this.db.updateSession(id, row);
		if (change.model !== undefined) this.db.rememberEngine(session.engine, change.model, { asDefault: false });
		this.#sessionsChanged();
		return this.session(id)!;
	}

	/** Save uploaded files; send their IDs with a message to attach them. */
	async upload(files: readonly (Blob & { name?: string })[]): Promise<AttachmentInfo[]> {
		if (files.length === 0) throw new HttpError(400, "No files");
		const saved = [];
		for (const file of files) {
			try {
				saved.push(await this.uploads.save(file));
			} catch (error) {
				// All or nothing: drop the files of this request already written.
				for (const upload of saved) this.uploads.discard(upload);
				throw new HttpError(413, error instanceof Error ? error.message : String(error));
			}
		}
		await outsideDurableCommit();
		for (const upload of saved) this.db.insertUpload(upload);
		return saved.map(attachmentInfo);
	}

	/** Attachments prepared for what a session's engine (and, for pi, its model) takes natively. */
	async prepareFor(sessionId: number, attachments: readonly Attachment[]): Promise<PreparedAttachment[]> {
		if (attachments.length === 0) return [];
		const session = this.db.session(sessionId);
		const model = this.modelList.find((candidate) => `${candidate.provider}/${candidate.id}` === session?.model);
		try {
			return await prepareAttachments(
				attachments,
				this.engines.media(session?.engine ?? PI_ENGINE, model),
				this.images,
			);
		} catch (error) {
			// A file that cannot be read now (permissions, disk) still goes out, as its path: the message is never lost.
			console.warn(`[attachments] session ${sessionId}: ${error}`);
			return [...attachments];
		}
	}

	#resolveUploads(ids: readonly string[]): Attachment[] {
		try {
			return this.uploads.resolve(ids);
		} catch (error) {
			throw new HttpError(400, error instanceof Error ? error.message : String(error));
		}
	}

	async send(
		id: number,
		text: string,
		mode: SendMode,
		requestId: string,
		attachmentIds: readonly string[] = [],
	): Promise<void> {
		const content = text.trim();
		const attachments = this.#resolveUploads(attachmentIds);
		if (!content && attachments.length === 0) throw new HttpError(400, "Empty message");
		this.#checkSpending();
		const conversation = await this.#conversation(id);
		await this.#feed(id); // follow it, so busy state and indexing track the run
		const engine = this.#engineOf(id);
		// A slash command is for the engine, and would take the note for its arguments.
		const apps = engine !== PI_ENGINE && content.startsWith("/") ? [] : this.db.appContexts(id);
		if (engine !== PI_ENGINE) {
			// Steer: into the running turn, if its engine takes messages mid-turn; otherwise it runs next. So it does when an
			// update waits for that turn to end: it should not get more to do.
			const steered =
				mode === "steer" &&
				!this.updater?.holding &&
				(await this.#steer(id, conversation, requestId, { prompt: content, attachments, apps }));
			if (!steered) await this.#sendToEngine(conversation, content, requestId, attachments, apps);
		} else {
			const prepared = await this.prepareFor(id, attachments);
			await conversation.submit(
				{
					type: "input",
					content: userContent(withAppContext(content, apps), prepared) as never,
					requestId,
					...(mode === "steer" ? { whenBusy: "steer" as const } : {}),
					...(attachments.length > 0 || apps.length > 0
						? { entry: { kind: USER_ENTRY_KIND, data: userEntryData(content, attachments, apps) } }
						: {}),
				},
				context,
			);
		}
		await outsideDurableCommit();
		if (apps.length > 0) this.db.forgetAppContexts(id, apps);
		const session = this.db.session(id);
		const summary = content || `📎 ${attachments.map((attachment) => attachment.name).join(", ")}`;
		this.db.updateSession(id, {
			updatedAt: Date.now(),
			preview: summary.slice(0, 160),
			...(session?.title === "New chat" ? { title: titleFrom(summary) } : {}),
		});
		this.#sessionsChanged();
	}

	/** What an app in a chat wants the model to know with the next message (see mcp/app-context.ts). */
	async setAppContext(id: number, callId: string, app: AppContext): Promise<void> {
		if (!this.db.session(id)) throw new HttpError(404, "No such session");
		if (app.text.length > MAX_APP_CONTEXT)
			throw new HttpError(413, `An app may tell the model at most ${MAX_APP_CONTEXT} characters`);
		await outsideDurableCommit();
		this.db.setAppContext(id, callId, app);
	}

	#engineOf(id: number): string {
		return this.db.session(id)?.engine ?? PI_ENGINE;
	}

	/** The extensions a chat switched off (`mcp:<server>`, the project's file): its `pi.agent` leaves them out. */
	async switchedOff(id: number): Promise<Set<string>> {
		return new Set(removedExtensions(await this.harness.snapshot(PiAgentDoc, id as never, context)));
	}

	/** The MCP servers on in a chat. */
	async connectorsOn(id: number): Promise<Set<string>> {
		const off = await this.switchedOff(id);
		return new Set(Object.keys(this.config.mcpServers).filter((name) => !off.has(mcpExtensionName(name))));
	}

	/**
	 * What a chat's model sees, row by row. A Tiny chat: tiny counts the next request itself, from pi-durable's context.
	 * Claude Code: what it reported after its last turn. Either way, with what the chat can switch.
	 */
	async contextReport(id: number): Promise<ContextReport> {
		const session = this.db.session(id);
		if (!session) throw new HttpError(404, "No such session");
		const conversation = await this.#conversation(id);
		const off = await this.switchedOff(id);
		const file = projectFile(session.cwd ?? undefined);
		const servers = this.mcp.connections();
		// Counted as the tool rows below count them, one declaration at a time. agy lists a server's tools by name only
		// (it reads a tool's schema when it calls it), so for agy: the names and the server's instructions.
		const serverTokens = (name: string) => {
			const server = servers.find((candidate) => candidate.name === name);
			const tools = server?.modelTools() ?? [];
			if (session.engine === "agy")
				return tools.length === 0
					? 0
					: tokensOf({ name, tools: tools.map((tool) => tool.name), instructions: server?.catalog.instructions });
			return tools.reduce((sum, tool) => sum + tokensOf(declaration(tool)), 0);
		};
		const switches: ContextSwitch[] = Object.keys(this.config.mcpServers).map((name) => ({
			kind: "mcp",
			name,
			on: !off.has(mcpExtensionName(name)),
			tokens: serverTokens(name),
		}));
		// agy reads the project's files itself, and has no way to leave them out.
		if (file && session.engine !== "agy")
			switches.push({
				kind: "projectFiles",
				name: file.name,
				on: !off.has(PROJECT_FILES_EXTENSION),
				tokens: tokensOf(file.text),
			});
		if (session.engine !== PI_ENGINE) {
			const reported = (await this.harness.snapshot(AgentDoc, conversation.id, context))?.context;
			if (!reported) return { source: "none", rows: [], total: 0, switches };
			const rows =
				reported.rows.length > 0
					? this.#withGivenTools(reported.rows, off)
					: await this.#estimateRows(id, reported.total, switches);
			return { source: "engine", rows, total: reported.total, window: reported.window, switches };
		}
		const view = await conversation.context(context);
		const agent = await conversation.agent(context);
		const sections = new Map<string, string>();
		const rows: ContextReport["rows"] = [];
		const history = { messages: 0, tokens: 0 };
		view.entries.forEach((entry, index) => {
			for (const message of view.contributions[index] ?? []) {
				if (message.role === "system") {
					const changed = (message as { sections?: Record<string, string | null> }).sections ?? {};
					for (const [key, text] of Object.entries(changed))
						if (text === null) sections.delete(key);
						else sections.set(key, text);
				} else if (entry === view.head && entry.kind === "pi.compaction")
					rows.push({ label: "Summary of earlier messages", tokens: tokensOf(message) });
				else {
					history.messages++;
					history.tokens += tokensOf(message);
				}
			}
		});
		for (const [key, text] of sections)
			rows.push({ label: sectionLabel(key, Object.keys(this.config.mcpServers)), tokens: tokensOf(text) });
		// Tools, by where they come from: tiny's own, each MCP server, the custom UI.
		const groups = new Map<string, { tools: ToolSummary[]; tokens: number }>();
		for (const tool of agent.tools) {
			const group = tool.name.startsWith("mcp__")
				? `MCP: ${tool.name.split("__")[1]}`
				: tool.name.startsWith("ui_")
					? "Custom UI tools"
					: "Tools";
			const entry = groups.get(group) ?? { tools: [], tokens: 0 };
			entry.tools.push({ name: tool.name, description: tool.description ?? "" });
			entry.tokens += tokensOf(declaration(tool));
			groups.set(group, entry);
		}
		for (const [label, group] of groups) rows.push({ label, tokens: group.tokens, tools: group.tools });
		if (history.messages > 0)
			rows.push({ label: "Messages", tokens: history.tokens, detail: `${history.messages} messages` });
		// A server that is on says what its rows say (its tools and its instructions); one that is off, an estimate.
		for (const entry of switches) {
			if (entry.kind !== "mcp" || !entry.on) continue;
			const own = rows.filter(
				(row) => row.label === `MCP: ${entry.name}` || row.label === `MCP: ${entry.name} (its instructions)`,
			);
			if (own.length > 0) entry.tokens = own.reduce((sum, row) => sum + row.tokens, 0);
		}
		const window = this.modelList.find((model) => `${model.provider}/${model.id}` === session.model)?.contextWindow;
		return {
			source: "estimate",
			rows,
			total: rows.reduce((sum, row) => sum + row.tokens, 0),
			...(window ? { window } : {}),
			switches,
		};
	}

	/**
	 * Send a message into the running turn. It is saved first: if the turn ends before its engine took it, or tiny
	 * restarts, it runs next. False: no turn takes it now.
	 */
	async #steer(
		id: number,
		conversation: Conversation,
		requestId: string,
		message: Omit<SteerInput, "id">,
	): Promise<boolean> {
		const inbox = this.#midTurns.get(id);
		if (!inbox || inbox.closed) return false;
		const input = { id: crypto.randomUUID(), ...message };
		const saved = await conversation.commit(async (tx) => {
			const doc = await tx.doc(AgentDoc, conversation.id);
			if (doc.requests.includes(requestId)) return "before";
			if (!doc.run) return "no";
			doc.requests = [...doc.requests.slice(-49), requestId];
			doc.steering = [...(doc.steering ?? []), input];
			return "now";
		}, context);
		if (saved === "no") return false;
		// The turn may have ended while this was saved, and may have passed it on by itself.
		if (saved === "now" && !inbox.push(input))
			await this.#sendToEngine(conversation, message.prompt, input.id, message.attachments, message.apps);
		return true;
	}

	/**
	 * One engine turn per message, as a task owned by the conversation. A message sent while a turn runs queues behind
	 * the last queued turn. A resent request ID is ignored.
	 */
	async #sendToEngine(
		conversation: Conversation,
		prompt: string,
		requestId: string,
		attachments: readonly Attachment[] = [],
		apps: readonly AppContext[] = [],
		selfStarted = false,
	): Promise<void> {
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(AgentDoc, conversation.id);
			if (doc.steering) doc.steering = doc.steering.filter((message) => message.id !== requestId);
			await queueTurn(tx, doc, this.#agentTask, requestId, {
				prompt,
				attachments: [...attachments],
				apps: [...apps],
				selfStarted,
			});
		}, context);
	}

	// ---- engines whose CLI stays open ----

	#connectEngines(): void {
		this.engines.connect({
			turnStarted: (id) =>
				void this.#selfStarted(id).catch((error) => console.warn(`[engine] session ${id}: ${error}`)),
			background: (id, work) => void this.#setBackground(id, work),
			lost: (id, work) => {
				if (this.#closing) return;
				const text = `The chat's CLI ended, and with it in the background: ${workText(work)}`;
				this.#notice(id, "warn", text).catch((error) => console.warn(`[engine] session ${id}: ${error}`));
			},
			stopped: (id, work) => {
				if (this.#closing) return;
				const text = `Stopped in the background: ${workText(work)}`;
				this.#notice(id, "warn", text).catch((error) => console.warn(`[engine] session ${id}: ${error}`));
			},
			subagent: (id, subagent) => void this.#setSubagent(id, subagent),
			ask: (id, question, signal) => this.#questions.ask(id, question, signal),
		});
	}

	/**
	 * A turn may begin once it is sure that this version stays (going back would lose it, not what it did to your files),
	 * and not when an update is about to restart tiny: then it begins after that. A turn the CLI began itself already runs,
	 * so it takes the message that waits in front of it along.
	 */
	async mayRun(id: number, selfStarted: boolean): Promise<void> {
		await this.#clisForgotten.promise;
		await this.updater?.settled;
		if (!selfStarted && this.updater?.holding) {
			const letGo = Promise.withResolvers<void>();
			this.#letGo.set(id, letGo.resolve);
			await Promise.race([this.updater.holding, letGo.promise]);
			this.#letGo.delete(id);
		}
		// tiny stops: the turn waits for the next one.
		if (this.#closing) await new Promise(() => {});
	}

	turnRunning(id: number): () => void {
		const turn = Symbol();
		this.#turnsRunning.set(turn, id);
		return () => void this.#turnsRunning.delete(turn);
	}

	/** How many vendor chats an update waits for. One that waits for you could take hours, and asks again. */
	#answering(): number {
		return new Set([...this.#turnsRunning.values()].filter((id) => !this.session(id)?.waitingForInput)).size;
	}

	async resumeTurn(
		id: number,
		since: number,
		input: { prompt: string; selfStarted: boolean },
	): Promise<Resumed | string> {
		try {
			this.#checkSpending();
		} catch (error) {
			return `tiny stopped during this turn. ${error instanceof Error ? error.message : error}`;
		}
		const work = this.#endedWork.get(id) ?? [];
		this.#endedWork.delete(id);
		const background = work.flatMap(({ id, callId }) => [id, callId ?? id]);
		const { began, calls, asked } = await cutOffAt(this.#engineEntries(id), since, background);
		const ended = work.map(({ text }) => text);
		// The first message is what the turn began with.
		const added = input.selfStarted ? asked : asked - 1;
		if (began || input.selfStarted) return { prompt: continuePrompt(calls, ended, added), repeat: false };
		// A command of the CLI's own cannot carry a note, and may not run twice.
		if (input.prompt.startsWith("/")) return "tiny stopped as this command began. Send it again if it did not run.";
		return { prompt: repeatPrompt(input.prompt), repeat: true };
	}

	/** A chat's CLI went on by itself: record it as a turn. Over the day's limit it may not, as you may not send. */
	async #selfStarted(id: number): Promise<void> {
		if (this.#closing) return;
		this.#letGo.get(id)?.();
		const conversation = await this.#conversation(id);
		try {
			this.#checkSpending();
		} catch (error) {
			this.engines.get(this.#engineOf(id))?.release?.(id);
			const text = `Stopped the background work of this chat: ${error instanceof Error ? error.message : error}`;
			await this.#notice(id, "warn", text);
			return;
		}
		await this.#feed(id);
		await this.#sendToEngine(conversation, "", crypto.randomUUID(), [], [], true);
	}

	async #notice(id: number, level: AgentNoticeData["level"], text: string): Promise<void> {
		const conversation = await this.#conversation(id);
		await conversation.commit(
			async (tx) => void (await tx.appendEntry(conversation.id, { kind: AgentNotice.kind, data: { level, text } })),
			context,
		);
	}

	#setBackground(id: number, work: AgentBackground[]): Promise<void> {
		this.#workOf(id).background = work;
		return this.#writeWork(id);
	}

	#setSubagent(id: number, subagent: AgentSubagent): Promise<void> {
		this.#workOf(id).subagents.set(subagent.callId, subagent);
		return this.#writeWork(id);
	}

	#workOf(id: number) {
		let work = this.#works.get(id);
		if (!work) {
			work = { subagents: new Map() };
			this.#works.set(id, work);
		}
		return work;
	}

	/** One commit at a time per chat. What is told meanwhile goes into the next one, so only the latest is written. */
	#writeWork(id: number): Promise<void> {
		const running = this.#workWrites.get(id);
		if (running) return running;
		const write = (async () => {
			// What the caller tells in the same moment goes along.
			await Promise.resolve();
			for (let work = this.#works.get(id); work; work = this.#works.get(id)) {
				this.#works.delete(id);
				if (this.#closing) continue;
				await this.#commitWork(id, work.background, [...work.subagents.values()]).catch((error) =>
					console.warn(`[engine] session ${id}: ${error}`),
				);
			}
			this.#workWrites.delete(id);
		})();
		this.#workWrites.set(id, write);
		return write;
	}

	/** A subagent that ended leaves the live state for an entry of its own. */
	async #commitWork(id: number, background: AgentBackground[] | undefined, subagents: AgentSubagent[]): Promise<void> {
		const current = (await this.harness.snapshot(AgentDoc, id as never, context))?.background ?? [];
		const changed = background && JSON.stringify(current) !== JSON.stringify(background);
		if (!changed && subagents.length === 0) return;
		const conversation = await this.#conversation(id);
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(AgentDoc, conversation.id);
			if (changed) doc.background = background;
			for (const subagent of subagents) {
				const { callId, steps } = subagent;
				doc.subagents ??= {};
				if (subagent.status !== "running") {
					delete doc.subagents[callId];
					await tx.appendEntry(conversation.id, { kind: AgentSubagentEntry.kind, data: subagent });
					continue;
				}
				const known = doc.subagents[callId];
				if (!known || known.dropped !== subagent.dropped) {
					doc.subagents[callId] = subagent;
					continue;
				}
				if (subagent.background) known.background = true;
				// Only the steps that changed go to the clients.
				for (const [index, step] of steps.entries())
					if (JSON.stringify(known.steps[index]) !== JSON.stringify(step)) known.steps[index] = step;
			}
		}, context);
	}

	/** Stop one subagent or command of a chat, also while a turn runs. */
	async stopWork(id: number, workId: string): Promise<void> {
		const agent = await this.harness.snapshot(AgentDoc, id as never, context);
		const work = agent?.background?.find((item) => item.id === workId);
		if (!(await this.engines.get(this.#engineOf(id))?.stopWork?.(id, workId)))
			throw new HttpError(409, "This is not running any more");
		// A subagent says so itself, where the chat shows it.
		if (work && work.type !== "agent") await this.#notice(id, "info", `Stopped in the background: ${work.text}`);
	}

	/** End a chat's CLI and everything it does in the background. */
	async stopBackground(id: number): Promise<void> {
		const engine = this.engines.get(this.#engineOf(id));
		if (!engine?.release) throw new HttpError(409, "This chat has no background work");
		const agent = await this.harness.snapshot(AgentDoc, id as never, context);
		if (agent?.run) throw new HttpError(409, "Stop the running turn first");
		engine.release(id);
		await this.#setBackground(id, []);
		if (agent?.background?.length)
			await this.#notice(id, "warn", `Stopped in the background: ${workText(agent.background)}`);
	}

	async answerQuestion(id: number, questionId: string, answers: Record<string, string>): Promise<void> {
		if (!this.db.session(id)) throw new HttpError(404, "No such session");
		const texts = answers && typeof answers === "object" ? Object.values(answers) : [];
		if (texts.length === 0 || texts.some((text) => typeof text !== "string" || !text.trim()))
			throw new HttpError(400, "Empty answer");
		if (!this.#questions.answer(id, questionId, answers))
			throw new HttpError(409, "This question is no longer waiting for an answer");
	}

	async #showQuestion(id: number, question: AgentQuestion | null): Promise<void> {
		this.setWaiting(id, "engine", question !== null);
		if (this.#closing) return;
		const conversation = await this.#conversation(id);
		await conversation.commit(async (tx) => {
			(await tx.doc(AgentDoc, conversation.id)).question = question;
		}, context);
	}

	/** After a restart: no CLI is open, so nothing runs in the background and no question waits. */
	async #forgetClis(id: number, agent: AgentLiveData): Promise<void> {
		if (agent.question) await this.#showQuestion(id, null);
		for (const subagent of Object.values(agent.subagents ?? {})) {
			const steps = subagent.steps.map((step) =>
				step.status === "running" ? { ...step, status: "stopped" as const } : step,
			);
			await this.#setSubagent(id, { ...subagent, steps, status: "stopped" });
		}
		if (!agent.background?.length) return;
		await this.#setBackground(id, []);
		const lost = agent.background.filter((work) => !work.foreground);
		this.#endedWork.set(id, lost);
		if (lost.length > 0)
			await this.#notice(id, "warn", `tiny restarted, which ended in the background: ${workText(lost)}`);
	}

	async abort(id: number): Promise<void> {
		const conversation = await this.#conversation(id);
		await conversation.abort(context);
	}

	async compact(id: number, instructions?: string): Promise<void> {
		const conversation = await this.#conversation(id);
		await this.#feed(id);
		if (this.#engineOf(id) !== PI_ENGINE) {
			// External engines compact their own context: ask them to, as a turn.
			await this.#sendToEngine(
				conversation,
				`/compact${instructions?.trim() ? ` ${instructions.trim()}` : ""}`,
				crypto.randomUUID(),
			);
			return;
		}
		await conversation.compact(instructions, context);
	}

	async reset(id: number): Promise<void> {
		const conversation = await this.#conversation(id);
		if (this.#engineOf(id) !== PI_ENGINE) {
			// Forget the engine's session: the next message starts a fresh one. The transcript stays.
			await conversation.commit(async (tx) => {
				const doc = await tx.doc(AgentDoc, conversation.id);
				if (doc.run || doc.queue.length > 0) throw new HttpError(409, "Stop the running turn first");
				doc.resume = null;
				doc.costSeen = 0;
				doc.failure = null;
				await tx.appendEntry(conversation.id, {
					kind: AgentNotice.kind,
					data: { level: "info", text: "Context reset: the next message starts a new engine session" },
				});
			}, context);
			this.engines.get(this.#engineOf(id))?.release?.(id);
			return;
		}
		await conversation.reset(undefined, context);
	}

	/**
	 * Rows for an engine that reports only its total (agy): its MCP servers and the messages since its session began,
	 * as tiny counts them, and the rest, the engine's own instructions and tools.
	 */
	async #estimateRows(id: number, total: number, switches: ContextSwitch[]): Promise<ContextReport["rows"]> {
		const rows: ContextReport["rows"] = [];
		let left = total;
		for (const entry of switches) {
			if (entry.kind !== "mcp" || !entry.on || !entry.tokens) continue;
			const tokens = Math.min(entry.tokens, left);
			rows.push({
				label: `MCP: ${entry.name}`,
				tokens,
				detail: "Estimated by tiny: its tool names and instructions",
				tools: this.#serverTools(entry.name),
			});
			left -= tokens;
		}
		// The custom UI's tools, which tiny gives every chat (agy lists them by name too).
		const uiTools = this.ui.tools().map(({ name, description }) => ({ name, description }));
		if (uiTools.length > 0) {
			const tokens = Math.min(tokensOf(uiTools.map((tool) => tool.name)), left);
			rows.push({ label: "Custom UI tools", tokens, detail: "Estimated by tiny: their names", tools: uiTools });
			left -= tokens;
		}
		// The messages since the engine's session began: after the last notice that started a new one.
		const messages = { count: 0, tokens: 0 };
		for await (const entry of this.#engineEntries(id)) {
			messages.count++;
			messages.tokens += tokensOf((entry as { model?: unknown }).model);
		}
		if (messages.count > 0) {
			// The engine may have compacted them: never more than what is left.
			const tokens = Math.min(messages.tokens, left);
			rows.push({ label: "Messages", tokens, detail: `Estimated by tiny: ${messages.count} messages` });
			left -= tokens;
		}
		rows.unshift({ label: "The engine's own instructions and tools", tokens: left, detail: "The rest of its total" });
		return rows;
	}

	/** The messages of a vendor chat since its engine's session began, newest first. */
	async *#engineEntries(id: number): AsyncGenerator<ViewEntry> {
		let before: number | undefined;
		for (;;) {
			const page = await this.entries(id, before, 200);
			for (const entry of [...page.items].reverse()) {
				if (entry.kind === AgentNotice.kind) {
					const text = (entry as { data?: { text?: string } }).data?.text ?? "";
					if (text.endsWith("starts a new engine session")) return;
				} else if (Object.values(AGENT_ENTRY_KINDS).includes(entry.kind as never)) yield entry;
			}
			if (!page.hasMore || page.items.length === 0) return;
			before = page.items[0]!.id as number;
		}
	}

	/** What was said before the message being answered (`all`: and since), for an engine that lost its session. */
	engineHistory(id: number, all = false): Promise<string> {
		const entries = this.#engineEntries(id);
		if (all) return historyText(entries);
		const earlier = async function* () {
			let past = false;
			for await (const entry of entries) {
				if (past) yield entry;
				else past = entry.kind === AGENT_ENTRY_KINDS.user;
			}
		};
		return historyText(earlier());
	}

	/** An MCP server's tools, by the names the model sees. */
	#serverTools(name: string): ToolSummary[] {
		const server = this.mcp.connections().find((candidate) => candidate.name === name);
		return (server?.modelTools() ?? []).map((tool) => ({
			name: mcpToolName(name, tool.name),
			description: tool.description ?? tool.title ?? "",
		}));
	}

	/**
	 * An engine's own rows (Claude Code's `/context`) count tiny's tools among theirs ("MCP tools"): say which they are,
	 * the custom UI's and those of each MCP server that is on.
	 */
	#withGivenTools(rows: ContextReport["rows"], off: Set<string>): ContextReport["rows"] {
		const given: ToolSummary[] = [
			...this.ui.tools().map(({ name, description }) => ({ name, description })),
			...Object.keys(this.config.mcpServers)
				.filter((name) => !off.has(mcpExtensionName(name)))
				.flatMap((name) => this.#serverTools(name)),
		];
		if (given.length === 0) return rows;
		return rows.map((row) =>
			/mcp tools/i.test(row.label) && !row.tools ? { ...row, detail: "Those from tiny:", tools: given } : row,
		);
	}

	async entries(
		id: number,
		before: number | undefined,
		limit: number,
	): Promise<{ items: ViewEntry[]; hasMore: boolean }> {
		const conversation = await this.#conversation(id);
		const page = await conversation.entries(
			before === undefined ? {} : { maxEntryId: (before - 1) as never },
			Math.min(Math.max(limit, 1), 200),
			undefined,
			context,
		);
		return { items: [...page.items].reverse() as unknown as ViewEntry[], hasMore: page.next !== undefined };
	}

	// ---- workflows ----

	/** Refuses new work once today's runs cost `limits.dailyUsd`. A run that has started finishes. */
	#checkSpending(): void {
		const limit = this.config.limits.dailyUsd;
		if (limit === undefined) return;
		const today = new Date();
		today.setHours(0, 0, 0, 0);
		const spent = this.db.spentSince(today.getTime());
		if (spent >= limit) {
			throw new HttpError(
				429,
				`Today's spending limit is reached: $${spent.toFixed(2)} of $${limit.toFixed(2)} (limits.dailyUsd in tiny.yaml)`,
			);
		}
	}

	async runWorkflow(input: {
		name: string;
		input?: unknown;
		sessionId?: number;
		projectId?: string | null;
		/** For the run's new chat. */
		model?: string;
		thinking?: ThinkingLevel;
	}): Promise<{ sessionId: number; runId: number }> {
		const def = this.workflows.get(input.name);
		if (!def) throw new HttpError(404, `No workflow "${input.name}"`);
		this.#checkSpending();
		if (input.sessionId !== undefined && this.#engineOf(input.sessionId) !== PI_ENGINE)
			throw new HttpError(400, "Workflows run in Tiny sessions; start one from a new chat instead");
		let validated: JsonValue;
		try {
			validated = this.workflows.validate(input.name, input.input);
		} catch (error) {
			throw new HttpError(400, error instanceof Error ? error.message : String(error));
		}
		const sessionId =
			input.sessionId ??
			(
				await this.createSession({
					projectId: input.projectId,
					title: `⚙ ${def.name}`,
					workflow: def.name,
					...(input.model ? { model: input.model } : {}),
					...(input.thinking ? { thinking: input.thinking } : {}),
				})
			).id;
		const conversation = await this.#conversation(sessionId);
		await this.#feed(sessionId);
		const taskId = await conversation.commit(async (tx) => {
			const id = await tx.createTask(
				this.#workflowTask,
				{ name: def.name, input: validated },
				{ ownership: { kind: "conversation" } },
			);
			await tx.appendEntry(conversation.id, {
				kind: WorkflowStarted.kind,
				data: { runId: Number(id), name: def.name, input: validated },
			});
			return id;
		}, context);
		this.#trackWorkflow(sessionId, Number(taskId));
		await outsideDurableCommit();
		this.db.updateSession(sessionId, { updatedAt: Date.now(), preview: `Workflow ${def.name}` });
		this.#sessionsChanged();
		return { sessionId, runId: Number(taskId) };
	}

	/**
	 * Start the scheduled workflows that are due, each once however many times it was missed. When each last ran is
	 * kept in `app_meta` (`schedule:<name>`); a new or changed schedule counts from now.
	 */
	async runDueWorkflows(now = Date.now()): Promise<void> {
		if (this.#closing) return;
		for (const info of this.workflows.list()) {
			const def = this.workflows.get(info.name);
			if (!def?.schedule) continue;
			const { cron, input, project } = scheduleOf(def);
			const key = `schedule:${def.name}`;
			const saved = savedSchedule(this.db.meta(key));
			if (!saved || saved.cron !== cron) {
				this.db.setMeta(key, JSON.stringify({ cron, last: now }));
				continue;
			}
			const due = nextRun(parseCron(cron), saved.last);
			if (due === undefined || due > now) continue;
			this.db.setMeta(key, JSON.stringify({ cron, last: now }));
			try {
				const projectId = project
					? this.db.projects().find((candidate) => candidate.name === project || candidate.path === project)?.id
					: undefined;
				if (project && !projectId) throw new Error(`no project "${project}" in tiny (add its folder first)`);
				await this.runWorkflow({ name: def.name, input, projectId });
			} catch (error) {
				console.warn(
					`[workflows] scheduled run of ${def.name} did not start: ${error instanceof Error ? error.message : error}`,
				);
			}
			await outsideDurableCommit();
		}
	}

	/** When a scheduled workflow runs next. */
	#nextScheduled(name: string, cron: string): number | undefined {
		const saved = savedSchedule(this.db.meta(`schedule:${name}`));
		return nextRun(parseCron(cron), saved?.cron === cron ? saved.last : Date.now());
	}

	#trackWorkflow(sessionId: number, runId: number): void {
		let runs = this.#runningWorkflows.get(sessionId);
		if (!runs) {
			runs = new Set();
			this.#runningWorkflows.set(sessionId, runs);
		}
		runs.add(runId);
		this.#sessionsChanged();
		void this.harness
			.waitForTask(runId as never, context)
			.catch(() => undefined)
			.finally(() => {
				runs.delete(runId);
				const waiting = this.#waiting.get(sessionId);
				for (const question of waiting ?? []) if (question.startsWith(`${runId}:`)) waiting?.delete(question);
				this.#sessionsChanged();
				void this.#indexSession(sessionId, undefined);
			});
	}

	/** Every question task (optionally of one session), through all pages. */
	async #questionTasks(
		sessionId?: number,
	): Promise<{ taskId: number; sessionId: number; runId: number; key: string; live: boolean }[]> {
		return this.harness.commit(async (tx) => {
			const found: { taskId: number; sessionId: number; runId: number; key: string; live: boolean }[] = [];
			let cursor: Parameters<typeof tx.scanTasks>[2];
			do {
				const page = await tx.scanTasks(
					{
						kind: QuestionTask.definition.name,
						...(sessionId === undefined ? {} : { conversationId: sessionId as never }),
					},
					500,
					cursor,
				);
				for (const task of page.items) {
					const input = task.input as { runId: number; key: string };
					found.push({
						taskId: Number(task.id),
						sessionId: Number(task.conversationId),
						runId: input.runId,
						key: input.key,
						live: task.state.status !== "terminal",
					});
				}
				cursor = page.next;
			} while (cursor !== undefined);
			return found;
		}, context);
	}

	/** The live question task of a workflow ask, if the run is still waiting for it. */
	async #liveQuestion(sessionId: number, runId: number, key: string): Promise<number | undefined> {
		const questions = await this.#questionTasks(sessionId);
		return questions.find((question) => question.live && question.runId === runId && question.key === key)?.taskId;
	}

	/**
	 * Answer a workflow's question. The answer is stored first (first answer wins), then the question task is ended,
	 * which wakes the run. If the daemon dies in between, startup finishes the delivery.
	 */
	async answerWorkflow(input: { sessionId: number; runId: number; key: string; value: string }): Promise<void> {
		const conversation = await this.#conversation(input.sessionId);
		const value = String(input.value ?? "").trim();
		if (!value) throw new HttpError(400, "Empty answer");
		let ask: { choices?: string[] } | undefined;
		let cursor: unknown;
		do {
			const page = await conversation.entries({}, 200, cursor as never, context);
			const found = page.items.find((entry) => {
				const data = entry.data as { runId?: number; key?: string } | undefined;
				return entry.kind === WorkflowAsk.kind && data?.runId === input.runId && data?.key === input.key;
			});
			if (found) ask = found.data as { choices?: string[] };
			cursor = page.next;
		} while (!ask && cursor !== undefined);
		if (!ask) throw new HttpError(404, "No such question");
		if (ask.choices?.length && !ask.choices.includes(value)) {
			throw new HttpError(400, `Answer must be one of: ${ask.choices.join(", ")}`);
		}
		const questionTaskId = await this.#liveQuestion(input.sessionId, input.runId, input.key);
		if (questionTaskId === undefined) throw new HttpError(409, "This question is no longer waiting for an answer");
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(AnswersDoc, conversation.id);
			const slot = `${input.runId}:${input.key}`;
			if (doc.answers[slot] !== undefined) throw new HttpError(409, "Already answered");
			doc.answers[slot] = value;
		}, context);
		// The deadline may have passed meanwhile; then the run treats the question as expired, whatever was stored.
		const ended = await this.harness.abortTask(questionTaskId as never, context).catch(() => "terminal" as const);
		if (ended === "terminal") throw new HttpError(409, "This question expired before the answer arrived");
	}

	// ---- live feeds ----

	/** Follow a session's view. The listener gets ops after the returned value; call the returned function to stop. */
	/** Run an action of the custom UI in a chat, for you (the view). One commit; the feed brings the change back. */
	async act(id: number, action: string, args: unknown): Promise<void> {
		const conversation = await this.#conversation(id);
		try {
			const prepared = await this.ui.prepare(action, args, "you");
			await conversation.commit((tx) => this.ui.run(tx, conversation.id, action, prepared, "you"), context);
		} catch (error) {
			if (error instanceof ActionError) throw new HttpError(400, error.message);
			// The action's own `run` threw: its message is for you ("no such note: a").
			throw new HttpError(400, error instanceof Error ? error.message : String(error));
		}
	}

	/** The custom UI's tools for a vendor CLI's chat: each call is one commit in that chat. */
	chatTools(id: number): ChatTool[] {
		return this.ui.chatTools(async (change) => {
			const conversation = await this.#conversation(id);
			return conversation.commit((tx) => change(tx, conversation.id), context);
		});
	}

	/** After `state.ts` changed: watch the new documents in every open feed, and tell clients. */
	async reloadUi(): Promise<void> {
		for (const feed of this.#openFeeds.values()) await this.#watchUi(feed);
		this.notifyRegistryChanged();
	}

	/** (Re)watch the custom UI's documents of a feed's chat, one run at a time per feed. */
	#watchUi(feed: Feed): Promise<void> {
		const run = feed.uiQueue.then(() => this.#rewatchUi(feed));
		feed.uiQueue = run.catch(() => {});
		return run;
	}

	/** Creates the documents first, so that a watch exists; each one's value goes to clients before its changes do. */
	async #rewatchUi(feed: Feed): Promise<void> {
		if (feed.released) return;
		for (const old of feed.uiWatches.splice(0)) void old.stop();
		const docs = this.ui.docs();
		const removed = Object.keys(feed.ui).filter((key) => !docs.some(([viewKey]) => viewKey === key));
		if (removed.length > 0) {
			for (const key of removed) delete feed.ui[key];
			const latestDocs: Record<string, unknown> = { ...feed.latest.docs };
			for (const key of removed) delete latestDocs[key];
			feed.latest = { ...feed.latest, docs: latestDocs as ConversationView["docs"] };
			this.#publishUi(
				feed,
				removed.map((key) => ["d", ["docs", key]] as unknown as DeltaOp),
			);
		}
		if (docs.length === 0) return;
		const conversation = await this.harness.conversation(feed.sessionId as never, context);
		if (!conversation) return;
		try {
			await conversation.commit((tx) => this.ui.touch(tx, conversation.id), context);
		} catch (error) {
			// A migrate that throws, or a document of a newer version: the chat works, the UI shows nothing.
			console.warn(`[ui] session ${feed.sessionId}: ${error instanceof Error ? error.message : error}`);
			return;
		}
		for (const [key, token] of docs) {
			const docWatch = await this.harness.watchDoc(token as never, conversation.id, context);
			if (!docWatch) continue;
			if (feed.released) {
				void docWatch.stop();
				return;
			}
			feed.ui[key] = docWatch.value;
			feed.uiWatches.push(docWatch);
			this.#publishUi(feed, [["s", ["docs", key], docWatch.value] as unknown as DeltaOp]);
			docWatch.start(async (call) => {
				if (call.kind !== "value" || call.retired) return;
				feed.ui[key] = call.value;
				this.#publishUi(feed, docOps(key, call.ops as unknown as DeltaOp[]));
			});
		}
	}

	#publishUi(feed: Feed, ops: DeltaOp[]): void {
		feed.latest = withDocs(feed.latest, feed.agent, feed.ui);
		if (ops.length === 0) return;
		for (const listener of feed.listeners) listener({ t: "ops", ops });
	}

	async follow(id: number, listener: FeedListener): Promise<{ value: ConversationViewValue; stop: () => void }> {
		await this.#conversation(id);
		const feed = await this.#feed(id);
		clearTimeout(feed.idleTimer);
		feed.listeners.add(listener);
		return {
			value: feed.latest as unknown as ConversationViewValue,
			stop: () => {
				feed.listeners.delete(listener);
				this.#maybeRelease(feed);
			},
		};
	}

	#feed(id: number): Promise<Feed> {
		let pending = this.#feeds.get(id);
		if (pending) return pending;
		pending = this.#openFeed(id);
		this.#feeds.set(id, pending);
		const opening = pending;
		opening.catch(() => {
			if (this.#feeds.get(id) === opening) this.#feeds.delete(id);
		});
		return pending;
	}

	/** Drop a feed from the maps, unless a newer feed for the same session replaced it. */
	#forget(feed: Feed): void {
		if (this.#openFeeds.get(feed.sessionId) !== feed) return;
		this.#openFeeds.delete(feed.sessionId);
		this.#feeds.delete(feed.sessionId);
	}

	async #openFeed(id: number): Promise<Feed> {
		const conversation = await this.harness.conversation(id as never, context);
		if (!conversation) throw new HttpError(404, `No conversation ${id}`);
		const engine = this.#engineOf(id);
		let agentWatch = engine === PI_ENGINE ? undefined : await this.harness.watchDoc(AgentDoc, conversation.id, context);
		if (engine !== PI_ENGINE && !agentWatch) {
			// Created with the session; recreate it if it is missing, so the session still works.
			await conversation.commit(async (tx) => {
				const doc = await tx.doc(AgentDoc, conversation.id);
				if (!doc.engine) doc.engine = engine;
			}, context);
			agentWatch = await this.harness.watchDoc(AgentDoc, conversation.id, context);
		}
		const watch = await conversation.watch(context, { min: 60, max: 160 });
		const agent = agentWatch?.value as AgentLiveData | undefined;
		const feed: Feed = {
			sessionId: id,
			watch,
			...(agentWatch ? { agentWatch, agent } : {}),
			ui: {},
			uiWatches: [],
			uiQueue: Promise.resolve(),
			latest: withDocs(watch.value, agent, {}),
			listeners: new Set(),
			busy: false,
			runStartedAt: 0,
			runInputs: [],
		};
		this.#openFeeds.set(id, feed);
		this.#observeBusy(feed);
		// A feed opened for a send, compact, or workflow may never become busy: let it go once nobody needs it.
		this.#maybeRelease(feed);
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			feed.latest = withDocs(call.value, feed.agent, feed.ui);
			const ops = call.ops as unknown as DeltaOp[];
			// A root replacement drops the merged documents: put them back.
			if (ops.some((op) => op[0] === "r")) {
				if (feed.agent) ops.push(["s", ["docs", AGENT_DOC], feed.agent]);
				for (const [key, value] of Object.entries(feed.ui)) ops.push(["s", ["docs", key], value as never]);
			}
			for (const listener of feed.listeners) listener({ t: "ops", ops });
			this.#observeBusy(feed);
		});
		agentWatch?.start(async (call) => {
			if (call.kind !== "value" || call.retired) return;
			feed.agent = call.value as AgentLiveData;
			feed.latest = withDocs(feed.latest, feed.agent, feed.ui);
			const ops = agentDocOps(call.ops as unknown as DeltaOp[]) as DeltaOp[];
			for (const listener of feed.listeners) listener({ t: "ops", ops });
			this.#observeBusy(feed);
		});
		await this.#watchUi(feed);
		void watch.closed.then((end) => {
			clearTimeout(feed.idleTimer);
			void feed.agentWatch?.stop();
			feed.released = true;
			for (const uiWatch of feed.uiWatches) void uiWatch.stop();
			this.#forget(feed);
			for (const listener of feed.listeners) listener({ t: "ended", reason: end.kind });
		});
		return feed;
	}

	#observeBusy(feed: Feed): void {
		const live = feed.latest.docs["pi.live"] as { run?: { inputs?: number[] } } | undefined;
		const agent = feed.agent;
		const busy = live?.run !== undefined || (agent !== undefined && (agent.run !== null || agent.queue.length > 0));
		if (busy && live?.run?.inputs?.length) feed.runInputs = live.run.inputs;
		if (busy === feed.busy) return;
		feed.busy = busy;
		if (busy) {
			feed.runStartedAt = Date.now();
			this.#busy.add(feed.sessionId);
		} else {
			this.#busy.delete(feed.sessionId);
			void this.#indexSession(feed.sessionId, feed);
			this.#maybeRelease(feed);
		}
		this.#sessionsChanged();
	}

	#maybeRelease(feed: Feed): void {
		if (feed.listeners.size > 0 || feed.busy) return;
		clearTimeout(feed.idleTimer);
		feed.idleTimer = setTimeout(() => {
			if (feed.listeners.size > 0 || feed.busy) return;
			this.#forget(feed);
			void feed.agentWatch?.stop();
			feed.released = true;
			for (const uiWatch of feed.uiWatches) void uiWatch.stop();
			void feed.watch.stop();
		}, 60_000);
	}

	/**
	 * After a restart, follow sessions whose runs pi-durable resumed, and track resumed workflow runs, so clients show
	 * them as busy (with a Stop button) and their end is indexed.
	 */
	async #reattachBusySessions(): Promise<void> {
		// Archived chats too: one that was busy goes on.
		const archived = this.db.sessions(() => false, { archived: true, limit: 200 });
		for (const session of [...this.db.sessions(() => false, { limit: 200 }), ...archived]) {
			if (session.engine !== PI_ENGINE) {
				const agent = await this.harness.snapshot(AgentDoc, session.id as never, context).catch(() => undefined);
				if (agent) await this.#forgetClis(session.id, agent).catch(() => undefined);
				if (agent?.run || agent?.queue.length) await this.#feed(session.id).catch(() => undefined);
				continue;
			}
			const live = await this.harness.snapshot(LiveDoc, session.id as never, context).catch(() => undefined);
			if (live?.run) await this.#feed(session.id).catch(() => undefined);
		}
		const runs = await this.harness
			.commit(async (tx) => {
				const found: { sessionId: number; runId: number }[] = [];
				let cursor: Parameters<typeof tx.scanTasks>[2];
				do {
					const page = await tx.scanTasks({ kind: this.#workflowTask.definition.name }, 200, cursor);
					for (const task of page.items) {
						if (task.state.status !== "terminal")
							found.push({ sessionId: Number(task.conversationId), runId: Number(task.id) });
					}
					cursor = page.next;
				} while (cursor !== undefined);
				return found;
			}, context)
			.catch((error) => {
				console.warn(`[workflows] could not list resumed runs: ${error}`);
				return [];
			});
		for (const run of runs) this.#trackWorkflow(run.sessionId, run.runId);

		const questions = (await this.#questionTasks().catch(() => [])).filter((question) => question.live);
		for (const question of questions) {
			const answers = await this.harness
				.snapshot(AnswersDoc, question.sessionId as never, context)
				.catch(() => undefined);
			if (answers?.answers[`${question.runId}:${question.key}`] !== undefined) {
				// Answered, but the daemon stopped before the run was woken: finish the delivery.
				await this.harness.abortTask(question.taskId as never, context).catch(() => undefined);
			} else this.setWaiting(question.sessionId, `${question.runId}:${question.key}`, true);
		}
	}

	// ---- indexing and run metrics ----

	#indexSession(id: number, feed: Feed | undefined): Promise<void> {
		const previous = this.#indexing.get(id) ?? Promise.resolve();
		const next = previous.then(() => this.#indexSessionNow(id, feed));
		this.#indexing.set(id, next);
		void next.finally(() => {
			if (this.#indexing.get(id) === next) this.#indexing.delete(id);
		});
		return next;
	}

	async #indexSessionNow(id: number, feed: Feed | undefined): Promise<void> {
		if (this.#closing) return;
		try {
			const conversation = await this.harness.conversation(id as never, context);
			if (!conversation) return;
			const mark = this.db.indexedEntry(id);
			const entries: ViewEntry[] = [];
			let cursor: unknown;
			do {
				const page = await conversation.entries(
					{ minEntryId: (mark + 1) as never, order: "ascending" },
					200,
					cursor as never,
					context,
				);
				entries.push(...(page.items as unknown as ViewEntry[]));
				cursor = page.next;
			} while (cursor !== undefined && entries.length < 5000);
			if (entries.length === 0) return;

			const messages: IndexedMessage[] = [];
			const toolCalls: ToolCallRecord[] = [];
			const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
			let model: string | null = null;
			let lastAnswer = "";
			for (const entry of entries) {
				const message = entry.model?.[0] as Record<string, unknown> | undefined;
				if (!message) continue;
				const at = Number(message.timestamp ?? Date.now());
				if (message.role === "user") {
					// What the user typed, not the attachment notes (paths, file and PDF text) the model also got.
					const typed = (entry.data as { text?: unknown } | undefined)?.text;
					messages.push({
						entryId: entry.id,
						role: "user",
						text: typeof typed === "string" ? typed : textOf(message.content),
						at,
					});
				} else if (message.role === "assistant") {
					const text = textOf(message.content);
					if (text) {
						messages.push({ entryId: entry.id, role: "assistant", text, at });
						lastAnswer = text;
					}
					const usage = message.usage as Record<string, number> & { cost?: { total?: number } };
					if (usage) {
						totals.input += usage.input ?? 0;
						totals.output += usage.output ?? 0;
						totals.cacheRead += usage.cacheRead ?? 0;
						totals.cacheWrite += usage.cacheWrite ?? 0;
						totals.cost += usage.cost?.total ?? 0;
					}
					totals.turns++;
					model = `${String(message.provider)}/${String(message.model)}`;
				} else if (message.role === "toolResult") {
					toolCalls.push({ entryId: entry.id, tool: String(message.toolName), isError: Boolean(message.isError), at });
				}
			}
			const upTo = entries[entries.length - 1]!.id;
			await outsideDurableCommit();
			if (this.#closing) return;
			this.db.index(id, upTo, messages, toolCalls);

			if (feed && totals.turns > 0) {
				const live = feed.latest.docs["pi.live"] as { runFailure?: { reason: string } } | undefined;
				const failure = live?.runFailure ?? feed.agent?.failure ?? undefined;
				const endedAt = Date.now();
				this.db.insertRun({
					sessionId: id,
					submissionId: feed.runInputs[0] ?? 0,
					model,
					status: failure ? "unanswered" : "done",
					reason: failure?.reason ?? null,
					startedAt: feed.runStartedAt || endedAt,
					endedAt,
					durationMs: feed.runStartedAt ? endedAt - feed.runStartedAt : 0,
					inputTokens: totals.input,
					outputTokens: totals.output,
					cacheReadTokens: totals.cacheRead,
					cacheWriteTokens: totals.cacheWrite,
					costUsd: totals.cost,
					toolCalls: toolCalls.length,
					turns: totals.turns,
				});
			}
			if (lastAnswer) {
				this.db.updateSession(id, { preview: lastAnswer.replace(/\s+/g, " ").slice(0, 160), updatedAt: Date.now() });
				this.#sessionsChanged();
			}
		} catch (error) {
			console.warn(`[index] session ${id}: ${error}`);
		}
	}
}

/** The view with the documents pi-durable does not put there merged in: an engine's agent document, the UI's. */
function withDocs(
	view: ConversationView,
	agent: AgentLiveData | undefined,
	ui: Record<string, unknown>,
): ConversationView {
	if (!agent && Object.keys(ui).length === 0) return view;
	const docs: Record<string, unknown> = { ...view.docs, ...ui };
	if (agent) docs[AGENT_DOC] = agent;
	return { ...view, docs: docs as ConversationView["docs"] };
}

/** The extension that brings an MCP server's tools (`mcp/tools.ts`): a chat leaves it out to switch the server off. */
function mcpExtensionName(server: string): string {
	return `mcp:${server}`;
}

function mcpExtension(server: string) {
	return defineExtension({ name: mcpExtensionName(server) });
}

/** A scheduled workflow's state in `app_meta`: its cron, and when it last ran (or was first seen). */
function savedSchedule(text: string | undefined): { cron: string; last: number } | undefined {
	try {
		return text ? JSON.parse(text) : undefined;
	} catch {
		return undefined;
	}
}

/** How the context view names the system prompt's sections. */
const SECTION_LABELS: Record<string, string> = {
	preamble: "Tiny's instructions",
	user_instructions: "Your instructions (SYSTEM.md)",
	environment: "Environment",
	project_instructions: "Project files",
	instructions: "Chat instructions",
	custom_ui: "Custom UI",
};

/** A system prompt section's name for people: an MCP server's own instructions are `mcp_<server, - as _>`. */
function sectionLabel(key: string, servers: readonly string[]): string {
	const server = servers.find((name) => key === `mcp_${name.replaceAll("-", "_")}`);
	return SECTION_LABELS[key] ?? (server ? `MCP: ${server} (its instructions)` : key);
}

/** Tokens, roughly: about four characters each; an image counts as about 1,600. */
function tokensOf(value: unknown): number {
	let images = 0;
	const text = JSON.stringify(value, (key, field) => {
		if (key === "data" && typeof field === "string" && field.length > 1000) {
			images++;
			return "";
		}
		return field;
	});
	return Math.ceil((text?.length ?? 0) / 4) + images * 1600;
}

/** What the model is sent for a tool. */
function declaration(tool: { name: string; description?: string; parameters?: unknown; inputSchema?: unknown }) {
	return { name: tool.name, description: tool.description, parameters: tool.parameters ?? tool.inputSchema };
}

/** Extensions a chat's `pi.agent` leaves out of the host's selection. */
function removedExtensions(state: AgentState | undefined): string[] {
	const extensions = state?.extensions;
	return extensions && !Array.isArray(extensions) ? (extensions.remove ?? []) : [];
}

/** A document's own operations, as operations on the view (`docs[key]`). */
function docOps(key: string, ops: readonly DeltaOp[]): DeltaOp[] {
	return ops.map((op) => {
		const [kind, ...rest] = op as unknown as [string, ...unknown[]];
		if (kind === "r") return ["s", ["docs", key], rest[0]] as unknown as DeltaOp;
		const [path, ...args] = rest as [readonly (string | number)[], ...unknown[]];
		return [kind, ["docs", key, ...path], ...args] as unknown as DeltaOp;
	});
}
