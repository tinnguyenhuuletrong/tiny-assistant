# tiny-assistant

Your own AI assistant, defined in one folder and running on your own machine. Chat from the browser, your phone, or
the terminal; run it on Claude Code, Google's agy, or any model; and when a chat is not enough, give it a screen of its
own that you and the AI both work on.

![An agy chat generated a pixel-art chicken and put it on the canvas, next to the note asking for it](docs/media/canvas-agy.jpg)

_Above: "Read the canvas, then make the first sprite it asks for." The AI read the board, generated the picture, and
placed it next to the note. You drag notes, it reads them back. Everything is saved: restart, and it is all there._

## Try it

You need [Bun](https://bun.sh) and [Claude Code](https://code.claude.com), logged in (`claude auth login`).

```sh
git clone https://github.com/tinnguyenhuuletrong/tiny-assistant.git && cd tiny-assistant && make install
cp -R examples/canvas assistant && cp assistant/tiny.example.yaml assistant/tiny.yaml
make start   # http://127.0.0.1:7777
```

Open <http://127.0.0.1:7777>, start a chat, and ask: "Add five ideas for a weekend project to the canvas, grouped by
cost". Then drag one, and ask "Which one did I move?".

For the standard chat only, copy `examples/basic` instead.

## What you get

|                                  |                                                                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **One folder is your assistant** | settings, secrets, tools, workflows, and an optional custom UI, in `assistant/`. The rest of this repo is the library.              |
| **Durable**                      | every model turn, tool call, and workflow step is committed to SQLite before it is shown. Restart mid-answer and the work picks up. |
| **Your subscriptions**           | chats run on tiny's own loop with any model, on Claude Code (your Pro/Max plan), or on agy (your Google plan); steer them mid-turn. |
| **Every screen in sync**         | the web app (add it to your phone's home screen) and the terminal client follow the same chats live.                                |
| **Custom UI**                    | a page beside the chat drawn from state that both you and the AI change. Plain HTML, no build step.                                 |
| **Workflows**                    | TypeScript jobs whose steps are saved: they resume after a crash, undo themselves on failure, and can wait days for your answer.    |
| **MCP servers**                  | listed once, used by every chat and engine, with sign-in and MCP Apps; switch each on or off per chat.                              |
| **Context you can see**          | what the model sees, block by block with sizes; nothing is injected behind your back.                                               |

**Same chat, two clients:** a question typed in the terminal streams to the phone, and the reply sent from the phone
shows in the terminal.

![The TUI and the phone web app following one session](docs/media/sync-demo.gif)

## How it works

```text
 browser / phone ─┐                                ┌─ engines: Tiny (any model) · Claude Code · agy
                  ├─ REST + WebSocket ─ daemon ────┤
 terminal (TUI) ──┘  one live feed per chat  (Bun) └─ SQLite: chats, documents, tasks, search, costs
                                               │
                                assistant/ ────┘  tools, workflows, ui: reloaded as you edit
```

One idea runs through it: **state lives in the daemon, clients only draw it.** A chat, a workflow run, and a custom
UI's documents are all [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) state; every
client gets the same changes from the same feed, so they cannot disagree.

## Docs

| Read                                               | To                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| [Getting started](docs/getting-started.md)         | set up your assistant folder, use it from your phone, and run the TUI anywhere |
| [Custom UI](docs/custom-ui.md)                     | build a screen for your assistant, from a 3-file checklist to the canvas       |
| [Tools and workflows](docs/tools-and-workflows.md) | give the AI your own tools; script jobs that resume, roll back, and ask you    |
| [Engines](docs/engines.md)                         | choose between Tiny, Claude Code, and agy; attachments; monitoring; adding one |
| [MCP servers](docs/mcp.md)                         | connect MCP servers, sign in to them, and show their apps                      |
| [Reference](docs/reference.md)                     | settings, security, the API, the data on disk, development                     |
| [Design](docs/design/v2/README.md)                 | why it is built this way, with the experiments behind each decision            |

Examples to copy: [`examples/basic`](examples/basic) (the chat, with tools and workflows) and
[`examples/canvas`](examples/canvas) (a custom UI).

## Status

Experimental, like pi-durable and pi-claude-code underneath. Made on and for macOS first. Read
pi-claude-code's notes on how Anthropic bills `claude -p` usage before relying on it.

## License

MIT
