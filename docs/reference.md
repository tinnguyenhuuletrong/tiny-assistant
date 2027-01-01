# Reference

## Settings

Every setting, with its default, is in [`examples/basic/tiny.example.yaml`](../examples/basic/tiny.example.yaml): copy
it to `assistant/tiny.yaml` and change what you need. Secrets go in `assistant/.env` and are used as `${NAME}`. The
daemon reads both at start and refuses to start on a mistake, naming each problem.

| Setting                            | What it does                                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `ui`                               | a folder of your assistant with a [custom UI](custom-ui.md)                                    |
| `engines`                          | who else can run chats besides Tiny: `claude-code`, `agy`                                      |
| `models`                           | model providers for Tiny chats, and the default model                                          |
| `cliIdleMinutes`                   | how long a chat's CLI stays open without work (default 30)                                     |
| `claude`, `agy`                    | how the vendor CLIs start ([Engines](engines.md))                                              |
| `mcp.servers`                      | [MCP servers](mcp.md) for every chat                                                           |
| `server`, `access`                 | address, port, and who may connect ([phone access](getting-started.md#use-it-from-your-phone)) |
| `projects.roots`                   | where project folders may be                                                                   |
| `uploads.maxMb`, `limits.dailyUsd` | the size limit of attached files; a daily spending cap                                         |

## Who can reach what

- The daemon listens on `127.0.0.1` by default. Other machines reach it over Tailscale (`make tailscale-serve`), and
  only loopback and tailnet addresses may connect. `TINY_TOKEN` or `access.allowedLogins` restrict it further.
- Everything but the web app's own files needs the login: the API, the WebSocket, and the custom UI's files.
- Apps of MCP servers run in a sandbox on their own port. A custom UI's view is your own code and runs on the daemon's
  own address; only the web app may frame it.
- Commands the AI runs, MCP servers, and vendor CLIs do not get the variables of `.env` (except the ones a vendor CLI
  reads itself). agy gets a token of its own per process, never `TINY_TOKEN`.

## API

All clients use `@tiny/core`'s `AssistantClient`. Raw endpoints:

|                                                                                                              |                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/state`                                                                                             | projects, sessions, models, engines, workflows, tools, the custom UI, defaults                                                     |
| `POST /api/projects` `{ path, name? }`                                                                       | add a project folder                                                                                                               |
| `GET /api/fs?path=`                                                                                          | browse folders (within `projects.roots`)                                                                                           |
| `POST /api/sessions` `{ projectId?, engine?, model?, thinking?, text?, attachments?, connectors?, chrome? }` | new session, optionally with its first message; remembers its engine and model; `connectors`: `{ server: on }` from the start      |
| `PATCH /api/sessions/:id` `{ title?, model?, thinking?, projectId?, pinned?, archived? }`                    | also `connectors: { <server>: bool }`, `projectFiles`, `chrome`: switches for this chat                                            |
| `GET /api/sessions/:id/context`                                                                              | what the model sees, row by row with sizes, and what the chat can switch                                                           |
| `GET /api/sessions/:id/file?path=`                                                                           | a file the chat links to, from its folder (inside it or `fsRoots`): text, image or PDF, never run as a page                        |
| `GET /api/accounts`                                                                                          | each engine's account, as its CLI reports it (`claude auth status`, `agy usage`)                                                   |
| `POST /api/sessions/:id/messages` `{ text, mode?, attachments? }`                                            | `mode`: `followUp` (default) or `steer`; `attachments`: upload IDs                                                                 |
| `POST /api/uploads` (multipart, `file` fields)                                                               | upload files to attach; returns `{ id, name, mimeType, size }[]`                                                                   |
| `GET /api/uploads/:id`                                                                                       | the file (plain images and PDFs inline, anything else as a download)                                                               |
| `POST /api/sessions/:id/answer` `{ questionId, answers }`                                                    | answer what the chat's CLI asks (`question` in its live document): each question's text and the answer                             |
| `POST /api/sessions/:id/background/stop`                                                                     | end the chat's CLI and its background work                                                                                         |
| `POST /api/sessions/:id/background/:work/stop`                                                               | stop one subagent or command of it (`background[].id`, if `stoppable`); the turn goes on                                           |
| `POST /api/sessions/:id/abort` · `/compact` · `/reset`                                                       |                                                                                                                                    |
| `POST /api/sessions/:id/act` `{ action, args? }`                                                             | run an action of the custom UI in a chat (one commit; the error if `run` throws)                                                   |
| `GET /ui/*` · `/ui-files/*` · `/tiny.js` · `/tiny.css`                                                       | the custom UI's view, its stored images, and the view's library and look                                                           |
| `GET /api/sessions/:id/entries?before=&limit=`                                                               | older transcript pages                                                                                                             |
| `POST /api/workflows/run` `{ name, input?, sessionId?, projectId?, model?, thinking? }`                      | `model`, `thinking`: for the run's new chat (agent steps run on Tiny)                                                              |
| `POST /api/workflows/:runId/answer` `{ sessionId, key, value }`                                              | answer a question a workflow is waiting on                                                                                         |
| `GET /api/update` · `POST /api/update` `{ to }`                                                              | look for a new version of tiny (and what a restart would interrupt); update to that commit: `update` in the state says how it goes |
| `POST /api/update/now`                                                                                       | do not wait any longer for running answers (step `wait`)                                                                           |
| `GET /api/search?q=`                                                                                         | full-text search over all sessions                                                                                                 |
| `GET /api/stats?session=`                                                                                    | per-run metrics                                                                                                                    |
| `WS /ws`                                                                                                     | `state` / `sessions` broadcasts; `subscribe` to a session for its view, then delta `ops`                                           |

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

Next to it: `uploads/` (attached files), `ui-files/` (images the custom UI's actions stored), `agy/` (the folders of
agy chats without a project), `update-backup/` (the database as it was before the last [update](getting-started.md#update-tiny);
the next update replaces it).

```sh
sqlite3 ~/.tiny-assistant/assistant.sqlite \
  "select model, count(*), sum(output_tokens), avg(duration_ms) from app_runs group by model"
```

## Development

```sh
make dev     # the daemon alone (no updates), with --watch + the web app rebuilt on every change (the daemon serves it)
make check   # format, then lint + typecheck + tests
make ci      # the same, verify-only (for CI)
```

Layout: `packages/core` (protocol, display model, client, authoring API, `view.ts` for `/tiny.js`) · `apps/server`
(`main.ts` starts the daemon and switches versions, `daemon.ts` is the daemon, `update/` prepares and tests a new version;
`vendors/` for Claude Code and agy, `ui.ts` for the custom UI) · `apps/web` (plain TypeScript, DOM and CSS) · `apps/tui`
(pi-tui) · `examples/` (assistant folders to start from) · `docs/design/` (how things were decided). Tests use
pi-ai's fake model and a fake agy: they never call a real model.
