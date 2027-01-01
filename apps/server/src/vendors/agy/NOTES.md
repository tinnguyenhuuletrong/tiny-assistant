# agy: notes

What tiny relies on, and what we saw. Tested with **agy 1.6.7** (`agy --version`); models and speed as of 1.6.1.

## How tiny runs it

- One `agy acp` process per chat, kept open between turns (`session.ts`): `initialize`, then `session/new` or
  `session/load`, and for each turn maybe `session/set_model`, then `session/prompt`. Stop sends `session/cancel`, then
  kills the process after 3 s. Another folder or other MCP servers need a new process.
- A prompt stays open until its background commands end, except for daemons (`run_command` with `IsDaemon: true`).
  A daemon's step stays `in_progress` when the prompt ends. When the daemon ends, its `completed` update comes outside
  of any prompt, then agy's message. tiny lists a daemon while its step is open.
- A `schedule` keeps the prompt open too: until a one-time timer has fired, and for a recurring one until it is
  cancelled. So with a schedule set, tiny's turn ends once agy wrote text and then nothing for 10 s; the prompt stays
  open (`#held`), and what comes later is a turn of its own. The next prompt ends the
  one the schedule kept open; the schedule itself goes on.
- Nothing marks the end of a turn agy began by itself: it is over after 10 s without an update, or when a held prompt
  ends. `session/cancel` also ends agy's daemons and schedules, those of earlier turns too.
- `session/load` replays the whole history as `session/update`s before it answers: tiny ignores updates until the
  session is open.
- Permissions: agy asks with `session/request_permission`; tiny always allows once (a vendor CLI runs itself).
- Questions: the `ask_question` step gets `status: "pending"`, agy writes the choices as text and ends the prompt. The
  next prompt is the answer, and only then the step is `completed`, without saying what was chosen. tiny shows the card
  from the step's `rawInput.questions`, and sends the answer as that prompt in the same turn. Should agy ask through
  `session/request_permission` instead (never seen), its options are the choices.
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

## Cut off in the middle of a turn

`bun apps/server/src/vendors/agy/cut-off.ts` finds out what agy still knows of it, with the real agy, apart from tiny and
its data. With 1.6.7 on macOS, ended by SIGTERM and by SIGKILL: after `session/load` it has its request and the cut-off
command, and looks at `steps.txt` and the running processes before it does anything again.

- SIGTERM ends the command too. agy ran it once more.
- SIGKILL leaves the command running. agy saw that, and waited for it instead of running it twice.
- On SIGTERM agy still answers `session/prompt`, with `end_turn`, as if the turn had come to its end.

Inside tiny, ended by Ctrl+C or `kill -9` of the daemon, the command ends with agy. agy looks at `steps.txt` and the
processes, then runs what is missing, or sometimes all of it again. A message it took in before the restart ("Reply with
exactly: BRAVO") made it drop the task before it, which it does not do without a restart. So `continuePrompt` says
that such messages add to the answer.

So tiny lets agy go on by itself after a restart (`Engine.continues`). Should a later agy forget the command, or run it
again without looking, take `continues` out of `index.ts`.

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
