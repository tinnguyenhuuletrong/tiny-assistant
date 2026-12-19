# tiny-assistant v2

Approved 2026-12-19; steps 1 to 5 built (see [plan.md](plan.md), section 11). Read in this order:

| Doc                          | What it holds                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| [plan.md](plan.md)           | the whole plan: principles, the two kinds of chat, code layout, context, connectors, the build steps |
| [custom-ui.md](custom-ui.md) | the spec for one custom UI per assistant (documents, actions, a plain HTML view)                     |
| [evidence.md](evidence.md)   | why: the POCs, the hidden limits they found, and each decision with its pros and cons                |

## Principles

1. **Minimal.** Only what is needed to work. Add later when a real use asks for it.
2. **Clear: state -> view, all durable.** pi-durable holds conversations and UI state; every screen (web, phone, TUI)
   is a function of it. tiny's own tables are only the index (chats, projects, logins).
3. **No over-engineering.** The smallest thing that works, then stop.

## The decisions, in one table

| Area        | Decision                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Chat kinds  | Two, no middle: the Tiny loop (we control it) and vendor CLIs (Claude Code, agy) made minimal                                         |
| Custom UI   | One per assistant, declared in `tiny.yaml` (`ui: canvas`); without it, the standard chat                                              |
| Views       | Plain HTML, CSS, JS; the shell serves `/tiny.css` (variables) and `/tiny.js` (connect, watch, act)                                    |
| State       | pi documents per chat, with `version` + `migrate`; newest value, a snapshot every 100 changes                                         |
| Writes      | One action = one commit. AI writes are refused if someone else changed the state since it last saw it, and get the current state back |
| Reads       | Pulled by `ui_read`; one system-prompt line; a refresh button                                                                         |
| Vendor CLIs | Always allow; Claude Code's Chrome off by default; agy's MCP endpoint per chat, token per process                                     |
| Context     | Project files on, as a switchable row; compaction on, always shown in the chat                                                        |
| Logins      | None of tiny's own yet; Accounts shows the claude and agy status                                                                      |
| Web app     | React for now; the chat is rebuilt as a native UI later, then React, Tailwind and Vite go                                             |
| First demo  | A canvas with images made by agy, driven by an agy chat                                                                               |
| Build order | Behaviour first: [plan.md](plan.md) section 11                                                                                        |
