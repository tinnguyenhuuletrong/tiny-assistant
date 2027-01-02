# Custom UI: turn your assistant into an app

The chat is the default. Your assistant can also have its own screen beside it: a canvas, a checklist, a dashboard,
anything you can draw in a web page. You and the AI work on the same state: you click and drag, the AI calls tools,
and both see each other's changes live.

![A chat plans a race with its pace and food, draws a mascot, and makes a shop board; changes on the phone show on the laptop](media/three-apps.gif)

_Three apps, one engine: [`examples/apps`](../examples/apps)._ ([MP4](media/three-apps.mp4))

The whole idea fits in one line: **the state lives in the daemon, the view only draws it.**

```text
   you (the view)                   the AI (any chat)
   click, drag, type                tools ui_read, ui_<action>
          \                              /
           \   act(name, args)          /
            v                          v
      +------------------------------------+
      |  state.ts: documents + actions     |   one durable document per chat;
      |  each action = one commit          |   an action that throws stores nothing
      +------------------------------------+
                       |
                       |  the chat's live feed (the same one the chat uses)
                       v
            watch(draw) in the view, in every open browser
```

- **Durable.** The state is pi-durable documents, stored with the chat. Restart the daemon, open the chat on your
  phone: it is all there.
- **One way to change it.** Actions, from the view or from the AI. No second copy of the state anywhere.
- **Plain web.** A view is `index.html`, a script, and a stylesheet. No build step, no framework.
- **Every engine.** The AI's tools work in Tiny, Claude Code, and agy chats alike.

## Try the three apps

```sh
cp -R examples/apps assistant
cp assistant/tiny.example.yaml assistant/tiny.yaml   # it says: ui: race; or pixel, or shop
make start
```

Start a chat and ask: "Plan my race from race/course.csv. I run 30 km a week". The course, your splits, and what to eat
land on the screen as the AI adds them. Change the goal time yourself: every arrival and pace follows. Then ask: "It
will be hot, plan for that". What to ask the other two is in
[their README](../examples/apps/README.md).

## Try the canvas

```sh
cp -R examples/canvas assistant
cp assistant/tiny.example.yaml assistant/tiny.yaml   # it says: ui: canvas
make start
```

Open <http://127.0.0.1:7777>, start a chat, and the canvas shows beside it. Double-click it to add a note, drag notes
around, zoom (pinch, `+` `-` `0`, or Fit to see every note), click a picture to see it big, and ask the AI: "Group these notes by topic", or "Add three ideas for a game". With
agy (`engines: [claude-code, agy]` in `tiny.yaml`, after `agy login`) you can also ask for a picture on the board.

## Build one: a checklist in 3 files

The smallest useful custom UI: a checklist. The AI adds items, you tick them off.

**1. Declare it** in `assistant/tiny.yaml`:

```yaml
ui: checklist
```

**2. The state**, `assistant/checklist/state.ts`. Documents hold the data; actions are the only way to change it:

```ts
import { action, bool, defineUI, doc, obj, opt, str } from "tiny-assistant/define";

type List = { items: { id: string; text: string; done: boolean }[] };

export default defineUI({
	docs: {
		list: doc<List>({ version: 1, initial: () => ({ items: [] }) }),
	},
	actions: {
		add: action({
			args: obj({ text: str({ minLength: 1 }) }),
			model: "Add an item to the user's checklist.", // with this text, the AI gets the tool ui_add
			run: ({ list }, a) => {
				list.items.push({ id: crypto.randomUUID().slice(0, 8), text: a.text, done: false });
			},
		}),
		tick: action({
			args: obj({ id: str(), done: opt(bool()) }),
			model: "Mark an item done (or not done, with done: false).",
			run: ({ list }, a) => {
				const item = list.items.find((each) => each.id === a.id);
				if (!item) throw new Error(`no item ${a.id}`); // nothing is stored; the caller sees this message
				item.done = a.done ?? true;
			},
		}),
	},
});
```

**3. The view**, `assistant/checklist/index.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="/tiny.css">
<style>
	body { margin: 0; padding: 24px; background: var(--tiny-bg); color: var(--tiny-fg); font-family: var(--tiny-font); }
	li { list-style: none; padding: 6px 0; }
	.done { color: var(--tiny-faint); text-decoration: line-through; }
</style>
</head>
<body>
<h1>Checklist</h1>
<ul id="items"></ul>
<script type="module">
	import { connect } from "/tiny.js";
	const ui = await connect(); // the chat this view sits beside

	ui.watch(({ list }) => {
		document.getElementById("items").replaceChildren(
			...list.items.map((item) => {
				const row = document.createElement("li");
				row.innerHTML = `<label><input type="checkbox"> <span></span></label>`;
				row.querySelector("span").textContent = item.text;
				row.querySelector("span").className = item.done ? "done" : "";
				const box = row.querySelector("input");
				box.checked = item.done;
				box.onchange = () => ui.act("tick", { id: item.id, done: box.checked });
				return row;
			}),
		);
	});
</script>
</body>
</html>
```

Restart the daemon (it reads `tiny.yaml` at start), open a chat, and say "Plan my Saturday: groceries, gym, call
mom". The AI calls `ui_add` three times; the items appear as it goes. Tick one; ask "what is left?", and the AI reads
the list again (`ui_read`) before it answers.

From here on, edits to `state.ts` reload by themselves; reload the page to see a changed view.

## Reference

### `tiny.yaml`

`ui: <folder>`: a folder in your assistant folder, holding `state.ts` and `index.html`. Not `tools` or `workflows`. A
missing folder or `state.ts` stops the start with a clear message.

### `state.ts`

```ts
import { action, defineUI, doc, file } from "tiny-assistant/define";
```

| API                                                 | What it is                                                                                                |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `defineUI({ docs, actions })`                       | the default export. Names are letters, digits, and `_`                                                    |
| `doc<T>({ version, initial, migrate? })`            | a document: one per chat, stored with it. `initial()` makes a new chat's value                            |
| `action({ args, model?, run(docs, args, caller) })` | a change. `args` is a schema (`obj`, `str`, `num`, ... as in tools). `run` changes the documents in place |
| `model: "..."`                                      | lets the AI call it, as the tool `ui_<name>`, described by this text. Without it, only the view can       |
| `caller`                                            | `"you"` or `"model"`, if an action should behave differently                                              |
| `file()`                                            | an argument that is an image (a top-level argument): see [Images](#images)                                |

- **One action is one commit.** If `run` throws, nothing is stored, and the caller (the view or the AI) gets the
  message.
- **Changing a document's shape:** raise `version` and give `migrate(old, fromVersion)`. Each chat's document is
  migrated the first time anything touches it; open views update by themselves.
- **A broken `state.ts`** (a syntax error, a wrong export) keeps the last good one running, and chats keep working;
  the problem is in the daemon's log and in `GET /api/state` (`ui.problem`).

### The AI's side

- It gets `ui_read` (all documents, as JSON) and `ui_<action>` for each action with a `model` text, plus a few
  lines in its instructions: there is a screen beside the chat, and what it is for belongs there.
- It is **not** shown the state on every message: it reads it when it needs to, the way you would refresh a page.
- **You and the AI at the same time.** Changes go in one after the other, each whole or not at all, and tiny compares
  them part by part: one value in a document (`fuel/gel-1/at`) is the smallest part. If you changed a part since
  the AI last read the state, the AI's change to that part is refused, and it has to call `ui_read` before it tries
  again. Like `git push` refusing a branch you have not pulled, but only where you both changed the same thing: its
  changes to other parts go through. Your own actions are never refused: the view always shows the newest state.
- In Claude Code chats the tools come from an MCP server named `tiny`; in agy chats from one named `tiny-<chat id>`.

### The view

The web app shows `<folder>/index.html` beside the open chat (on a phone, as a tab next to the chat). Drag the line
between them to resize; the panel button in the chat's header, or ⌘. (Ctrl+. elsewhere), hides and shows it. In the TUI,
`/open` opens it in your browser. It is served from the daemon, behind the same login as everything else.

**`/tiny.js`**, the only library a view needs:

```js
import { connect } from "/tiny.js";
const ui = await connect(); // the chat from the page's URL (?session=12)
ui.watch((docs) => draw(docs)); // now, and after every change by anyone; returns a function that stops it
await ui.act("tick", { id }); // rejects with the action's error; the change itself arrives through watch
ui.docs(); // the documents now
```

`connect({ session, baseUrl, token })` also works outside the web app (a script, a test).

**`/tiny.css`**, the shell's look as variables, light and dark: `--tiny-bg`, `--tiny-surface`, `--tiny-surface-2`,
`--tiny-fg`, `--tiny-muted`, `--tiny-faint`, `--tiny-border`, `--tiny-border-strong`, `--tiny-accent`,
`--tiny-accent-fg`, `--tiny-action`, `--tiny-action-fg`, `--tiny-danger`, `--tiny-success`, `--tiny-warn`,
`--tiny-code-bg`, `--tiny-radius`, `--tiny-radius-card`, `--tiny-font`, `--tiny-font-display`, `--tiny-mono`. In the web
app the view gets the colors the user picked there, and follows a change at once. What each one is for:
[design-system.md](design/design-system.md).

**What `/ui/` serves:** files inside the folder with these types only: `.html .js .css .png .jpg .jpeg .webp .gif .svg
.json .woff2`. Never dotfiles, never `.ts` (so `state.ts` stays the daemon's), never anything outside the folder.

### Images

An argument declared with `file()` takes an image. The AI passes a path on its machine; before the action runs, tiny
checks the bytes are a PNG, JPEG, WebP, or GIF of at most 20 MB, copies it into the assistant's files, and `run` gets
the copy's address, `/ui-files/<hash>.png`, which a view shows with a plain `<img src>`. So the AI can put a picture it
made on your canvas, but not a `.env` file. The view can pass `/ui-files/...` addresses it already has, nothing else.

## Good to know

- **The state is per chat.** Each chat has its own board. Documents shared by all chats, undo, and a view that reloads
  itself are not there yet: each is small to add when a real UI needs it.
- **Small parts, small actions.** Keep things that change on their own apart: an object by id (`fuel[id].at`)
  rather than one long text or a list that is replaced whole. Then you and the AI are seldom in each other's way. What
  belongs together goes in one action (the race's `shiftFuel`), so nobody sees half of it.
- **Store facts, work out the rest.** The shop board stores what was sold; the view adds it up. One corrected number
  changes every chart, and there is no total that can be wrong.
- **Ids as keys.** If a document keys things by an id that the AI or the view sends (`notes[id]`), limit ids to a
  pattern (`str({ pattern: "^[A-Za-z0-9_-]+$" })`) and look them up with `Object.hasOwn`, so `__proto__` is not an id.
  Or use an array, as the checklist does.
- **Keep views dumb.** Draw from `watch`, change through `act`. Anything a view keeps on its own is lost on reload and
  invisible to the AI.
- **Mind the AI's view of your data.** `ui_read` sends all documents to the model. Keep big things (images) as
  `/ui-files/` addresses, not as data.
- **How it is built:** [design/v2/custom-ui.md](design/v2/custom-ui.md) has the spec, and
  [design/v2/evidence.md](design/v2/evidence.md) the tests with real models behind each decision.
