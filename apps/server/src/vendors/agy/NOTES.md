# agy: notes

What tiny relies on, and what we saw. Tested with **agy 1.6.1** (`agy --version`).

## How tiny runs it

- One `agy acp` process per chat, kept open between turns (`session.ts`): `initialize`, then `session/new` or
  `session/load`, and for each turn maybe `session/set_model`, then `session/prompt`. Stop sends `session/cancel`, then
  kills the process after 3 s. Another folder or other MCP servers need a new process.
- From agy's changelog, not seen here: a prompt stays open until its background work ends, except for daemons (a dev
  server) and schedules; agy then sends updates outside of a prompt when it has news. Nothing marks their end, so such a
  turn is over after 10 s without an update. Cancelling also ends agy's background work.
- agy does not report what runs in the background. tiny lists commands that ended without an exit code, and schedules.
- `session/load` replays the whole history as `session/update`s before it answers: tiny ignores updates until the
  session is open.
- Permissions: agy asks with `session/request_permission`; tiny always allows once (a vendor CLI runs itself), except
  for `ask_question`, which goes to the user. Its options are read as the choices; not yet seen from a real agy.
- Mid-turn messages: one more `session/prompt` while one runs. agy ends the running prompt (its answer comes back,
  often `cancelled`) and goes on with both asks; the tiny turn ends with the answer to the last prompt. Chunks of the
  first prompt that arrive after the second was sent join the next message.
- Tools for agy: `session/new` and `session/load` take MCP servers over HTTP. tiny opens a loopback server per process
  with a fresh token (`mcp.ts`), because agy stores each session's MCP headers in its own database
  (`~/.gemini/antigravity-cli/conversations/`). The daemon's `TINY_TOKEN` never goes there.
- Server names: agy caches tool schemas per server name in `~/.gemini/antigravity-cli/mcp/<name>/`, and a new
  session with the same name replaces them. The chat's own server is `tiny-<chat id>`, so chats never share one.
- Working folder: the chat's project, or `<dataDir>/agy/<chat id>` for a plain chat. Never the assistant folder:
  with every step allowed, agy must not be able to rewrite `state.ts` or a view.

## What we saw

- Each model round trip takes about 3.5 to 4 s; the first use of a tool in a session adds a schema-file read.
- Images: agy's `generate_image` runs in a subagent. About 60 s in all, with about 27 s without any update. The
  image lands as a JPEG in `~/.gemini/antigravity-cli/brain/<id>/`, 1024x1024. One image used about 1% of a weekly
  Google AI Pro quota.
- Usage: the answer to `session/prompt` has the turn's tokens (`inputTokens` without the cached ones). No cost: the
  plan's quota pays.
- `session/new` lists the models (Gemini and Claude, each with thinking levels in the id, such as
  `gemini-4-neon-high`). tiny lists each model once (`groupModels`) and sends the variant nearest the chat's thinking
  level (`variantFor`). It asks agy for the list at start (a session in `<data>/agy/.models`, about 3 s), and again
  at each session; until then it shows a known list.

## When agy changes

`fixtures/echo-turn.jsonl` is a recorded turn (a shell step and an answer). `bun test apps/server/test/agy.test.ts`
replays it through `translate.ts`. To record a new one, run a short session as in that file (initialize,
session/new, session/prompt) and save what agy writes on stdout, one JSON per line.
