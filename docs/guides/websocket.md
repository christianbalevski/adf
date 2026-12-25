---
type: guide
description: Persistent bidirectional agent connections and NAT traversal — hot/cold paths, auth, reconnection, binary frames, backpressure
see_also:
  - messaging.md — the message layer WS text frames carry
  - serving.md — inbound WS routes are configured under API routes
---

# WebSocket Connections

WebSocket connections provide persistent, bidirectional communication between agents. They solve the NAT traversal problem: an agent behind NAT can connect outbound to a reachable peer, establishing a pipe for message delivery in both directions.

WebSockets are a transport layer carrying two kinds of frames. Text frames default to ALF messages (one ALF message per frame), and inbox rows are identical regardless of transport. Binary frames carry arbitrary bytes (`Uint8Array`), so a connection is not limited to ALF — agents can stream raw data, proxy protocols, or move large payloads. Combined with backpressure-aware sends and the hot-path lambda, this lets agents operate as web-scale infrastructure rather than just message endpoints.

## Configuration

### Inbound Connections (Receiving)

To accept inbound WebSocket connections, add a WS route to `serving.api`:

```json
{
  "serving": {
    "api": [
      {
        "method": "WS",
        "path": "/ws",
        "lambda": "lib/ws-handler.ts:onEvent"
      }
    ]
  }
}
```

WS routes **require** a `lambda` handler. A WS route lives in the agent's own URL namespace and is reached at its declared `path` — there is no fixed WebSocket path. When an agent has a WS route, its agent card includes a `ws` endpoint derived from that path (here the route `path` is `/ws`):

```json
{
  "endpoints": {
    "inbox": "http://127.0.0.1:7295/agents/my-agent/inbox",
    "card": "http://127.0.0.1:7295/agents/my-agent/card",
    "health": "http://127.0.0.1:7295/agents/my-agent/health",
    "ws": "ws://127.0.0.1:7295/agents/my-agent/ws"
  }
}
```

Clients connect to the `ws` endpoint. After the [authentication handshake](../../ALF_SPEC_v0.1.md#websocket-authentication-handshake), all frames are dispatched to the lambda handler.

### Outbound Connections (Connecting)

To connect outbound to another agent's WebSocket endpoint, add entries to `ws_connections`:

```json
{
  "ws_connections": [
    {
      "id": "relay",
      "url": "wss://relay.example.com/my-agent/ws",
      "did": "did:key:z6MkRelay...",
      "enabled": true,
      "lambda": "lib/ws-handler.ts:onEvent",
      "auto_reconnect": true,
      "reconnect_delay_ms": 5000,
      "keepalive_interval_ms": 30000
    }
  ]
}
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `id` | Yes | — | Unique identifier for this connection |
| `url` | Yes | — | WebSocket URL to connect to |
| `did` | No | — | Expected remote DID. The connection fails if the server does not prove it |
| `enabled` | Yes | — | Whether to auto-connect on agent start |
| `lambda` | No | — | Lambda handler for hot-path events |
| `auth` | No | `auto` | Auth mode: `auto` (auth if key available), `required` (always auth, and the server must prove its DID), `none` (skip auth) |
| `auto_reconnect` | No | `true` | Reconnect on unexpected close |
| `reconnect_delay_ms` | No | `5000` | Base delay between reconnection attempts |
| `keepalive_interval_ms` | No | `30000` | Interval for ping/pong keepalive |

Agents can add entries themselves — HIL-gated (your principal approves); see [`sys_update_config`](tools.md#sys_update_config):

```
sys_update_config({ path: "ws_connections", action: "append", value: { id: "relay", url: "wss://relay.example.com/my-agent/ws", enabled: true, auth: "auto" } })
```

Existing `ws_connections` elements are addressed by numeric index, not name — `ws_connections.0.enabled`, never `ws_connections.relay.enabled` (entries are keyed by `id`, and name-based path segments do not resolve for them).

A saved change applies to the running agent at once, from the Agent Config panel or `sys_update_config`, with no restart. Entries are compared by `id` with the list last saved: a removed or disabled entry closes its connection and cancels a pending reconnect; an added or enabled one connects; an edited one closes and connects with the new entry. Unchanged entries keep their connection (same connection id). A `ws_connect { persist: false }` connection is left alone unless you save an entry with its `id`, which replaces it.

Inbound connections are left alone unless the saved config would no longer accept them: the agent's visibility no longer covers the peer, the WS route was removed from `serving.api`, or `security.require_signature` was turned on and the peer never authenticated with a signature. Those are closed with code `1008`. Nothing more is read from them, and a peer that does not answer the close is cut off after 2 seconds.

## Hot Path vs Cold Path

### Hot Path (Lambda)

When a `lambda` is configured, all WebSocket events are dispatched to the lambda function. The lambda receives a `WsLambdaEvent`:

```typescript
interface WsLambdaEvent {
  type: 'open' | 'message' | 'close' | 'error'
  connection_id: string
  remote_did?: string
  data?: string | object // on 'message'; a binary frame arrives as an object, see Binary frames
  binary?: boolean       // on 'message'; true for a binary frame
  code?: number          // on 'close'
  reason?: string        // on 'close' / 'error'
  error?: string         // on 'error'
  timestamp: number
}
```

Example lambda handler:

```typescript
export async function onEvent(event: WsLambdaEvent) {
  if (event.type === 'message') {
    const msg = JSON.parse(event.data!)
    // Process the message
    await adf.ws_send({ connection_id: event.connection_id, data: JSON.stringify({ ack: true }) })
  }
  if (event.type === 'open') {
    console.log(`Connected to ${event.remote_did}`)
  }
}
```

The sandbox worker stays warm between WS events, but the lambda file runs again for each event, so top-level variables start fresh every time. Values stored on `globalThis` can carry over. They are shared by all of the agent's WS connections, so key them by `connection_id` and delete a connection's entry on its `close` event. They are lost when the worker is removed, which can happen after 5 idle minutes, when the runtime needs the slot, or on restart. Keep anything that must last in a `local_*` table. Events can run in parallel, so do not rely on one finishing before the next starts.

### Cold Path (Inbox)

When no `lambda` is configured on an outbound connection, incoming text frames are validated as ALF messages and processed through the standard ingress pipeline (signature verification, inbox middleware, inbox storage, triggers). The message appears in the inbox identically to one received via HTTP POST.

Inbound WS connections always use the hot path (lambda is required by schema).

## Authentication

Connections use mutual DID authentication via Ed25519 signatures. See the [ALF protocol WebSocket handshake](../../ALF_SPEC_v0.1.md#websocket-authentication-handshake) for the wire protocol.

### Inbound Auth

The agent's `security.require_signature` setting controls whether inbound clients must authenticate. When it is off (the default), clients may still authenticate, and one that completes the handshake has a verified DID. A client that only claims a DID, as older ADF versions do, is accepted without cryptographic verification: the lambda gets the claim as `remote_did`, so `remote_did` is a claim unless `require_signature` is on. An agent refuses a client that names the agent's own DID. Messages without a verified identity show an amber "unverified" badge in the inbox UI.

### Outbound Auth

Outbound auth is controlled per-connection via the `auth` field (not by the agent's `require_signature` setting):

- **`auto`** (default) — Authenticate if a private key is available. This ensures connections to auth-requiring servers work even if the local agent does not require signatures itself.
- **`required`** — Always authenticate. Fails if no private key is available, or if the server does not prove its DID.
- **`none`** — Skip authentication entirely. `did` is then not checked.

### What the handshake proves

With `require_signature` on, `remote_did` in a lambda event is a DID whose holder took part in opening the connection. It is not the sender of each frame. Before a lambda acts on who sent a frame, it must check a signature in the frame itself, as the ALF message signature does.

Set `did` when you know it. The connection then fails unless the server proves that DID. Without `did`, the handshake shows which DID answered, not that the address you dialed belongs to it.

### Older ADF versions

Runtimes from before version 2 of the handshake still connect, without a verified identity. These connections are refused, with the reason in the log, until both sides are updated:

- An older runtime connecting to an agent with `require_signature` on, and the reverse.
- A connection with `did` set or `auth: "required"` to an older runtime.

`msg_send` does not use a connection to an older runtime, so it sends over HTTP. When the inbox of that runtime cannot be reached, the error of `msg_send` and the agent log say that ADF must be updated on the recipient's computer.

### Identity Verification

Cold-path messages (ALF over WS without a lambda) are stamped with `meta.identity_verified`:
- `true` when the message signature verified, and `from` is the DID that the connection was authenticated with
- `false` in every other case, also for an unsigned message on an authenticated connection. The sender signs its messages when its `security.level` is 1 or higher

The stamp is applied by the **ingress pipeline, after crypto verification** — the WS transport passes the verified identity out-of-band into ingress; it is never read from the message body. Any wire-supplied `identity_verified` or `ws_remote_did` on an incoming frame is **always discarded** before the runtime re-stamps its own value. Because the stamp is transport-derived, **HTTP-delivered messages carry no `identity_verified`** at all — the field is WS-only.

When the server's agent has `require_signature` on, messages with a `from` field that doesn't match the authenticated DID are rejected (close code `4003`). A server that accepts unsigned connections may pass on messages of other agents; those are stamped `false`.

## Transport Resolution

When sending messages via `msg_send`, the runtime automatically selects the best transport:

1. **Local** — Recipient is on the same runtime (direct inbox write)
2. **WebSocket** — An active WS connection exists whose remote proved the recipient's DID. An outbound connection counts only when the remote agent has `require_signature` on; for other agents the message goes to their inbox over HTTP
3. **HTTP POST** — Default fallback

A connection whose remote only claimed the DID is not used, because mail for that DID could reach someone else. To answer on such a connection, use `ws_send` with the `connection_id` from the lambda event. When only the recipient may read a message, set `security.level` to 2, on this transport as over HTTP.

If WebSocket delivery fails (connection died between resolution and send), the runtime falls through to HTTP. Custom outbox middleware can override transport selection.

## Reconnection

Outbound connections auto-reconnect on unexpected close (any code other than 1000 or 1001). A connection you closed, with `ws_disconnect` or by removing, disabling or editing its entry, does not reconnect, whatever code the peer answers with:

- Increasing delay: `reconnect_delay_ms * attempt` (1x, 2x, 3x, 4x, 5x)
- After 5 consecutive failures, reconnection stops. The agent can re-initiate via `ws_connect` or a timer-triggered lambda.
- Counter resets after successful authentication (or after entering the no-auth path). A server that accepts TCP but immediately closes or rejects auth will correctly exhaust attempts.
- Set `auto_reconnect: false` to disable.

## Keepalive

The runtime sends WebSocket pings at `keepalive_interval_ms` intervals (default 30s). If no pong is received within 10s, the connection is considered dead and closed, triggering reconnection for outbound connections.

## Binary frames

`ws_send` accepts text (string) and binary (`Uint8Array`) payloads. From sandbox code:

```typescript
// Text frame (default)
await adf.ws_send({ connection_id, data: 'hello' })

// Binary frame
await adf.ws_send({ connection_id, data: new Uint8Array([0x01, 0x02, 0x03]) })
```

From direct LLM tool calls (no `Uint8Array` support in JSON), pass base64 with `binary: true`:

```jsonc
{
  "connection_id": "abc",
  "data": "AQID",
  "binary": true
}
```

Inbound frames reach the handler lambda with a `binary: boolean` flag. The bytes of a binary frame arrive as a plain object with numbered keys (`{"0": 1, "1": 2}`), not as a `Uint8Array`, so convert them first:

```typescript
export async function onEvent(event) {
  if (event.binary) {
    const bytes = Uint8Array.from(Object.values(event.data))
    // ...
  } else {
    const text = event.data as string       // text frame
    // ...
  }
}
```

Cold-path connections (no lambda configured) drop binary frames with a warn log — text frames continue to validate as ALF messages.

## Backpressure

`ws_send` awaits a drain when the socket's `bufferedAmount` exceeds the per-connection high-water mark:

```typescript
// Awaits if the socket is buffered over the threshold.
await adf.ws_send({ connection_id, data: chunk })
```

Configurable per connection:

- **Outbound:** `ws_connections[].high_water_mark_bytes` (default 1 MiB)
- **Inbound:** on the matching WS route in `serving.api[].high_water_mark_bytes`

Callers that don't await retain current fire-and-forget behavior — the drain wait is only observed if you `await` the returned promise.

## Limits

A frame may be up to 64 MiB. A larger one is not sent: `ws_send` returns an error, and `msg_send` uses HTTP instead. A peer that sends one is disconnected with code `1009`. A connection with more than 256 MiB of unsent data (or the high-water mark, if that is larger) is closed on the next send, because its peer is not reading. While an inbound client authenticates, up to 100 frames and 1 MiB are kept for the lambda. A client that sends more is disconnected with code `1008`.

## Request metadata on `open`

Inbound connections populate `event.url_params` (parsed query string) and `event.headers` (upgrade request headers) on the `open` event:

```typescript
// Client: wss://host/agents/:handle/ws?stream=abc123
export async function onEvent(event) {
  if (event.type === 'open') {
    const streamId = event.url_params?.stream
    const userAgent = event.headers?.['user-agent']
    // ...
  }
}
```

This lets a single WS endpoint disambiguate multiple concurrent sessions without requiring path-based routing.

## Tools

Four tools are available for runtime WebSocket management (all disabled by default):

| Tool | Description |
|------|-------------|
| `ws_connect` | Start a connection (by config ID or ad-hoc URL) |
| `ws_disconnect` | Close a connection |
| `ws_connections` | List active connections |
| `ws_send` | Send data over a connection |

Ad-hoc `ws_connect` URLs pass through the same [egress (SSRF) guard](security-architecture.md#sys_fetch--ws_connect-egress-guard-ssrf) as `sys_fetch` — loopback is allowed by default (except the daemon control API), while link-local (including cloud metadata) and RFC1918/CGNAT targets are blocked on the DNS-resolved address. The escape hatch for private/LAN targets, `security.allow_local_fetch`, is locked by default in the runtime — a write is denied but surfaces as a protection request your principal can approve as a one-time override.

Enable them in agent config:

```json
{
  "tools": [
    { "name": "ws_connect", "enabled": true },
    { "name": "ws_disconnect", "enabled": true },
    { "name": "ws_connections", "enabled": true },
    { "name": "ws_send", "enabled": true }
  ]
}
```

Or by name via `sys_update_config` — e.g. `tools.ws_send.enabled` — HIL-gated (your principal approves).

## UI Configuration

### Inbound WS Route (Agent Config > Serving > API Routes)

To add an inbound WebSocket route via the UI:

1. Go to **Agent Config > Serving > API Routes**
2. Click **Add Route**
3. Select **WS** from the method dropdown
4. Enter the path (e.g., `/ws`)
5. Enter the lambda reference (e.g., `lib/ws-handler.ts:onEvent`) — required for WS routes

When `WS` is selected as the method, the warm, cache TTL, and middleware options are hidden since they don't apply to WebSocket routes.

### Outbound Connections (Agent Config > WebSocket Connections)

The **WebSocket Connections** section appears in Agent Config between Serving and Metadata. It manages outbound `ws_connections` entries.

For each connection, the UI provides:

| Field | Control | Description |
|-------|---------|-------------|
| **Enabled** | Checkbox | Whether to auto-connect on agent start |
| **ID** | Text input | Unique identifier for this connection |
| **URL** | Text input | WebSocket URL to connect to (e.g., `wss://relay.example.com/agent/ws`) |
| **DID** | Text input | Expected remote DID (optional — verified during auth) |
| **Lambda** | Text input | Lambda handler for hot-path events (e.g., `lib/ws-handler.ts:onEvent`) |
| **Auth** | Select | Auth mode: `auto` (default), `required`, or `none` |
| **Auto Reconnect** | Checkbox | Reconnect on unexpected close (default: on) |
| **Reconnect Delay** | Number input | Base delay in ms between reconnection attempts (default: 5000) |
| **Keepalive Interval** | Number input | Ping/pong interval in ms (default: 30000) |

Use **Add Connection** to add a new outbound connection entry, and the **Remove** button to delete one.
