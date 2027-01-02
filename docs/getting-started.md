# Getting started

From nothing to your own assistant, running on your Mac and reachable from your phone.

## Install

You need [Bun](https://bun.sh) 1.3 or newer and [Claude Code](https://code.claude.com) on your `PATH`, logged in to
your subscription (`claude auth login`). Optional: [Tailscale](https://tailscale.com) to reach the daemon from your
phone, and agy (Google's Antigravity CLI, logged in with `agy login`) for agy chats.

```sh
git clone https://github.com/tinnguyenhuuletrong/tiny-assistant.git && cd tiny-assistant
make install
```

## Your first assistant

Your assistant is one folder, `assistant/`. Start from an example:

```sh
cp -R examples/basic assistant     # the chat, with example tools and workflows
# or
cp -R examples/apps assistant      # a race plan, a pixel studio, or a shop board beside the chat
# or
cp -R examples/canvas assistant    # a canvas beside the chat, which you and the AI both edit
cp assistant/tiny.example.yaml assistant/tiny.yaml   # optional with basic; with apps and canvas it turns the custom UI on
make start                         # builds the web app, starts the daemon on http://127.0.0.1:7777
```

Open <http://127.0.0.1:7777>. A few things to try:

- **Chat.** Ask anything. The answer streams with every step the AI takes.
- **Work in a project.** "Add a folder as a project", start a chat in it: the AI reads, edits, and runs code there.
- **Pick who runs the chat.** Tiny (tiny's own durable loop), Claude Code, or agy. See [Engines](engines.md).
- **Run a workflow.** "Workflows" in the sidebar: `checkout` shows a rollback, `expense-approval` asks you a question.
- **The terminal.** `make tui` in another terminal follows the same chats, live.

## Your assistant folder

`assistant/` is your project, kept out of git; everything else in this repo is the library that runs it. The examples in
`examples/` are starting points:

| Example                        | What it is                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| [`basic`](../examples/basic)   | the standard chat, with example tools and workflows; its `tiny.example.yaml` lists every setting |
| [`apps`](../examples/apps)     | three custom UIs: a race plan, a pixel studio, and a shop board; `ui:` picks one                 |
| [`canvas`](../examples/canvas) | a custom UI beside the chat: a board of notes that you and the AI both edit                      |

```text
assistant/
  tiny.yaml     settings (copy tiny.example.yaml, which lists every default)
  .env          secrets: TINY_TOKEN, TINY_MASTER_KEY, model provider keys, anything tiny.yaml uses as ${NAME}
  SYSTEM.md     extra instructions for every chat
  tools/        your tools
  workflows/    your workflows
  canvas/       optional, named by `ui:` in tiny.yaml: a custom UI (state.ts, index.html)
```

Everything in it is optional. Tools, workflows, and `SYSTEM.md` reload as you edit; `tiny.yaml` and `.env` (both kept
out of git) are read at start, so restart the daemon after changing them. A mistake (an unknown key, a wrong type, a
`${NAME}` that is not set) stops the start with the path of every problem. Settings that used to be `TINY_*` variables
are refused with their new place.

To keep the folder somewhere else, such as a git repo of its own, start the daemon with
`TINY_ASSISTANT_DIR=~/my-assistant`. Your tools and workflows import `tiny-assistant/define`, which the daemon provides:
the folder needs no `node_modules`, unless your own code uses npm packages (`bun add` them there).

## Pick your colors

**Colors**, at the bottom of the sidebar, has four palettes: Snow, Sky, Lemon and Grape. Your pick is kept on that device,
and each palette has a day and a night version that follow your system.

## Use it from your phone

```sh
cp assistant/tiny.example.yaml assistant/tiny.yaml  # if you have no tiny.yaml yet: every setting is in examples/basic/
make service-install  # launchd: starts at login, restarts if it dies; logs: make logs
make tailscale-serve  # https://<mac-mini>.<tailnet>.ts.net -> the daemon
```

On the phone, open the tailnet URL and use "Add to Home Screen". Swipe right in a chat to open your chats. Only loopback and tailnet addresses may connect; set
`access.allowedLogins` to restrict it to your Tailscale identity (other tailnet clients then need the token), or
`TINY_TOKEN` (in `.env`, at least 16 characters) for a shared secret. Browsers may only make changes from the daemon's
own address (or `server.publicUrl`), and only this machine's own names reach it: add another name to
`access.allowedHosts`. `limits.dailyUsd` stops new messages and workflows once a day's runs cost that much.

## Update tiny

**Update**, at the bottom of the sidebar, shows what is new and updates tiny, also from your phone. It follows the branch
that tiny's folder is on. tiny keeps working while it

1. downloads the new version into a folder of its own, installs its packages and builds its web app;
2. starts it there with your settings, your tools and a copy of your data, without running any chat. If that fails, the
   update ends here and nothing was touched.

Then answers of Claude Code and agy that are still running get up to 10 minutes to finish (**Update now** skips the wait);
what you send those chats meanwhile is answered after the restart. tiny stops for a few seconds: it backs up the database, switches, and starts the new version. If that one does not start
within a minute, or stops or hangs in the 15 seconds after, the old version and its data come back, and the app says
why. This also holds when the computer goes down in the middle: the next start goes back.

Or ask in a **Tiny** chat: "Is there a new version? Is it safe to update now?" The AI sees which chats are working, what
changed, and can read the code of a change to the settings or the database. When you say yes it starts the same update,
with the same tests and the same way back, and tells you in that chat how it went.

Good to know:

- At the restart, Tiny chats and workflows continue by themselves, and so do Claude Code and agy chats that were in
  the middle of an answer. What Claude Code or agy ran in the background ends
  ([more](engines.md#the-open-process)).
- What you send while the new version is being watched waits until it is clear that it stays. What resumed chats did in
  those seconds is done again if tiny goes back.
- tiny does not update over changes of your own in its files (your `assistant/` folder does not count), or from a branch
  that is gone from the remote.
- It needs tiny to be started with `make start` or `make service-install`; `make dev` does not update.
- A version from before this button has to be updated by hand once: `git pull && make install && make build`, then
  restart tiny (`make service-install` does that for the service).

## The TUI from any machine

The daemon serves the TUI as one file:

```sh
curl -fsSL https://<mac-mini>.<tailnet>.ts.net/tui.js -o tiny.js
bun tiny.js https://<mac-mini>.<tailnet>.ts.net
```

In the TUI: type to chat, `/` for commands (`/new`, `/sessions`, `/project`, `/model`, `/run`, `/answer`, `/context`,
`/compact`, ...), `ctrl+p` switches sessions, `ctrl+o` expands tool output and thinking, `esc` stops a run. When a workflow in any
session asks you something, the TUI rings, the footer shows `? N questions waiting for you`, and `ctrl+g` jumps there.

## What the model sees

Nothing reaches the model without you seeing it. "Context…" in a chat's menu (or `/context`) lists what fills its
context, one row per block with its size: tiny's instructions, your `SYSTEM.md`, the environment, the project's
`AGENTS.md` or `CLAUDE.md`, the tools by where they come from, the summary of earlier messages, and the messages.
For a Claude Code chat it shows the rows Claude Code itself reports after each turn. agy reports only its total:
tiny counts the MCP servers (agy lists their tools by name) and the messages, and the rest is agy's own. The same
view switches, for this chat only, each MCP server and the project's file on or off.

When the context gets full, Tiny chats compact on their own: older messages become a summary, shown in the chat where
it happened. `/compact` does it now, `/reset` starts over with a short handoff. Claude Code compacts its own, and tiny
shows when it did.

## Next

- [Tools and workflows](tools-and-workflows.md): give the AI your own tools; script multi-step jobs that survive
  restarts.
- [Custom UI](custom-ui.md): give your assistant its own screen.
- [Engines](engines.md), [MCP servers](mcp.md), [Reference](reference.md).
