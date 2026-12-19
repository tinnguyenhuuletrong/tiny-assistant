# tiny-assistant v2: the plan

Status: **approved as v2, 2026-12-19.** Index: [README.md](README.md). The custom UI spec: [custom-ui.md](custom-ui.md);
the evidence behind each decision: [evidence.md](evidence.md).
Demo of the end state: https://claude.ai/artifact/PH7BXEeTY5CoDR1LmQyxEb (private to the owner).

## 1. The idea, in one picture

tiny is a small library. You write one folder (`assistant/`), run one daemon on your Mac, and reach it from a phone or
a terminal over a VPN (Tailscale).

```text
  you write                    tiny runs                          you use
 +-------------+      +-------------------------------+      +--------------+
 | assistant/  |      |  daemon (Bun, one process)    |      | web app      |
 |  tiny.yaml  | ---> |   sessions, projects, history | <--> | (phone, PWA) |
 |  .env       |      |   Tiny loop + vendor CLIs     |      |              |
 |  SYSTEM.md  |      |   models + accounts           |  VPN | TUI          |
 |  tools/     |      |   connectors (MCP)            | <--> | (any machine)|
 |  workflows/ |      |   jobs (workflows)            |      +--------------+
 |  ui: canvas |      |   one custom UI per assistant |      chat + your UI;
 +-------------+      |   SQLite: everything durable  |      yours sit beside it
                      +-------------------------------+
```

Principles (they decide every question below):

1. **Minimal.** Only what is needed to work. Say no often; add later when a real use asks for it.
2. **Clear: state -> view, all durable.** All state is in pi-durable (SQLite). Every screen (web, phone, TUI) is a
   function of that state. tiny's own `app_*` tables are only the index (lists of chats and projects, logins).
3. **No over-engineering.** The smallest thing that works, then stop.

What follows from them:

- **Transparent context.** What the model sees, you can see. Nothing is added to its context behind your back.
- **Few tools, short prompt by default.** You add more on purpose.
- **Subscriptions first, macOS first.** Personal use, on the plans you pay for, on your Mac. Linux later.
- **Chat is one app.** An app is documents, actions, and a view (section 9). Chat is the first one, built the same way.
- **Third parties live in boxes.** Claude Code and agy change without notice: each in its own folder behind one
  interface, so an update touches one folder.

## 2. Decisions (2026-12-19)

| #   | Question                         | Decision                                                                                        |
| --- | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   | How many ways to run a chat      | **Two kinds, no middle.** A: Tiny loop, we control all. B: a vendor CLI runs itself             |
| 2   | Claude Code (kind B)             | Minimal setup only. We give: connectors (MCP), input (also mid-turn), resume. We capture output |
| 3   | agy (Antigravity CLI)            | **Yes, kind B**, the same way as Claude Code                                                    |
| 4   | Code layout                      | One module per vendor CLI in `vendors/`, all behind **one interface**                           |
| 5   | MCP servers on/off per chat      | Yes                                                                                             |
| 6   | One Accounts page for all logins | Yes                                                                                             |
| 7   | Linux service (systemd)          | Not now. macOS (launchd) is first-class                                                         |
| 8   | Only a chat app?                 | No. One **custom UI** per assistant (`ui:` in tiny.yaml), beside the chat                       |

## 3. Fact check: target vs today

Checked in the code on 2026-12-19 (commit `8468da3`).

| Target                         | Today  | Evidence / gap                                                                            |
| ------------------------------ | ------ | ----------------------------------------------------------------------------------------- |
| Durable (survive restart)      | yes    | pi-durable; Tiny turns resume mid-turn. Claude Code turns end `interrupted` (not rerun)   |
| TUI + web, in sync             | yes    | one WebSocket, Chord delta ops, same `@tiny/core` client                                  |
| Auto restart on macOS          | yes    | launchd (`scripts/launchd.ts`)                                                            |
| Workflows (steps, undo, ask)   | yes    | `workflows.ts`, sagas, `ctx.ask()`                                                        |
| Scheduled jobs                 | half   | runs are durable, but **nothing starts them on a schedule** (`daily-brief` needs a click) |
| Many projects, many sessions   | yes    | `app_projects` (name + folder), sessions, search                                          |
| History, no auto injection     | yes    | no memory across sessions. History is pulled (search), never pushed                       |
| Context easy and transparent   | **no** | 3 things are added on their own, see section 6                                            |
| Minimal tools + prompt default | half   | Tiny loop: yes. **Claude Code chats load your whole setup**, ~28k tokens                  |
| Many model options             | yes    | pi-ai: ~40 providers with API keys in `.env`                                              |
| Subscriptions                  | half   | Claude only. pi-ai can log in to ChatGPT/Codex and Copilot, **tiny has no UI**. No agy    |
| MCP shared by every chat       | yes    | one connection per server, both kinds, OAuth, apps in the web app                         |
| MCP picked per chat            | **no** | every chat gets every server's tools                                                      |
| Mid-turn messages (B)          | **no** | Claude Code chats queue them; the POC shows they can steer (section 4.3)                  |

## 4. The two kinds

### 4.1 Pictures

```text
 KIND A: TINY LOOP  ("we control")              KIND B: VENDOR CLI  ("it runs itself")   
 ---------------------------------              ------------------------------------------
 tiny (pi-durable) owns:                        the vendor CLI owns:
   history, context, prompt, tools,               its loop, history, context, tools,
   compaction, durability, workflows              compaction, its own login
          |                                     tiny gives it:
          v                                       connectors (our MCP servers), messages
 any model provider (pi-ai)                       (also mid-turn), the session id to resume
   - Claude subscription (claude -p)            tiny takes from it:
   - API keys (OpenAI, Google, ...)               a stream of events -> transcript, live view,
   - later: ChatGPT, Copilot logins               search, usage
                                                          |
                                                 +--------+--------+
                                                 v                 v
                                            Claude Code          agy
                                            (Agent SDK)          (ACP)
```

A **vendor CLI** is an official coding agent of an AI provider (Anthropic's Claude Code, Google's agy) that tiny
plugs in as an outside tool; tiny does not own it. The name problem of today goes away: "Claude Code" is a **vendor
CLI** (kind B). "Claude (subscription)" is a **model**
for kind A. In `tiny.yaml` they get their own keys (old keys keep working, with a hint):

```yaml
models:
  accounts: [claude] # was providers: [claude-code]; the provider id stays inside
vendors: [claude-code, agy] # was engines: [claude-code]
```

### 4.2 POC: what each one sends

Scripts: `poc/` (POC scratch, not in the repo) (`poc.ts`, `poc2.ts`, `acp.ts`, `steer-cc.ts`,
`steer-agy.ts`). One message, "Reply with exactly: OK". Claude Code 2.1.353 on `claude-haiku-5-5`, agy 1.6.0/1.6.1
on `gemini-4-carbon-low`.

| Way                                                        | Context sent | Tools | First reply |
| ---------------------------------------------------------- | -----------: | ----: | ----------: |
| A. Tiny loop + Claude (subscription)                       |     1.1k tok |     4 |       2.4 s |
| Claude Code as tiny runs it today (your full setup)        |    28.6k tok |    48 |       9.4 s |
| **B. Claude Code, minimal** (own prompt, 4 tools, our MCP) |     4.1k tok |     4 |       3.2 s |
| **B. agy** (print mode)                                    |     9.4k tok |    60 |       3.8 s |
| B. agy over ACP, a turn that calls our MCP tool            |      12k tok |       |      13.7 s |

- Claude Code can be made small. It cannot go below ~4k: 6 built-in plugins load whatever the SDK says.
- agy we cannot make small from outside: it always brings its ~60 tools. ACP lets us **append** to its system prompt,
  not replace it. That is fine for kind B: the vendor CLI runs itself.
- agy also offers Claude Opus/Sonnet 5.5 and GPT models, on the Google plan's own quota (`agy usage`). One more
  subscription route.

### 4.3 POC: can tiny do what kind B needs?

| Need                           | Claude Code (Agent SDK)                                                             | agy (ACP: `agy acp`)                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Our MCP servers, per session   | yes, in-process servers (today)                                                     | **yes**: `session/new` takes stdio or http servers. Both tested: it called our `echo` |
| Nothing written to user config | yes (`strictMcpConfig`)                                                             | yes for config. It caches tool schemas in `~/.gemini/antigravity-cli/mcp/<name>/`     |
| Stream output                  | yes (SDK messages)                                                                  | yes: `session/update` (text chunks, tool calls with ids, usage)                       |
| Message mid-turn (steer)       | **yes**: streaming input. Tested: the message got into the running turn, one result | **yes**: a second `session/prompt` ends the first and goes on with both asks          |
| Resume after daemon restart    | yes (`resume: <id>`)                                                                | **yes**: `session/load` from a new process; it replays history as updates             |
| Pick model                     | yes                                                                                 | yes: `session/new` lists them, `session/set_model`                                    |
| Usage                          | tokens + list cost                                                                  | tokens per turn + context used/size (no cost: plan quota)                             |
| Login                          | `claude auth login`                                                                 | `agy login`; ACP also lists auth methods                                              |
| Permission questions           | bypass                                                                              | always allow (it ran a shell command without asking in the POC)                       |
| Crash mid-turn                 | turn ends `interrupted`, next message goes on                                       | the same                                                                              |

Why ACP for agy and not print mode (`agy -p --output-format stream-json`): print mode works (events, resume, tool
steps), but it reads MCP servers only from the user's own config, so per-chat connectors would mean editing your
`mcp_config.json`. ACP takes them per session. ACP is also an open standard, so the same client could run other
vendor CLIs later.

## 5. Code: one module per vendor CLI

Why `vendors/`: these are not our agents, they are the providers' own tools, and they change without notice.
The folder name says so.

Rule: **only a vendor's own folder imports its package or speaks its wire format.** Everything else sees our types.
Today the vendor code is already in few places (`engines/claude-code.ts`, `mcp/bridge.ts`, `models.ts`,
`telemetry.ts`), so this is mostly a move.

```text
 apps/server/src/
   loop/                 kind A: the Tiny loop on pi-durable (ours: prompt, tools, compaction)
   vendors/              kind B: one folder per vendor CLI (theirs)
     types.ts            the one interface (below) + TurnEvent (as today)
     registry.ts         which vendors are on, availability, defaults
     turn.ts             the durable turn task (today agent.ts): same for every vendor
     claude-code/
       index.ts          implements Vendor
       sdk.ts            the ONLY file that imports @anthropic-ai/claude-agent-sdk
       translate.ts      SDK messages -> TurnEvent
       connectors.ts     our MCP -> in-process SDK servers (today mcp/bridge.ts)
       telemetry.ts      Claude Code's OTEL settings (today telemetry.ts)
       fixtures/         recorded streams, for tests
       NOTES.md          tested version, quirks seen
     agy/
       index.ts          implements Vendor
       acp.ts            ACP client: JSON-RPC over the stdio of `agy acp`
       translate.ts      ACP updates -> TurnEvent
       connectors.ts     our MCP for agy: a loopback HTTP endpoint per session
       fixtures/
       NOTES.md
   models/
     index.ts            pi-ai registry (today models.ts)
     claude-sub/         the ONLY place that imports pi-claude-code
     accounts.ts         logins for model providers (section 8)
   connectors/           today mcp/ (unchanged inside, minus bridge.ts)
   context/              prompt.ts + context view + compaction policy
   sessions/             service.ts split: sessions, projects, feeds, search
   jobs/                 workflows.ts + schedule
   ui.ts                 loads the custom UI: documents, actions as tools, last-seen, /ui/ files (section 9)
```

### 5.1 The one interface

Close to today's `Engine`, with input that can arrive mid-turn and a check of what is installed:

```ts
interface Vendor {
	id: string; // "claude-code", "agy"
	name: string;
	testedVersion: string; // the CLI version our fixtures come from
	can: { steer: boolean; resume: boolean; compact: boolean; media: string[] };
	check(): Promise<{ ok: boolean; version?: string; account?: string; reason?: string }>; // installed + logged in
	models(): Promise<ModelInfo[]>;
	open(s: {
		cwd: string;
		resume: string | null; // the vendor CLI's own session id
		model: string | null;
		connectors: Connector[]; // the MCP servers on for this chat
		system: string; // tiny's short note, appended where the vendor allows
	}): VendorSession;
}

interface VendorSession {
	send(message: UserInput): void; // the first message, or one mid-turn (steer)
	events: AsyncIterable<TurnEvent>; // session id, partial, assistant, toolResult, notice, done (as today)
	compact?(): Promise<void>;
	stop(): Promise<void>;
}
```

`turn.ts`, the clients, search, and metrics only know `Vendor` and `TurnEvent`. A new vendor CLI (Codex, Gemini CLI, ...)
is a new folder.

### 5.2 When a third party changes

```text
  claude / agy update themselves
            |
  daemon start: check() reads the version
            |
     same as testedVersion? --yes--> nothing to do
            | no
            v
  notice in the chat: "agy 1.7.0 is newer than tested 1.6.1"   (does not block)
            |
  make smoke VENDOR=agy  -> runs a short live session, saves new fixtures
            |
  bun test               -> replays every fixture through translate.ts
            |
  a diff in one folder: vendors/agy/
```

- **Fixtures, not live calls, in `bun test`.** Each vendor keeps a few recorded streams (text, a tool call, an MCP
  call, a mid-turn message, a resume). Tests replay them through `translate.ts`. No model, no cost (as CLAUDE.md asks).
- **A smoke script per vendor** for the live check; it also refreshes the fixtures.
- **Tolerant translators.** An unknown event becomes a `notice`, never a crash, so a new CLI version degrades the view
  instead of breaking the chat.
- **Pin what we can.** npm packages are pinned (Agent SDK `0.3.348` today). CLIs update themselves; `check()` catches it.

## 6. Context: what you see is what is sent (kind A)

### 6.1 Today

```text
 request = preamble                (fixed, short)            ok
         + SYSTEM.md               (you wrote it)            ok
         + environment             (date, OS, folder)        ok
         + AGENTS.md / CLAUDE.md   of the project            ADDED ON ITS OWN
         + tools: 4 + yours + EVERY MCP server's tools       ADDED ON ITS OWN
         + history, summarized when near full                SUMMARIZED ON ITS OWN
         + app notes (MCP apps)    shown under your message  ok
```

Facts: `prompt.ts` reads the project file; `service.ts` installs every MCP server for every chat; pi-durable has
automatic compaction on by default (`DEFAULT_COMPACTION_POLICY.enabled: true`) and tiny does not change it.

### 6.2 Proposal

- **A context view.** Web: a "Context" panel per chat. TUI: `/context`. One row per block, with its size:

  ```text
   Context of "fix login bug"            12.4k / 200k tokens
   ----------------------------------------------------------
   preamble                      320
   SYSTEM.md                     410    [edit]
   environment                    90
   project: AGENTS.md          2,100    [off]
   tools (6)                   1,900    read write edit bash clock web_fetch
   connectors                      0    [+ add]
   history: 24 messages        7,600    [compact now]
  ```

  pi-durable already stores each section and tool change as an entry, so this is reading, not new state.
- **Project files are on, as a row.** AGENTS.md / CLAUDE.md are added, listed in the context view with their size and a
  switch per project.
- **Compaction on, never silent.** pi-durable compacts when the context is full (its default), and every compaction
  shows in the chat as a message: when, how many tokens before and after, and the summary that replaced the old turns.
- **History stays pulled, never pushed.** No memory is added across chats.
- **Kind B:** the context is the vendor CLI's. tiny shows what it reports: tokens used / window size (agy sends both),
  and the first-turn notice of what loaded.

## 7. Connectors (MCP) on/off per chat

```text
  tiny.yaml                       each chat (Tiny, Claude Code, agy)
  mcp.servers:                    [+] connectors
    github     default: off  -->   [x] tiny-eye
    tiny-eye   default: on         [ ] github
```

- A `default` flag per server; a toggle in the chat (web: the `+` menu, TUI: `/mcp on|off`). Off: its tools are not
  offered. A change applies from the next turn.
- How each kind gets them: Tiny loop: pi-durable extensions (today). Claude Code: in-process SDK servers (today).
  agy: one MCP endpoint per chat on the main server, behind the login checks, with a token per agy process. Every
  call still goes through our one connection per server, so sign-in, apps, and logs work the same.

## 8. Accounts: one page for every login

```text
  Accounts  (web: settings, TUI: /accounts)
  -------------------------------------------------------------------
  Claude        claude CLI         logged in     5h: 80% left   [check]
  agy           Google account     logged in     week: 69% left [check]
  ChatGPT       Plus/Pro           not set                      [sign in]
  Copilot                          not set                      [sign in]
  OpenRouter    API key in .env    ok
  -------------------------------------------------------------------
  MCP: tiny-eye                    signed in                    [sign out]
```

- Logins that a CLI owns (Claude, agy) stay in that CLI: tiny shows the state (`claude auth status`, `agy usage`) and
  tells you the command to run. tiny never copies their tokens.
- Logins that tiny owns (ChatGPT/Codex, Copilot through pi-ai's OAuth flows, and MCP servers) are kept encrypted in
  one table with `TINY_MASTER_KEY`, as MCP logins are today.

## 9. A custom UI beside the chat

Full spec: **[custom-ui.md](custom-ui.md)**.

An assistant has the standard chat and may declare **one custom UI** in `tiny.yaml` (`ui: canvas`). The UI is
documents, actions, and a view. Documents (pi-durable, per chat) hold all its state. Actions are the only way to
change them: you call them from the view, the AI calls them as tools (`ui_*`, in every kind of chat). The view is plain
HTML, CSS and JS in a frame beside the chat, a function of the documents.

```text
 assistant/tiny.yaml          ui: canvas
 assistant/canvas/
   state.ts      documents and actions   (required)
   index.html    the view: plain HTML + view.js + view.css, using /tiny.css and /tiny.js
```

## 10. Running it

| Need                 | Proposal                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Auto restart (macOS) | keep launchd. `make service-install` also checks that `claude` / `agy` are on launchd's PATH      |
| Jobs on a schedule   | `schedule: "0 8 * * 1-5"` on a workflow. A missed run (Mac asleep) runs once on wake, not N times |
| Reach it             | loopback + tailnet only, `tailscale serve` for HTTPS. "VPN first" at the top of the README        |
| Linux                | later                                                                                             |

## 11. Steps

Behaviour first: each step ends with `make check` green and something to try. Folders are split when a step needs
it (the vendor folders with agy, step 3), not up front.

| #   | Step                                                                                                                  | Size  |
| --- | --------------------------------------------------------------------------------------------------------------------- | ----- |
| 1   | Custom UI: documents and actions on the Tiny loop, `ui_read`, last-seen, `POST /act` (faux tests)                     | mid   |
| 2   | Custom UI: the view (`/ui/`, `/tiny.css`, `/tiny.js`, the frame beside the chat), example `canvas/`                   | mid   |
| 3   | agy over ACP as a vendor (always allow, mid-turn input, resume, Stop kills it); split `vendors/`                      | mid   |
| 4   | UI tools in vendor chats: agy MCP endpoint (per chat name, per process token), Claude Code in-process; file arguments | mid   |
| 5   | The demo: a canvas with images made by agy, with a running timer                                                      | small |
| 6   | Claude Code minimal setup, mid-turn input through streaming input, recorded fixtures                                  | small |
| 7   | Connectors on/off per chat (all three kinds)                                                                          | mid   |
| 8   | Context view; compaction on and shown; project files as a row                                                         | mid   |
| 9   | Accounts status page; names ("Claude (subscription)" vs "Claude Code")                                                | small |
| 10  | Workflow `schedule`                                                                                                   | small |
| 11  | The chat rebuilt as a native UI; then remove React, Tailwind and Vite                                                 | large |

### Status

All eleven steps are built (branch `v2`). What is different from the table:

- The demo has no running timer and the view no refresh button: a view redraws on every change, so neither was needed.
- The user guide for custom UIs is [docs/custom-ui.md](../../custom-ui.md); this folder keeps the reasons.
- Step 7: a chat switches an MCP server off by leaving its extension (`mcp:<server>`) out of the chat's `pi.agent`, so
  the switch is durable and in every client's view without new state. Claude in Chrome is a switch in `tiny.agent`.
- Step 8: the project's file is its own extension (`tiny-project-files`), switched the same way. Tiny chats count
  their context from pi-durable's next request; Claude Code reports its own (`getContextUsage`) after each turn.
- Step 10: when each scheduled workflow last ran is kept in `app_meta`, checked every 30 seconds, not a sleeping
  pi-durable task: a task would have to start a run (a new session) from a phase and follow every reload of the
  workflow files. The runs themselves are ordinary durable workflow runs.
- Step 11: `lib/dom.ts` (an element helper, a keyed list sync, a scope for cleanups) is all the framework there is;
  CSS is one plain file per part of the app on tiny.css's variables; `build.ts` bundles with Bun.

## 12. Not doing

- A middle kind (tiny's prompt and tools inside a vendor CLI). A or B, nothing between.
- Our own memory system, RAG, or vector store.
- Multi-user, teams, roles. One person, one daemon.
- Linux service, for now.
- More vendor CLIs (Codex, Gemini CLI, ...) before agy works. The interface and the ACP client keep the door open.
- Public internet exposure. VPN only.
- Server code inside apps (custom routes, own processes). An app's work is workflows and tools.
- An app store or sharing apps with others. Your apps are yours, in your folder.

## 13. Decided (2026-12-19)

| Question                                      | Decision                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------- |
| Project files in the Tiny loop                | on, as a row in the context view with a switch                         |
| Compaction in the Tiny loop                   | on (pi-durable's default), always shown as a message in the chat       |
| Claude Code's Chrome tools                    | off by default, a switch per chat                                      |
| Permissions in vendor CLIs (agy, Claude Code) | always allow (agy runs shell commands without asking: seen in the POC) |
| Logins tiny owns itself                       | none for now; the Accounts page shows the claude and agy CLIs' status  |
| First custom UI                               | a canvas with images made by agy; an agy chat drives it                |
| The rest                                      | [evidence.md](evidence.md) section 3 (D1-D9)                           |
