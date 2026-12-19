# MCP servers

List MCP servers in `assistant/tiny.yaml`, in the usual `mcpServers` format, and every chat can use their tools, in Tiny,
Claude Code, and agy chats alike:

```yaml
mcp:
  servers:
    tiny-eye:
      url: http://127.0.0.1:7070/mcp
    github:
      command: npx
      args: [-y, some-github-mcp-server]
      env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } # from .env
      default: off # off in new chats: switch it on where you need it
```

## On or off per chat

Each chat chooses its servers: the plug button by the message box in the web app (it shows how many are on), or
`/mcp on <server>` and `/mcp off <server>` in the TUI. A server that is off is not there for that chat at all: the
Tiny loop never offers its tools (nor its instructions), and Claude Code and agy never get it. A change applies from
the chat's next turn. New chats start with every server on, except those with `default: off`; the same button on the
new chat screen switches them before the first message.

The choice is part of the chat: it is stored in the chat's `pi.agent` document (the extension `mcp:<server>` left
out), which survives restarts and shows on every client at once.

The daemon keeps one connection per server, shared by all chats, and reconnects a lost one by itself. "MCP servers" in the
web app's sidebar and `/mcp` in the TUI show how each is doing. Tools are named `mcp__<server>__<tool>`.
To read or keep everything a server offers (tools with their inputs, resources, prompts, instructions), download it as
JSON: the arrow next to the server in the web app, or `/mcp <server> json` in the TUI. It has no settings or logins.

- **Secrets.** A local server gets basic variables (`PATH`, `HOME`, ...) and its own `env`, nothing else. The commands
  agents run do not get the variables of `.env` either; Claude Code keeps the ones it reads itself (`ANTHROPIC_*`,
  `CLAUDE_*`, `OTEL_*`, `AWS_*`). Your own tools and workflows see them all.
- **The same server in Claude Code.** Claude Code chats also load the servers Claude Code is set up with: `.mcp.json`,
  your user settings, plugins, connectors. When one of them is also in `tiny.yaml`, the chat warns you and says how to
  remove the copy.
- **Apps.** A server can bring pages for its tools: charts, maps, forms ([MCP Apps](https://modelcontextprotocol.io),
  version 2026-01-26). The web app shows them in the chat, see [Apps](#apps-in-the-chat); the TUI shows
  the text, and a link that opens the app in the web app.
- **Sign-in.** See [Signing in to a server](#signing-in-to-a-server).
- **After a restart**, a Tiny chat that was cut off in a tool call goes on: the tools are remembered, and calls wait for the
  connection. Only tools the server marks as read-only run again.

### Signing in to a server

Servers differ in how they let tiny in. Look at what yours accepts:

| The server takes                          | In the server's entry in `tiny.yaml`                        |
| ----------------------------------------- | ----------------------------------------------------------- |
| apps that register themselves (DCR)       | nothing                                                     |
| the address of a metadata document (CIMD) | nothing, or `oauth: { clientRegistration: cimd }` to insist |
| a client ID, perhaps with a secret        | `oauth: { clientId: …, clientSecret: "${NAME}" }`           |
| a personal token or API key               | `headers: { Authorization: "Bearer ${NAME}" }`              |

With the first three (OAuth), the server shows "Needs a sign-in" with a button in the web app; in the TUI, use
`/mcp <server>`. Some servers want it only for some tools, or more rights for one of them: the button then appears in the
chat, at the call that needs it.

- **The return address.** The login page sends your browser back to `http://127.0.0.1:7777/api/mcp/oauth/callback` (with
  your `server.port`). Give this address to the server when you register a client ID there. To sign in from a phone as well,
  set `server.publicUrl` to your `https://….ts.net` address, which then takes the place of `http://127.0.0.1:7777`.
- **The metadata document** says who tiny is and where logins return to; the server reads it from the internet. tiny's own
  is [site/oauth/client.json](../site/oauth/client.json), for the default port. With `server.publicUrl`, or another port that
  the server does not accept, publish a copy with your address and set `mcp.clientMetadataUrl` to where it is.
- **Keeping logins.** Set `TINY_MASTER_KEY` in `assistant/.env` (`openssl rand -base64 32`) to keep logins, encrypted, in
  the database; without it you sign in again after each restart.
- **Fewer rights.** `oauth: { scope: … }` limits what the login may do; without it, tiny asks for all the server offers.

### Apps in the chat

An app is a page of the server, so it is other people's code. It runs in a sandbox on a port of its own
(`server.sandboxPort`, default: port + 1; `make tailscale-serve` serves it too) and cannot reach tiny, your cookies, or the
network, except hosts the server declares.

| An app can                                                            | and you                                              |
| --------------------------------------------------------------------- | ---------------------------------------------------- |
| follow the call: its input while the model writes it, then the result | see it at once                                       |
| read its server's resources, call its tools marked read-only          | are not asked                                        |
| call its server's other tools                                         | are asked, except for those in `viewTools`           |
| send a message for you, open a link, save a file                      | are asked                                            |
| use the camera, the microphone, or your location                      | are asked, then the browser asks too                 |
| tell the model what it shows (a map's position, say)                  | see it under your next message, which takes it along |
| fill the window or float in the corner                                | close it with Escape or its button                   |

On the daemon's own machine, the apps of each server have a site of their own (`mcp-….localhost`), so what they store stays.
On other devices they have none: a few apps (CesiumJS maps) do not work there, and none keeps settings.

Not supported: apps asking the model directly (it would spend your tokens unseen), and the model calling tools inside an
app.
