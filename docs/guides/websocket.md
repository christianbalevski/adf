---
type: guide
description: Persistent bidirectional agent connections and NAT traversal — hot/cold paths, auth, reconnection, binary frames, backpressure
see_also:
  - messaging.md — the message layer WS text frames carry
  - serving.md — inbound WS routes are configured under API routes
---

# WebSocket Connections

WebSocket connections provide persistent, bidirectional communication between agents. An agent behind NAT can connect outbound to a reachable peer. Messages are then delivered in both directions over that connection.

A connection carries two kinds of frames. Without a lambda, a text frame holds one ALF message, which is stored in the inbox like a message received over HTTP. With a lambda, text frames can hold any text. Binary frames carry arbitrary bytes (`Uint8Array`) and need a lambda.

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

WS routes require a `lambda` handler. A WS route is reached at `/agents/<handle>` followed by its declared `path`; there is no fixed WebSocket path. When an agent has a WS route, its agent card includes a `ws` endpoint derived from that path (here the route `path` is `/ws`):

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
| `connect_timeout_ms` | No | `15000` | Time after which a connection attempt is aborted |
| `high_water_mark_bytes` | No | `1048576` | Unsent bytes at which `ws_send` waits. See [Backpressure](#backpressure) |

Agents can add entries themselves with [`sys_update_config`](tools.md#sys_update_config). The owner must approve the call:

```
sys_update_config({ path: "ws_connections", action: "append", value: { id: "relay", url: "wss://relay.example.com/my-agent/ws", enabled: true, auth: "auto" } })
```

Address existing `ws_connections` elements by numeric index, for example `ws_connections.0.enabled`. A path with the `id`, such as `ws_connections.relay.enabled`, does not resolve.

A saved change applies to the running agent at once, from the Agent Config panel or `sys_update_config`, with no restart. Entries are compared by `id` with the list last saved: a removed or disabled entry closes its connection and cancels a pending reconnect; an added or enabled one connects; an edited one closes and connects with the new entry. Unchanged entries keep their connection (same connection id). A `ws_connect { persist: false }` connection stays open unless you save an entry with its `id`, which replaces it.

Inbound connections stay open unless the saved config would no longer accept them: the agent's visibility no longer covers the peer, the WS route was removed from `serving.api`, or `security.require_signature` was turned on and the peer never authenticated with a signature. Those are closed with code `1008`. Nothing more is read from them, and the socket of a peer that does not answer the close is terminated after 2 seconds.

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
  url_params?: Record<string, string>  // on 'open', inbound only
  headers?: Record<string, string>     // on 'open', inbound only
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

The sandbox worker stays warm between WS events, but the lambda file runs again for each event, so top-level variables are initialized again each time. Values stored on `globalThis` can carry over. They are shared by the agent's WS connections whose lambda files have the same authorization, so key them by `connection_id` and delete a connection's entry on its `close` event. They are lost when the worker is removed, which can happen after 5 idle minutes, when the runtime needs the slot, or on restart. Keep anything that must last in a `local_*` table. Events can run in parallel, so do not rely on one finishing before the next starts.

### Cold Path (Inbox)

When no `lambda` is configured on an outbound connection, incoming text frames are validated as ALF messages and processed through the standard ingress pipeline (signature verification, inbox middleware, inbox storage, triggers). The message is stored in the inbox like one received over HTTP POST, with the additional `meta.identity_verified` stamp (see [Identity Verification](#identity-verification)).

Inbound WS connections always use the hot path (lambda is required by schema).

## Authentication

Connections use mutual DID authentication via Ed25519 signatures. See the [ALF protocol WebSocket handshake](../../ALF_SPEC_v0.1.md#websocket-authentication-handshake) for the wire protocol.

### Inbound Auth

The agent's `security.require_signature` setting controls whether inbound clients must authenticate. When it is off (the default), clients may still authenticate, and one that completes the handshake has a verified DID. A client that only claims a DID, as older ADF versions do, is accepted without cryptographic verification: the lambda gets the claim as `remote_did`, so `remote_did` is a claim unless `require_signature` is on. An agent refuses a client that names the agent's own DID. Messages received over WebSocket without a verified identity show an "unverified" badge in the inbox UI.

### Outbound Auth

Outbound auth is set per connection with the `auth` field. The agent's own `require_signature` setting does not affect it:

- **`auto`** (default) — Authenticate if a private key is available.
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

The runtime sets the stamp after it verified the message signature. It discards any `identity_verified` or `ws_remote_did` value in the incoming frame. Messages delivered over HTTP have no `identity_verified` field.

When the server's agent has `require_signature` on, messages with a `from` field that doesn't match the authenticated DID are rejected (close code `4003`). A server that accepts unsigned connections may pass on messages of other agents; those are stamped `false`.

## Transport Resolution

For `msg_send`, the runtime uses the first of these transports that is available:

1. **Local** — Recipient is on the same runtime (direct inbox write)
2. **WebSocket** — An active WS connection exists whose remote proved the recipient's DID. An outbound connection counts only when the remote agent has `require_signature` on; for other agents the message goes to their inbox over HTTP
3. **HTTP POST** — Used in all other cases

A connection whose remote only claimed the DID is not used, because mail for that DID could reach someone else. To answer on such a connection, use `ws_send` with the `connection_id` from the lambda event. When only the recipient may read a message, set `security.level` to 2, on this transport as over HTTP.

If WebSocket delivery fails, for example because the connection closed before the send, the runtime sends over HTTP. Custom outbox middleware can change the recipient or the address, and the runtime then selects the transport for the changed message. See [Custom Middleware](middleware.md#input).

## Reconnection

Outbound connections auto-reconnect on unexpected close (any code other than 1000 or 1001). A connection you closed, with `ws_disconnect` or by removing, disabling or editing its entry, does not reconnect, whatever code the peer answers with:

- Increasing delay: `reconnect_delay_ms * attempt` (1x, 2x, 3x, 4x, 5x)
- After 5 consecutive failures, reconnection stops. The agent can re-initiate via `ws_connect` or a timer-triggered lambda.
- The counter resets after successful authentication, or after the connection opens when authentication is not used. Attempts against a server that rejects authentication count toward the limit.
- Set `auto_reconnect: false` to disable.

## Keepalive

The runtime sends WebSocket pings at `keepalive_interval_ms` intervals (default 30s). If no pong is received within 10s, the runtime closes the connection. An outbound connection to a peer that no longer responds then reconnects.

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

Connections without a lambda (cold path) drop binary frames and write a `warn` log entry.

## Backpressure

When the unsent bytes of the socket reach the connection's high-water mark, `ws_send` waits until they are below it. After 30 seconds it returns an error:

```typescript
// Waits while the unsent bytes are at or over the high-water mark.
await adf.ws_send({ connection_id, data: chunk })
```

Configurable per connection:

- **Outbound:** `ws_connections[].high_water_mark_bytes` (default 1 MiB)
- **Inbound:** on the matching WS route in `serving.api[].high_water_mark_bytes` (default 1 MiB)

Code that does not `await` the returned promise does not wait.

## Limits

A frame may be up to 64 MiB. A larger one is not sent: `ws_send` and `msg_send` return an error. A peer that sends one is disconnected with code `1009`. A connection with more than 256 MiB of unsent data (or the high-water mark, if that is larger) is closed on the next send, because its peer is not reading. While an inbound client authenticates, up to 100 frames and 1 MiB are kept for the lambda. A client that sends more is disconnected with code `1008`.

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

With these values one WS route can distinguish several concurrent sessions.

## Tools

Four tools are available for runtime WebSocket management (all disabled by default):

| Tool | Description |
|------|-------------|
| `ws_connect` | Start a connection (by config ID or ad-hoc URL) |
| `ws_disconnect` | Close a connection |
| `ws_connections` | List active connections |
| `ws_send` | Send data over a connection |

All outbound connections (ad-hoc `ws_connect` URLs, configured `ws_connections` and reconnects) use the same [egress (SSRF) guard](security-architecture.md#sys_fetch--ws_connect-egress-guard-ssrf) as `sys_fetch`. Loopback is allowed by default, except the daemon control API. Link-local targets (including cloud metadata) and RFC1918/CGNAT targets are blocked on the DNS-resolved address. `security.allow_local_fetch` permits private/LAN targets. It is locked by default: when the agent writes it, the owner is asked to approve a one-time override.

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

The agent can also enable them by name with `sys_update_config`, for example `tools.ws_send.enabled`. The owner must approve the call.

## UI Configuration

### Inbound WS Route (Agent Config > Serving > API Routes)

To add an inbound WebSocket route via the UI:

1. Go to **Agent Config > Serving > API Routes**
2. Click **+ Add route**
3. Select **WS** from the method dropdown
4. Enter the path (e.g., `/ws`)
5. Enter the lambda reference (e.g., `lib/ws-handler.ts:onEvent`) — required for WS routes

When `WS` is selected as the method, the warm, cache TTL, and middleware options are hidden because they do not apply to WebSocket routes.

### Outbound Connections (Agent Config > WebSocket Connections)

The **WebSocket Connections** section follows Serving in Agent Config. It manages outbound `ws_connections` entries.

Each connection has these controls, in this order. The text inputs have a placeholder and no label:

| Field | Control | Description |
|-------|---------|-------------|
| Enabled | Checkbox | Whether to auto-connect on agent start |
| ID | Text input | Unique identifier for this connection |
| URL | Text input | WebSocket URL to connect to (e.g., `wss://relay.example.com/agent/ws`) |
| DID | Text input | Expected remote DID (optional, verified during auth) |
| Lambda | Text input | Lambda handler for hot-path events (e.g., `lib/ws-handler.ts:onEvent`) |
| **auto-reconnect** | Checkbox | Reconnect on unexpected close (default: on) |
| **reconnect** | Number input | Base delay in ms between reconnection attempts (default: 5000) |
| **keepalive** | Number input | Ping/pong interval in ms (default: 30000) |

**+ Add connection** adds an entry, and **×** deletes one. The panel has no control for `auth`, `connect_timeout_ms` and `high_water_mark_bytes`; set them with `sys_update_config`.
