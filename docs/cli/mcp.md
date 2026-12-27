# MCP servers

MCP servers give an agent more tools. Each is attached per agent; its tools
appear as `mcp_<name>_<tool>`.

## Add a server

Select the agent, then `/mcp add` (or `a` on Inspect › MCP). Sources:

| Source | Example |
|---|---|
| The catalog (ADF Studio's curated list; `/` filters) | `/mcp add brave-search` |
| An npm package | `/mcp add npm:@scope/server` |
| A Python package (run with uvx) | `/mcp add python:mcp-server-fetch` |
| A remote server by URL, with an optional token | `/mcp add https://example.com/mcp` |

The form asks for a name, arguments when the server takes them, where it
runs, and the keys it needs (as dots).

- **Keys** are sealed in the agent's identity store under your owner
  identity. They are not stored in its config. The identity dialog opens first when it is
  not ready. Locked credentials get the Unlock / Replace / Cancel choice
  ([details](identity-and-security.md#locked-credentials)).
- **Where it runs:** a container by default (the shared one, or the agent's
  own), isolated from your machine; on the host only for agents with host
  access, for servers that need your files, apps or logins.

Each step then shows as it happens: installing the package on the daemon (it
can take a minute), sealing the keys, attaching, connecting. The last step
shows the tools found, or the error with the server's last log lines. New
tools start restricted: the agent asks before using them.

## Manage servers

`/mcp` lists the selected agent's servers with state (`● connected`,
`✗ error`, `idle`, `not running`), tool count and where each runs. `Enter` opens one:

| Key | Action |
|---|---|
| `t` | Tools: `Space` turns one on or off |
| `e` | Replace credential values (shown as `set • (hidden)` or `not set`) |
| `l` | All recent logs |
| `r` | Restart (connects it now) |
| `d` | Remove (asks; its stored credentials are deleted) |

Also `/mcp restart <name>`, `/mcp logs <name>`, `/mcp remove <name>`. Which
tools need approval, are shown or locked: `/tools` ([Agent
settings](agent-settings.md)).

One-shot: `adf mcp <agent>` (configured and live state, and whether each call
needs approval), `adf mcp <agent> approval <server> on|off` (approval for the
whole server), `adf mcp` (servers registered on the daemon),
`adf mcp <agent> restart <server>` (connects it anew and prints its tool count,
or the error with its last log lines; exit code 1 when it did not connect).

`idle` means that the server starts with the first call to one of its tools
([When a server starts](../guides/mcp-integration.md#when-a-server-starts)).

## Allow an agent to use a Settings server

A server registered in Studio's Settings that runs on the host, or that holds
a key, sign-in or credential file of yours, needs your approval for each agent
that uses it. Until then it is off for that agent. Attaching the server to the
agent yourself counts as approval. All rules:
[MCP integration](../guides/mcp-integration.md#allowing-an-agent-to-use-a-settings-server).

```bash
adf mcp-access                          # agents that use such a server, and their state
adf mcp-access allow <agent> <server>   # shows what the agent gets and prints the command that allows it
adf mcp-access reject <agent> <server>  # keeps a waiting server off
adf mcp-access revoke <agent> <server>  # ends an approval
```

`/mcp-access` in the terminal app takes the same arguments.

By default, a server that the agent's own file defines runs in a container until
you approve it for the host. `adf compute approve <agent-id> <server>` (or
`/compute approve`) shows what the server runs and prints the command that
approves exactly that. The **Host access** setting must also be on
([Host approval](../guides/mcp-integration.md#host-approval)).

## Not in the terminal app

Remote servers that sign in with OAuth in the browser, and servers with a
one-time sign-in step, are set up in desktop ADF Studio (Settings → MCP
servers). For these servers the dialog shows that message and adds nothing.
