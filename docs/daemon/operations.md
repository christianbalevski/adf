# Daemon Operations

Day-to-day operation of the daemon, the headless ADF runtime that serves an
API: running and stopping it, where it keeps its data, ports, the access token,
Studio compatibility, and troubleshooting. To build a client, see the
[API guide](api-guide.md).

## Operating model

- **Personal machine:** install `@agentdocumentformat/cli` and run `adf`. It
  starts the daemon in the background when needed, and the daemon keeps your
  agents running after you close the terminal app. Studio uses this daemon as
  its backend and shares its settings and owner identity (see
  [Studio compatibility](#studio-compatibility)).
- **Server or always-on host:** run `adf daemon` (foreground) under a service
  manager, with a dedicated settings file (`ADF_DAEMON_SETTINGS`), dedicated
  tracked folders, and a passphrase-file owner identity unlocked at boot
  (`ADF_OWNER_PASSPHRASE_FILE`) when the machine has no OS keychain. See
  [Owner secret storage](owner-secret-storage.md) for systemd credentials,
  containers and WSL.

## Running and stopping

| Task | Command |
|------|---------|
| Start in the background | `adf daemon start` (or any `adf` command, which auto-starts a local daemon; `--no-daemon` / `ADF_NO_AUTOSTART=1` disables that) |
| Run in the foreground | `adf daemon [--port N] [--host H] [--settings FILE]` (from source: `npm run daemon`) |
| Status | `adf daemon status`: url, running, pid, uptime, version, who started it (`studio`, `cli` or `service`), loaded agents, data dir, log file, and `proof unavailable` when the local proof file could not be protected (exit code 3 when not running) |
| Logs | `adf daemon logs [-f] [-n N]` (background daemons log to `<data dir>/logs/adf-daemon.log`; foreground daemons to stdout/stderr) |
| Stop | `adf daemon stop` |
| Restart | `adf daemon restart` |

`adf daemon stop` calls `POST /daemon/shutdown` (local callers only, never through a proxy) and waits for
the process to exit. It is the same bounded shutdown as Ctrl+C or `SIGTERM`:
token usage is flushed, the HTTP server closes, every agent is unloaded
immediately (running turns are aborted), compute containers stop, then
WebSocket connections, the mesh server, sandboxes and child processes. The
whole shutdown is capped at 20 seconds. On Windows, `adf daemon stop` is the
only graceful way to stop a detached daemon.

`adf daemon start` refuses next to an older ADF Studio that runs agents itself on
the same settings (see below); `--force` skips that. A current Studio is a
client of the daemon and does not cause a refusal. When an existing pid file
shows that a daemon is starting, the command waits for it and starts no second
one. The daemon itself refuses to start when its pid file names a live process.

Startup output includes the listen address, settings path, owner identity
status, token file, envelope key, and the autostart report. Uncaught errors in
one agent are logged and do not stop the daemon or the other agents.

## Data directory

The daemon stores its files next to the settings file (`ADF_DAEMON_SETTINGS`'s directory,
else `ADF_USER_DATA_DIR`, else the platform default: `ADF Studio` or
`adf-studio` under `~/Library/Application Support`, `%APPDATA%`, or
`$XDG_CONFIG_HOME` / `~/.config`):

| File | What |
|------|------|
| `adf-settings.json` | Settings ([Runtime Settings](runtime-settings.md)) |
| `daemon-token` | The API access token (0600) |
| `runtime-enc-key`, `runtime-enc-key.pub` | The daemon's envelope key (opens agents it created or opened once with the owner key, without the passphrase) |
| `owner-secrets.json` | The owner identity, when stored in a passphrase file instead of the OS keychain |
| `adf-daemon[-<port>].pid` | Pid file of a daemon started by `adf` or by Studio |
| `daemon-local-proof[-<port>]` | A secret the daemon writes at every start, readable by this OS user only. `adf` and Studio on this machine send it on the routes that stay on this machine ([loopback-only routes](api-guide.md#loopback-only-routes)) |
| `logs/adf-daemon[-<port>].log` | Log of a background daemon |

`adf daemon status` prints the directory. Agent templates (`templates/`,
`templates-trash/`) are in the user data directory, which is the same place
unless `ADF_DAEMON_SETTINGS` points elsewhere.

## Ports

| Service | Default | Override |
|---------|---------|----------|
| Daemon HTTP API | `127.0.0.1:7385` | `ADF_DAEMON_HOST`, `ADF_DAEMON_PORT` (`adf daemon --host/--port`) |
| Mesh server (agent websites, mesh delivery) | `127.0.0.1:7295` | `meshPort` setting, `MESH_HOST`, `MESH_PORT` |

Keep the daemon API on localhost. Binding another host requires
`ADF_DAEMON_TOKEN`; IP literals on the bound port are then accepted as is.
Other host names that clients use go in `ADF_DAEMON_ALLOWED_HOSTS`, for any
bind address. The daemon uses plain HTTP; for remote use prefer an SSH tunnel or a TLS reverse proxy
([remote access](api-guide.md#remote-access)). Behind a reverse proxy on the
same host, set `ADF_DAEMON_BEHIND_PROXY=1`: identity secrets and shutdown then
need the per-start proof in `<settings dir>/daemon-local-proof`, which only
`adf` on this host sends ([loopback-only routes](api-guide.md#loopback-only-routes)).

The mesh server is on by default. It binds once a loaded agent is reachable
over the mesh, on loopback. When an agent with `lan` or `public` visibility
loads (or when `meshLan` is set), it also listens on this computer's private
and Tailscale addresses, only on networks the owner allowed. `MESH_HOST` is
used as given. When the port is in use, the server takes the next free port
and logs it. `adf network server stop|start` (or `POST
/network/server/stop|start`) turns the server off or on and persists the
choice as `meshServerEnabled`; with `?persist=0` the route changes only the
running server. Studio binds no mesh port. An older Studio that runs agents
itself uses the same default port.

## Access token

Ordinary control API requests need `Authorization: Bearer <token>`
([details](api-guide.md#base-url-and-authentication)). On first start the
daemon writes a random token to `daemon-token` in its data directory;
`ADF_DAEMON_TOKEN` overrides it. Local clients (the `adf` CLI, the terminal
app, `adf daemon start|stop|status`, auto-start) read the file by themselves,
so nothing needs configuring on the daemon's machine. The file is replaced
when malformed; delete it and restart the daemon to rotate the token.

| Task | How |
|------|-----|
| Print the install token (local scripts or a trusted loopback tunnel) | `adf daemon token` on the daemon host (token on stdout, its source on stderr) |
| Use a device token from another machine | Pair with `adf pair`, or pass an issued device token with `adf --url http://host:7385 --token <token> …` / `ADF_DAEMON_TOKEN`; remote listeners refuse the install token |
| Scripts / curl | `curl -H "Authorization: Bearer $(adf daemon token 2>/dev/null)" http://127.0.0.1:7385/agents` |

The daemon refuses cross-origin browser requests to the API. A foreign `Origin` or
`Sec-Fetch-Site: cross-site|same-site` gets `403 cross_origin`, a `Host` outside the allow-list gets
`403 host_not_allowed` (DNS rebinding), and the daemon sends no CORS headers.
Links from other sites can open the public Studio page at `/studio/` in a
top-level tab. The same-origin checks still apply to every `/web/*` request.
An older `adf` without token support gets a `401` that says to update it or
use `adf daemon token`.

## Browser access

In builds that include Browser Studio, run `adf web` to start or attach to this
computer’s daemon and open `/studio/` already signed in. It uses a single-use
launch ticket authorized by the local master token and per-run proof; it does
not turn on remote access. Desktop Studio also offers **Open in browser**.

For another device, enable remote access and allow the intended network, then
run `adf daemon pair` on the host. Open a displayed browser address, enter the
six-digit code and a browser name, and approve the request in that terminal.
Desktop Studio can also approve it. The browser form does not accept raw
tokens. Its same-origin transport uses HttpOnly cookies; an approved browser
can reconnect after a daemon restart using its remembered device credential.
Sign-out clears browser access; `adf daemon devices revoke <id-or-label>` on
the host revokes a paired device.

Public `/studio/` assets, health and pairing entry points need no bearer
token. They give no control over agents.
The daemon uses HTTP; HTTPS needs an explicitly configured TLS proxy or
Tailscale Serve. See [Studio in a browser](../guides/studio-web.md).

## Owner identity and credentials

`adf identity` shows the owner identity: `none`, `locked`, `restore-needed` or
`ready` (`adf identity new|restore|unlock|lock`; `/identity` in the terminal
app). These routes answer only on the daemon's machine. With passphrase-file
storage, unlock after every restart, or set `ADF_OWNER_PASSPHRASE_FILE` (or
`ADF_OWNER_PASSPHRASE`) for the daemon. The boot passphrase unlocks an
existing file only; when you create the owner, type the same passphrase
([Owner secret storage](owner-secret-storage.md#the-passphrase-file)).

Agent credentials (channel tokens, MCP keys, per-agent provider keys) are
sealed in each agent's file. The API returns only metadata about them (set,
sealed, locked, length). Agents loaded while the identity is not ready, and
whose credentials no runtime key on this daemon opens, run
`degraded` without them and unlock in place once it is (checked again every
minute). While an agent's credentials are locked, saving one answers `409
credentials_locked`: unlock and save again, or replace the value (`"replace":
true`, or Replace in the terminal app). Replacing discards the old sealed value
unread, stores the new one unsealed until the envelope unlocks (it is then
sealed automatically), and logs `credential_replaced` to the agent's
`adf_logs`. Agent code can never do this. See
[Credentials](api-guide.md#credentials).

## Everyday checks

```bash
adf agents                     # loaded agents
adf runtime                    # daemon diagnostics: providers, auth, MCP, channels, network, compute
adf runtime agent-1            # one agent: status, channels, MCP, triggers, WebSockets
adf tasks agent-1              # pending approvals
adf asks agent-1               # pending questions
adf events agent-1             # live events
adf --json runtime             # JSON for scripts
```

`--url` / `ADF_DAEMON_URL` point the CLI at another daemon. The full command
list is in [ADF CLI](cli.md).

## Stop, interrupt, abort

- `adf stop agent-1` unloads the agent (its file stays). The stop is immediate:
  new work is refused, timer and trigger intake stops, a running turn is
  aborted and starts no further tool, and host shells the agent started are
  killed. The agent's channels, MCP clients, sandbox workers and mesh
  registration are disposed.
- `adf interrupt agent-1 [--loop <name>]` ends the running turn; the loop goes
  `idle` and keeps taking chats, timers and triggers. Use this for a stuck or
  unwanted turn.
- `adf abort agent-1 [--loop <name>]` aborts the turn, and that loop's executor
  stays `stopped` until the agent is reloaded.

## Approvals and questions

```bash
adf tasks agent-1                      # pending approvals
adf approve agent-1 <taskId>           # prints the whole call; in a terminal it asks first (--yes skips that)
adf deny agent-1 <taskId> "use staging"   # the reason reaches the agent as feedback
adf asks agent-1
adf answer agent-1 <requestId> "yes, continue"
```

Always-approve, approve-all and suspend answers are in the terminal app and
the API ([HIL](api-guide.md#approvals-questions-and-suspends-hil)).

## Review and autostart

At boot, and whenever a folder is tracked, the daemon loads the agents in its
tracked folders that are marked `autostart` and reviewed on this machine. It
skips agents that are unreviewed, password-protected, not autostart, or
already loaded; `adf` shows them in the fleet with what each needs.

Accept a review in the terminal app, or over HTTP (`GET /agents/review?filePath=`,
then `POST /agents/review/accept`), then start the agent (`adf start <agent>`)
or rescan (`POST /agents/autostart {"trackedDirs": ["/abs/folder"]}`). Agents an agent creates (`sys_create_adf`)
and agents made with `adf new` are reviewed automatically.

## Compute

When the shared compute container (Podman) exists already, the daemon starts it
in the background five seconds after boot. Otherwise it is created at first
use. Without Podman, containerized MCP servers do not start (status
`needs_compute`) and never fall back to the host. The container of an agent
with isolated compute starts at the first command, transfer or MCP connection
that needs it. See [Compute environments](../guides/compute.md).

With `ADF` and `H` set as in the [API guide](api-guide.md#quick-start):

```bash
curl -s -H "$H" $ADF/compute/status
curl -s -H "$H" -X POST $ADF/compute/start      # also /compute/stop, /compute/containers
```

## Channels and MCP servers

- **Channels** (Telegram, email, installed packages) are configured per agent:
  credentials in the agent (`adapter:<type>:<KEY>`), then the channel attached
  to the agent. Attaching one starts it immediately. Inbound messages wake the
  agent through its `on_inbox` trigger. In the terminal app: `/channels`.
- **MCP servers** are declared per agent (`mcp.servers`); daemon-wide
  registrations in `mcpServers` and managed packages supply how to run them. A
  running agent connects a newly attached server when the change is saved; an
  agent that is not running connects it at its next start.
  `POST /agents/:id/mcp/servers/:name/restart` starts a server anew. At later
  starts, a server on the host whose tools are known starts with the first call
  to one of them; its status is `stopped` until then
  ([When a server starts](../guides/mcp-integration.md#when-a-server-starts)).
  A server of the settings can need the owner's approval for an agent
  (status `needs_approval`): `adf mcp-access`, or `/mcp-access`
  ([Allowing an agent to use a settings server](../guides/mcp-integration.md#allowing-an-agent-to-use-a-settings-server)).
  A declared server that is not
  registered and has no source is skipped, and the agent loads without it. In
  the terminal app: `/mcp`.

## Mesh and agent websites

Agent websites and mesh delivery are served by the mesh server:

```text
http://127.0.0.1:7295/agents/{handle}/
http://127.0.0.1:7295/agents/{handle}/card
http://127.0.0.1:7295/agents/{handle}/health
```

If a website does not appear, check that the agent is loaded and has a unique
handle and a reachable visibility, that the mesh is enabled (`meshEnabled` is
not `false`), and that the mesh server is not turned off
(`meshServerEnabled`). `adf network` shows the state and the port in use, which
differs from 7295 when another program holds that port.

## Studio compatibility

Studio starts this daemon or attaches to it and runs no agents itself; Studio,
the terminal app and `adf` commands are all clients of one daemon ([Studio
backend](../guides/studio-backend.md)). Whether quitting Studio stops the daemon
is the setting **Keep running after Studio quits**; a daemon started with
`adf daemon start` is never stopped by Studio.

An older Studio that runs agents itself (0.7.x, or 0.8.x set to Inside Studio)
is a runtime of its own. On one machine, one agent file runs in one runtime at a
time: each runtime takes a lease on the agent file when it starts the agent.

- Starting an agent another runtime runs is refused with `agent_leased` and a
  sentence that names the holder and its pid
  ([Troubleshooting](../cli/troubleshooting.md#agent-is-already-running-agent_leased)).
  Nothing takes over a live lease.
- Autostart skips such agents and reports them as `leased_elsewhere` in
  `daemon.autostart.report`.
- An agent file that another runtime runs can be opened and read; writes
  through the daemon answer `409 agent_leased`.
- Leases are stored in a per-user folder that does not depend on the settings file
  (`%LOCALAPPDATA%\adf\leases`, `~/Library/Application Support/adf/leases`,
  `$XDG_CONFIG_HOME/adf/leases`; `ADF_LEASE_DIR` overrides it). A dead
  holder's lease is replaced at the next start.
- `adf daemon start` refuses while such a Studio runs on the same
  settings file ("ADF Studio (pid N) is running agents from the same settings
  file (…)."), because both would use the same agents, mesh port and channel
  accounts. Give the daemon its own settings (`ADF_DAEMON_SETTINGS`) to run
  both on purpose.
- On graceful shutdown each runtime stops only the compute containers it
  started or uses. A container another runtime still uses is left running and
  logged ("Leaving adf-mcp running (used by …)"); Settings → Compute lists it.

The lease covers one OS user on one machine. An `.adf` on a network share
opened from two machines is not protected.

## Troubleshooting

**`401 unauthorized`.** The client has no token or the wrong one. Local `adf`
reads it by itself (update an old `adf`); elsewhere pass `--token` or
`ADF_DAEMON_TOKEN` (from `adf daemon token`). A token in the environment
overrides the file on both sides.

**`403 host_not_allowed`.** The `Host` header does not name the daemon: e.g. a
proxy forwarding its public host name (loopback names are accepted on any
port, so SSH tunnels are fine). See [remote access](api-guide.md#remote-access).

**`403 cross_origin`.** The request came from a foreign Origin or was marked
cross-site/same-site. Browser Studio must load from the same origin as its
`/web/*` gateway; check the browser URL and proxy configuration. Do not disable
the request guards. See [Studio in a browser](../guides/studio-web.md).

**`403 loopback_only`.** An owner identity secret route or `POST
/daemon/shutdown` from anything but this machine's own `adf`: another host, a
request with proxy headers, or (with `ADF_DAEMON_BEHIND_PROXY`) one without the
local proof. Run the command on the daemon host against `127.0.0.1`.

**Agent skipped as `unreviewed` / `password_protected`.** Accept its review,
then start it or rescan. Password-protected agents need a human unlock and are
never autostarted.

**Chat accepted but nothing happens.** `202` means that the message is queued. Check
`adf events <agent>` (errors, `hil.requested`), `adf tasks <agent>` and
`adf asks <agent>` (the turn may be waiting for you), `adf status <agent>`
(`runtimeState`, `degraded`), `adf runtime <agent>`, and the provider's
sign-in or key (`adf auth`, `adf providers`).

**Channel messages are stored but the agent does not answer.** Check the
agent's `on_inbox` trigger: inbound messages wake it only with an enabled
agent-scope target.

**MCP tools are missing.** `adf mcp <agent>` shows each server's state and
error; `adf mcp <agent> restart <server>` connects one anew. Check the
registration or source, credentials, package install, `uvx`,
and container routing in the log.

**`Unable to read ADF boot status: …`.** The daemon could not read the agent
file. The text after the colon gives the reason.

## Current caveats

- `/events` replays from an in-memory buffer of 1000 frames, which is lost at a
  restart. Durable history is in each agent's file.
- The daemon uses plain HTTP; remote use needs an SSH tunnel or TLS in front.
- Agent leases cover one OS user on one machine; two machines that open the
  same `.adf` on a network share are not protected.
