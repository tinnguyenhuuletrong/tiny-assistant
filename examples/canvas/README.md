# Canvas: an assistant with a custom UI

A board of sticky notes beside the chat. You drag and edit notes; the AI adds, edits, and arranges them. Both change the
same state, so each sees the other's work.

```sh
cp -R examples/canvas assistant
cp assistant/tiny.example.yaml assistant/tiny.yaml   # it says `ui: canvas`
make start
```

```text
assistant/
  tiny.yaml        ui: canvas
  canvas/
    state.ts       the documents (one board per chat) and the actions that change them
    index.html     the view, shown beside the chat (`/open` in the TUI opens it in a browser)
    view.js        draws the board and calls actions, with /tiny.js
    view.css       its look, with the shell's colors from /tiny.css
```

How it works ([the guide](../../docs/custom-ui.md) builds one from scratch; the spec is
[docs/design/v2/custom-ui.md](../../docs/design/v2/custom-ui.md)):

- **State is pi-durable documents.** `doc<Board>(...)` in `state.ts` is one durable document per chat, in the chat's
  feed as `docs["ui.board"]`. A change of shape raises `version` and adds `migrate`.
- **Actions are the only way to change it.** One action is one commit; if `run` throws, nothing is stored.
- **The AI uses the same actions** as tools (`ui_addNote`, ...), plus `ui_read`. It is told about the UI, not shown
  it: it reads the board when it needs to.
- **The view is plain HTML, CSS, and JS.** `connect()` from `/tiny.js` gives `watch(draw)` and `act(name, args)` over
  the chat's own feed; `/tiny.css` gives the shell's colors as `--tiny-*` variables, light and dark.
- **Push without pull.** If you changed the board since the AI last saw it, its write is refused with the current
  board, and it redoes the change on that.
