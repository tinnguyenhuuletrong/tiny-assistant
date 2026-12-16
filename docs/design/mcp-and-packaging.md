# Plan: MCP, and charts in the chat

Status: **agreed, 2026-12-16.** Reviewed once by Fable; the agreed changes are merged in. All steps of section 8 are done; signing in from a phone
and the chart port over Tailscale still need a try on real devices.

## 1. Goals

1. **Support the MCP standard** in both chat modes: tools, charts in the chat (MCP Apps), and sign-in (OAuth). tiny-eye
   is the first server we test with.
2. **Keep the project organized.** The user's things live in one folder, `assistant/`. Everything else is library code.
3. **Keep the door open** to ship tiny as an npm package or one binary, so a machine needs only that and the `assistant`
   folder.

Not in this plan: MCP prompts and sampling, being an MCP server ourselves, charts in the TUI (it shows the text), and
charts from Claude Code's subagents or claude.ai connectors.

## 2. Decisions

| #   | Question                                      | Decision                                                                             |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | The same server is also set up in Claude Code | Detect it and **warn in the UI**. The user removes the extra copy. We block nothing  |
| 2   | Code that talks to the chart's iframe         | **Write our own** small version now. Look at the official package later (section 10) |
| 3   | Order                                         | Charts first, tested **without login**; then OAuth; then the same charts with login  |
| 4   | npm package or binary                         | Decide **after** this work                                                           |
| 5   | Where logins are kept                         | Encrypted in SQLite if `TINY_MASTER_KEY` is set; otherwise in memory                 |
| 6   | Where servers are configured                  | `mcp.servers` in `assistant/tiny.yaml`; all chats get them                           |
| 7   | A second port for charts                      | Yes, the standard requires it                                                        |

## 3. The two chat modes

|                                 | Tiny chat                                | Claude Code chat                                 |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------ |
| Who runs the turn and the tools | tiny (pi-durable)                        | Claude Code, through the Agent SDK               |
| How it reaches Claude           | `claude -p`, only for the model's answer | the `claude` program runs everything             |
| MCP today                       | none                                     | Claude Code's own, text only                     |
| MCP after this                  | our MCP layer                            | our MCP layer, next to Claude Code's own servers |

```text
  Browser                                assistant/tiny.yaml
    chat + tool cards                      mcp.servers
    chart in a sandbox                           |
         |                                       v
  +------v---------------------------------------------------+
  |  tiny server                                             |
  |     Tiny chat                 Claude Code chat           |
  |     normal Tiny tools         in-process MCP server      |
  |            \                     /                       |
  |             +--- MCP layer -----+                        |
  |                  one connection per server               |
  +-----------------------|----------------------------------+
                          v
                 tiny-eye, or any MCP server
```

## 4. The MCP layer (`apps/server/src/mcp/`)

- `@earendil-works/pi-mcp` speaks the protocol: local programs, HTTP servers, OAuth. Reconnecting, the states below, and
  following tool list changes are our code.
- **States:** `connecting`, `ready`, `sign-in needed`, `failed` (with the reason). Both clients can show them, through
  `protocol.ts` and `client.ts`. A slow or broken server never blocks the start or a chat.
- **Remembered tool lists.** The last tool list of each server is stored, so the tools exist right at start. Without
  this, a Tiny chat that continues after a restart would find no MCP tools. A call waits for the connection, with a time
  limit. After a crash only tools marked read-only run again.
- **Names** are the same in both modes: `mcp__tiny-eye__run_tqs`. We build them ourselves, because `pi-mcp` would write
  `tiny_eye`.
- We tell servers that we support charts (`io.modelcontextprotocol/ui`); some offer them only then.
- Tools a server marks as "only for the view" are hidden from the model.
- **Environment.** A local MCP program gets a short list of safe variables plus its own `env`, not our secrets. Names
  found in `assistant/.env` are also kept away from the commands agents run.

**In Tiny chats** each server is a pi-durable extension in the registry that `assistant/tools` already uses.

**In Claude Code chats** each server is passed to the Agent SDK as an in-process MCP server, with its instructions. Each
call carries Claude's tool call id, so we know which tool card the result belongs to.

### The same server twice

Claude Code also loads servers from `.mcp.json`, your user settings, and plugins. It reports all of them, so we compare
name, address, and tool list with ours, and warn in the chat:

```text
 "tiny-eye" is also set up in Claude Code (your user settings).
 This chat may use that copy, without charts.
 To fix: claude mcp remove tiny-eye -s user
```

Until the copy is removed, tools may show twice, or a result may have no chart. Removing it also removes it from plain
`claude` in the terminal; the warning says so.

## 5. Apps in the chat (MCP Apps)

```text
 1. the model calls run_tqs
 2. the server answers: text (for the model) + data (for the chart)
 3. tiny reads the page ui://tiny-eye/view.html from the same server
 4. the browser shows the page in a sandbox and hands it the data
 5. a click in the chart ("last 6h") --> web app --> tiny --> the server    (no model, no tokens)
```

- **Stored data.** The chat keeps only a small reference. The data (up to 4 MB per result) has its own table, and the
  browser loads it when the card is shown, so opening a chat stays fast on a phone. Too big, or the server is off: the
  card shows the text.
- **Sandbox.** The standard says the app must run on a different origin than the web app. So tiny serves the pages on a
  second port, each with a content security policy that blocks the network, except hosts the server lists.
- **A site for each server.** A second port is not enough: browsers share cookies between the ports of a host. On this
  machine each server's apps run under `mcp-<hash>.localhost`. Elsewhere there are no such names, so there the app has no
  origin: nothing is shared, but module workers (CesiumJS maps) and lasting storage do not work.
- **The sandbox must not reach our API.** `auth.ts` refuses changes and WebSockets whose origin has our host name but
  another port, unless it is listed.
- **What an app may call.** Only tools of its own server that the server allows for apps. Without asking you: only tools
  marked read-only, or listed for that server in `tiny.yaml`. Many servers mark none, so you can also say yes for as long
  as the app is open.
- **What an app tells the model** waits for your next message and goes with it, marked as data from the app.
- **Our own host code** (`apps/web/src/lib/mcpHost.ts`), protocol version `2026-01-26`: everything in the standard except
  `sampling/createMessage` (it would spend your tokens unseen), tools inside the app, and pictures in the model context.

Checked with the 15 example servers of the standard's own repository.

## 6. Sign-in (OAuth)

```text
 [Sign in] --> the server's login page --> Allow --> /api/mcp/oauth/callback --> login saved
```

- **Who tiny is.** Servers accept different things, so there are three ways: an ID from `tiny.yaml`, the address of a public
  file that describes tiny (CIMD, `site/oauth/client.json`), or registering itself (DCR). Without an ID, tiny takes the file
  where the server does and the file fits, and registers otherwise.
- `pi-mcp` finds the login server, registers tiny, and refreshes tokens. One refresh at a time per server, and the new
  tokens are saved before they are used: tiny-eye cancels the whole login if an old refresh token is used twice.
- **One fixed callback address**, the new setting `server.publicUrl` (default: localhost). To sign in from the phone, set
  it to the Tailscale HTTPS address. With two addresses, each sign-in would replace the other.
- **The callback works without our token cookie**, because the browser does not send it when it returns from another
  site. It skips only that check. The network and host checks stay, and it needs a `state` we created, which works once
  and expires after 10 minutes.
- Fallback: paste the redirect URL.

### Where logins are kept

| `TINY_MASTER_KEY` in `assistant/.env` | Logins                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| set (`openssl rand -base64 32`)       | encrypted (AES-256-GCM, tied to the server's URL) in `assistant.sqlite`; kept after a restart |
| not set                               | in memory; sign in again after a restart                                                      |

A key in the wrong format stops the start. A lost or changed key means signing in again; chats are not affected.

**Limit:** this protects a copied database. It does not protect against an agent on the same machine, which runs as you
and can open `assistant/.env`. Give accounts the smallest scope (tiny-eye: `query`).

## 7. What we tested

Small scripts, 2026-12-16, Claude Code 2.1.348, tiny-eye 0.1.0-beta.2.

| Claim                                                                                                           | Result                            |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| The new dependencies open the old database                                                                      | yes, 11 of 11 sessions, on a copy |
| tiny-eye sends the chart's page and data                                                                        | yes                               |
| Claude Code uses our in-process server; calls carry the tool call id; the chart data arrives whole              | yes                               |
| Claude Code reports every server it loaded, with its scope and tools                                            | yes                               |
| Sign-in to tiny-eye with `pi-mcp`: register, sign in, call, refresh, read the page                              | yes                               |
| One binary with an `assistant` folder that has no `node_modules`: tools, workflows, hot reload, both chat modes | yes, 94 MB                        |

**Not tested:** the sandbox and the iframe, the second port over Tailscale, keeping `.env` names away from agents'
commands, attached images in the binary, Linux, and Windows.

## 8. Steps

Each step ends with `make check` green and something you can try. Tests use a small fake MCP server and no real model.

| #   | Step                                                                                   | Done when                                                                             |
| --- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 0   | Commit the dependencies, then the config                                               | two commits                                                                           |
| 1   | Tools import `tiny-assistant/define`, given by the program (today `@tiny/core/define`) | the examples load from a folder outside the repo without `node_modules`               |
| 2   | MCP layer: connect, reconnect, remembered tools, states in the API, safe environment   | stopping tiny-eye shows `failed`, starting it recovers                                |
| 3   | Tiny chats use it                                                                      | a Tiny chat answers from tiny-eye, also right after a restart                         |
| 4   | Claude Code chats use it, with the duplicate warning                                   | the same question works; a second copy shows the warning                              |
| 5   | Charts, shown only                                                                     | a tiny-eye chart shows in both modes, and again after a reload                        |
| 6   | Charts can call tools                                                                  | the time range works; `save_panel` asks first                                         |
| 7   | OAuth and `TINY_MASTER_KEY`                                                            | sign in from the Mac and from the phone; still signed in after a restart with the key |
| 8   | The same charts, with login                                                            | steps 5 and 6 pass against tiny-eye with an account                                   |

In the tiny-eye repo: read-only marks on its tools (before step 6), and its machine example moves to `tiny.yaml`.

## 9. Risks

| Risk                                     | What we do                                                       |
| ---------------------------------------- | ---------------------------------------------------------------- |
| The sandbox is the untested part         | step 5 does it alone, before anything depends on it              |
| MCP Apps is young and may change         | one module on each side, one pinned version                      |
| Our layer fails                          | each server fails alone; Claude Code's own servers are untouched |
| The chart's page is someone else's code  | sandbox, no network by default, limited tool calls               |
| A server's text tries to steer the model | same as any tool today; not solved here                          |

## 10. Later

- **The official iframe package** (`@modelcontextprotocol/ext-apps`, part `app-bridge`). Measured at 2.0.4: 55 KB
  compressed, loaded only when needed, three new packages (`client`, `core`, `zod`), all messages of the standard. It
  does not replace our sandbox page, stored data, or tool rule. 2.0 is from September 2026. Looked at again for full
  support: still our own module, because what is hard (asking, the chat, full screen, the sandbox) stays ours either way.
  **Look again** when the standard changes.
- **npm package or binary.** Open work: a `tiny init` / `tiny start` command, the web app and TUI inside the program,
  editor types for `tiny-assistant/define`, the background service, and `pi-claude-code`, which is only on GitHub.
- **Charts from claude.ai connectors**, through Claude Code's own (still alpha) calls.
