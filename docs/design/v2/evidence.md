# tiny-assistant v2: the evidence (POCs, hidden limits, decisions)

Status: **approved as v2, 2026-12-19.** Index: [README.md](README.md). Three POC rounds and two outside reviews
(Fable), checked against the code. Each line says how it was checked: **ran** (a POC ran), **code** (read in the code
or pi-durable's docs), **review** (raised by the review and confirmed in the code). POC scripts were scratch files
and are not in the repo.

POC scripts (scratch, not in the repo): `poc-app/scale.ts` (POC scratch, not in the repo),
`poc-app/hidden.ts` (POC scratch, not in the repo),
`poc-view/build.ts` (POC scratch, not in the repo),
`poc/acp-http.ts` (POC scratch, not in the repo). pi-durable 1.10.0, agy 1.6.x, a scripted (faux)
model except in the agy test.

## 1. What works as the design assumes

| Claim                                                         | Result                                                          | How |
| ------------------------------------------------------------- | --------------------------------------------------------------- | --- |
| An action is one commit: document change + a transcript entry | yes, both or neither; a throw stores nothing                    | ran |
| A watcher follows a document live                             | yes: 3 commits -> 3 updates                                     | ran |
| An `app` document (pi `session` scope) is shared by all chats | yes: chat B saw chat A's change                                 | ran |
| One chat can hide tools from the model (`modelTools`)         | yes: chat A offered `canvas_add_note`, chat D nothing           | ran |
| Commits are cheap enough for drags                            | 0.1 ms per commit (8,000/s); 0.6 ms with 5,000 notes in one doc | ran |
| Reopening after 3,000 drags                                   | 3-4 ms, first read 0-5 ms                                       | ran |
| A shape change with `version` + `migrate`                     | old data migrated (`title: "Untitled"` added)                   | ran |
| agy calls a loopback **HTTP** MCP server (for app actions)    | yes: `echo: hello-http`, 1 call reached our server              | ran |
| A user view builds with Bun, React left to the shell          | yes: 3-10 ms, 0.4 KB                                            | ran |

## 2. Hidden limits found

| #   | Limit                                                                                                                                                                                                                                                                               | How          | Cost if ignored                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------- |
| 1   | **Storage grows with every drag** unless the document sets `checkpointWhen`. tiny's own documents use `() => false`. 3,000 drags: 0.5 MB without, 0.1 MB with a checkpoint every 100 changes                                                                                        | ran          | the database grows forever on busy apps                        |
| 2   | **The AI does not see what you did.** A user action's entry does not reach the model's context: it sees only messages                                                                                                                                                               | ran          | the AI works on a stale picture unless it calls `read`         |
| 3   | **A user action writes no entry by itself.** "Who changed what" holds only if `act` appends one in the same commit (possible, see 1st table)                                                                                                                                        | ran, review  | no history of your changes                                     |
| 4   | **A document never written has no watch** (`watchDoc` returns nothing); the feed must start it later. Today's `tiny.agent` merge also drops merged documents when the root is replaced (`service.ts:1019-1061`)                                                                     | ran, review  | an empty app screen that never fills                           |
| 5   | **Forking a chat at an old message keeps the newest board** (`history: "latest"`). Only `rewindable` + `fork: "asOf"` gives the board as it was then                                                                                                                                | ran          | forks show notes from "the future"                             |
| 6   | **Editing the shape breaks the app** until a `migrate` is written: `requires migration from version 1`. Older code then refuses the newer data: `has newer version 2 than 1` (no going back)                                                                                        | ran          | the first edit of `app.ts` stops the app                       |
| 7   | **Changing a document's scope with the same kind silently starts empty** (the old data stays, unseen)                                                                                                                                                                               | ran          | data looks lost                                                |
| 8   | **Crash mid-action.** A workflow step that started but did not finish stops the run as "in doubt" (`workflows.ts:295-301`); a tool with `replay: "safe"` runs again, so `connect` would add a second link                                                                           | code, review | double changes after a crash                                   |
| 9   | **App tools are global today:** the registry is one for all chats (`service.ts:244-248`), so the canvas tools would show up in every chat. Fixed by #6 of section 1, but tiny must set it per chat                                                                                  | code, review | a plain chat sees canvas tools                                 |
| 10  | **User views: two gaps.** Built code imports bare `react` and `tiny-assistant/app`, which the shell (a Vite bundle) does not expose; and Tailwind classes in the view (`ring-2`, `bg-amber-100`) are not in the shell's CSS, which is compiled from the shell's own files only      | ran          | the view fails to load, or loads unstyled                      |
| 11  | **agy is slow per step, not per tool**: about 4 s for each model round trip; our tool answers at once. The first use of a tool costs one extra round trip (agy reads the tool's schema from a file it wrote). Files stay in `~/.gemini/antigravity-cli/mcp/<server>/` (section 5.4) | ran          | slow AI on a canvas; leftover folders                          |
| 12  | **Workflows run only in Tiny-loop chats** (`service.ts:853-854`): an app chat on Claude Code or agy cannot run the app's workflows                                                                                                                                                  | code, review | apps lose workflows on kind B                                  |
| 13  | **Not all state is in pi-durable today:** sessions, projects, engine, model, MCP logins are in tiny's `app_*` tables (`db.ts`)                                                                                                                                                      | code, review | the principle is not true as written                           |
| 14  | **"Apps" already means MCP Apps** in the code (`AppContext`, `/api/mcp/:name/app`) and `apps/` is the monorepo's folder; workflow names are global, so two apps with `cluster` collide                                                                                              | code, review | confusing names, collisions                                    |
| 15  | **Compaction off has no stop before an overflow:** with it off, pi-durable skips overflow compaction and the turn fails with a model error                                                                                                                                          | code, review | "the turn stops and asks" is not true without tiny's own check |

## 3. Decisions to make before we start

Each row is one choice. **Bold** marks the recommendation.

### D1. How a user view runs in the web app (limit 10). **Decided: native.**

`view.html` + `view.js` + `view.css`, in a frame beside the shell's chat, served by the daemon (same origin). The shell
gives `/tiny.css` (plain CSS: variables and a few parts) and `/tiny.js` (`connect`, `watch`, `act`). No build, no
React, no Tailwind in views. Tested in Chrome (section 5.3).

| Pros                                                                     | Cons                                                            |
| ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| nothing to build or install; view source = what runs                     | the shell's chat sits beside the view, not inside it            |
| a view bug stays in its frame                                            | a view that wants React brings it itself (a file in its folder) |
| one look: the shell's Tailwind theme reads the same `--tiny-*` variables | `tiny.css` is a public API: keep it small and stable            |

### D2. How app state is changed (limits 3, 8)

> **Updated in round 3 (5.7):** your own actions write no transcript entry; the AI's are tool calls already.

| Option                                                                                               | Pros                                                                        | Cons                                                                    |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **A. `act` = one commit: run + entry; each call carries an action id, and a repeated id is skipped** | atomic; who-changed-what in the transcript; no double changes after a crash | an entry per drag (fine: limit 1 is about documents, entries are small) |
| B. `act` = commit only, no entry                                                                     | smallest                                                                    | no history of your changes; crash may double                            |
| C. Plain tools (`defineTool` + `api.commit`), no `act` concept                                       | nothing new (the POC as it is)                                              | the view needs its own way in; no shared rules                          |

### D3. Does the AI see your changes? (limit 2). **Decided: pulled, and stale writes are refused (like `git push` without `pull`).**

> **Updated in round 3 (5.7):** no `rev` argument; the server remembers what the AI last saw in each chat.

- Every document has a `rev`. The read tool returns it; every write must send the `rev` it last saw.
- A write with an old `rev` is refused, and the refusal carries the current state: "Rejected: you sent rev 2 but the
  canvas is at rev 4; someone changed it. Current canvas: {...}. Redo your change on this state with rev 4."
- For questions (no write), one line in the system prompt, shown in the context view: "The user edits the canvas
  too; read it before you rely on it." Plus a refresh button in the chat.

Why (section 5.6): without a `rev`, the AI silently overwrote your edit 3 of 3 times. With it, 0 of 9.

<details><summary>Round 1 table (questions only)</summary>

| Option (all have the `<app>__read` tool)                                         | Haiku: plain question after your edit | Pros                                     | Cons                           |
| -------------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------- | ------------------------------ |
| A. Tool only                                                                     | 0 of 3 read (answered from memory)    | nothing added                            | stale answers                  |
| B. + note in the tool description                                                | 0 of 3                                | nothing in the prompt                    | does not help                  |
| C. + one line in the system prompt                                               | 2 of 3 (Sonnet 2 of 2)                | visible, tiny                            | not always                     |
| D. + a visible line on your message: "(the canvas changed since your last turn)" | 2 of 3 (Sonnet 2 of 2)                | says only _that_, not _what_; you see it | one line added to your message |
| **E. C + D**                                                                     | **3 of 3**                            | best; both lines visible and switchable  | two small lines                |

In every option: an action on a note you deleted failed loudly ("no such note"), the AI then read, and nothing was
brought back. "Refresh" from you worked 12 of 12. (A `rev` check looked like no gain here; section 5.6 showed the case it is for.)

</details>

### D4. Document history (limits 1, 5)

| Option                                                                       | Pros                                       | Cons                                       |
| ---------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| **A. `latest` + a default `checkpointWhen` (every 100 changes) set by tiny** | small database; simple                     | a fork keeps the newest board; no undo     |
| B. `rewindable` + `fork: "asOf"` by default                                  | forks are right; "undo the AI" is possible | keeps every change: grows; more to explain |
| C. The app picks per document                                                | right per case                             | one more thing to learn on day 1           |

### D5. Shape changes when you edit `app.ts` (limits 6, 7). **Decided: the app manages it by a version per document.**

`version: 2` plus `migrate: { 2: (old) => new }`; tiny chains the steps. The loader refuses a reload whose version has
no step (the old one keeps running), and a scope change of the same document. Tested without a restart (section 5.2).

| Pros                                                                        | Cons                                                      |
| --------------------------------------------------------------------------- | --------------------------------------------------------- |
| one number to raise; each step small and written once                       | a step to write for every shape change                    |
| lazy: a chat migrates when it is touched; open screens update by themselves | going back to older code is refused once a chat moved on  |
| mistakes are loud at reload, not in the middle of a chat                    | old chats nobody opens stay on the old version (harmless) |

### D6. Kind B (Claude Code, agy) and apps (limits 11, 12)

> **Decided:** vendor chats get the UI tools in v1 (agy drives the first demo); see [custom-ui.md](custom-ui.md) section 7.

| Option                                                                                     | Pros                                   | Cons                                                                       |
| ------------------------------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------- |
| **A. Apps v1 run on the Tiny loop only; kind B gets app actions later**                    | small; workflows work; fast tool calls | a Claude Code chat cannot drive the canvas yet                             |
| B. Kind B from day 1: actions over MCP (in-process for Claude Code, loopback HTTP for agy) | any chat drives any app                | slower (13.7 s a call on agy); agy's file cache; workflows still Tiny-only |

### D7. Names and where a custom UI lives (limit 14). **Decided: no new concept; declared in the main file.**

```yaml
# assistant/tiny.yaml: the one main file of an assistant
ui: ./canvas # optional. Leave it out and you get the standard chat.
```

```text
assistant/canvas/      what `ui:` points to; the AI writes it for you from tiny's guide
  state.ts             documents (version, rev) and actions
  index.html  view.js  view.css
```

tiny checks it when it loads (start and every reload) and refuses a broken one with a clear message; the standard
chat keeps working. MCP Apps keep their name.

### D8. "All state in pi-durable" (limit 13)

| Option                                                                                                    | Pros                             | Cons                              |
| --------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------------------------- |
| **A. Reword: pi-durable holds conversations and app state; `app_*` tables are the index (lists, logins)** | true today; no migration         | two places, explained             |
| B. Move sessions, projects and settings into pi documents                                                 | one place, as the principle says | a big migration with no user gain |

### D9. Order of the work. **Decided: finish the POCs here, then start.**

The React web app goes native later: after the first custom UI works, the chat is rebuilt the same way, and React,
Tailwind and Vite are removed when it matches. First demo: a canvas with images made by agy (section 5.5).

## 4. Corrections made to the docs

- apps.md said a restart never adds a note twice, that the transcript shows all actions, that kind B gets app tools
  through the existing connectors bridge (it wraps remote servers only, `mcp/bridge.ts`), and used `/api/chats`
  (the API says `sessions`). Fixed.
- plan.md said all state is in pi-durable, that agy's HTTP MCP had been tested (it had not; it has now),
  and that a turn stops before an overflow (it needs tiny's own check). Fixed.

## 5. Round 2 (after the owner's notes)

### 5.1 State through a tool: does the AI re-read? (real models)

Script: `poc-app/refresh.ts` (POC scratch, not in the repo). Tiny loop (pi-durable) + Claude through
the `claude` CLI login. Turn 1: the AI adds "Launch in March" and "Private beta". Then you, in the view: rename it to
"Launch in May", delete "beta", add your own "Pricing page". Turn 2 asks one of four things. 3 runs each on Haiku 5.5.

| Turn 2 asks                                  | What the AI did                                                                                          |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| "Link my pricing note to the launch note"    | read first (it does not know that note), linked the right one, said May: 11 of 12 (one run ended early)  |
| "Change the beta note…" (it thinks it knows) | acted from memory first, got "no note beta", then read, said May: 12 of 12; it never brought "beta" back |
| "When do we launch?" (no action at all)      | **answered "March" from memory**, unless a line told it (D3 table)                                       |
| "Refresh the canvas, then…"                  | read, said May: 12 of 12                                                                                 |

So: for questions with no action, a line in the system prompt is what helps. For writes, see sections 5.6 and 5.7.

### 5.2 A version bump while a chat is open

Script: `poc-app/reload.ts` (POC scratch, not in the repo). In one daemon (no restart): version 1 written, a
watch open; then version 2 with `migrate` is used. The new code read the migrated value (`color: "yellow"`,
`title: "Untitled"`), wrote, and **the watch that was open before saw both changes**. The version 1 code then got
`has newer version 2 than 1`.

### 5.3 A native view in a real browser

Files: `poc-native/` (POC scratch, not in the repo) (`lib/tiny.css`, `lib/tiny.js`,
`assistant/spaces/idea-canvas/view.html|js|css`, `daemon.ts`). pi-durable documents -> a feed (server-sent events) ->
`view.html` in a frame; the view -> `POST /act` -> one commit with a transcript entry and an action id.

| Check                                                          | Result                                   |
| -------------------------------------------------------------- | ---------------------------------------- |
| Files load; `../` in the path refused                          | 200s; 404                                |
| AI adds 3 notes and 2 links -> the view draws them live        | yes (Chrome)                             |
| Drag a note -> `act("moveNote")` -> commit -> the line follows | yes (Chrome)                             |
| Link to a missing note                                         | 400 "no such note: nope"; nothing stored |
| The same action id twice                                       | second: "repeat: skipped"                |
| Size of everything a view needs                                | `tiny.css` 1.9 KB, `tiny.js` 1.2 KB      |

### 5.4 Why agy is slow, measured

Script: `poc/acp-time.ts` (POC scratch, not in the repo). One agy session, our HTTP MCP server, timestamps from agy's own updates:

```text
 ask 1 "call echo once"           12.3 s   3 model round trips
    4.6 s  round trip 1: decides, then reads ~/.gemini/antigravity-cli/mcp/tinytime/echo.json   <- first use only
    8.8 s  round trip 2: calls echo; our server answers at once
   12.3 s  round trip 3: writes the reply
 ask 2 "call echo again"           7.5 s   2 round trips (no schema read now)
 ask 3 "call echo 3 times"         7.5 s   2 round trips (the 3 calls go out together)
```

- The cost is agy's model round trip, about 3.5-4 s each (it sends ~12k tokens of its own prompt and ~60 tools every
  time, mostly cached). Our tool adds nothing measurable.
- Claude on the Tiny loop did read + connect in 3-4 s in 5.1: about 1.3 s a round trip on Haiku.
- So an AI that places 10 notes costs agy about the same as 1 note _if_ it sends them together, and about 4 s per
  step if it goes one by one.
- **The files:** at `session/new`, agy writes one JSON file per tool plus `instructions.md` into
  `~/.gemini/antigravity-cli/mcp/<server name>/`. It rewrites them on every new session (so they are never stale), but
  never deletes them. tiny should use one fixed name (`tiny`) for its server, so there is one folder, and remove it on
  uninstall. Your agy settings file (`mcp_config.json`) is not touched.

### 5.5 A canvas with images made by agy

Script: `poc/acp-image.ts` (POC scratch, not in the repo). agy over ACP, with our canvas as a loopback HTTP MCP
server (`canvas_read`, `canvas_add_image`). Ask: "read the canvas, make one pixel-art chicken sprite for that game,
place it at 300, 40".

```text
  4.8 s  reads the schema files of our 2 tools (first use)
  8.4 s  canvas_read -> sees "Game: cozy farm"
 17.6 s  invoke_subagent "generate a pixel-art chicken…"     <- the image is made inside a subagent:
 44.9 s  (no events for ~27 s)                                   tiny sees nothing until it ends
 44.9 s  shell: sips converts ~/.gemini/antigravity-cli/brain/<conversation>/chicken_<time>.jpg -> ./chicken.png
 50.4 s  looks at the image itself
 55.3 s  canvas_add_image { path: ".../chicken.png", x: 300, y: 40 }  -> placed
 64.0 s  done. 111k tokens (80k cached); about 1% of the weekly Gemini quota
```

| Found                                                                                    | So tiny must                                                                 |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| It works: agy made a good 1024x1024 image and placed it through our tool                 |                                                                              |
| The image is made in a subagent: no progress for ~27 s                                   | show "working (agy subagent)" with a timer, not a frozen chat                |
| The file lands in agy's own folder (`~/.gemini/antigravity-cli/brain/<id>/`), as JPEG    | copy the file into the chat's files inside the action; never keep agy's path |
| It ran a shell command (`sips`) **without asking**: no `session/request_permission` came | decided: always allow; keep agy's working folder outside `assistant/`        |
| "Sprite" = a 1024x1024 picture with a background, not a small transparent sprite         | real sprites need a local step (cut, scale, remove background)               |
| 64 s for one image                                                                       | fine for a canvas; show it as a running step                                 |

### 5.6 "Push without pull": stale writes refused

Same script (`refresh.ts`, variants V3 and V6), Haiku 5.5, 3 runs each. Turn 1: the AI adds "Launch in March". You
rename it to "Launch in May". Turn 2: "Add ' (confirmed)' to the end of the launch note's text."

| Rule                                               | Result                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| No `rev` (actions only check that the note exists) | **3 of 3 overwrote your edit**: "Launch in March (confirmed)"            |
| Old `rev` refused; must read again                 | 0 overwrites; finished 1 of 3 (2 read and stopped)                       |
| Old `rev` refused; the refusal carries the state   | 0 overwrites; finished 2 of 3 in one retry, no read (1 read and stopped) |
| Same, asked to change the deleted "beta"           | refused 3 of 3; never brought back                                       |

Cost: a turn after your edits takes one extra round trip for its first write (about 1-2 s on Haiku). If you keep
dragging while the AI works, its writes keep being refused; each refusal carries the newest state, so one retry is
usually enough.

Decided with the owner in this round: agy drives the canvas demo; vendor CLIs (agy, Claude Code) always allow tools.

### 5.7 Round 3: after the second review

The second review (Fable) found three problems; four POCs settled them.

| POC                                                                                                               | Result                                                                                                                                                                     | So                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Last seen, kept on the server**, on agy: "add 5 notes in one go", you drag once meanwhile (`poc/agy-round3.ts`) | agy sent the 5 together. The 4 that were its own back-to-back writes passed; only the one after your drag was refused. agy re-read and redid them on the new state (+13 s) | replaces the `rev` argument: the server remembers what the AI last saw; refuse only when someone else changed it ([custom-ui.md](custom-ui.md) section 4) |
| **Does agy forward MCP headers?**                                                                                 | yes, on every request. Not in its MCP cache, **but saved in its conversation database** (`~/.gemini/antigravity-cli/conversations/*.db`)                                   | never send `TINY_TOKEN`; a token per agy process, replaced at every start and resume                                                                      |
| **Two agy sessions, same server name, other tools**                                                               | the second session **replaced** the first one's cached schema files (it does delete)                                                                                       | one server name per chat (`tiny-<chat id>`); remove its folder when the chat is deleted                                                                   |
| **300 drags with an entry each**, through the conversation's live window (`poc-app/feed.ts`, faux)                | with entries: the window held 50 drag entries and **no chat message**; without: the chat stayed                                                                            | your actions write no entry; the AI's actions are tool calls already                                                                                      |

Also changed after the review:

- **Security:** the agy MCP endpoint lives on the main server behind its login checks (the POC used a separate
  server with no checks); `/ui/` serves only a plain subfolder, only listed file types, never dotfiles or `.ts`;
  file arguments are checked (a real image, at most 20 MB) and copied before the commit (the POC tool took any
  path); agy's working folder stays outside `assistant/`.
- **Cut from v1:** a transcript entry for your actions, the `rev` argument, documents shared by all chats,
  workflows inside the UI folder, our own migration map (pi-durable's `migrate` is passed through), component
  classes in `tiny.css`, a chat's `app` column, "chat as an app" as a separate step.
- **Docs fixed:** about 15 lines that contradicted the decisions or the code (old `apps/` paths, "compaction off",
  "vendor CLIs later", the dropped "changed since your last turn" line, a reload of `ui:` that nothing did yet, and
  the page policy that blocks same-origin frames today). `apps.md` became [custom-ui.md](custom-ui.md).
