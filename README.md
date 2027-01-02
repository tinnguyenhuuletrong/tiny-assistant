# tiny-assistant

Your own AI assistant, defined in one folder and running on your own machine. Chat from the browser, your phone, or
the terminal; run it on Claude Code, Google's agy, or any model; and when a chat is not enough, give it a screen of its
own that you and the AI both work on.

![tiny in its four palettes: a chat, a question for you, a running answer, and a new chat](docs/media/looks.png)

_Above: the web app in its four palettes. Each has a day and a night version, and you pick one in the app._

![A coding task typed on the phone, followed on the laptop](docs/media/web-demo.gif)

_A chat in a project folder: the agent reads the code, edits it, and runs it. Waiting is shown four times faster._
([MP4](docs/media/web-demo.mp4))

## Try it

You need [Bun](https://bun.sh) and [Claude Code](https://code.claude.com), logged in (`claude auth login`).

```sh
git clone https://github.com/tinnguyenhuuletrong/tiny-assistant.git && cd tiny-assistant && make install
cp -R examples/basic assistant && cp assistant/tiny.example.yaml assistant/tiny.yaml
make start   # http://127.0.0.1:7777
```

Open <http://127.0.0.1:7777>, start a chat, and ask: "What time is it in Tokyo, and what is example.com about?". Then
add a project folder and ask it to change something in the code.

For a screen beside the chat that you and the AI both edit, copy `examples/apps` instead: see
[Custom UI](docs/custom-ui.md).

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

**Same chat, two clients:** a workflow started in the terminal asks a question, the phone answers it, and both show the
result. ([MP4](docs/media/approval-sync.mp4))

![The TUI starts an expense approval, the phone approves it, and both show the run complete](docs/media/approval-sync.gif)

**See who is working:** subagents, background commands, and schedules are one tap away, and you can stop them.
([MP4](docs/media/running-demo.mp4))

![Two subagents at work, listed on the phone](docs/media/running-demo.gif)

**Three apps, one engine:** a race plan, a pixel studio, and a shop board, each a folder of plain web files. You build
them up by chatting, and change them by hand at the same time. ([MP4](docs/media/three-apps.mp4))

![A chat plans a race with its pace and food, draws a mascot, and makes a shop board; changes on the phone show on the laptop](docs/media/three-apps.gif)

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

Examples to copy: [`examples/basic`](examples/basic) (the chat, with tools and workflows),
[`examples/apps`](examples/apps) (three custom UIs: a race, pixel art, a shop board), and
[`examples/canvas`](examples/canvas) (one more: a board of notes).

## Status

Experimental, like pi-durable and pi-claude-code underneath. Made on and for macOS first. Read
pi-claude-code's notes on how Anthropic bills `claude -p` usage before relying on it.

## License

MIT
