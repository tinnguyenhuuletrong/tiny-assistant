# tiny-assistant v2: custom UI

Status: **approved as v2, 2026-12-19.** Index: [README.md](README.md). Every rule here was tested; the evidence is in
[evidence.md](evidence.md). The overall plan is [plan.md](plan.md).

Principles: **minimal**, **clear (state -> view), all durable**, **no over-engineering**.

## 1. The rule

An assistant has the standard chat. It may also declare **one custom UI**: documents, actions, and a view.

- **Documents** hold all of the UI's state. They are pi-durable documents, one set per chat, durable in SQLite.
- **Actions** are the only way to change them. You call them from the view; the AI calls them as tools. One action is
  one commit.
- **The view** is a function of the documents. It reads them and calls actions. Nothing else.

```text
   you, in the view                       the AI (Tiny loop, Claude Code or agy)
   act("moveNote", args)                  ui_addNote(args)        (a tool call)
          \                                     /
           +------------- action ---------------+
                            |
                            v
          one commit -> the chat's documents (pi-durable, SQLite)
                            |
                            |  merged into the chat's feed, like `tiny.agent` today
                            v
          view = f(documents)   in the frame beside the chat, on every screen
```

## 2. Declaring it

```yaml
# assistant/tiny.yaml
ui: canvas # a folder inside assistant/. Leave it out for the standard chat only.
```

`ui` must name a plain subfolder of `assistant/`: no `.`, `..`, `~`, or absolute path. The loader refuses anything
else at start.

```text
assistant/canvas/
  state.ts      documents and actions          (required)
  index.html    the view                       (optional: without it, the AI still has the actions)
  view.js       plain ES module
  view.css      plain CSS
  *.png *.svg   any files the view needs
```

You do not have to write it: ask the AI, which follows tiny's guide (`docs/custom-ui.md` in the library, written
for that). tiny checks the folder at start and whenever a file in it changes, and refuses a broken one with a clear
message; the standard chat keeps working.

## 3. `state.ts`

```ts
// assistant/canvas/state.ts
import { action, defineUI, doc, num, obj, str } from "tiny-assistant/define";

export type Note = { text: string; x: number; y: number; image?: string };
export type Board = { notes: Record<string, Note> };

export default defineUI({
	docs: {
		board: doc<Board>({
			version: 1,
			initial: () => ({ notes: {} }),
			// version 2 and later: migrate: (old, fromVersion) => newValue   (passed straight to pi-durable)
		}),
	},
	actions: {
		addNote: action({
			args: obj({ id: str(), text: str(), x: num(), y: num() }),
			model: "Add a sticky note.", // with `model`, the AI gets it as the tool `ui_addNote`
			run: ({ board }, a) => {
				board.notes[a.id] = { text: a.text, x: a.x, y: a.y };
			},
		}),
		moveNote: action({
			args: obj({ id: str(), x: num(), y: num() }), // no `model`: only you, from the view
			run: ({ board }, a) => {
				const note = board.notes[a.id];
				if (!note) throw new Error(`no such note: ${a.id}`);
				Object.assign(note, { x: a.x, y: a.y });
			},
		}),
	},
});
```

- `run` changes the documents in place. If it throws, nothing is stored and the caller gets the error.
- tiny adds one more tool, `ui_read`, which returns the documents.
- Document kinds are `ui.<name>`, so they never meet tiny's or pi's own.

## 4. The AI and the state

**Pulled, never injected.** The AI sees the state only by calling `ui_read`. Two more things keep it right:

1. **Push without pull, part by part, kept on the server.** For each chat, tiny keeps the paths _you_ changed since the
   AI's last `ui_read` (`board/notes/a/x`), found by comparing the documents before and after each action. An AI write
   that touches one of them, holds one, or is inside one is refused, stores nothing, and says what is there now; the AI
   calls `ui_read` and redoes it. Its writes to other parts pass, with a line that says what you changed. Only
   `ui_read` counts as having seen your changes: an AI often sends several writes at once, and those after a refused
   one were made without knowing about it. No `rev` argument in any tool.
   _Changed 2027-01-01._ Before, one counter for all documents refused the first AI write after any change of yours,
   and let the rest of the same batch through, so they could overwrite you.
2. **A few lines in the instructions** (`UI_INSTRUCTIONS`; the system prompt, or the MCP server's instructions for
   vendor CLIs): do what the UI is for there, not in a file, and call `ui_read` before relying on its state. Claude Code
   shows its model only tool names at first; not told, it drew the pixel app's picture as an SVG file. Plus a **refresh** button in the chat, which sends "refresh".

## 5. Your actions, from the view

- `POST /api/sessions/:id/act { action, args }`: validated against `args`, one commit, the error back if `run` throws.
- **No transcript entry** for your actions: a drag would otherwise push the chat out of its own live window (a
  conversation's view keeps the last 50 entries). The AI's actions are tool calls, so they are in the transcript
  already.
- No revision check: the view always has the newest state.

## 6. The view

```html
<!-- assistant/canvas/index.html -->
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Canvas</title>
<link rel="stylesheet" href="/tiny.css">
<link rel="stylesheet" href="view.css">
</head>
<body>
<main id="board" aria-label="Canvas"></main>
<script type="module" src="view.js"></script>
</body>
</html>
```

```js
// assistant/canvas/view.js
import { connect } from "/tiny.js";
const ui = await connect(); // which chat: from the page's URL

ui.watch(({ board }) => {
	/* draw `board`: now, and after every change by anyone */
});

async function dropped(id, x, y) {
	try {
		await ui.act("moveNote", { id, x, y });
	} catch (error) {
		/* show error.message */
	}
}
```

- **`/tiny.css`**: the shell's look as CSS variables only (`--tiny-bg`, `--tiny-fg`, `--tiny-muted`, `--tiny-border`,
  `--tiny-accent`, `--tiny-radius`, `--tiny-font`, light and dark). The shell's own Tailwind theme reads the same
  variables, so both match.
- **`/tiny.js`**: `connect()`, `watch(draw)`, `act(name, args)`. tiny builds it from `@tiny/core`'s `client.ts`, so
  the view uses the same session feed as the web app and the TUI: no second copy of the state.
- The shell shows `index.html` in a frame beside the chat, at `/ui/index.html?session=12`, same origin (the page
  policy gets `frame-src 'self'`). The TUI shows the chat as usual; `/open` prints the link to the view.

**Serving `/ui/`:** only files inside the `ui` folder, only these types: `.html .js .css .png .jpg .jpeg .webp .gif
.svg .json .woff2`. Never dotfiles, never `.ts`, never `..`. Behind the same login as the rest of the web app.

## 7. Chats on vendor CLIs

The AI's actions work in every kind of chat:

| Chat kind   | How it gets `ui_*` tools                                                             |
| ----------- | ------------------------------------------------------------------------------------ |
| Tiny loop   | a tool set per chat (pi-durable `modelTools`)                                        |
| Claude Code | an in-process SDK MCP server per chat (like `mcp/bridge.ts`)                         |
| agy         | an MCP endpoint on the main server, `/mcp/ui/<chat>`, behind the normal login checks |

For agy:

- **Server name per chat**, `tiny-<chat id>`. agy keeps one schema-cache folder per server name and a new session
  replaces it, so a shared name makes chats overwrite each other. tiny removes the folder when the chat is deleted.
- **A token per agy process**, sent as a header and replaced at every start and resume. agy saves its sessions' MCP
  settings (headers included) in its own conversation database, so tiny never sends `TINY_TOKEN` itself.
- **agy's working folder is outside `assistant/`** (a folder per project, as today). With "always allow", anything
  agy reads can make it run commands; it must not be able to rewrite `state.ts` or `view.js`.

## 8. Files from the AI (images)

An action argument may be a **file**: `args: obj({ image: file() })`. The AI passes a path; before the commit tiny
checks it is a real image (by its bytes, not its name), at most 20 MB, and copies it into the chat's files; `run`
gets the copy's reference. The AI cannot place `.env` or a key on the canvas.

agy makes images inside a subagent: about 27 s with no events. The chat shows the running step with a timer, and
Stop kills agy's process.

## 9. Shape changes

`version` + `migrate(old, fromVersion)`, passed to pi-durable. A chat's documents migrate the first time anything
touches them (a read, an action, the view); open screens update by themselves. Going back to an older `state.ts`
after some chats moved on is refused by pi-durable, and the loader shows that as a clear message. A `migrate` that
throws shows its error in the chat and the view; the documents stay as they were.

## 10. Not in v1

Each is easy to add when a real UI needs it (pi-durable has most already): documents shared by all chats
(`scope: "app"`); workflows inside the UI folder (`ctx.act`); many small documents by key (families); undo of AI
changes (`rewindable`); component classes in `tiny.css`; a TUI text per UI; more than one UI per assistant; a
transcript entry for your own actions.

## 11. Build steps

1. **State and actions on the Tiny loop**, with faux-provider tests: `define.ts` (`defineUI`, `doc`, `action`),
   `config.ts` + `tiny.example.yaml` (`ui`), a new `apps/server/src/ui.ts` (load `state.ts`, `defineDoc` with a
   snapshot every 100 changes, `act`, `ui_read`, last-seen), `loader.ts` (reload), `service.ts` (feed merge, tools per
   chat), `protocol.ts` / `client.ts` / `server.ts` (`POST /act`).
2. **The view:** `/ui/*`, `/tiny.css`, `/tiny.js`, `frame-src 'self'`, the frame beside the chat in `apps/web`, an
   example in `examples/canvas/`. Done with step 1 (`apps/server/src/ui.ts`, `packages/core/src/view.ts`).
3. **agy over ACP** as an engine (always allow; Stop kills the process).
4. **UI tools for vendor CLIs:** the agy MCP endpoint and the Claude Code in-process server; file arguments.
5. **The demo:** a canvas with images made by agy. Later replaced by three apps (`examples/apps`).
