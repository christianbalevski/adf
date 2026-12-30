# Daemon API Guide

How to build on the ADF daemon's HTTP API: a terminal app, a desktop or hosted
client, a bot bridge, or a shell script. This guide explains the concepts and
the flows. Every endpoint, parameter and response field is in the generated
[API reference](api-reference.md), built from the machine-readable
[`openapi.json`](openapi.json) (also served by the daemon at
`GET /openapi.json`).

The ADF CLI, the terminal app and ADF Studio are clients of this API
([`src/shared/daemon-client/client.ts`](../../src/shared/daemon-client/client.ts)
is a complete typed client, shared by the terminal app and Studio).

- [Quick start](#quick-start)
- [Base URL and authentication](#base-url-and-authentication)
- [Conventions](#conventions)
- [Agents and files](#agents-and-files)
- [Loops](#loops)
- [Chat turns and reading results](#chat-turns-and-reading-results)
- [Agents in other apps](#agents-in-other-apps)
- [The event stream](#the-event-stream)
- [Approvals, questions and suspends (HIL)](#approvals-questions-and-suspends-hil)
- [Owner identity](#owner-identity)
- [Credentials](#credentials)
- [Channels, MCP servers and providers](#channels-mcp-servers-and-providers)
- [Local models](#local-models)
- [Templates and creating agents](#templates-and-creating-agents)
- [Skills](#skills)
- [Context and compaction](#context-and-compaction)
- [Daemon settings](#daemon-settings)
- [Errors](#errors)
- [Concurrency](#concurrency)
- [Versioning and compatibility](#versioning-and-compatibility)

## Quick start

With the ADF CLI installed (`npm i -g @agentdocumentformat/cli`), `adf daemon
start` starts a daemon in the background (plain `adf` does it on its own) and
`adf daemon token` prints its access token:

```bash
adf daemon start
export ADF=http://127.0.0.1:7385
export TOKEN=$(adf daemon token 2>/dev/null)   # PowerShell: $env:TOKEN = adf daemon token 2>$null
H="Authorization: Bearer $TOKEN"

curl -s -H "$H" $ADF/agents                      # loaded agents
curl -s -H "$H" -X POST $ADF/agents/agent-1/chat \
  -H 'Content-Type: application/json' -d '{"text":"hello"}'   # 202 {accepted, turnId}
curl -sN -H "$H" "$ADF/events?agentId=<agent id>"             # watch the turn happen
```

The curl examples below assume `ADF` and `H` are set like this.

A minimal TypeScript client (Node 18+, Deno or Bun; global `fetch`), reused by
the TypeScript examples below:

```ts
// adf.ts
export const BASE = process.env.ADF_DAEMON_URL ?? 'http://127.0.0.1:7385'
export const TOKEN = process.env.ADF_DAEMON_TOKEN ?? '' // `adf daemon token` prints it

export class AdfError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string, readonly body: unknown) {
    super(message)
  }
}

export async function adf<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new AdfError(res.status, data?.code, data?.error ?? data?.message ?? res.statusText, data)
  return data as T
}
```

## Base URL and authentication

The daemon listens on `http://127.0.0.1:7385` by default (`ADF_DAEMON_HOST`,
`ADF_DAEMON_PORT`, or `adf daemon --host/--port`). It uses plain HTTP.

### The access token

Ordinary control API requests need `Authorization: Bearer <token>`,
including `GET /openapi.json` and the `/events` stream. A missing or wrong
token gets `401` with `code: "unauthorized"`. Public health, remote discovery
and pairing entry points are exceptions. Browser Studio uses the separate
[same-origin cookie flow](#browser-studio-sign-in).

- On first start the daemon mints a random token into
  `<settings dir>/daemon-token` (mode 0600, next to `adf-settings.json`). The
  settings dir is the one the daemon uses: `ADF_DAEMON_SETTINGS`'s directory,
  else `ADF_USER_DATA_DIR`, else the platform default (`ADF Studio` or
  `adf-studio` under `~/Library/Application Support`, `%APPDATA%` or
  `$XDG_CONFIG_HOME`/`~/.config`).
- `ADF_DAEMON_TOKEN` overrides the file, on the daemon and in `adf` clients.
- The `adf` CLI, the terminal app, `adf daemon start|stop|status` and
  auto-start read the file by themselves, and send it only to loopback URLs,
  never to a remote daemon. The terminal app re-reads it once after a `401`.
- `adf daemon token` prints the token on stdout (its source on stderr), creating
  the file if needed. Use it for local scripts or a trusted client through a
  loopback tunnel. Remote-access listeners refuse this master token: use a
  paired device token there (`adf pair`, or a manually issued device token).
  Explicit `--token` and `ADF_DAEMON_TOKEN` remain supported for REST clients.
- To rotate: stop the daemon, delete `daemon-token`, start it again.

A client on the daemon's machine can also read the file directly:

```ts
import { readFileSync } from 'node:fs'
const token = readFileSync('/path/to/settings-dir/daemon-token', 'utf8').trim()
```

### Cross-origin browser requests

Authentication and three header checks protect the daemon against cross-site
requests and DNS rebinding:

| Check | Refused with |
|-------|--------------|
| `Host` must be `127.0.0.1`, `localhost` or `[::1]` (any port, so SSH tunnels work), the bind address with the bound port, or a name in `ADF_DAEMON_ALLOWED_HOSTS` (comma/space separated; `name` = any port, `name:port`). A non-loopback bind also accepts any IP literal on the bound port | `403 host_not_allowed` |
| An `Origin` header that is not one of those hosts (`Origin: null` included) | `403 cross_origin` |
| `Sec-Fetch-Site: cross-site` or `same-site` | `403 cross_origin` except for navigation to Studio's public HTML entry |

The daemon sends no CORS headers. An unrelated website cannot call it by
presenting a token. Browser Studio is served by the daemon at `/studio/` and
uses its same-origin `/web/*` gateway with cookies. A link from another
site can open Studio in a top-level tab. The link grants no access to the
gateway, and Host and Origin checks still apply. Native apps, CLIs and
servers normally send neither `Origin` nor `Sec-Fetch-Site`.

### Browser Studio sign-in

In builds that include Browser Studio, `adf web` opens the local UI already
signed in, starting the daemon if needed. Desktop Studio’s **Open in browser**
uses the same single-use launch ticket. Neither flow asks the user to copy a
token. For another device, run `adf daemon pair` on the host, open its displayed
`/studio/` address, enter the code and a browser name, then approve the request
in that terminal or desktop Studio. No desktop installation is required.
Remote access must first be enabled on a network the host allows.

Browser sessions use HttpOnly, SameSite=Strict cookies, with a remembered
device credential for approved browsers. Host revocation invalidates that
credential. Public assets and sign-in endpoints do not grant agent access.
See [browser authentication](http-api.md#browser-studio) and the
[Browser Studio guide](../guides/studio-web.md). The daemon uses HTTP;
configure TLS or another encrypted transport for remote use.

### Loopback-only routes

These answer only callers on the daemon's own machine (`403 loopback_only`
otherwise), on top of the token. A device token is refused with `403
device_token_refused`.

- `POST /identity/create`, `/identity/restore`, `/identity/unlock`,
  `/identity/lock`, `/identity/confirm-backup` (they move the seed phrase or
  passphrase, or change identity state)
- `POST /daemon/shutdown`
- `POST /client/sessions/:id/quit` with `stopDaemon`,
  `POST /client/sessions` with `exitDaemonWhenClosed: true`,
  `PUT /client/sessions/:id/exit-when-closed` and
  `POST /client/reload-credentials` (Studio's quit, and the re-read of credentials Studio changed)

These also require the local proof (below) in every mode, so a token forwarded
to the loopback port (`ssh -L`, socat, a container port map) is refused:

- `POST /identity/import`, `/identity/trust-daemon` and
  `/identity/untrust-daemon`
- `POST /agents/:id/identity/reveal`, `POST /files/agent/identity/reveal` and
  `POST /settings/providers/keys/reveal`
- `GET /agents/:id/export` and `GET /files/snapshot?mode=export` (full exports
  of an agent file)
- `/remote-access` and its sub-routes, and `GET /network/peers`
- `GET /local-models/engine/key`
- `POST /web/launch`: master token, with no Origin or proxy headers; used by
  the local browser launch command

"Local" means the TCP connection comes from loopback and the request
carries no proxy header (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`,
`X-Forwarded-Proto`, `X-Real-IP`, `Via`, `CF-Connecting-IP`). A request with
such a header is never local. A spoofed `X-Forwarded-For: 127.0.0.1` from a
remote peer has no effect.

Not every proxy adds those headers (nginx does not by default), so a daemon
behind a same-host reverse proxy should run with `ADF_DAEMON_BEHIND_PROXY=1`.
Then all of these routes require `X-ADF-Local-Proof`: a random secret
the daemon writes at every start to `<settings dir>/daemon-local-proof` (`daemon-local-proof-<port>` off the default port)
(0600). The `adf` CLI and terminal app on the daemon host read it and send it,
for these routes only, to their own daemon; a caller behind the proxy cannot.
Run `adf identity unlock`, `adf daemon stop` and similar commands on the daemon
host, against its loopback port. They do not work through the proxy.

### Remote access

For `adf daemon remote`, pairing and device tokens, see
[Remote daemon](../cli/remote-daemon.md). Other ways to reach the API from
another machine:

- **SSH tunnel** (encrypted; the daemon opens no port to the network):
  `ssh -N -L 7386:127.0.0.1:7385 user@daemon-host`, then
  `adf --url http://127.0.0.1:7386 --token $(ssh user@daemon-host adf daemon
  token)` (or `ADF_DAEMON_TOKEN`). Loopback `Host` names are accepted on any
  port, so the local port is free. `adf` treats a loopback port other than
  its own daemon's (7385 / `ADF_DAEMON_PORT`) as a tunnel: no auto-start, no
  local token, so `--token` is required. Loopback-only routes work through
  the tunnel, since sshd connects from the host itself, except the ones that
  require the local proof.
- **TLS reverse proxy** on the daemon host (nginx, Caddy), daemon still on
  `127.0.0.1`. The proxy must send `Host: 127.0.0.1:7385` upstream (nginx's
  default `proxy_pass http://127.0.0.1:7385` does; Caddy needs `header_up Host
  127.0.0.1:7385`), or its public host name must be listed in
  `ADF_DAEMON_ALLOWED_HOSTS`. It must not buffer `/events` (the daemon sends
  `X-Accel-Buffering: no`). Every proxied request arrives from loopback: start
  the daemon with `ADF_DAEMON_BEHIND_PROXY=1` so loopback-only routes stay
  host-only (see [above](#loopback-only-routes)), and have the proxy send
  `X-Forwarded-For` too, which also marks the request as not local.
- **Direct bind** off loopback: `ADF_DAEMON_HOST=0.0.0.0` requires
  `ADF_DAEMON_TOKEN` (the daemon refuses to start without it); list the host
  names clients use in `ADF_DAEMON_ALLOWED_HOSTS`. Traffic, token included, is
  plain HTTP. Use it only on a network you trust.

| Variable | Where | Meaning |
|----------|-------|---------|
| `ADF_DAEMON_HOST`, `ADF_DAEMON_PORT` | daemon | Bind address (default `127.0.0.1:7385`) |
| `ADF_DAEMON_TOKEN` | daemon, clients | Token, overriding `<settings dir>/daemon-token`; required for a non-loopback bind |
| `ADF_DAEMON_ALLOWED_HOSTS` | daemon | Extra `Host` names that requests may use, for any bind address |
| `ADF_DAEMON_BEHIND_PROXY` | daemon | `1`: a reverse proxy on this host forwards to the daemon; loopback-only routes then also need the local proof file |
| `ADF_DAEMON_URL` | `adf` clients | Daemon URL (default `http://127.0.0.1:7385`) |

## Conventions

- **JSON bodies.** Send `Content-Type: application/json` only with a body.
  A `POST` with that header and an empty body is rejected (`400`) by the HTTP
  framework; send no header (or `{}`) for body-less `POST`s like
  `/agents/:id/interrupt`.
- **Agent ids.** `:id` accepts the agent id, handle or name of a *loaded* agent
  (`404` otherwise). Ids are safest for scripts; `GET /agents/:id` returns the
  id for a handle. Events carry the id (`agent_id`), never the handle.
- **Loops.** Loop-scoped routes take `loop` (query or body); absent means
  `main`. See [Loops](#loops).
- **Asynchronous work.** `POST /agents/:id/chat` and `/trigger` answer `202`
  once the work is queued. To learn when it finishes, watch [events](#the-event-stream).
- **Secrets in reads.** Credential and API-key reads return metadata;
  provider keys in `GET /settings` read `"__redacted__"` (writing that
  placeholder back keeps the stored key). Not covered: `GET /settings` returns
  the `env` values and `headers` of `mcpServers` entries and the `params` of
  providers as stored.

## Agents and files

An agent is an `.adf` file. The daemon *loads* files into its runtime; a
loaded agent runs (timers, triggers, channels, chat). Stopping an agent unloads
it: the file stays where it is.

**Tracked folders** are where the daemon looks for agents
(`trackedDirectories` in settings, shared with ADF Studio). At boot, and when a
folder is added, it loads every agent in them that is marked `autostart` and
has passed review on this machine.

| Goal | Call |
|------|------|
| Loaded agents | `GET /agents` (summaries), `GET /agents/:id/status` (`runtimeState`, `degraded`, …) |
| Overview card (Studio's agent vitals) | `GET /agents/:id/vitals[?force=1]`: header facts (context, next wake, 7-day cost, model, age) and the Reach, Access, Autonomy and Experience stats. Works for a loaded agent and for a tracked agent that is not loaded (by agent id or handle). Cached; `force=1` rereads |
| Overview activity (Studio's agent overview, lower sections) | `GET /agents/:id/activity[?force=1]`: the next three timer wakes, 14 local days of messages and cost per day (read from the file; compacted history estimated), and what the file holds (`mind/` files and skills with approximate tokens, `local_*` tables with rows). Resolves `:id` like `/vitals`. Cached; `force=1` rereads |
| Every agent on disk, loaded or not | `GET /tracked-dirs/agents/all`: each tracked folder with its agents and a `status`: `loaded`, `stopped` (should run, did not: `error` says why), `not_autostart`, `needs_review`, `owner_locked` (reviewed, but only the locked owner key can check it: `error` says what to do), `password_protected`, `unreadable` |
| Track / untrack a folder | `POST /tracked-dirs {path}` (loads its autostart agents at once; unreviewed ones come back in `needsReview`), `DELETE /tracked-dirs?path=…&unload=true` |
| Load a file | `POST /agents/load {filePath}` (an unreviewed one is refused with 403, unless `requireReview: false`) |
| Start | `POST /agents/:id/start`: loads the agent if needed (by id, handle or name found in tracked folders, or an `.adf` path), then fires its startup turn when `start_in_state` is `active`. Returns `{loaded, startupTriggered, agent}` |
| Stop | `POST /agents/:id/stop` (alias `/unload`): aborts a running turn at once and unloads the agent |
| End a turn, keep working | `POST /agents/:id/interrupt[?loop=]`: the loop goes `idle` and keeps taking chats, timers and triggers. Use this for "Esc" |
| Hard stop a turn | `POST /agents/:id/abort[?loop=]`: that loop's executor stays `stopped` until the agent is reloaded |
| Review | `GET /agents/review?filePath=` (summary of what the agent can do), `POST /agents/review/accept {filePath, digest, claim}` (`digest`: the `summary.digest` of the review you showed, else 409 `review_changed`: show the new review; `claim: true` when the summary's `identity.needsClaim` is set, else 409 `claim_required`). Optional: `limitAccess: true` accepts the agent with limited access, `model {provider, model_id}` sets its model |
| Limit an accepted agent | `POST /agents/limit-access {filePath}`: the agent must be stopped (409 `agent_running` otherwise) |
| Claim an accepted agent | `POST /agents/claim {filePath}`: a new identity under the local owner, and no authorized code. `summary.claim.changes` of the review lists the changes, and `summary.claim.refusal` says why it cannot be claimed now. The agent must be stopped (409 `agent_running` otherwise) |

Agents a folder scan skips are listed in the autostart report (`skipped` with
a `reason`, `failed` with an `error`), and `GET /tracked-dirs/agents/all` keeps
the last load error per file until the agent loads.

`runtimeState` is the main loop's executor state: `idle`, `thinking`,
`tool_use`, `awaiting_approval`, `awaiting_ask`, `suspended`, `error`,
`stopped`. The agent's display state (`active`, `idle`, `hibernate`,
`suspended`, `off`) moves with `POST /agents/:id/state {state}`; it is live
only and not saved to the file. `degraded` (e.g. `CREDENTIALS_LOCKED`) means the
agent runs without some of its sealed credentials; see
[Owner identity](#owner-identity).

```ts
const { folders } = await adf('GET', '/tracked-dirs/agents/all')
for (const f of folders) for (const a of f.agents)
  if (a.status === 'stopped' && a.agentId) await adf('POST', `/agents/${a.agentId}/start`)
```

## Loops

An agent has one or more **loops**: parallel chat sessions with their own
history, sharing the agent's file, identity and credentials. `main` is the one
you talk to by default. **Inner loops (side loops)** are declared in the
agent's config (`loops`), each with a goal and a subset of the agent's tools,
e.g. a `consolidator` that tidies memory every hour. Design:
[Inner Loops](../guides/inner-loops.md).

| Goal | Call |
|------|------|
| List | `GET /agents/:id/loops` (`main` first; `status` `idle`/`running`, `entryCount`, `effectiveTools`) |
| Create / change / delete an inner loop | `POST /agents/:id/loops {name, goal, …}`, `PATCH /agents/:id/loops/:name`, `DELETE /agents/:id/loops/:name` (archives its history) |
| Talk to a loop | `POST /agents/:id/chat {text, loop}` |
| Read a loop's history | `GET /agents/:id/chat?loop=`, `GET /agents/:id/loop?loop=` |
| Clear it | `DELETE /agents/:id/chat?loop=` (that loop only) |
| Interrupt / abort / compact it | `POST /agents/:id/interrupt\|abort\|compact?loop=` |
| Run it on a schedule | `POST /agents/:id/timers {mode, …, scope: ["agent"], loop}` |

Loop changes go through the same checks as the agent's own `loop_manage` tool:
an owner lock on `loops` (`409`), unknown or never-grantable tools (`400`), the
loop cap. Chatting to a loop that does not run (e.g. disabled) is refused
(`409`) before anything is queued. Events from an inner loop carry `event.loop`;
events from `main` have no `loop` field.

## Chat turns and reading results

`POST /agents/:id/chat {text, loop?}` queues the message as the owner's voice
and answers `202 {accepted: true, turnId}`. Every event of the turn that
handles the request carries `turnId` as `event.turn_id`, from its first
`agent.state.changed` to `turn.completed` (`payload.interrupted: true` when it
was cut short) or `agent.error`. `POST …/trigger` answers a `turnId` the same
way.

Messages sent while the loop is busy (mid-turn, or during a compaction) are
never dropped. They queue in arrival order:

- They never cut off a loop that is thinking or running tools. If the turn is
  in a tool loop, the queue is added after the current tool results and the
  model reads it at its next step: `chat.delivered` (`delivery: 'next_step'`,
  carrying the running turn's `turn_id`) lists their ids, and that turn's
  `turn.completed` lists them in `absorbed_turn_ids`.
- If the loop is waiting on the owner (approval, ask, suspend), the first
  message ends the wait and restarts the turn; a burst costs one interrupt.
  `POST /agents/{id}/interrupt` ends a running turn at once.
- Otherwise the oldest queued message runs as the next turn, under its own
  `turnId`. Every other queued message joins that turn as a consecutive user
  row, in order, before its first model call. A `chat.delivered` event (with
  that turn's `turn_id`) lists their ids in `payload.turn_ids` at once, and
  the turn's `turn.completed` lists them in `absorbed_turn_ids`.
- The turn that was cut short ends with `turn.completed` +
  `interrupted: true`. Its message is still in the history, so the replay
  answers it too and lists its id in `absorbed_turn_ids`.
- Only `POST …/abort`, unloading the agent or an `off` transition discard
  queued messages. A `chat.discarded` event (`reason`, `turn_ids`, and
  `unanswered_turn_ids` for messages whose turn was cut off) announces it, and
  a System notice quoting them goes into the loop. `POST …/interrupt` keeps the
  queue: it runs next.

So every `turnId` ends on a `turn.completed` (as `turn_id` or in
`absorbed_turn_ids`), an `agent.error`, or a `chat.discarded`. Queued messages
exist only in memory until they are delivered: a daemon crash loses them, and
their ids never complete.

To get the answer:

1. **Live:** open `/events?agentId=<id>` *before* posting, then wait for
   `turn.completed` with your `turn_id`: its `payload.content` is the final
   assistant text. Along the way you see `tool.started`/`tool.completed`,
   `hil.requested` (the turn waits for you), `ask.requested`,
   `agent.state.changed`, and `agent.error` on failure. `turn.delta` (streamed
   text) is off unless the agent sets `umbilical.stream_deltas: true`.
2. **Afterwards:** `GET /agents/:id/chat?loop=&limit=` returns display-ready
   history (`chatHistory.uiLog`, with `total` and `earlierCount` so truncation
   is visible), and `GET /agents/:id/loop?loop=&limit=&offset=` the raw rows
   (`{seq, role, content_json, model, tokens, created_at}`, paginated, last page
   by default).

Match on `turn_id`. The loop alone does not identify your turn: another client chatting to the same loop
gets its own `turnId`, so its turns have other ids.

```ts
import { adf } from './adf'
import { frames, openEvents } from './adf-events' // see "The event stream"

export async function chat(agent: string, text: string, loop = 'main'): Promise<string> {
  const { id } = await adf<{ id: string }>('GET', `/agents/${encodeURIComponent(agent)}`)
  const ac = new AbortController()
  // Headers arrive only after the daemon subscribed this stream, so nothing is missed.
  const events = frames(await openEvents({ agentId: id, since: Number.MAX_SAFE_INTEGER, signal: ac.signal }))
  try {
    const { turnId } = await adf<{ turnId: string }>('POST', `/agents/${id}/chat`, loop === 'main' ? { text } : { text, loop })
    for await (const { event } of events) {
      const listed = (key: string) => (event.payload[key] as string[] | undefined)?.includes(turnId)
      if (event.event_type === 'chat.discarded' && (listed('turn_ids') || listed('unanswered_turn_ids'))) throw new Error('discarded: agent stopped')
      const mine = event.turn_id === turnId || listed('absorbed_turn_ids')
      if (!mine) continue
      if (event.event_type === 'turn.completed' && !event.payload.interrupted) return String(event.payload.content ?? '')
      if (event.event_type === 'agent.error') throw new Error(JSON.stringify(event.payload))
      if (event.event_type === 'hil.requested') console.error(`approval needed: ${event.payload.tool} (task ${event.payload.task_id})`)
    }
    throw new Error('event stream ended')
  } finally {
    ac.abort()
  }
}
```

`POST /agents/:id/trigger` injects any other ADF event (`inbox`, `timer`,
`startup`, …) straight into the executor. It skips trigger evaluation entirely
and may not claim the owner's voice (`data.message.source: "user"` is `400`):
use `/chat` to send a message as the owner. See
[the reference](api-reference.md) before using it.

## Agents in other apps

An app with its own model, for example Claude Code, can call an agent's tools
and add its own turns to the agent's history. Neither call runs a model turn in
ADF. [`adf connect`](../cli/connect.md) uses both routes with `--tools` and
`--record`: use it when the app supports MCP. Both routes are marked
`x-adf-stability: experimental` in `openapi.json`.

| Goal | Call |
|------|------|
| List the tools, with their input schemas | `GET /agents/:id/tools` |
| Call a tool as the agent | `POST /agents/:id/tools/:name/call {input, harness: {name, version?}}`: `{content, isError, errorCode?}` |
| Add a turn to the history | `POST /agents/:id/turns/record {key, harness, messages: [{role, text}], loop?, model?}`: `201 {duplicate: false, firstSeq, lastSeq}` |

`harness.name` is the name of the app. It is in the agent's log, and in the
approval request for a protected file.

**Tool calls**

- The agent MUST be running: the call does not start it (`409`
  `agent_not_running`).
- The rules for the agent's
  [unauthorized code](../guides/authorized-code.md) apply. A tool that is off
  or restricted is refused.
- A refused or failed call answers `200` with `isError: true`. Read `isError`,
  not only the status.
- A write to a protected file waits for the owner's approval. If your client
  stops waiting, the call continues: do not send it again before you check its
  effect.

**Recorded turns**

- Send a turn when it is complete: 1 to 200 messages, each with the role `user`
  or `assistant` and a text.
- `key` identifies the turn. Use the same key when you send a turn again: a key
  that is in the agent's log adds nothing and answers `200 {duplicate: true}`.
  This does not work if the log was cleared or the agent's logging settings
  drop the entry.
- `loop` is `main` by default. While that loop runs a turn of its own, the call
  waits up to 30 seconds, then answers `409` `loop_busy`. Send it again later.
- No trigger fires.

## The event stream

`GET /events` is a Server-Sent Events stream of everything the runtime reports:
daemon and agent lifecycle, turns, tool calls, state changes, approvals,
errors. It is the same envelope in-process taps receive; the catalog of types
and payloads is [Umbilical events](../guides/umbilical-events.md).

`EventSource` cannot send the `Authorization` header, so read it with `fetch`.
Frames look like this:

```text
: connected

event: stream.hello
data: {"epoch":"6f1c1f9e-2b7a-4f2e-9d59-0c6f5c3f1a10","oldestCursor":1,"latestCursor":42}

id: 43
event: agent.state.changed
data: {"cursor":43,"event":{"seq":118,"event_type":"agent.state.changed","timestamp":1760000000000,"source":"agent:Xk3v9QpLm2","agent_id":"abc123","turn_id":"turn_V1StGXR8_Z5j","payload":{"filePath":"/agents/agent-1.adf","state":"idle"}}}

: heartbeat 1760000030000
```

| Field | Meaning |
|-------|---------|
| `cursor` (also the SSE `id`) | Transport position. Daemon-wide, per process, starts at 1 on every daemon start (a new `epoch`). Only for `?since=` / `Last-Event-ID` |
| `event.agent_id` | Owning agent id, `null` for daemon events (`daemon.started`, …) |
| `event.seq` | Per-agent sequence, +1 per event of that agent, persisted in the file across restarts. `0` without an owning agent |
| `event.loop` | Inner loop that produced it; absent for `main` |
| `event.source` | `agent:<turn>`, `lambda:<file>:<fn>`, `system:<subsystem>` |
| `event.turn_id` | The turn that produced it: the `turnId` your `POST …/chat` / `…/trigger` got, else the runtime's own turn id; absent outside a turn |

Query parameters: `agentId` (one agent's events, replay included), `since`
(replay buffered frames with `cursor > since`, then go live) and `epoch` (the
run your cursor came from, see below). Without `since` the whole buffer is
replayed first; `since=9007199254740991` starts live. The standard SSE
`Last-Event-ID` header works like `since` (what an EventSource sends on
reconnect); `?since` wins when both are present.

Every connection starts with a `stream.hello` control frame, a named SSE event
with no `id:` whose data is not an EventFrame:

```text
event: stream.hello
data: {"epoch":"6f1c1f9e-…","oldestCursor":44,"latestCursor":1043}
```

`epoch` identifies the daemon run: cursors restart at 1 with every run, so a
cursor is only meaningful with its epoch. When a resume cannot be exact the
daemon says so, before replaying:

```text
event: stream.gap
data: {"reason":"evicted","epoch":"6f1c1f9e-…","requestedCursor":12,"oldestCursor":44,"latestCursor":1043}
```

- `evicted`: the cursor is older than the buffer; the frames in between are
  gone.
- `epoch_changed`: you passed `?epoch=` and the daemon has restarted since; it
  replays its whole buffer from cursor 1.

**Replay is short.** The buffer holds the last 1000 frames of all agents, in
memory. Durable state is in the agent (`/chat`, `/loop`, `/tasks`, `/logs`):
re-read it on a gap.

A reconnecting client should:

- resume with `?since=<last cursor>&epoch=<epoch>` (or `Last-Event-ID`), with
  backoff;
- on `stream.gap`, or a `stream.hello` epoch other than the one it had,
  re-snapshot the state it shows; an exact resume (no gap) needs no reload;
- **dedupe** on `agent_id` + `seq` (replay can repeat frames); daemon events
  (`seq` 0) on `cursor`;
- treat ~75 s without bytes as a dead connection (heartbeats come every 30 s).

```ts
// adf-events.ts
import { BASE, TOKEN } from './adf'

export interface UmbilicalEvent {
  seq: number; event_type: string; timestamp: number; source: string
  agent_id: string | null; loop?: string; turn_id?: string; payload: Record<string, any>
}
export interface Frame { cursor: number; event: UmbilicalEvent }
export interface Hello { epoch: string; oldestCursor: number | null; latestCursor: number }
export interface Gap extends Hello { reason: 'evicted' | 'epoch_changed'; requestedCursor: number | null }
type Item = { kind: 'event'; frame: Frame } | { kind: 'hello'; hello: Hello } | { kind: 'gap'; gap: Gap }

export async function openEvents(opts: { agentId?: string; since?: number; epoch?: string; signal?: AbortSignal } = {}) {
  const qs = new URLSearchParams()
  if (opts.agentId) qs.set('agentId', opts.agentId)
  if (opts.since !== undefined) qs.set('since', String(opts.since))
  if (opts.epoch) qs.set('epoch', opts.epoch)
  const res = await fetch(`${BASE}/events?${qs}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'text/event-stream' },
    signal: opts.signal,
  })
  if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`)
  return items(res.body)
}

async function* items(body: ReadableStream<Uint8Array>): AsyncGenerator<Item> {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of body as any as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, '\n')
    for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
      const lines = buf.slice(0, i).split('\n')
      buf = buf.slice(i + 2)
      const name = lines.find(l => l.startsWith('event:'))?.slice(6).trim()
      const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
      if (!data) continue // comment (connected / heartbeat)
      if (name === 'stream.hello') yield { kind: 'hello', hello: JSON.parse(data) }
      else if (name === 'stream.gap') yield { kind: 'gap', gap: JSON.parse(data) }
      else yield { kind: 'event', frame: JSON.parse(data) }
    }
  }
}

/** Only the events: for a caller that opens one stream and does not resume. */
export async function* frames(stream: AsyncGenerator<Item>): AsyncGenerator<Frame> {
  for await (const item of stream) if (item.kind === 'event') yield item.frame
}

// A resilient subscriber: resume with the epoch, reload on a gap or restart, dedupe.
export async function follow(onEvent: (e: UmbilicalEvent) => void, resync: () => void) {
  let cursor = Number.MAX_SAFE_INTEGER // start live; 0 replays the buffer
  let epoch: string | undefined
  const lastSeq = new Map<string, number>()
  for (let attempt = 0; ; attempt++) {
    try {
      for await (const item of await openEvents({ since: cursor, epoch })) {
        attempt = 0
        if (item.kind === 'hello') {
          if (epoch && item.hello.epoch !== epoch) cursor = 0 // restarted: its cursors start over
          epoch = item.hello.epoch
          continue
        }
        if (item.kind === 'gap') { resync(); continue } // frames were lost: re-read state
        cursor = item.frame.cursor
        const e = item.frame.event
        if (e.agent_id && e.seq > 0) {
          const last = lastSeq.get(e.agent_id)
          if (last !== undefined && e.seq <= last) continue // duplicate
          lastSeq.set(e.agent_id, e.seq)
        }
        onEvent(e)
      }
    } catch { /* dropped: reconnect */ }
    await new Promise(r => setTimeout(r, Math.min(10_000, 500 * 2 ** attempt)))
  }
}
```

(Add an idle timer that aborts the fetch in production;
[`src/shared/daemon-client/sse.ts`](../../src/shared/daemon-client/sse.ts),
which the terminal app and Studio use, is a complete implementation.)

For one agent there is also a pull alternative, `GET
/agents/:id/umbilical/events?since_seq=`, over an opt-in in-memory window
(`umbilical.log.enabled` in the agent config); see the
[reference](api-reference.md).

## Approvals, questions and suspends (HIL)

A turn stops and waits for the owner in three cases. All of them surface as
events and as pollable state, across `main` and every running inner loop.

**Tool approvals.** A call to a `restricted` tool, or a protection denial the
owner may override (a locked file, meta key or config field), creates a task
in `pending_approval` and emits `hil.requested` (`task_id`, `tool`, `reason`,
`input`, `can_always_approve`). The loop's state is `awaiting_approval`.

| Goal | Call |
|------|------|
| Pending approvals | `GET /agents/:id/tasks?status=pending_approval` (each row has `canAlwaysApprove`, or `alwaysApproveBlockedReason`) |
| Approve | `POST /agents/:id/tasks/:taskId/resolve {action: "approve", modifiedArgs?}` |
| Deny, with feedback | `{action: "deny", reason: "use the staging bucket"}`: the agent gets the reason as the owner's feedback in the tool result |
| Always approve this tool | `POST /agents/:id/tasks/:taskId/always-approve` (no body): the tool's declaration becomes `enabled, restricted: false` in the agent's config, then the request is approved |
| Approve everything waiting | `POST /agents/:id/tasks/approve-all {loop?}` → `{approved, skippedProtection}` |

Protections get one-time approvals only: always-approve is refused (`409`,
`error` = the blocked reason) for protection overrides, one-shot requests (e.g.
MCP OAuth sign-in) and locked tool declarations, and approve-all never includes
protection overrides (it counts them in `skippedProtection`). Resolving a task
that is no longer pending is `409`; tasks left pending by a crash are cancelled
at the next load.

**Questions.** The agent's `ask` tool emits `ask.requested {request_id,
question, questions}` and the loop waits in `awaiting_ask`. List with `GET
/agents/:id/asks` (each with its `questions` and `loop`); answer with `POST
/agents/:id/asks/:requestId/respond {answers, loop}`, one entry per question
in order: a string (free text or one pick), an array of strings (several
picks), or `null` to skip. A value that is not one of the option labels is
the human's "Other" answer. For a form asking "Which database?" (options
Postgres, SQLite) then "Anything I should avoid?":

```json
{ "answers": ["SQLite", null], "loop": "main" }
```

Several picks on a one-pick or free-text question are joined with `, `. A
payload that does not fit the form (not an array, the wrong number of
entries, an entry that is not a string, an array of strings or `null`) is
`400 invalid_answers` and the ask stays pending. Request ids are
numbered per loop, so pass `loop` when two loops ask at once.

**Suspends.** An agent that hits `limits.max_active_turns` emits
`suspend.requested`; answer with `POST /agents/:id/suspend/respond {resume:
true|false}` (`false` shuts it down). Unanswered, it times out as `false`.

```bash
curl -s -H "$H" "$ADF/agents/agent-1/tasks?status=pending_approval"
curl -s -H "$H" -X POST $ADF/agents/agent-1/tasks/<taskId>/resolve \
  -H 'Content-Type: application/json' -d '{"action":"deny","reason":"not on prod"}'
```

## Owner identity

New agents are sealed under the **owner identity**: a DID derived from a
12-word seed phrase, the same identity ADF Studio uses (same phrase, same
owner). The daemon keeps the phrase in the OS keychain (shared with Studio on
the same machine) or, without a usable keychain, in a passphrase-encrypted
file next to its settings.

`GET /identity` reports `status`:

| `status` | Meaning | Next |
|----------|---------|------|
| `none` | No owner on this machine | `POST /identity/create` or `/identity/restore` |
| `locked` | The passphrase file is not unlocked | `POST /identity/unlock {passphrase}` |
| `restore-needed` | The machine knows an owner DID (e.g. from Studio) but the daemon lacks its phrase | `POST /identity/restore {mnemonic}` with that owner's phrase |
| `ready` | Agents can be created and credentials sealed | |

`passphraseRequired: true` means file storage that is not unlocked yet:
create, restore and unlock need a `passphrase`. The daemon can also unlock an
existing file at boot from `ADF_OWNER_PASSPHRASE` or
`ADF_OWNER_PASSPHRASE_FILE` (first line). When the daemon has a boot
passphrase, create, restore and import without a `passphrase` field use it.
A `passphrase` in the body takes precedence, and the file is sealed with it
even if it differs from the boot passphrase. `storage` (`keychain` or
`file`) and `keychainProblem` say which store is in use and why. See
[Owner secret storage](owner-secret-storage.md).

- `POST /identity/create` returns the phrase (`mnemonic`, `words`) once, with
  `Cache-Control: no-store`, and never again. Show it, have the user write it
  down, then `POST /identity/confirm-backup`.
- `POST /identity/lock` (file storage) forgets the decrypted secrets.
- All `POST /identity/*` routes are [loopback-only](#loopback-only-routes).
  A remote client can read `GET /identity` and tell the user to run `adf
  identity` on the daemon host.
- Errors carry a `code`: `identity_exists`, `invalid_mnemonic`,
  `passphrase_required`, `wrong_passphrase`, `weak_passphrase`,
  `owner_mismatch` (the phrase is another owner's), `not_file_storage`,
  `nothing_to_unlock`.

Agents loaded while the identity was not ready run `degraded`
(`CREDENTIALS_LOCKED`) without their sealed credentials, unless a runtime key
the daemon holds opens them first (Studio's runtime key when the daemon uses
Studio's runtime identity, then its own `runtime-enc-key`, which opens agents
the daemon created or opened once with the owner key, and trusted-daemon
slots). When the identity
becomes ready (create, restore, unlock, or a phrase Studio put in the shared
keychain; re-checked every minute while any agent is degraded), the daemon
unlocks them in place, no reload: `degraded` clears, their channels restart,
and each emits `agent.credentials.unlocked`.

## Credentials

Channel tokens, MCP server keys and per-agent provider keys are stored in the
agent's own file, **sealed** (envelope-encrypted) under the owner identity. The
routes below return metadata only:

```json
{ "purpose": "adapter:telegram:TELEGRAM_BOT_TOKEN", "present": true, "storage": "sealed",
  "sealed": true, "locked": false, "length": 46, "code_access": false }
```

| Credential | Write | Read (metadata) |
|------------|-------|-----------------|
| Channel | `PUT /agents/:id/adapters/credentials {adapterType, envKey, value}` | `GET /agents/:id/adapters/credentials?adapterType=` |
| MCP server | `PUT /agents/:id/mcp/credentials {serverName, envKey, value}` | `GET /agents/:id/mcp/credentials?serverName=` |
| Agent's own provider key | `PUT /agents/:id/providers/:providerId/credential {value}` | `GET /agents/:id/providers/:providerId/credentials` |
| Any purpose | `PUT /agents/:id/identity/:purpose {value}` | `GET /agents/:id/identity/:purpose`, `GET /agents/:id/identity/entries` |

**Writes while locked.** While the agent's credentials envelope is locked on
this daemon (the owner identity is not ready here), a write answers `409` with
`code: "credentials_locked"`: storing it would either destroy a sealed value
the daemon cannot read or keep a new one unsealed. The client should offer:

- **Unlock** (the owner identity flow above), then save again; or
- **Replace**: resend with `"replace": true`. A locked sealed value is
  discarded unread, the new value is stored unsealed and sealed automatically
  once the envelope unlocks, the response carries `"replaced": true` when an
  old value was discarded, and the agent's `adf_logs` records
  `credential_replaced`. Key material (`crypto:*`) cannot be replaced (`400`).

Agent code has no such override. Detaching a channel, MCP server or provider
(below) also deletes its credentials.

## Channels, MCP servers and providers

**Channels** (channel adapters in the API: `telegram`, `email`, or an installed
package) are per agent. Store the credentials, then attach:

```bash
curl -s -H "$H" -X PUT $ADF/agents/agent-1/adapters/credentials -H 'Content-Type: application/json' \
  -d '{"adapterType":"telegram","envKey":"TELEGRAM_BOT_TOKEN","value":"123456789:AA…"}'
curl -s -H "$H" -X POST $ADF/agents/agent-1/adapters -H 'Content-Type: application/json' \
  -d '{"adapterType":"telegram","config":{"enabled":true}}'
curl -s -H "$H" $ADF/agents/agent-1/adapters     # live state
```

Attaching or changing a channel starts or reconfigures it at once;
`DELETE /agents/:id/adapters/:type` removes it and its credentials. Inbound
messages wake the agent through its `on_inbox` trigger.

**MCP servers** are per agent too: `POST /agents/:id/mcp/servers {server:
{name, transport: "stdio"|"http", …}}` adds the declaration. If the
agent already has a server of this name, nothing changes and the answer has
`alreadyAttached: true`. A running agent connects the server when the declaration
is saved; an agent that is not running connects it at its next start.
`POST /agents/:id/mcp/servers/:name/restart` starts a server anew, also after a
failure (the reply has `toolsDiscovered` or the `error`). Managed packages
install with `POST /admin/mcp/packages/npm|python`. Live state: `GET
/agents/:id/mcp`.

A server of the daemon's settings can need the owner's approval before an agent
may use it. Until then its status is `needs_approval`. `GET /mcp-access?agent=`
lists each agent's servers of the settings with a `state` (`not_needed`,
`allowed`, `off`, `changed`, `revoked`) and a `revision`. `PUT /mcp-access
{agentId, filePath, serverName, allowed, revision}` allows or revokes one;
`revision` is required to allow. `409 access_changed` means that the entry
changed since it was read, `409 not_checkable` that it cannot be checked now.
`GET|PUT /host-bindings` does the same for the agent's
[host bindings](../guides/tools.md#host-bindings).

**Providers.** Daemon-wide API-key providers: `POST /runtime/providers {type,
name?, apiKey, defaultModel?, baseUrl?, preset?}` with `type` `anthropic`,
`openai`, `openrouter` or `openai-compatible` (`baseUrl` required, key
optional). The key goes to the daemon's secret store (OS keychain, or the
owner's passphrase file), never to the settings file, and is never returned;
`409 secret_store_locked` until the owner identity is set up or unlocked. A settings
write that changes a provider's address, type or key storage gets the same `409`
while its stored key cannot be read, as the old key could not be removed; so does
one that adds a secret-store provider under an id whose earlier key may still be
stored, and a removal while the store is locked. Two providers with one id, one of
them with a key in the secret store, get `409 duplicate_provider_id`. A new
provider becomes the default (`defaultProviderId`) when there is none. `GET /runtime/providers` lists them
(`hasApiKey`, no key; `apiKeyStatus` is `missing` or `unavailable` when a
stored key is gone or cannot be read) and which provider each loaded agent resolves;
`DELETE /runtime/providers/:id` removes one and its key. `GET
/runtime/models?provider=&agentId=` lists a provider's models. An agent picks
its provider and model in its config (`model.provider`, `model.model_id`); an
agent can also carry its own provider entry and key (`POST
/agents/:id/providers`, `PUT …/credential`).

**Subscription sign-in** (Claude, ChatGPT, Grok) replaces an API key; `POST
/runtime/providers` refuses those types (`400 subscription_type`). For ChatGPT
and Grok the daemon stores the session, and Studio uses it when it is connected
to that daemon. Claude's
session belongs to the Claude Code install on the daemon's machine, shared with
Studio and the user's own Claude Code use there; the daemon holds no Claude
credentials.

| Provider | Flow |
|----------|------|
| ChatGPT, browser on the daemon's machine | `POST /auth/chatgpt/start` (`mode: "loopback"`, the default): open `authUrl`; the daemon serves the OAuth callback; poll `GET /auth/chatgpt/status` |
| ChatGPT, remote daemon | `POST /auth/chatgpt/start {mode: "relay", redirectUri: "http://localhost:1455/auth/callback"}`: your client serves that loopback callback, then posts the `code` and `state` it receives to `POST /auth/chatgpt/complete {flowId, code, state}` within 10 minutes |
| Grok | `POST /auth/grok/start`: show `verificationUriComplete` (or `verificationUri` + `userCode`), open it in any browser, poll `GET /auth/grok/status`. Device code, so it works remotely as is |
| Claude | Requires Claude Code 2.1.248 or newer on the daemon's machine; `GET /auth/claude/status` reports whether it is installed, and `POST /auth/claude/install` installs or updates it there. `POST /auth/claude/start` runs `claude auth login`, which opens a browser on the daemon's machine; the response also carries the sign-in URL to open in any browser. If the page shows a code, send it with `POST /auth/claude/code {code}`. Poll `GET /auth/claude/status`; `POST /auth/claude/cancel` abandons the flow |

When a sign-in completes, loops that failed on an auth error from that provider
type return to `idle` (`agent.recovered`); the failed turn is not re-run.
`POST /auth/<provider>/logout` signs out; `POST /auth/claude/logout` runs
`claude auth logout`, which also signs Claude Code out on that machine. `GET
/runtime/auth` summarizes the sessions and which providers have keys.

## Local models

The daemon runs models on its own machine with an engine (llama.cpp) that it
installs, starts and stops. `GET /local-models` returns the whole state: the
hardware, the engine, the settings and every model with its download or load
progress. Read it again to follow a change. What each part does:
[Local models](../guides/local-models.md).

```bash
curl -s -H "$H" -X POST $ADF/local-models/engine/install -d '{}' -H 'Content-Type: application/json'
curl -s -H "$H" "$ADF/local-models/catalog?query=qwen"
curl -s -H "$H" -X POST $ADF/local-models/models/download -H 'Content-Type: application/json' \
  -d '{"model":"owner/Model-GGUF:Q4_K_M"}'
```

An agent uses such a model through the provider `local`, with the model's
id as `model.model_id`. The engine starts at the first request.

- An install and a download answer at once and go on when the client
  disconnects.
- A request that takes more than 5 seconds (a load, a benchmark) answers `202
  {jobId, job}`. Poll `GET /jobs/:jobId`: `job.result` is `{ok: true, result}`,
  or `{ok: false, status, error, code}`.
- `PATCH /local-models/settings` changes the settings. The key `localModels` is
  not writable through `/settings`. A device token can add only folders that
  `GET /fs/browse` lists.
- `GET /local-models/engine/key` returns the address and key of the engine's
  OpenAI-compatible API, for other programs on the same machine.
- An emergency stop also stops the engine.

## Templates and creating agents

`POST /agents/create` is Studio's "new agent": a copy of a template gets a
fresh identity sealed under the owner, is marked reviewed, its folder is
tracked, and it is loaded (and started with `start: true`).

```bash
curl -s -H "$H" $ADF/templates      # {templates, defaultId, folder, defaultDirectory}
curl -s -H "$H" -X POST $ADF/agents/create -H 'Content-Type: application/json' \
  -d '{"name":"agent-2","template":"standard","start":true}'
```

All fields are optional (`name`, `directory` absolute and existing, `template`,
`provider` a configured provider id, `model`, `start`). Creation answers
`409 identity_not_ready` (with the `identity` status) until the owner identity
is ready; offer create, restore or unlock then. Listing templates works without
it. Other codes: `name_taken`
(`409`), `template_missing` / `template_unreviewed` (`422`), `load_failed`
(`422`: the file exists, reviewed and tracked, but did not load, e.g. no
provider; fix it and `POST /agents/load`).

Templates are ordinary `.adf` files in the daemon's templates folder, managed
with `POST /templates`, `GET|PATCH|DELETE /templates/:id` and the
`/templates/:id/{default,reset,review,review/accept,config,files}` routes
(Studio's Settings > Agent templates). Someone else's template must be accepted
(`POST /templates/:id/review/accept`, with the `summary.digest` of the review you showed) before agents can be made from it.

## Skills

Skills are files in the agent, so there is no skills endpoint: the file routes
do it ([Skills guide](../guides/skills.md)).

| Goal | How |
|------|-----|
| Installed skills | `GET /agents/:id/files`, then read `skills-registry.json` (derived by the runtime, read-only; never write it) |
| Install | `POST /agents/:id/files/batch` with every file (`mustNotExist: true`, or the `baseRevision` read when replacing), `skills/<name>/SKILL.md` **last**: all or nothing. Or `PUT /agents/:id/files/content?path=skills/<name>/<file>` for each file, `SKILL.md` **last** |
| Remove | `DELETE …?path=skills/<name>/SKILL.md` **first**, then the rest |
| Mute / unmute | Edit the `disabled` list in `skills-state.json` (`{"schema": 1, "disabled": ["name"]}`) |

The runtime re-indexes on every write under `skills/` and to
`skills-state.json`, and rewrites the registry. A folder name outside
`[a-z0-9-]` (up to 64 characters), frontmatter `name` that differs from the
folder, a `SKILL.md` over 256 KB, or a 49th skill is rejected, and listed under
`rejected` in the registry. The skills catalog (browse and
install from a URL) is client-side: the terminal app fetches the sources listed
in the `skillCatalogSources` setting.

## Context and compaction

`GET /agents/:id/context?loop=&items=` is Studio's context breakdown for one
loop: what the next request would carry, by category (`system`, `files`,
`tools`, one `mcp:<server>` per MCP server, `dynamic`, `messages`), with
`totalTokens`, `percent` and the `compactThreshold` that loop compacts at
(and where it comes from). `available: false` means the loop has no live
executor (disabled or asleep).

After a call, the figures are calibrated to it: `breakdown.calibration` holds
that call's reported prompt size (`last_call_tokens`), the ratio applied to
every estimated part, and what was added since (`since_last_call_tokens`, of
which `reply_tokens` is the reply's reported output); the category `recent`
("Since last call") carries it. Each category's `basis` says how its figure
was obtained: `estimate` (not tied to a call), `calibrated` (an estimate
scaled so the parts sum to the last call's prompt) or `measured` (the
reported output). No `calibration` means no call to calibrate to: none
recorded yet, or the prompt, tools or model changed since, or the reported
size is outside 0.5 to 3 times the estimate.

`POST /agents/:id/compact?loop=` compacts one loop's history now (summarize and
replace). `409` while that loop is mid-turn or already compacting, or when
there is nothing to compact; `502` when the summarizing model call fails
(history kept). Emits `loop.compacted` or `loop.compaction_failed`.

## Daemon settings

`GET /settings` returns the settings file (secrets removed, provider keys as
`"__redacted__"`); `PATCH /settings {…}` sets several top-level keys, `GET|PUT
/settings/:key {value}` one. Each key's value is replaced (partial `compute`
objects merge). Identity and key material (`ownerDid`, `runtimeDid`,
`trustedDaemonEncKeys`, …) and `localModels` are refused with `403`; tracked folders have their
own routes (`/tracked-dirs`). Some settings take effect only after a daemon
restart. Keys and file format: [Runtime Settings](runtime-settings.md).

## Errors

Errors are JSON with a human-readable `error` and a machine `code`. Every error
body has a `code`: a specific one where the route defines it, otherwise the
status default (`bad_request`, `forbidden`, `not_found`, `not_supported`,
`conflict`, `payload_too_large`, `unsupported_media_type`, `internal_error`,
`upstream_error`, `unavailable`):

```json
{ "error": "The credentials envelope of this agent is locked on this daemon — …", "code": "credentials_locked" }
```

Show `error` to the user; branch on `status` and `code`. Some bodies carry more
(`identity` on `identity_not_ready`, `agentId`/`filePath` on a review refusal,
`coveredBy` on a tracked-folder conflict, `candidates` on `ambiguous_agent`).
Framework-level errors (unknown route, malformed JSON, empty JSON body) come
from Fastify as `{statusCode, code, error, message}`.

| Status | Means | Common `code`s |
|--------|-------|----------------|
| `400` | Bad request body or query | `bad_request`, `invalid_setting`, `invalid_answers`, `invalid_mnemonic`, `passphrase_required`, `subscription_type`, `bad_type`, `api_key_required`, `password_required`, `media_unsupported` |
| `401` | Missing or wrong token | `unauthorized`, `device_revoked`, `remote_access_off`, `master_token_remote` (the install token on a remote listener) |
| `403` | Refused by a guard or policy | `host_not_allowed`, `cross_origin`, `loopback_only`, `device_token_refused`, `setting_not_writable`, `wrong_passphrase`, `wrong_password`, `AGENT_REVIEW_REQUIRED` |
| `404` | Unknown agent (or not loaded), loop, task, file, template, ask | `not_found`, `ask_not_found`, `template_missing` |
| `405` | Read-only settings store, operation not available | `read_only`, `not_supported` |
| `409` | Valid, but not in the current state | `credentials_locked` (also a legacy password-locked agent), `ambiguous_agent`, `identity_not_ready`, `identity_exists`, `owner_mismatch`, `name_taken`, `secret_store_locked`, `keychain_unavailable`, `nothing_to_unlock`, `claim_required`, `agent_running`, `loop_busy`, `access_changed`, `binding_changed`, `not_checkable`, `agent_leased` (another runtime on this machine runs the file), `agent_file_busy` (another program writes the file), `agent_file_read_only`, `read_only` (a review cannot be recorded in a read-only settings store), `stale_revision` (see [Concurrency](#concurrency)), `duplicate_agent_id` (another loaded file has the same agent id), `agent_not_running` (a runtime action on an open document), `file_moving`, `owner_locked` (the agent waits for the owner identity: unlock it), `review_changed` (the file is not the one whose review was shown), `file_damaged` (no review of a damaged file), and `conflict` for the rest: task not pending, loop mid-turn or disabled, loops locked by the owner |
| `422` | Accepted input, but the result could not be produced | `schema_altered` (an agent file whose database structure is not one that ADF makes), `config_unreadable` (an agent file whose config is not a JSON object, is nested too deep, or has an id or a name that is not text), `template_unreviewed`, `load_failed`, `saved_not_in_effect` (a config save, also by adding or removing an agent's provider: saved, but the provider of its new model can't be built, so requests still go to the old model; see [Saved models that are not in effect](#saved-models-that-are-not-in-effect)) |
| `502` | An upstream model call failed | (compaction) |
| `503` | That service is not configured on this daemon | `unavailable` |
| `500` | Unexpected runtime error | `internal_error` |

## Concurrency

The daemon is shared by the terminal app, ADF Studio, scripts and the agents
themselves (an agent can change its own config with `sys_update_config` and
its loops with `loop_manage`). Therefore:

- Prefer the targeted routes (loops, timers, channels, MCP servers, providers,
  credentials, state, files, meta). Each changes one thing, server-side, in one
  step.
- `PUT /agents/:id/config` replaces the whole config. Owner writes are not
  checked against the agent's own locks (`locked`, `locked_fields`); apply
  those rules in your UI if you show them.
- After a `202` or a write, re-read what you display (or follow events); your
  local copy may be out of date.
- `PATCH /settings` and `PUT /settings/:key` replace each named key's whole
  value. Change lists that have their own routes (tracked folders, providers)
  through those routes.

**Revisions.** The config, the document and every internal file have a
revision. `GET /agents/:id/config`, `/document`, `/mind` and
`/files/content` answer `revision` (`GET …/files/raw` sends `X-ADF-Revision`).
Send it back as the base of a write (`If-Match: <revision>`, `?baseRevision=`,
or `baseRevision` in the body of `PUT …/files/content`). If someone else wrote
in between, the write answers `409 stale_revision` with the current
`revision`, the `writer` (`agent`, `client` with its name, or `cli`) and
writes nothing; show the user both versions. A write without a base replaces
whatever is there, as before. `mustNotExist` (or `If-None-Match: *`) on
`PUT …/files/content` creates only. Details:
[design D5.2](../design/daemon-backend.md#d52-revisions-and-write-conflicts-w3-f).

## Saved models that are not in effect

A config can name a model whose provider cannot be used, for example because it
was deleted. The config is saved, but a running agent keeps the model it had. As
long as that is so, `GET` and `PUT /agents/:id/config`, `/status`, `/batch` and
the client stream's `config_changed` carry `modelNotInEffect`, one entry per
loop:

```json
{ "modelNotInEffect": [{ "loop": "main", "fix": "retry",
  "text": "The saved model new (P) is not in use: … Requests still go to old (P).",
  "inUse": { "provider": "p", "model_id": "old" } }] }
```

`loop` is `main` or a loop with its own model; `text` is ready to show. Without
`inUse` the loop does not run. The field is absent when every loop runs its
saved model, and when the agent stops. The save that caused it
answers `422 saved_not_in_effect` with the same field and the new `revision`;
later saves answer 200 and still carry it. With `fix: "retry"`, fix the provider
and save the same config again: that builds the provider again for main and
every loop. With `fix: "provider"` the saved provider does not exist: save
another one.

## Versioning and compatibility

The API is not versioned by URL. `GET /runtime` returns `daemon.version` (the
package version, or `null` when unknown), `node` and `platform`; `adf daemon
status` shows it. `GET /version` returns `version`, `clientApiVersion` (the
version of the internal client-session routes), `settingsPath`, `dataDir`,
`pid` and `startedBy` (`studio`, `cli` or `service`). `GET /openapi.json` is
the contract of the running daemon.

The routes tagged `Client (internal)` (`/client/*` and the reveal
routes) carry `x-adf-stability: internal`: they serve ADF Studio and the
terminal app, may change in any release, and a client of them MUST check
`clientApiVersion` first.

Build clients to tolerate drift:

- ignore fields you do not know; new fields are added freely;
- treat a `404` on a route you need as "this daemon is older" and fall back or
  tell the user to update (the terminal app does this, e.g. per-folder reads
  when `GET /tracked-dirs/agents/all` is missing);
- stable event types keep their payload fields; see the stability labels in
  [Umbilical events](../guides/umbilical-events.md#stability).

An older `adf` against a token-requiring daemon gets a `401` telling the user
to update or run `adf daemon token`; a newer `adf` against an older daemon
still works (the old daemon ignores the `Authorization` header).

## See also

- [API reference](api-reference.md): every endpoint, generated from [`openapi.json`](openapi.json)
- [HTTP API overview](http-api.md)
- [Umbilical events](../guides/umbilical-events.md): event types and payloads
- [ADF CLI](cli.md) and [Terminal app](tui.md): the reference clients
- [Operations](operations.md): running the daemon, ports, logs, troubleshooting
