# Daemon HTTP API

The daemon serves a local JSON-over-HTTP API, by default at:

```text
http://127.0.0.1:7385
```

Ordinary control API requests carry `Authorization: Bearer <token>`. Health,
remote discovery and pairing have public entry points; Browser Studio uses
the separate same-origin cookie flow described below. Live
events come as Server-Sent Events from `GET /events`. The ADF CLI, the
terminal app and ADF Studio
([Studio backend](../guides/studio-backend.md)) are clients of this API.

| Read | For |
|------|-----|
| [API guide](api-guide.md) | How to build a client: authentication and remote access, agents and loops, chat and events, approvals, identity, credentials, channels, MCP, providers, templates, skills, errors, concurrency, versioning. With curl and TypeScript examples |
| [API reference](api-reference.md) | Every endpoint with its parameters, bodies and responses, generated from [`openapi.json`](openapi.json) |
| `GET /openapi.json` | The running daemon's OpenAPI 3 contract, for generating clients or contract tests |
| [Umbilical events](../guides/umbilical-events.md) | Event types and payloads on `/events` |

## Authentication and cross-site protection

Each request passes, in order: a `Host` allow-list (`403 host_not_allowed`),
a browser check that refuses a foreign `Origin` or `Sec-Fetch-Site:
cross-site|same-site` (`403 cross_origin`; no CORS headers are sent). A
top-level link to Studio's public HTML page is allowed to cross sites while
the Host and Origin checks remain in effect. Ordinary
control routes then require a bearer token (`401 unauthorized`); public entry
points and the browser cookie routes have their own authentication rules.
The install token is minted on first start into
`<settings dir>/daemon-token`; local `adf` clients read it by themselves,
`adf daemon token` prints it, and `ADF_DAEMON_TOKEN` overrides it (required
for a non-loopback bind). `ADF_DAEMON_ALLOWED_HOSTS` adds host names to the
`Host` allow-list.
Owner identity changes and `POST /daemon/shutdown` answer local callers only
(`403 loopback_only`): loopback, no proxy headers, and behind a proxy
(`ADF_DAEMON_BEHIND_PROXY`) the local proof file that only `adf` on the host
sends. `POST /identity/import`, `/identity/trust-daemon` and
`/identity/untrust-daemon`, the reveal routes, full exports of an agent file
and the management of remote access require that proof in every mode
([full list](api-guide.md#loopback-only-routes)).
`POST /web/launch` additionally requires the master token,
local proof, a direct loopback connection, and no Origin or proxy headers.
Details, remote access (SSH tunnel, TLS proxy) and
examples: [Base URL and authentication](api-guide.md#base-url-and-authentication).

### Browser Studio

`/studio/` serves the shared Studio renderer without requiring sign-in to load
its assets. Agent access still requires authentication. `adf web` or desktop
**Open in browser** obtains a one-use, 60-second launch ticket; the browser
exchanges it at `POST /web/session`. Other devices submit the host’s pairing
code at `POST /web/pair` and wait for approval in desktop Studio or the
`adf daemon pair` host terminal. Tokens are never returned to JavaScript.

The `/web/invoke`, `/web/events`, `/web/desktop`, `/web/file`, and `/web/snapshot` transport
authenticates with HttpOnly, SameSite=Strict session cookies and validates the
current session scope. Active sessions last eight hours. Paired browsers also
receive an HttpOnly cookie lasting 30 days, allowing a new session after expiry
or a daemon restart if the device remains authorized. It holds an opaque value
that only the `/web` routes accept, not the device token.
The master token stays server-side. Sign-out clears these cookies; host-side
device revocation invalidates the paired credential.

Browser routes retain Host, Origin and Fetch Metadata checks and send no CORS
headers. Browser launch neither enables remote listeners nor configures TLS.
See [Studio in a browser](../guides/studio-web.md) for deployment and limitations.

## The API by area

Paths write a parameter as `:id` (the reference writes `{id}`); `{a,b}` lists alternatives and `[...]` sub-routes.

| Area | Routes | Guide |
|------|--------|-------|
| Health and contract | `GET /health` (no token), `GET /version`, `GET /openapi.json`, `POST /daemon/shutdown` | [Authentication](api-guide.md#base-url-and-authentication), [Versioning](api-guide.md#versioning-and-compatibility) |
| Browser Studio | `/studio/`, `/web/{launch,session,pair,invoke,events,desktop,file,snapshot}` | [Browser authentication](#browser-studio), [Studio in a browser](../guides/studio-web.md) |
| Events | `GET /events` (SSE), `GET /agents/:id/umbilical/events` | [The event stream](api-guide.md#the-event-stream) |
| Agents and files | `/agents`, `/agents/load`, `/agents/:id/{start,stop,unload,interrupt,abort,state,status,vitals,activity}`, `/agents/autostart`, `/agents/review[/accept]`, `/agents/limit-access`, `/agents/claim`, `/tracked-dirs` | [Agents and files](api-guide.md#agents-and-files) |
| Loops | `/agents/:id/loops[/:name]`, `loop` on chat, history, abort, interrupt, compact and timers | [Loops](api-guide.md#loops) |
| Chat and history | `POST /agents/:id/chat`, `GET\|DELETE /agents/:id/chat`, `GET /agents/:id/loop`, `POST /agents/:id/trigger` | [Chat turns](api-guide.md#chat-turns-and-reading-results) |
| Agents in other apps | `POST /agents/:id/tools/:name/call`, `POST /agents/:id/turns/record` | [Agents in other apps](api-guide.md#agents-in-other-apps) |
| Approvals, asks, suspends | `/agents/:id/tasks[...]`, `/agents/:id/asks[...]`, `/agents/:id/suspend/respond` | [HIL](api-guide.md#approvals-questions-and-suspends-hil) |
| Owner identity | `/identity`, `/identity/{create,restore,import,unlock,lock,confirm-backup,trust-daemon,untrust-daemon}` | [Owner identity](api-guide.md#owner-identity) |
| Credentials | `/agents/:id/identity[...]`, `/agents/:id/{adapters,mcp}/credentials`, `/agents/:id/providers/:providerId/credential[s]` | [Credentials](api-guide.md#credentials) |
| Channels and MCP servers | `/agents/:id/adapters[...]`, `/agents/:id/mcp/servers[...]`, `/mcp-access`, `/host-bindings`, `/admin/{mcp,adapters,sandbox}/packages` | [Channels, MCP servers and providers](api-guide.md#channels-mcp-servers-and-providers) |
| Providers and sign-in | `/runtime/providers`, `/runtime/models`, `/agents/:id/providers`, `/auth/claude/*`, `/auth/chatgpt/*`, `/auth/grok/*` | [Channels, MCP servers and providers](api-guide.md#channels-mcp-servers-and-providers) |
| Templates and new agents | `/templates[...]`, `POST /agents/create` | [Templates](api-guide.md#templates-and-creating-agents) |
| Agent resources | `/agents/:id/{config,tools,document,mind,files,inbox,outbox,timers,meta,logs,tables,usage}` (skills are files) | [Skills](api-guide.md#skills), [Concurrency](api-guide.md#concurrency) |
| Context and compaction | `GET /agents/:id/context`, `POST /agents/:id/compact` | [Context and compaction](api-guide.md#context-and-compaction) |
| Diagnostics | `/diagnostics`, `/runtime[/*]`, `/agents/:id/runtime[/*]`, `/agents/:id/{adapters,mcp,triggers,ws}`, `/runtime/usage`, `/runtime/token-count[/batch]` | [API reference](api-reference.md) |
| Settings | `GET\|PATCH /settings`, `GET\|PUT /settings/:key` | [Daemon settings](api-guide.md#daemon-settings) |
| Network and mesh | `/network[/*]` (mesh registration, mesh server start/stop) | [Operations](operations.md#ports) |
| Compute | `/compute/*` | [Operations](operations.md#compute) |
| Remote access | `/remote-access[/*]` | [Remote daemon](../cli/remote-daemon.md) |
| Client sessions (internal) | `/client/*`, `/agents/:id/identity/reveal`, `/files/agent/identity/reveal`, `/settings/providers/keys/reveal` | [Client routes](#client-routes-internal) |

Errors are `{ "error": "…", "code"?: "…" }`; see [Errors](api-guide.md#errors).

## Events

### `GET /events`

A Server-Sent Events stream. Each frame's `data` is `{ cursor, event }`:
`event` is the canonical umbilical envelope (`seq`, `event_type`, `timestamp`,
`source`, `agent_id`, optional `loop` and `turn_id`, `payload`), `cursor`
(also the SSE `id`) is the daemon-wide position to resume from with
`?since=<cursor>` or `Last-Event-ID`. Filter with `?agentId=`. Every connection
opens with a `stream.hello` control frame (`epoch`, buffered cursor window);
`stream.gap` says a resume lost frames or crossed a daemon restart. Replay
comes from an in-memory buffer of 1000 frames; dedupe on `agent_id` + `seq`.
`turn_id` is the `turnId` that `POST …/chat` answered with. Read the stream with `fetch` (the token goes in a header). Framing,
resume, dedupe and gap handling:
[The event stream](api-guide.md#the-event-stream). Event types:
[Umbilical events](../guides/umbilical-events.md).

## Client routes (internal)

The routes under tag `Client (internal)` serve ADF Studio and
the terminal app: client sessions with their own event stream, focus and
held documents (`/client/sessions*`), Studio's quit
(`POST /client/sessions/:id/quit`), whether a session stops a Studio-started
daemon when it expires (`PUT /client/sessions/:id/exit-when-closed`, kept in
step with "Keep running after Studio quits"), the credential reload after
Studio changed the daemon's stores (`POST /client/reload-credentials`), and the stored-value reveal
routes. Each carries `x-adf-stability: internal`: it may change in any
release without notice. They are in the [API reference](api-reference.md)
for completeness; build other clients on `GET /events` and the public routes.
A client that uses them MUST check `clientApiVersion` from `GET /version`
first. How they work:
[Runtime architecture › Client sessions](runtime-architecture.md#client-sessions).

## Mesh Server

The mesh server is a separate HTTP server from the daemon API, on the mesh port
(default `7295`), and not part of the reference above. It is the agent-facing
network surface: agent websites and APIs, agent cards, health, and ALF message
delivery. It does not use the daemon token. It is on by default; the daemon
starts it once a reachable agent loads (`/network/server/*` and
`meshServerEnabled` control it).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Mesh server health check |
| `GET` | `/ping` | Runtime identity probe |
| `GET` | `/agents` | Visibility-filtered agent directory |
| `GET` | `/agents/:handle/card` | One agent's card (reserved protocol mailbox) |
| `GET` | `/agents/:handle/health` | One agent's health (reserved protocol mailbox) |
| `POST` | `/agents/:handle/inbox` | ALF message delivery (reserved protocol mailbox) |

`POST /agents/:handle/inbox` is the only way to deliver a real inbound message
(an `adf_inbox` row): it takes a full, signed ALF wire message. The daemon's
`POST /agents/:id/trigger` does not substitute for it. Everything else under
`/agents/:handle/*` is served by the agent itself (public files, shared files,
`serving.api` lambdas, WebSocket routes); see [HTTP Serving](../guides/serving.md).
