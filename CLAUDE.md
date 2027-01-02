# tiny-assistant: notes for coding agents

- **Bun only** (`bun install`, `bun test`, `bun run`). Never npm/pnpm/yarn. Few dependencies: the pi packages and Bun
  first, then a few lines of our own; a new package needs a reason.
- `make check` must pass before committing: it formats (`bun fmt`), then lints (`bun lint`), runs `bun check` in every package, and
  `bun test`. `make ci` runs the same checks without changing files.
- Layout:
  - `packages/core`: browser-safe protocol types (`protocol.ts`), the display model (`display.ts`), the one API client
    (`client.ts`), and the tool/workflow authoring API (`define.ts`, server-side only).
  - `apps/server`: `main.ts` starts the daemon (`daemon.ts`) and switches versions; it must run when nothing else does, so
    it and `update/switch.ts` import only Bun's own modules, and its messages and the journal are only ever added to.
    `update/updater.ts` prepares and tests a new version (`daemon.ts --check`), for the web app's button and the chat
    tools (`update/tools.ts`) alike. `service.ts` owns the pi-durable Harness, sessions, live feeds, indexing;
    `server.ts` is REST + WebSocket; `workflows.ts` is the workflow engine (one durable task per run, steps memoized
    with `runtime.memo`); `loader.ts` hot-reloads `assistant/`. `vendors/` holds the engines other than pi, one module per vendor CLI
    (`claude-code/` over the JSON lines of `claude -p`, typed in `wire.ts`; `agy/` over ACP), so a vendor's changes stay in its module.
    Each chat keeps its CLI open between turns (`live.ts`; `leftovers.ts` ends those that outlive a crash); `agent.ts` runs their turns as durable tasks (one cut off by a restart goes on once, with the words of `continue.ts`) and records them as entries plus the `tiny.agent`
    live document, which the feed merges into the view. `mcp/` connects the MCP servers of `tiny.yaml` for both engines:
    connections, sign-in (OAuth, logins encrypted with `TINY_MASTER_KEY`; `client-id.ts` picks who tiny is to the login
    server), and apps (MCP Apps), whose pages are other people's code and run only in the sandbox on its own port
    (`mcp/sandbox.ts`, host side in `apps/web/src/lib/mcpHost.ts`). What apps tell the model (`mcp/app-context.ts`) is
    data, never the user's words.
  - `apps/web`: the web client in plain TypeScript, DOM and CSS (no framework): `lib/dom.ts` has the few helpers
    views are built with, `css/` one file per part, built by `build.ts` (Bun's bundler). Phones come first
    (`css/touch.css`, `lib/phone.ts`). Its look is `tiny.css` (variables and the palettes) and the rules of
    `docs/design/design-system.md`. `apps/tui`: pi-tui client.
  - `ui.ts` (server) and `packages/core/src/view.ts` (`/tiny.js`): the custom UI, see `docs/custom-ui.md`.
  - `docs/`: user guides (`getting-started`, `custom-ui`, `tools-and-workflows`, `engines`, `mcp`, `reference`); the
    README is the front page and links to them. `docs/design/` records decisions. Keep the guides true to the code:
    `ui.test.ts` runs the custom UI guide's checklist as written.
  - `scripts/demo/`: records `docs/media` (`bun install && bun record.ts`), with a daemon and a data folder of its own.
  - `site/`: published on GitHub Pages; `oauth/client.json` says who tiny is to login servers.
  - `assistant/`: the user's whole project (settings, secrets, tools, workflows, an optional custom UI), out of git.
    Everything else is the library that runs it, so nothing the user edits may live outside this folder.
  - `examples/`: assistant folders to copy to `assistant/`. `basic` is the standard chat (its `tiny.example.yaml` lists
    every setting); `canvas` adds a custom UI (`ui: canvas`, `apps/server/src/ui.ts`, docs/custom-ui.md); `apps` has three
    (`race`, `pixel`, `shop`), tested in `apps.test.ts`.
- Settings: `assistant/tiny.yaml` for everything, `assistant/.env` for secrets only; `apps/server/src/config.ts` is the one
  place that reads them. A new setting goes into its schema, `Config`, and `examples/basic/tiny.example.yaml` (a test keeps the example
  equal to the defaults).
- Every client change to the API goes through `protocol.ts` + `client.ts` first, so the web app and the TUI stay in
  sync. Live state is the pi-durable conversation view, forwarded as Chord delta ops; don't invent parallel state.
- Server tests use pi-ai's faux provider (`apps/server/test/helpers.ts`) and fake CLIs (`test/fake-agy.ts`,
  `test/fake-claude.ts`), so they cost nothing and need no login.
- Don't call real models in tests. For a manual end-to-end check against a running daemon: `bun scripts/smoke.ts`.
