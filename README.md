# tiny-assistant

A tiny, self-hosted personal AI assistant. One daemon on your own machine (a Mac mini, say) runs every conversation on
[pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable); a rich web app (for your phone, over
Tailscale) and a Claude Code-style terminal client connect to it and stay in sync.

**Ask from the web app.** A new chat in a project folder: the agent reads the code, edits it, runs it, and streams
every step. ([MP4](docs/media/web-demo.mp4))

![Web app demo: a coding task in a project, streamed with its tool calls](docs/media/web-demo.gif)

**Same session, two clients.** A question typed in the terminal streams into the phone at the same time; a follow-up
sent from the phone appears in the terminal. ([MP4](docs/media/sync-demo.mp4))

![Sync demo: the TUI and the phone web app following one session](docs/media/sync-demo.gif)

## Features

- **Durable by default.** Every model turn, tool call, and workflow step is committed to SQLite before anything is
  shown. Restart the daemon mid-answer and the work picks up where it stopped.
- **Your Claude subscription.** Models run through the official `claude` CLI via
  [pi-claude-code](https://github.com/earendil-works/pi-claude-code), so it uses your Pro/Max plan. Other providers
  (OpenAI, Anthropic API, Google, OpenRouter, ...) plug in through pi-ai.
- **Code-driven tools and workflows.** Drop TypeScript files into `assistant/`; the daemon hot-reloads them.
- **Workflows that can undo and ask.** Steps are checkpointed; give them an `undo` and a failed or stopped run reverts
  itself (a saga). `ctx.ask()` pauses a run until you answer, for as long as it takes. Every run is drawn live.
- **Sessions and projects.** Start a chat, point it at a project folder, switch between sessions, search everything.
- **Images and files.** Paste (Ctrl/Cmd+V), drop, or attach images and files in the web app and the TUI. Each
  engine gets what it takes natively (Claude Code: images and PDFs), text files and PDF text in the message, and the
  path of everything else.
- **Pick the engine per chat.** Run a chat on tiny's own durable loop, or on Claude Code itself in the project, with
  your skills, plugins, hooks, MCP servers, and Claude in Chrome. Either way the session is stored, searchable, and
  streamed to every client.
- **One API.** REST + one WebSocket. The web app and the TUI use the same typed client (`@tiny/core`).
- **Logs you can analyze.** Transcripts, per-run tokens, cost, duration, and tool calls live in one SQLite file.
- **Observable.** One setting sends Claude Code's OpenTelemetry (metrics, events, traces) to your backend, tagged
  with the tiny session that ran it.

## How it fits together

```
 phone / laptop browser ─┐                       ┌─ pi-durable Harness ── claude -p (your subscription)
                         ├─ HTTPS (tailscale) ─┐ │   ├─ built-in tools: read, write, edit, bash
 tiny TUI (any machine) ─┘    REST + WebSocket ├─┤   ├─ assistant/tools/*.ts      (hot reload)
                                               │ │   └─ assistant/workflows/*.ts  (durable tasks)
                                daemon (Bun) ──┘ └─ SQLite: transcripts, tasks, sessions, search, run metrics
```

## Requirements

- [Bun](https://bun.sh) ≥ 1.3
- [Claude Code](https://code.claude.com) on your `PATH`, logged in to your subscription: `claude auth login`
- Optional: [Tailscale](https://tailscale.com) to reach the daemon from your phone

## Quick start

```sh
git clone https://github.com/tinnguyenhuuletrong/tiny-assistant.git && cd tiny-assistant
make install
cp -R examples/basic assistant   # your assistant: the standard chat (or examples/canvas: a custom UI beside it)
make start            # builds the web app, starts the daemon on http://127.0.0.1:7777
make tui              # in another terminal
```

Open <http://127.0.0.1:7777>, or run the TUI.

### On your Mac mini, reachable from your phone

```sh
cp examples/basic/tiny.example.yaml assistant/tiny.yaml  # optional: settings
make service-install  # launchd: starts at login, restarts if it dies; logs: make logs
make tailscale-serve  # https://<mac-mini>.<tailnet>.ts.net -> the daemon
```

On the phone, open the tailnet URL and use "Add to Home Screen". Only loopback and tailnet addresses may connect; set
`access.allowedLogins` to restrict it to your Tailscale identity (other tailnet clients then need the token), or
`TINY_TOKEN` (in `.env`, at least 16 characters) for a shared secret. Browsers may only make changes from the daemon's
own address (or `server.publicUrl`), and only this machine's own names reach it: add another name to
`access.allowedHosts`. `limits.dailyUsd` stops new messages and workflows once a day's runs cost that much.

### The TUI from any machine

The daemon serves the TUI as one file:

```sh
curl -fsSL https://<mac-mini>.<tailnet>.ts.net/tui.js -o tiny.js
bun tiny.js https://<mac-mini>.<tailnet>.ts.net
```

In the TUI: type to chat, `/` for commands (`/new`, `/sessions`, `/project`, `/model`, `/run`, `/answer`, `/compact`,
...), `ctrl+p` switches sessions, `ctrl+o` expands tool output and thinking, `esc` stops a run. When a workflow in any
session asks you something, the TUI rings, the footer shows `? N questions waiting for you`, and `ctrl+g` jumps there.

## Your assistant folder

`assistant/` is your project, kept out of git; everything else in this repo is the library that runs it. Start from an
example in `examples/`:

| Example                     | What it is                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| [`basic`](examples/basic)   | the standard chat, with example tools and workflows; its `tiny.example.yaml` lists every setting |
| [`canvas`](examples/canvas) | a custom UI beside the chat: a board of notes that you and the AI both edit                      |

```text
assistant/
  tiny.yaml     settings (copy tiny.example.yaml, which lists every default)
  .env          secrets: TINY_TOKEN, TINY_MASTER_KEY, model provider keys, anything tiny.yaml uses as ${NAME}
  SYSTEM.md     extra instructions for every chat
  tools/        your tools
  workflows/    your workflows
  canvas/       optional, named by `ui:` in tiny.yaml: a custom UI (state.ts, index.html)
```

Everything in it is optional. Tools, workflows, and `SYSTEM.md` reload as you edit; `tiny.yaml` and `.env` (both kept
out of git) are read at start, so restart the daemon after changing them. A mistake (an unknown key, a wrong type, a
`${NAME}` that is not set) stops the start with the path of every problem. Settings that used to be `TINY_*` variables
are refused with their new place.

To keep the folder somewhere else, such as a git repo of its own, start the daemon with
`TINY_ASSISTANT_DIR=~/my-assistant`. Your tools and workflows import `tiny-assistant/define`, which the daemon provides:
the folder needs no `node_modules`, unless your own code uses npm packages (`bun add` them there).

## Engines

The engine runs a chat's turns. Pick it when you start a chat (the web app's **Run with** picker, `/engine` in the TUI);
each choice shows a note on what it does. The engine and model a chat starts with become the defaults for the next one.

| Engine          | What runs a turn                                                                                                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tiny** (`pi`) | tiny's own loop on pi-durable. Every model turn and tool call is a durable task that picks up after a restart. Uses tiny's tools and workflows, and any model provider.                                                                                                                                                                     |
| **Claude Code** | Claude Code itself, through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), in the project folder, set up the way `claude` starts there: user, project, and local settings, so CLAUDE.md, skills, plugins, hooks, MCP servers, and permission rules load. Claude in Chrome is on, and permissions are bypassed. |

A Claude Code chat keeps Claude Code's own session and resumes it on every message. tiny records each turn into the
pi-durable session as it happens: messages, tool calls and results, usage and cost. So search, run metrics, Stop, and
the live view work as for any chat. The first turn notes what Claude Code loaded (version, model, tools, MCP servers,
skills).

What differs from a Tiny chat:

- **Durability.** Each finished message and tool result is committed as it arrives. If the daemon dies mid-turn, the
  turn ends `interrupted` and is not rerun, because its tools may already have changed files. Your next message
  continues Claude Code's session where it stopped.
- **Mid-turn messages.** Messages you send during a turn queue and run next (no steering).
- **Context.** `/compact` asks Claude Code to compact. `/reset` starts a new Claude Code session; the transcript stays.
- **Workflows.** They run in Tiny chats only.

Settings (`tiny.yaml`): `engines` (default `[claude-code]`; `[]` for Tiny only), `claude.permissionMode` (default
`bypassPermissions`), `claude.chrome` (`on`, `off`, `settings`), `claude.command`. The CLI uses your Claude login:
`ANTHROPIC_API_KEY` is dropped unless `claude.useApiKey` is `true`.

### Monitoring Claude Code (OpenTelemetry)

Set `claude.telemetry` to an OTLP/HTTP endpoint and Claude Code exports its own
[telemetry](https://code.claude.com/docs/en/monitoring-usage) there, from both ways tiny runs it: Claude Code chats
(the Agent SDK) and Tiny chats on a `claude-code/...` model (the `claude -p` calls of pi-claude-code). Metrics (tokens,
cost, active time, lines of code), events (prompts, API requests and errors, tool decisions and results, hooks, MCP
connections), and traces (model requests and tool calls, with their durations).

```yaml
claude:
  telemetry:
    endpoint: http://127.0.0.1:7070 # e.g. tiny-eye, an OpenTelemetry Collector, Grafana Alloy, ...
    content: false # true also exports prompt and response text, tool arguments (Bash commands, file paths), and tool output
```

tiny sets the `OTEL_*` variables: OTLP over HTTP (protobuf), metrics as cumulative counters (what Prometheus-style
backends store; Claude Code defaults to delta), every signal exported each second (the
[Agent SDK advice](https://code.claude.com/docs/en/agent-sdk/observability) for short-lived processes). Any `OTEL_*`
or `CLAUDE_CODE_*` variable you set in `.env` yourself wins; `OTEL_RESOURCE_ATTRIBUTES` is extended. Resource tags:

| Path              | Tags                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| Claude Code chats | `tiny.engine=claude-code`, `tiny.session.id`, `tiny.project`, a fresh `service.instance.id` per turn |
| Tiny chats        | `tiny.engine=pi` (set in the daemon's environment at start, so tools' programs inherit `OTEL_*` too) |

Every turn (Claude Code) or model call (Tiny) is its own `claude` process whose counters start at zero, and a short
one exports once, at exit: the last value of each process's series (`service.instance.id`, or Claude Code's
`session.id` for Tiny chats) is what it used, so sum `max_over_time` per process rather than `rate`. Without
`content: true`, prompts and tool details stay out, as in Claude Code. Claude Code still adds your
account's identity attributes (user id, email, organization), so send it only somewhere you trust.

Limits seen with Claude Code 2.1.330: Claude Code chats don't export the `claude_code.interaction` root span, so each
model request and tool call is its own trace (`TRACEPARENT` is not applied either); and pi-claude-code may stop a
worker before it flushes, so Tiny chats' numbers can be incomplete.

[tiny-eye's machine example](https://github.com/tinnguyenhuuletrong/tiny-eye/tree/main/examples/machine) has a
Claude Code dashboard for this: cost and tokens per engine and tiny session, tool calls by tool, model latency, the
slowest steps as traces, and the events.

**Adding an engine** (Codex, Antigravity, ...): implement `Engine` from
[`apps/server/src/engines/types.ts`](apps/server/src/engines/types.ts) and list it in `createEngines`
([`engines/index.ts`](apps/server/src/engines/index.ts)). An engine has an id, a name, a note, the model providers it
runs, an availability check, and `run(turn)`, which streams `session`, `partial`, `assistant`, `toolResult`, `retry`,
`notice`, and `done` events. The durable turn task ([`agent.ts`](apps/server/src/agent.ts)) and the clients do the rest.

## Attachments

Attach files to any message, in either engine:

- **Web app.** Paste with Ctrl/Cmd+V (a screenshot, an image copied in a browser, files copied in Finder), drop files
  on the message box, or use the paperclip. Files upload as soon as you add them; a message can be files alone.
- **TUI.** Ctrl+V attaches the clipboard's image (or files copied in Finder). Dragging files into the terminal attaches
  them instead of typing their paths. `/attach <path…>` attaches by path; `/detach` drops them. (Clipboard: macOS
  through `osascript`, Linux through `wl-paste` or `xclip`.)

What the model gets depends on the engine. Each engine declares the file types it takes natively (`media.inline`):

| Engine      | Given to the model                                              |
| ----------- | --------------------------------------------------------------- |
| Tiny (pi)   | images (when the chat's model takes images); PDFs as their text |
| Claude Code | images and PDFs                                                 |

Every other file still reaches it. Small text files (Markdown, code, CSV, JSON, ...; up to 64 KB) are included in the
message, and so is the text of a PDF the engine does not take natively: pi-ai messages carry only text and images, so a
Tiny chat reads PDFs this way, with any model (page by page, up to 100,000 characters). A scanned PDF has no text to
extract, and the model is told so. Every file is also listed with its path on the daemon's machine, so the engine's
tools can open it. Images are resized
to fit the model's limits (2000×2000, under 5 MB). Files are kept under `~/.tiny-assistant/uploads`; the limit per file
is `uploads.maxMb` (default 30). A new engine (Codex, Antigravity with video, ...) only declares its
`media.inline` and builds content from the prepared attachments it is given.

## MCP servers

List MCP servers in `assistant/tiny.yaml`, in the usual `mcpServers` format, and every chat can use their tools, in Tiny
and in Claude Code chats alike:

```yaml
mcp:
  servers:
    tiny-eye:
      url: http://127.0.0.1:7070/mcp
    github:
      command: npx
      args: [-y, some-github-mcp-server]
      env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } # from .env
```

The daemon keeps one connection per server, shared by all chats, and reconnects a lost one by itself. "MCP servers" in the
web app's sidebar and `/mcp` in the TUI show how each is doing. Tools are named `mcp__<server>__<tool>`.
To read or keep everything a server offers (tools with their inputs, resources, prompts, instructions), download it as
JSON: the arrow next to the server in the web app, or `/mcp <server> json` in the TUI. It has no settings or logins.

- **Secrets.** A local server gets basic variables (`PATH`, `HOME`, ...) and its own `env`, nothing else. The commands
  agents run do not get the variables of `.env` either; Claude Code keeps the ones it reads itself (`ANTHROPIC_*`,
  `CLAUDE_*`, `OTEL_*`, `AWS_*`). Your own tools and workflows see them all.
- **The same server in Claude Code.** Claude Code chats also load the servers Claude Code is set up with: `.mcp.json`,
  your user settings, plugins, connectors. When one of them is also in `tiny.yaml`, the chat warns you and says how to
  remove the copy.
- **Apps.** A server can bring pages for its tools: charts, maps, forms ([MCP Apps](https://modelcontextprotocol.io),
  version 2026-01-26). The web app shows them in the chat, see [Apps](#apps-in-the-chat); the TUI shows
  the text, and a link that opens the app in the web app.
- **Sign-in.** See [Signing in to a server](#signing-in-to-a-server).
- **After a restart**, a Tiny chat that was cut off in a tool call goes on: the tools are remembered, and calls wait for the
  connection. Only tools the server marks as read-only run again.

### Signing in to a server

Servers differ in how they let tiny in. Look at what yours accepts:

| The server takes                          | In the server's entry in `tiny.yaml`                        |
| ----------------------------------------- | ----------------------------------------------------------- |
| apps that register themselves (DCR)       | nothing                                                     |
| the address of a metadata document (CIMD) | nothing, or `oauth: { clientRegistration: cimd }` to insist |
| a client ID, perhaps with a secret        | `oauth: { clientId: …, clientSecret: "${NAME}" }`           |
| a personal token or API key               | `headers: { Authorization: "Bearer ${NAME}" }`              |

With the first three (OAuth), the server shows "Needs a sign-in" with a button in the web app; in the TUI, use
`/mcp <server>`. Some servers want it only for some tools, or more rights for one of them: the button then appears in the
chat, at the call that needs it.

- **The return address.** The login page sends your browser back to `http://127.0.0.1:7777/api/mcp/oauth/callback` (with
  your `server.port`). Give this address to the server when you register a client ID there. To sign in from a phone as well,
  set `server.publicUrl` to your `https://….ts.net` address, which then takes the place of `http://127.0.0.1:7777`.
- **The metadata document** says who tiny is and where logins return to; the server reads it from the internet. tiny's own
  is [site/oauth/client.json](site/oauth/client.json), for the default port. With `server.publicUrl`, or another port that
  the server does not accept, publish a copy with your address and set `mcp.clientMetadataUrl` to where it is.
- **Keeping logins.** Set `TINY_MASTER_KEY` in `assistant/.env` (`openssl rand -base64 32`) to keep logins, encrypted, in
  the database; without it you sign in again after each restart.
- **Fewer rights.** `oauth: { scope: … }` limits what the login may do; without it, tiny asks for all the server offers.

### Apps in the chat

An app is a page of the server, so it is other people's code. It runs in a sandbox on a port of its own
(`server.sandboxPort`, default: port + 1; `make tailscale-serve` serves it too) and cannot reach tiny, your cookies, or the
network, except hosts the server declares.

| An app can                                                            | and you                                              |
| --------------------------------------------------------------------- | ---------------------------------------------------- |
| follow the call: its input while the model writes it, then the result | see it at once                                       |
| read its server's resources, call its tools marked read-only          | are not asked                                        |
| call its server's other tools                                         | are asked, except for those in `viewTools`           |
| send a message for you, open a link, save a file                      | are asked                                            |
| use the camera, the microphone, or your location                      | are asked, then the browser asks too                 |
| tell the model what it shows (a map's position, say)                  | see it under your next message, which takes it along |
| fill the window or float in the corner                                | close it with Escape or its button                   |

On the daemon's own machine, the apps of each server have a site of their own (`mcp-….localhost`), so what they store stays.
On other devices they have none: a few apps (CesiumJS maps) do not work there, and none keeps settings.

Not supported: apps asking the model directly (it would spend your tokens unseen), and the model calling tools inside an
app.

## Tools

A tool is a pi-durable tool. Each call runs as its own durable task, its output streams to every client, and the model
gets the result:

```ts
// assistant/tools/now.ts
import { defineTool, obj, opt, str } from "tiny-assistant/define";

export default defineTool({
	name: "now",
	description: "Current date and time in an IANA timezone",
	parameters: obj({ timezone: opt(str()) }),
	replay: "safe", // may run again if the daemon dies mid-call
	async execute(args) {
		const zone = args.timezone ?? "UTC";
		return { output: [{ type: "text", text: new Date().toLocaleString("en-GB", { timeZone: zone }) }] };
	},
});
```

A file may export one tool, several, an array, or a whole `defineExtension({ tools, sections, hooks })` (prompt
sections, `beforeTool` approval gates, and more: see the pi-durable README).

## Workflows

A workflow is code that drives the assistant through steps. Each `step()` result is checkpointed, so a run
interrupted by a crash or restart resumes after its last finished step:

```ts
// assistant/workflows/repo-review.ts
import { defineWorkflow, obj, opt, str } from "tiny-assistant/define";

export default defineWorkflow({
	name: "repo-review",
	description: "Review uncommitted changes",
	input: obj({ focus: opt(str()) }),
	async run(ctx) {
		const diff = await ctx.exec("git diff --stat", { step: "stat" }); // checkpointed shell command
		if (!diff.output.trim()) return "nothing to review";
		await ctx.log(diff.output); // shows in the transcript
		return ctx.agent(`Review the uncommitted changes. Focus: ${ctx.input.focus ?? "correctness"}`, {
			step: "review", // a normal agent turn in the session, streamed to every client
		});
	},
});
```

Run it from the web app ("Run workflow"), the TUI (`/run repo-review {"focus":"security"}`), or the API
(`POST /api/workflows/run`). Stopping the session stops the run.

Give a workflow `examples` so people know what to type. The web app shows them as one-tap choices above a form built
from the input schema (with each field's `description` as its hint), and `/run <name>` in the TUI offers them as a
list. The daemon checks every example against the schema when it loads the file:

```ts
examples: [
	{ label: "General review", input: {} },
	{ label: "Security pass", input: { focus: "security: injection, secrets, unsafe input handling" } },
],
```

### Rollback (sagas)

Give a step an `undo` and the run can revert itself. If a later step fails, or you press Stop, the finished steps are
undone newest first. The pattern comes from the checkout example in
[the pi-durable post](https://earendil.com/posts/pi-durable/), where a declined card refunds the cards already charged:

```ts
// assistant/workflows/checkout.ts (abridged)
for (const card of ctx.input.cards) {
	await ctx.step(`charge ${card}`, () => bank.charge(`run-${ctx.runId}-${card}`, card, share), {
		undo: (charge) => bank.refund(charge.id), // gets the step's stored result
	});
}
await ctx.step("place order", () => placeOrder());
```

- The move into the rollback is checkpointed, and so is each undo: a crash mid-rollback resumes it, and no step is
  undone twice.
- Stop while a step is running lets it finish, then undoes it too. If the daemon crashes in the middle of a step, nobody
  can know whether it took effect, so the rollback says so ("check it by hand") instead of guessing. Make external
  calls idempotent (`ctx.runId` makes a good key) and undos safe to repeat.
- To find what to undo, the rollback replays `run()` with the stored step results, so keep `run()` deterministic
  (branch on step results, not on the clock).
- `ctx.exec(command, { undo: "shell command" })` is the same for shell steps; `check: true` fails the step when the
  command exits non-zero. Build commands from input with `shellQuote()` (from `tiny-assistant/define`): text inside
  double quotes still runs `$(...)` and backticks.
  [`safe-change`](examples/basic/workflows/safe-change.ts) uses all of this: the agent changes your project on a throwaway
  git branch, and if your tests fail the branch and everything the attempt created are removed.

Every run is drawn live in the session: steps as they start and finish, and the rollback lane when a run reverts.
([MP4](docs/media/workflow-demo.mp4))

![A checkout workflow: three charges succeed, the fourth card is declined, and the charges are refunded newest first](docs/media/workflow-demo.gif)

### Human in the loop

`ctx.ask()` stops the run until a person answers, then continues with the answer:

```ts
// assistant/workflows/expense-approval.ts (abridged)
await ctx.step("reserve budget", () => reserve(amount), { undo: (r) => release(r.id) });
const decision = await ctx.ask(`Approve ${amount} for "${description}"?`, {
	choices: ["Approve", "Reject"],
	timeoutMs: 30 * 60_000, // optional: no answer in time fails the run (and rolls back)
});
if (decision !== "Approve") throw new Error("Rejected"); // rolls back the reservation
await ctx.step("pay", () => pay(amount));
```

- The question appears in the session with its choices (or a text box). Waiting sessions get a "needs you" badge,
  and the TUI answers with `/answer`.
- While it waits, the run holds no process: it is a sleeping pi-durable task, so it can wait for days and survives
  restarts. Answering wakes it at once; finished steps return their stored results, and `ask` returns the answer.
- Stop, a rejection you turn into an error, or the timeout roll back the finished steps like any failure.
- [`release-notes`](examples/basic/workflows/release-notes.ts) loops on it: the agent drafts, you pick Publish, Revise
  (then say what to change), or Cancel.

Below, the TUI starts `expense-approval` from one of its examples; the run waits, and the phone answers it. Both
clients show the same run the whole time. ([MP4](docs/media/approval-sync.mp4))

![The TUI starts an expense approval, the phone approves it, and both show the run complete](docs/media/approval-sync.gif)

`WorkflowContext`: `input`, `runId`, `sessionId`, `cwd`, `signal`, `step(name, fn, { undo })`, `agent(prompt)`,
`exec(command, { check, undo })`, `ask(question, { choices, timeoutMs })`, `log(text)`.

Extra instructions for every session go in `assistant/SYSTEM.md`; a project's own `AGENTS.md` or `CLAUDE.md` is
picked up automatically when a session works in that folder.

### Bundled examples

| Workflow                                                           | What it shows                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| [`repo-review`](examples/basic/workflows/repo-review.ts)           | `exec` and `agent` steps: review uncommitted changes                  |
| [`daily-brief`](examples/basic/workflows/daily-brief.ts)           | gather facts with steps, let the agent write the summary              |
| [`checkout`](examples/basic/workflows/checkout.ts)                 | rollback: a declined card refunds the cards already charged           |
| [`safe-change`](examples/basic/workflows/safe-change.ts)           | `exec` with `undo` and `check`: change code on a throwaway git branch |
| [`expense-approval`](examples/basic/workflows/expense-approval.ts) | `ask` with choices and a timeout, no model needed                     |
| [`release-notes`](examples/basic/workflows/release-notes.ts)       | a review loop: draft, ask, revise, publish                            |

## API

All clients use `@tiny/core`'s `AssistantClient`. Raw endpoints:

|                                                                                           |                                                                                          |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GET /api/state`                                                                          | projects, sessions, models, engines, workflows, tools, defaults                          |
| `POST /api/projects` `{ path, name? }`                                                    | add a project folder                                                                     |
| `GET /api/fs?path=`                                                                       | browse folders (within `projects.roots`)                                                 |
| `POST /api/sessions` `{ projectId?, engine?, model?, thinking?, text?, attachments? }`    | new session, optionally with its first message; remembers its engine and model           |
| `PATCH /api/sessions/:id` `{ title?, model?, thinking?, projectId?, pinned?, archived? }` |                                                                                          |
| `POST /api/sessions/:id/messages` `{ text, mode?, attachments? }`                         | `mode`: `followUp` (default) or `steer`; `attachments`: upload IDs                       |
| `POST /api/uploads` (multipart, `file` fields)                                            | upload files to attach; returns `{ id, name, mimeType, size }[]`                         |
| `GET /api/uploads/:id`                                                                    | the file (plain images and PDFs inline, anything else as a download)                     |
| `POST /api/sessions/:id/abort` · `/compact` · `/reset`                                    |                                                                                          |
| `GET /api/sessions/:id/entries?before=&limit=`                                            | older transcript pages                                                                   |
| `POST /api/workflows/run` `{ name, input?, sessionId?, projectId? }`                      |                                                                                          |
| `POST /api/workflows/:runId/answer` `{ sessionId, key, value }`                           | answer a question a workflow is waiting on                                               |
| `GET /api/search?q=`                                                                      | full-text search over all sessions                                                       |
| `GET /api/stats?session=`                                                                 | per-run metrics                                                                          |
| `WS /ws`                                                                                  | `state` / `sessions` broadcasts; `subscribe` to a session for its view, then delta `ops` |

Live sync works like this: for each followed session the daemon holds one pi-durable conversation watch and forwards
its value, then each commit's Chord delta ops, to every client; clients apply them with `applyImmutable`. Everything
on screen is committed state, so the web app and the TUI can't disagree.

## Data

`~/.tiny-assistant/assistant.sqlite` (WAL mode):

- `pi_*`: pi-durable's conversations, entries, tasks, documents
- `app_sessions`, `app_projects`: what the clients list (each session has its `engine`)
- `app_runs`: one row per run: model, tokens, cache hits, cost, duration, tool calls, turns
- `app_tool_calls`: every tool call, with errors
- `app_uploads`: attached files (the bytes are in `~/.tiny-assistant/uploads/<id>/`)
- `app_mcp_servers`, `app_mcp_views`, `app_mcp_logins`: what each MCP server last offered, the results shown by apps, and
  logins (encrypted, only with `TINY_MASTER_KEY`)
- `app_mcp_contexts`: what apps in a chat want the model to know with your next message
- `app_messages_fts`: FTS5 index of user and assistant text

```sh
sqlite3 ~/.tiny-assistant/assistant.sqlite \
  "select model, count(*), sum(output_tokens), avg(duration_ms) from app_runs group by model"
```

## Development

```sh
make dev     # daemon with --watch + Vite dev server on :5173 (proxies /api and /ws)
make check   # format, then lint + typecheck + tests
make ci      # the same, verify-only (for CI)
```

Layout: `packages/core` (protocol, display model, client, authoring API) · `apps/server` (daemon) · `apps/web`
(React) · `apps/tui` (pi-tui) · `assistant/` (your tools and workflows).

## Status

Experimental, like pi-durable and pi-claude-code underneath. Read pi-claude-code's notes on how Anthropic bills
`claude -p` usage before relying on it.

## License

MIT
