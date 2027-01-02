/**
 * Wire protocol shared by the server, the web app, and the TUI.
 *
 * REST (`/api/*`) carries mutations and listings. One WebSocket (`/ws`) carries live state: the session list, and for
 * each subscribed session the pi-durable conversation view, sent once whole and then as Chord delta ops that clients
 * apply with `applyImmutable` from `@earendil-works/chord/delta`. Every client sees the same committed state, which is
 * what keeps the web UI and the TUI in sync.
 */

/** pi-durable's `ConversationView`, kept structural here so browser bundles need no server types. */
export type ViewEntry = {
	readonly id: number;
	readonly conversationId: number;
	readonly kind: string;
	readonly model?: readonly unknown[];
	readonly data?: unknown;
	readonly head?: number;
	readonly byTaskId?: number;
};

export type ConversationViewValue = {
	readonly conversation: { readonly id: number };
	readonly entries: readonly ViewEntry[];
	readonly before?: number;
	readonly docs: Readonly<Record<string, Record<string, unknown>>>;
};

/** Any JSON value. */
export type JsonLike = string | number | boolean | null | JsonLike[] | { [key: string]: JsonLike };

/** Chord delta op, as the watch sends it. Clients pass these straight to `applyImmutable`. */
export type DeltaOp = readonly unknown[];

export type ProjectInfo = {
	id: string;
	name: string;
	path: string;
	createdAt: number;
};

export type SessionInfo = {
	/** The pi-durable conversation id. */
	id: number;
	projectId: string | null;
	title: string;
	createdAt: number;
	updatedAt: number;
	archived: boolean;
	pinned: boolean;
	/** A run or a workflow is in progress. */
	busy: boolean;
	/** A workflow run is in progress in this session. */
	workflowRunning: boolean;
	/** A workflow in this session is waiting for the user to answer a question. */
	waitingForInput: boolean;
	/** The engine that runs the session's turns (`pi`, `claude-code`, ...). Fixed when the session is created. */
	engine: string;
	/** `provider/modelId` the session runs with. */
	model: string | null;
	thinking: ThinkingLevel | null;
	cwd: string | null;
	preview: string | null;
	/** Set when the session was started by a workflow run. */
	workflow: string | null;
};

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type ModelInfo = {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	contextWindow?: number;
	/** What the model takes as input (`text`, `image`, ...), when the provider says. */
	input?: string[];
};

/** A file the user uploaded, to attach to a message. Uploaded first (`POST /api/uploads`), then sent by `id`. */
export type AttachmentInfo = {
	id: string;
	name: string;
	mimeType: string;
	/** Bytes. */
	size: number;
};

/**
 * What an engine takes besides text. Files whose type matches `inline` go to the model as content (images, PDFs, video,
 * as the engine supports); every other file is still saved on the daemon's machine and given to the engine as a path
 * its tools can open, and small text files are included in the message.
 */
export type MediaSupport = {
	/** MIME types or `type/*` patterns the engine passes to the model natively. */
	inline: string[];
	/** Largest file a message may carry, in bytes. */
	maxFileBytes: number;
};

/** What an app in the chat (MCP Apps) wants the model to know, sent along with the user's next message. */
export type AppContext = { server: string; tool: string; text: string };

/** Data of a user message entry the model got more with than what the user typed: files, and the state of apps. */
export type UserEntryData = { text: string; attachments: AttachmentInfo[]; apps?: AppContext[] };

export type WorkflowInfo = {
	name: string;
	description: string;
	/** JSON Schema of the input, when the workflow declares one. */
	input?: unknown;
	/** Ready-made inputs to start from, shown as one-tap choices in the clients. */
	examples?: { label: string; input: unknown }[];
	/** Its schedule (cron, the daemon's local time) and when it runs next. */
	schedule?: { cron: string; next?: number };
	source: string;
};

export type ToolInfo = {
	name: string;
	description: string;
	source: string;
	/** An MCP tool whose calls an app draws (MCP Apps). */
	app?: true;
};

/**
 * An engine runs a session's turns. `pi` is tiny's own durable agent loop (pi-durable runs every model turn and tool
 * call). The others run an external coding agent (Claude Code today; Codex and others later) in the project folder,
 * with its own tools, skills, MCP servers, and settings, while tiny records the turn into the session's transcript.
 */
export type EngineInfo = {
	id: string;
	name: string;
	/** One or two sentences for the picker: what this engine does and what it can reach. */
	note: string;
	/** Can run turns on this machine now. */
	available: boolean;
	/** Why not, when it is unavailable. */
	reason?: string;
	/** Model providers whose models this engine runs; absent: every provider. */
	modelProviders?: string[];
	/** The engine's own models (agy brings its own); when set, the only ones its chats can pick. */
	models?: ModelInfo[];
	/** Steering a running turn is supported; otherwise a message sent mid-turn waits for the next turn. */
	steer: boolean;
	/** Claude Code: Claude in Chrome is on in its chats unless a chat switches it (`chatChrome`). */
	chrome?: boolean;
	/** `/compact` is supported. */
	compact: boolean;
	/** Workflows can run in its sessions. */
	workflows: boolean;
	/** What it takes besides text. */
	media: MediaSupport;
};

/** `failed` servers are tried again by themselves; `sign-in` waits for the user. */
export type McpServerState = "connecting" | "ready" | "sign-in" | "failed";

/** An MCP server of `mcp.servers` in tiny.yaml. Its tools are known from the last connection even while it is down. */
export type McpServerInfo = {
	name: string;
	description?: string;
	kind: "stdio" | "http";
	/** The URL without query or login, or the program's name. */
	address: string;
	state: McpServerState;
	/** Why it failed. */
	reason?: string;
	tools: number;
	/** On in new chats (`default` in tiny.yaml); each chat switches it in its `pi.agent` (see `chatConnectors`). */
	defaultOn: boolean;
	/** It is connected, but a tool asked for a login, or for more rights than the login has. */
	wantsSignIn?: true;
	/** There is a login for it: kept (encrypted), or forgotten when the daemon stops (no `TINY_MASTER_KEY`). */
	signedIn?: "kept" | "until-restart";
};

/** Everything an MCP server offers, as it says it itself, to read or keep as a file. No settings, login, or secrets. */
export type McpServerExport = {
	name: string;
	address: string;
	exportedAt: string;
	/** False: only what is remembered from the last connection, tools and instructions. */
	connected: boolean;
	protocolVersion?: string;
	serverInfo?: object;
	capabilities?: object;
	instructions?: string;
	tools: object[];
	resources?: object[];
	resourceTemplates?: object[];
	prompts?: object[];
	/** Lists the server has but did not give, with why. */
	missing?: Record<string, string>;
};

/** The login page to open in the browser; null: the stored login still works. */
export type McpSignInStart = { url: string | null };

/**
 * `details` of an MCP tool's result. `view` names the stored result when the tool has an app for it; `signIn`: the call
 * failed because the user must sign in to the server first.
 */
export type McpToolDetails = { mcp: { server: string; tool: string; view?: string; signIn?: true } };

/** What an app may use of the user's device, beyond the page itself (`_meta.ui.permissions`). */
export type McpAppPermission = "camera" | "microphone" | "geolocation" | "clipboardWrite";

/** An app (MCP Apps): the page that its server brings to draw a tool's calls. */
export type McpApp = {
	server: string;
	/** The tool as its server describes it. */
	tool: { name: string; [key: string]: unknown };
	page: {
		/** Where the page is: `/<key>` on the sandbox's port. */
		key: string;
		/** On the daemon's own machine, the page is to be opened under this name in `.localhost`. */
		site: string;
		/** The hosts the page may use. */
		csp: object;
		permissions: McpAppPermission[];
		/** Whether it wants a border and a background around it; absent: no wish. */
		border?: boolean;
	};
};

/** An app with the whole answer of its server (`CallToolResult`). */
export type McpViewData = McpApp & { result: object };

/** What an app may ask of its own server. */
export const MCP_APP_METHODS = [
	"tools/list",
	"tools/call",
	"resources/list",
	"resources/templates/list",
	"resources/read",
] as const;

export type McpAppRequest = {
	method: (typeof MCP_APP_METHODS)[number];
	params: Record<string, unknown>;
	/** The user allowed this call. */
	approved?: boolean;
};

/** The server's answer to an app, or that the user must allow it, or sign in, first. */
export type McpAppAnswer = { result: object } | { ask: true } | { signIn: true };

/** The custom UI beside the chat (docs/design/v2/custom-ui.md). */
export type UIInfo = {
	/** The folder in the assistant, as tiny.yaml names it. */
	folder: string;
	/** Its documents, as keys in a chat's view (`docs["ui.board"]`). */
	docs: string[];
	/** Its actions; `model`: the AI may call it too (as `ui_<name>`). */
	actions: { name: string; model: boolean }[];
	/** It has a view (`index.html`). */
	view: boolean;
	/** Why it is not loaded (or why the last reload failed); null: fine. */
	problem: string | null;
};

/** Run an action of the custom UI in a chat: `POST /api/sessions/:id/act`. */
export type ActRequest = { action: string; args?: unknown };

export type ServerState = {
	projects: ProjectInfo[];
	sessions: SessionInfo[];
	models: ModelInfo[];
	engines: EngineInfo[];
	workflows: WorkflowInfo[];
	tools: ToolInfo[];
	mcp: McpServerInfo[];
	/** The port, on the daemon's host, of the page that MCP views run in; null: none, results are text. */
	sandboxPort: number | null;
	/** The assistant's custom UI (`ui:` in tiny.yaml); null: the standard chat only. */
	ui: UIInfo | null;
	/**
	 * `engine` is the one new chats preselect: the last engine a chat was started with, when still available.
	 * `engineModels` holds the model last used with each engine.
	 */
	defaults: { model: string | null; thinking: ThinkingLevel; engine: string; engineModels: Record<string, string> };
	version: string;
	/** tiny's own version and updates; null: this daemon does not update itself. */
	update: UpdateState | null;
};

/** What an update does, in order. Until `switch`, tiny goes on working. */
export const UPDATE_STEPS = {
	download: "Downloading the new version",
	install: "Installing its packages",
	build: "Building the web app",
	test: "Testing it with a copy of your data",
	wait: "Letting running answers finish",
	switch: "Backing up your data and restarting",
	watch: "Watching the new version",
} as const;

export type UpdateStep = keyof typeof UPDATE_STEPS;

export type UpdateState = {
	/** The commit that runs; null: tiny does not run from a git clone. */
	commit: string | null;
	running: { id: string; from: string; to: string; step: UpdateStep; testOnly?: boolean } | null;
	/** How the last update ended, also one that only tested. */
	last: UpdateResult | null;
};

export type UpdateResult = {
	id: string;
	/** Commits. */
	from: string;
	to: string;
	/** How far it came: only the test (tiny was never stopped), or the switch. */
	stage: "test" | "switch";
	/** False after `switch`: the old version and its data are back. */
	ok: boolean;
	reason?: string;
	at: number;
	/** The database's version before and after, if the test came that far. */
	database?: { from: number; to: number };
};

export type UpdateCommit = { hash: string; title: string; date: string };

/** What a new version would bring: `GET /api/update`. */
export type UpdateInfo = {
	branch: string | null;
	current: UpdateCommit | null;
	/** The newest version; null: tiny is up to date. */
	next: UpdateCommit | null;
	/** What is new, newest first, and how many more there are. */
	commits: UpdateCommit[];
	more: number;
	/** Why tiny cannot update by itself now. */
	blocked?: string;
};

/** A chat that works, and what a restart does to it. */
export type UpdateWork = {
	sessionId: number;
	title: string;
	engine: string;
	text: string;
	/** It goes on by itself after the restart. */
	resumes: boolean;
	/** The restart waits for it to end, for up to 10 minutes. */
	waits: boolean;
};

export type SearchHit = {
	sessionId: number;
	entryId: number;
	title: string;
	snippet: string;
	role: "user" | "assistant";
	at: number;
};

export type DirListing = {
	path: string;
	parent: string | null;
	roots: string[];
	dirs: { name: string; path: string; isProject: boolean }[];
};

export type RunStat = {
	sessionId: number;
	submissionId: number;
	model: string | null;
	status: string;
	reason: string | null;
	startedAt: number;
	endedAt: number;
	durationMs: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
	toolCalls: number;
	turns: number;
};

export type SendMode = "followUp" | "steer";

// ---- WebSocket ----

export type ClientMessage =
	| { t: "hello"; client: "web" | "tui"; name?: string }
	| { t: "subscribe"; sessionId: number; window?: number }
	| { t: "unsubscribe"; sessionId: number }
	| {
			t: "send";
			sessionId: number;
			text: string;
			requestId: string;
			mode?: SendMode;
			/** Upload IDs (`AttachmentInfo.id`). */
			attachments?: string[];
	  }
	| { t: "abort"; sessionId: number }
	| { t: "ping" };

export type ServerMessage =
	| { t: "state"; state: ServerState }
	| { t: "sessions"; sessions: SessionInfo[]; projects: ProjectInfo[] }
	| { t: "view"; sessionId: number; value: ConversationViewValue }
	| { t: "ops"; sessionId: number; ops: DeltaOp[] }
	| { t: "ended"; sessionId: number; reason: string }
	| { t: "error"; message: string; sessionId?: number }
	| {
			t: "registry";
			workflows: WorkflowInfo[];
			tools: ToolInfo[];
			mcp: McpServerInfo[];
			models: ModelInfo[];
			engines: EngineInfo[];
			ui: UIInfo | null;
	  }
	| { t: "update"; update: UpdateState | null }
	| { t: "pong" };

/** A Tiny (pi) session's user message with attachments; its data is `UserEntryData`. */
export const USER_ENTRY_KIND = "tiny.user";

/** Custom entry kinds written by the assistant (never `pi.*`). */
export const ENTRY_KINDS = {
	workflowStarted: "tiny.workflow.started",
	workflowStep: "tiny.workflow.step",
	workflowLog: "tiny.workflow.log",
	workflowRollback: "tiny.workflow.rollback",
	workflowAsk: "tiny.workflow.ask",
	workflowFinished: "tiny.workflow.finished",
} as const;

/**
 * Entries an engine turn writes. Each carries its message in pi-ai's shape in `model`, like `pi.user`,
 * `pi.assistant`, and `pi.tool-result`, so the display, search, and metrics treat both kinds of sessions alike.
 */
export const AGENT_ENTRY_KINDS = {
	user: "tiny.agent.user",
	assistant: "tiny.agent.assistant",
	toolResult: "tiny.agent.tool-result",
	/** Something the engine reported that is not a message: loaded MCP servers, a compaction. */
	notice: "tiny.agent.notice",
	/** What a subagent did, written once it ended (`AgentSubagent`). */
	subagent: "tiny.agent.subagent",
} as const;

export type AgentNoticeData = { level: "info" | "warn" | "error"; text: string };

/**
 * Work of a vendor CLI beside its answer: a command or subagent in the background, or a prompt it runs later; they go
 * on between turns. A subagent the turn waits for is here too, as `foreground`. All but the first three fields are
 * there only when the CLI says so.
 */
export type AgentBackground = {
	id: string;
	kind: "task" | "schedule";
	text: string;
	type?: "agent" | "command";
	/** It ends with the turn. */
	foreground?: true;
	/** The tool call that started it. */
	callId?: string;
	/** Which subagent ("Explore"). */
	agent?: string;
	startedAt?: number;
	/** What it does now, and how many tool calls and tokens it has used. */
	step?: string;
	steps?: number;
	tokens?: number;
	/** It can be stopped by itself (`stopWork`). */
	stoppable?: true;
};

/** One tool call of a subagent; long arguments and results are cut. */
export type AgentStep = {
	id: string;
	name: string;
	args: { [key: string]: JsonLike };
	status: "running" | "done" | "error" | "stopped";
	output: string;
};

/** What a subagent does, by the tool call that started it: live in `AgentLiveData.subagents`, then an entry. */
export type AgentSubagent = {
	callId: string;
	status: "running" | "done" | "error" | "stopped";
	steps: AgentStep[];
	/** Older steps that were left out. */
	dropped?: number;
	/** It ran in the background: its tool call's result says only that it began. */
	background?: true;
	/** What it found, in its own words. */
	report?: string;
};

/** What a vendor CLI asks the user: questions of its own, a plan to approve, or a step that needs permission. */
export type AgentQuestion = {
	id: string;
	title: string;
	/** What it is about, in Markdown: the plan, or the step. */
	detail?: string;
	/** Besides an option, any text is an answer. With `multiSelect`, several options may be picked. */
	questions: {
		question: string;
		header?: string;
		options: { label: string; description?: string }[];
		multiSelect?: boolean;
	}[];
};

/** The view document that carries an engine session's live state, beside pi-durable's `pi.live`. */
export const AGENT_DOC = "tiny.agent";

/** A message sent to steer a running turn, as the user sent it. */
export type SteerInput = {
	id: string;
	prompt: string;
	attachments: (AttachmentInfo & { path: string })[];
	apps: AppContext[];
};

export type AgentLiveData = {
	engine: string;
	/** The engine's own session handle, used to resume its context on the next turn. */
	resume: string | null;
	/** The turn in progress. */
	run: { taskId: number; startedAt: number; turns: number } | null;
	/** Turns waiting for the running one to finish, oldest first. */
	queue: number[];
	/** Sent into the running turn and not taken in by the engine yet. What is left when the turn ends runs next. */
	steering?: SteerInput[];
	/** The assistant message being written: completed blocks and the one streaming in. */
	message: { [key: string]: JsonLike } | null;
	retry: { at: number; error: string } | null;
	/** Why the last turn ended without an answer, until the next one starts. */
	failure: { reason: string; detail?: string } | null;
	/** Spend per `provider/model`, in pi-ai's usage shape, like `pi.usage`. */
	usage: { models: { [key: string]: { [key: string]: JsonLike } } };
	/** Running total the engine reports (Claude Code reports cost cumulatively per session). */
	costSeen: number;
	/** Recent request IDs, so a resent message is not run twice. */
	requests: string[];
	/** Claude in Chrome in this Claude Code chat; absent: the `claude.chrome` setting. */
	chrome?: boolean;
	/** What fills the engine's context, as it reported after its last turn (Claude Code). */
	context?: EngineContext;
	/** What its CLI does beside its answer, turn or no turn; absent: nothing. */
	background?: AgentBackground[];
	/** What the subagents that run now have done, by the tool call that started each. */
	subagents?: { [callId: string]: AgentSubagent };
	/** What it waits for the user to answer. */
	question?: AgentQuestion | null;
};

/** The account an engine's CLI is signed in to, as the CLI reports it (`claude auth status`, `agy usage`). */
export type AccountInfo = {
	signedIn: boolean;
	/** Who: the email or name the CLI reports. */
	who?: string;
	/** The plan, when the CLI says. */
	plan?: string;
	/** Anything else worth knowing: the sign-in method, quotas left, when the login ends. */
	details: { label: string; value: string }[];
	/** How to sign in or switch accounts: a command for a terminal on the daemon's computer. */
	signIn: string;
	/** Why the CLI could not say. */
	error?: string;
};

/** `GET /api/accounts`: each engine's account. MCP logins are in the live state (`McpServerInfo.signedIn`). */
export type AccountsReport = {
	engines: { id: string; name: string; available: boolean; reason?: string; account?: AccountInfo }[];
};

/** An engine's own report of its context: the rows of Claude Code's `/context`. */
export type EngineContext = { total: number; window: number; rows: { label: string; tokens: number }[]; at: number };

/** What a chat's model sees, row by row (`GET /api/sessions/:id/context`). */
export type ContextReport = {
	/**
	 * `estimate`: tiny counted the next request (about four characters a token); `engine`: the engine reported it after
	 * its last turn; `none`: the engine reports nothing, or has not run yet.
	 */
	source: "estimate" | "engine" | "none";
	/** `tools`: the tools a row counts (or, in an engine's own row, those of them tiny gave the chat). */
	rows: { label: string; tokens: number; detail?: string; tools?: ToolSummary[] }[];
	total: number;
	/** The model's context window, when known. */
	window?: number;
	/** What the chat can switch: its MCP servers and its project's instructions file, each with its size when known. */
	switches: ContextSwitch[];
};

/** A tool as people check it: its name as the model sees it, and what it says it does. */
export type ToolSummary = { name: string; description: string };

export type ContextSwitch =
	| { kind: "mcp"; name: string; on: boolean; tokens?: number }
	| { kind: "projectFiles"; name: string; on: boolean; tokens?: number };

/** A change to a session (`PATCH /api/sessions/:id`). */
export type SessionChange = {
	title?: string;
	archived?: boolean;
	pinned?: boolean;
	projectId?: string | null;
	model?: string;
	thinking?: ThinkingLevel;
	/** MCP servers to switch on or off in this chat, by name, from its next turn. */
	connectors?: Record<string, boolean>;
	/** Claude in Chrome, for a Claude Code chat, from its next turn. */
	chrome?: boolean;
	/** The project's instructions file (AGENTS.md, CLAUDE.md) in this chat's context, from its next turn. */
	projectFiles?: boolean;
};

export type WorkflowStartedData = { runId: number; name: string; input: JsonLike };
export type WorkflowStepData = {
	runId: number;
	step: string;
	/**
	 * `running` when a step starts, then `done` or `failed`. During a rollback: `undoing`, then `undone` or
	 * `undo_failed`.
	 */
	status: "running" | "waiting" | "done" | "failed" | "undoing" | "undone" | "undo_failed";
	summary?: string;
	/** Display name when it differs from the step's key (questions show their text). */
	title?: string;
};

/** A workflow asks the user something and waits for the answer. */
export type WorkflowAskData = {
	runId: number;
	key: string;
	question: string;
	/** When set, the answer must be one of these. */
	choices?: string[];
	placeholder?: string;
	/** Epoch ms after which the question expires, when it has a timeout. */
	deadline?: number;
};
export type WorkflowLogData = { runId: number; text: string; level: "info" | "warn" | "error" };
/** Written when a failed or stopped run starts reverting its finished steps. */
export type WorkflowRollbackData = { runId: number; reason: string };

export type WorkflowFinishedData = {
	runId: number;
	name: string;
	status: "completed" | "failed" | "aborted";
	result?: JsonLike;
	error?: string;
	/** Steps whose undo ran after a failure or a stop, newest first. */
	rolledBack?: string[];
};
