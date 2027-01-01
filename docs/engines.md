# Engines: who runs a chat

The engine runs a chat's turns. Pick it when you start a chat (the web app's **Run with** picker, `/engine` in the TUI);
each choice shows a note on what it does. The engine and model a chat starts with become the defaults for the next one.

| Engine          | What runs a turn                                                                                                                                                                                                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tiny** (`pi`) | tiny's own loop on pi-durable. Every model turn and tool call is a durable task that picks up after a restart. Uses tiny's tools and workflows, and any model provider.                                                                                                                                                                         |
| **Claude Code** | Claude Code itself, through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) or the plain CLI, in the project folder: its own prompt and tools, the project's CLAUDE.md and settings, and tiny's MCP servers (`claude.setup: full` loads your skills, plugins, hooks, and MCP servers too). Permissions are bypassed. |
| **agy**         | Google's Antigravity CLI, over its [Agent Client Protocol](https://agentclientprotocol.com) server (`agy acp`), in the project folder, on your Google plan: its own tools (shell, files, browser, image generation) and its models (Gemini, and Claude through Google). Every step is allowed without asking.                                   |

Claude Code and agy are **vendor CLIs**: an AI provider's own agent, which runs the turn itself. tiny gives them its
tools, records what they do, and resumes their session. Each chat has a process of its own, which stays open between messages as it does in
a terminal (see [below](#the-open-process)). tiny records each turn into the session as it happens: messages, tool calls and results, usage and cost. So search, run metrics, Stop, and
the live view work as for any chat. The first turn notes what Claude Code loaded (version, model, tools, MCP servers,
skills).

What differs from a Tiny chat (for Claude Code and agy alike):

- **Durability.** Each finished message and tool result is committed as it arrives. If the daemon dies mid-turn, the
  turn ends `interrupted` and is not rerun, because its tools may already have changed files. Your next message
  continues Claude Code's session where it stopped.
- **Mid-turn messages.** Send a message as **Steer** (the button beside the message box while a turn runs; `/steer`
  in the TUI) and it goes into the running turn: Claude Code reads it at its next step, agy ends the step it is on and
  goes on with both asks. It shows in the transcript where the CLI took it. A message the turn ends before taking runs
  next. A follow-up always runs next.
- **Context.** `/compact` asks Claude Code to compact. `/reset` starts a new session of the CLI; the transcript stays.
- **Workflows.** They run in Tiny chats only.

### The open process

A chat's CLI stays open after its answer, so what it left running goes on: a dev server, a long build, a subagent, a
wakeup or a schedule it set.

- **It may go on by itself.** When a background command ends or a wakeup comes due, the CLI starts a turn without a
  message from you. tiny records it like any other, with a note that says so. `limits.dailyUsd` holds for it too.
- **What runs** shows in a line above the message box: subagents, background commands, and schedules (`/running` in the
  TUI). Tap it for the list, with what each does now and for how long. In a Claude Code chat each subagent and command
  has its own Stop, also while a turn runs. "Stop everything" (`/stop` in the TUI) ends the CLI with all of it; agy can
  stop its work only this way, and Claude Code its schedules.
- **A subagent's steps** are in its card in the chat: open it to see its task, every tool it used, and its report. They
  are kept with the chat (the last 100 steps, long results cut). When a subagent starts another, Claude Code tells only
  how that one goes, not its steps. agy does not say what its subagents do.
- **Stop during a turn** ends the turn and the subagents it waits for. Claude Code's background work goes on, agy ends
  its own, and the chat says what ended.
- **Questions.** When the CLI asks you something, the chat shows the question with its choices (`/answer` in the TUI):
  a question of Claude or agy, a plan to approve, or a step that `claude.permissionMode` does not allow by itself.
- **When it ends.** After `cliIdleMinutes` (default 30) without a turn or background work, when you archive the chat,
  and when tiny stops (one that outlives a crash of tiny is ended at its next start). Your next message resumes the CLI's own session. What ran in the background is gone then, and the
  chat says so after a restart or a crash of the CLI.
- **A restart in the middle of an answer** (an update, a crash, a reboot). Claude Code goes on by itself, with a note in the chat:
  tiny opens its session again and tells it which steps were cut off and what ended in the background, so that it checks
  what they did before it does them again. This happens once per message. The chat waits for a message of yours instead
  if tiny stops again meanwhile, if `limits.dailyUsd` is reached, or if it was a command such as `/compact` that had
  shown nothing yet. An agy chat always waits for you.
- **A lost session.** If the CLI no longer has its session, tiny starts a new one with the messages it saved (the
  newest 100,000 characters) and says so.

tiny lists only what the CLI itself keeps track of. A server the model starts with `nohup ... &` in a shell command is
on its own: tiny does not list it, and ending the CLI may leave it running. Ask for it "in the background" instead.

With a schedule or a timer set, an agy turn ends after 10 seconds without news, and each time the schedule comes due is
a turn of its own.

**Claude in Chrome** (Claude Code's browser tools) is off by default; switch it on in a chat with the plug button
(web) or `/chrome on` (TUI). `claude.chrome: on` makes it the default.

Settings (`tiny.yaml`): `engines` (default `[claude-code]`; `[]` for Tiny only), `claude.setup` (`minimal`, the
default, or `full`: as `claude` starts in the folder, with your user settings), `claude.permissionMode` (default
`bypassPermissions`), `claude.driver` (`sdk`, the default, or `cli`), `claude.chrome` (`off` by default, `on`, or `settings`), `claude.command`. The CLI uses your
Claude login: `ANTHROPIC_API_KEY` is dropped unless `claude.useApiKey` is `true`.

`claude.driver` picks what runs Claude Code, read when tiny starts: the Agent SDK, or `cli`, the plain `claude` command
over its JSON lines. Both start the same program and do the same in a chat; `cli` is there in case the SDK stops
working for you.

Why minimal by default: your whole setup is about 28k tokens of context on every message, and its skills and
servers are for your own Claude Code sessions. Minimal is about 20k (Claude Code always loads its 8 built-in plugins),
and tiny's MCP servers are the only ones.

### Claude Code: what tiny relies on

Notes and the tested version are in
[`apps/server/src/vendors/claude-code/NOTES.md`](../apps/server/src/vendors/claude-code/NOTES.md); recorded sessions
in `fixtures/` replay in the tests. After a Claude Code update, `bun apps/server/src/vendors/claude-code/record.ts`
records them again (a few cents on Haiku).

## agy

Turn it on in `tiny.yaml` and log in once (`agy login`):

```yaml
engines: [claude-code, agy]
agy:
  command: agy # a name on the PATH or a path
```

- **Models.** An agy chat picks from agy's own models (Gemini Neon, Carbon, Helium, Hydrogen, Orchestrator, and
  Claude), each listed once: the chat's thinking level picks agy's variant of it (`gemini-4-hydrogen-high` for
  "high"; the nearest one when agy has no such level). tiny asks agy for the list when the daemon starts.
- **Each chat** has its own `agy acp` in its folder (a project, or `~/.tiny-assistant/agy/<chat>` for a plain chat).
  tiny sends it your messages and records agy's steps as they come. Stop cancels the turn.
- **Tools.** agy gets the MCP servers of `tiny.yaml` and the custom UI's tools through a local endpoint that lives as
  long as the chat's `agy`, with its own token: your `TINY_TOKEN` never reaches agy (which saves its sessions' settings on disk).
- **Speed.** Each model round trip takes a few seconds; an image takes about a minute, mostly in a subagent that
  reports nothing meanwhile. Usage is shown in tokens: your plan's quota pays, so there is no cost.
- Tested with agy 1.6.7; notes on its quirks are in
  [`apps/server/src/vendors/agy/NOTES.md`](../apps/server/src/vendors/agy/NOTES.md).

## Monitoring Claude Code (OpenTelemetry)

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

| Path              | Tags                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| Claude Code chats | `tiny.engine=claude-code`, `tiny.session.id`, `tiny.project`, a fresh `service.instance.id` per process |
| Tiny chats        | `tiny.engine=pi` (set in the daemon's environment at start, so tools' programs inherit `OTEL_*` too)    |

Every open chat (Claude Code) or model call (Tiny) is its own `claude` process whose counters start at zero, and a
short one exports once, at exit: the last value of each process's series (`service.instance.id`, or Claude Code's
`session.id` for Tiny chats) is what it used, so sum `max_over_time` per process rather than `rate`. Without
`content: true`, prompts and tool details stay out, as in Claude Code. Claude Code still adds your
account's identity attributes (user id, email, organization), so send it only somewhere you trust.

Limits seen with Claude Code 2.1.330: Claude Code chats don't export the `claude_code.interaction` root span, so each
model request and tool call is its own trace (`TRACEPARENT` is not applied either); and pi-claude-code may stop a
worker before it flushes, so Tiny chats' numbers can be incomplete.

[tiny-eye's machine example](https://github.com/tinnguyenhuuletrong/tiny-eye/tree/main/examples/machine) has a
Claude Code dashboard for this: cost and tokens per engine and tiny session, tool calls by tool, model latency, the
slowest steps as traces, and the events.

## Accounts

**Accounts** in the web app's sidebar (or `/accounts` in the TUI) shows every login tiny runs on, in one place:

- **Claude Code**: who is signed in, the plan, and until when, from `claude auth status`. Sign in or switch with
  `claude auth login` in a terminal on the daemon's computer.
- **agy**: the quotas left on your Google plan, from `agy usage`. Sign in with `agy login`.
- **MCP servers** that take a sign-in: signed in or not, with Sign in and Sign out.

The names keep two things apart: **Claude (subscription)** is a model provider, Claude models on your Claude plan, in
the model picker of any chat, Tiny chats included. **Claude Code** is an engine: Claude Code's own agent runs the turn.
Both run on the login above.

## Adding an engine

Each vendor CLI is one module in [`apps/server/src/vendors/`](../apps/server/src/vendors/), and only that module speaks
its wire format: `claude-code/` (the Agent SDK), `agy/` (ACP). To add one (Codex, Gemini CLI, ...): implement `Engine`
from [`vendors/types.ts`](../apps/server/src/vendors/types.ts) and list it in `createEngines`
([`vendors/index.ts`](../apps/server/src/vendors/index.ts)). An engine has an id, a name, a note, the models it runs (a
provider's, or its own), an availability check, optionally `account()` (what its CLI says about its login), and
`run(turn)`, which streams `session`, `partial`, `assistant`, `toolResult`, `steered`, `context`, `retry`, `notice`,
and `done` events. A turn brings the chat's tools (`turn.tools`) and MCP servers
for the engine to hand to its CLI. The durable turn task ([`agent.ts`](../apps/server/src/agent.ts)) and the clients do
the rest. Record a real session as a fixture and test the translation on it, as `agy/` does.

## Files and images in messages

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
| agy         | images                                                          |

Every other file still reaches it. Small text files (Markdown, code, CSV, JSON, ...; up to 64 KB) are included in the
message, and so is the text of a PDF the engine does not take natively: pi-ai messages carry only text and images, so a
Tiny chat reads PDFs this way, with any model (page by page, up to 100,000 characters). A scanned PDF has no text to
extract, and the model is told so. Every file is also listed with its path on the daemon's machine, so the engine's
tools can open it. Images are resized
to fit the model's limits (2000×2000, under 5 MB). Files are kept under `~/.tiny-assistant/uploads`; the limit per file
is `uploads.maxMb` (default 30). A new engine only declares its
`media.inline` and builds content from the prepared attachments it is given.
