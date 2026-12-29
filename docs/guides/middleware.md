---
type: guide
description: Custom middleware lambdas in the message and request pipelines — inbox, outbox, fetch, and route interception points
see_also:
  - messaging.md — the inbox/outbox delivery pipeline middleware hooks into
  - serving.md — the API routes that route middleware guards
---

# Custom Middleware

ADF agents can install custom middleware lambdas at four integration points in the message and request pipelines. Middleware functions run in the agent's [sandbox environment](code-execution.md) and can inspect, transform, or reject data as it flows through.

## Overview

| Point | When It Runs | Data Shape | Use Cases |
|-------|-------------|------------|-----------|
| **Route** | Before an API route lambda executes | `HttpRequest` | Auth, rate limiting, CORS headers |
| **Inbox** | After ingress verification, before message storage | `AlfMessage` | Content filtering, spam detection |
| **Outbox** | After message build, before signing/sending | `EgressContext` | PII scrubbing, format transforms, delivery re-routing |
| **Fetch** | Before `sys_fetch` makes an HTTP request | Fetch params | Inject auth headers, URL allowlisting |

Middleware is configured per-agent. Each middleware entry references a lambda function in the agent's file store using the standard `file:functionName` format.

## Middleware Contract

Every middleware function receives a single `MiddlewareInput` object and returns a `MiddlewareOutput` object.

### Input

```typescript
interface MiddlewareInput {
  /** Which pipeline point */
  point: 'route' | 'inbox' | 'outbox' | 'fetch'
  /** The data being processed — shape depends on point */
  data: unknown
  /** Metadata bag — accumulates across the middleware chain */
  meta: Record<string, unknown>
}
```

The `data` field shape depends on the pipeline point:

| Point | `data` shape |
|-------|-------------|
| `route` | [`HttpRequest`](serving.md#httprequest) — `{ method, path, params, query, headers, body }` |
| `inbox` | `AlfMessage` — the full message after ingress verification (with verification stamps in `meta`) |
| `outbox` | `EgressContext` — `{ message: AlfMessage, transport: { address, method, headers? }, agent: { did } }` |
| `fetch` | `{ url, method, headers?, body?, timeout_ms? }` — the `sys_fetch` input params |

Inbox receives an `AlfMessage` while outbox receives an `EgressContext` that wraps the message with transport and agent info. This allows outbox middleware to modify the delivery address (`transport.address`) and inspect the sender's DID (`agent.did`). `address` is the only `transport` field that a change affects. Middleware can also change the message, including its recipient (`message.to`); the runtime then selects the transport for the new recipient and checks it against the [allow and block lists](messaging.md#enabling-mesh). To query contact data the agent manages itself (e.g. a `local_contacts` table), use `adf.db_query()` from within the middleware. Route and fetch keep their own shapes since they are not message-based.

### Attachments in Middleware

In inbox and outbox middleware, `payload.attachments` of the message holds the files, with their bytes as base64 in `data`. This is the same for recipients on this runtime and on another one. Middleware can remove, replace, or add attachments. The recipient gets the attachments of the returned message, and the outbox row and the message audit describe the same ones.

After outbox middleware, the runtime sets `size_bytes` from `data`. An attachment with `data` is a file, whatever its `transfer` field says, and an empty string is a file of 0 bytes. An attachment without valid `data` that is not a `reference`, or one with more than 25 MiB, fails the whole message: `msg_send` returns an error and nothing is sent. The same applies when the files together exceed the [limit for one message](messaging.md#sending-attachments). After inbox middleware, set `size_bytes` when you change `data`. If the two do not match, the file is not stored.

The changes of outbox middleware apply to what is sent. The sender's outbox row keeps the original text, subject, thread, and metadata.

Large attachments take time and memory when a message passes through middleware, because they are passed to it as base64.

### Output

```typescript
interface MiddlewareOutput {
  /** Replace the data for downstream middleware/handlers (pass-through if omitted) */
  data?: unknown
  /** Merge into meta for downstream middleware */
  meta?: Record<string, unknown>
  /** Reject — short-circuits the chain and returns an error to the caller. `code` is an HTTP error code, 400 to 599 */
  reject?: { code: number; reason: string }
}
```

Three behaviors:

1. **Pass-through** — Return `{}` or `{ meta: { ... } }`. Data flows through unchanged. Returning nothing, `null`, or `{ data: null }` has the same effect. Any other value that is not an object, such as `false` or a text, is an [error](#error-handling). Example: `return isSpam && { reject: ... }` returns `false` for the messages that are not spam. Write `if (isSpam) return { reject: ... }`.
2. **Transform** — Return `{ data: modifiedData }`. Downstream middleware and handlers see the modified data. It replaces the whole `data` object, so return the complete object with your changes. See [Returned Data](#returned-data).
3. **Reject** — Return `{ reject: { code: 403, reason: "Blocked" } }`. The pipeline stops immediately and the caller gets the rejection. A `code` that is missing or is not an HTTP error code (400 to 599) becomes `403`. A missing `reason` becomes `Rejected by middleware`.

### Returned Data

The runtime checks the returned `data` before it continues. Data without the required parts is an [error](#error-handling) and rejects.

| Point | Required in `data` |
|-------|--------------------|
| Route | An object |
| Inbox | An ALF message with `from` and `payload.content` |
| Outbox | `message` with `from`, `to`, and `payload.content`, and `transport.address` |
| Fetch | `url` and `method`. Header values are text, numbers, or booleans. `body` is text or bytes |

In outbox middleware, each attachment also needs a `filename`. A message with another field that cannot be stored, such as an object as `subject`, fails when it is stored. The recipient's log then has the cause.

The fetch point sends the returned request. A `body`, `headers`, or single header that is missing or `null` is not sent. Without a valid `timeout_ms`, the timeout of the call applies. A binary body is passed as `{ type: 'Buffer', data: [...] }`, with one number per byte. To change it, return a `Buffer` or an object of the same form as `body`.

## Configuration

### Inbox / Outbox / Fetch Middleware

Configured in the agent's `security` section:

```json
{
  "security": {
    "middleware": {
      "inbox": [
        { "lambda": "lib/middleware.ts:validateContent" },
        { "lambda": "lib/middleware.ts:logInbound" }
      ],
      "outbox": [
        { "lambda": "lib/middleware.ts:scrubPII" }
      ]
    },
    "fetch_middleware": [
      { "lambda": "lib/middleware.ts:injectAuthHeaders" }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `security.middleware.inbox` | `MiddlewareRef[]` | Middleware chain for inbound messages |
| `security.middleware.outbox` | `MiddlewareRef[]` | Middleware chain for outbound messages |
| `security.fetch_middleware` | `MiddlewareRef[]` | Middleware chain for `sys_fetch` requests |
| `security.allow_local_fetch` | `boolean` | Default `false`. When `true`, the `sys_fetch` SSRF egress guard permits private/LAN/CGNAT fetches (loopback is allowed by default; the daemon control API and link-local/cloud-metadata addresses stay blocked). Locked by default in the runtime: a write by the agent becomes a request that the owner can approve as a one-time override. |

> **Owner-only.** The guard paths `security.require_middleware_authorization`, `security.middleware.*`, and `security.fetch_middleware` are **not agent-writable** via `sys_update_config`. The tool denies them with an error, without HIL and without an override. Only the owner changes them, in the app UI, because the middleware chain checks the agent's own traffic. `security.allow_local_fetch` is locked by default; the owner can approve a write as a one-time override.

### Route Middleware

Configured per-route in the `serving.api` array:

```json
{
  "serving": {
    "api": [
      {
        "method": "POST",
        "path": "/webhook",
        "lambda": "lib/api.ts:handleWebhook",
        "middleware": [
          { "lambda": "lib/auth.ts:checkApiKey" },
          { "lambda": "lib/cors.ts:addHeaders" }
        ]
      }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `route.middleware` | `MiddlewareRef[]` | Middleware chain executed before the route lambda |

### MiddlewareRef

Each middleware reference is an object with a single `lambda` field:

```typescript
interface MiddlewareRef {
  lambda: string  // "path/file.ts:functionName"
}
```

The format is `filePath:functionName`, where `filePath` is relative to the agent's file store. The function name is required.

**Reference validation.** Each `lambda` ref is validated before use: it must be `<path>:<identifier>` where the function name matches `^[A-Za-z_$][A-Za-z0-9_$]*$`, and the path matches `^[A-Za-z0-9_@./-]+$` and does not contain `..`. An invalid ref is not executed, and it **rejects** what the middleware would have checked (see [Error Handling](#error-handling)). The executor writes the function name into the generated wrapper source, so the validation prevents code injection through a ref. Message data is JSON-encoded in the wrapper (with U+2028/U+2029 escaped).

## Execution

### Chain Order

Middleware functions execute **in array order**. Each function receives the (possibly transformed) data from the previous middleware:

```
Request → middleware[0] → middleware[1] → middleware[2] → handler
```

If any middleware returns `reject`, the chain short-circuits immediately — no further middleware or handler runs.

### Sandbox

Middleware lambdas run in the agent's [sandbox environment](code-execution.md) with access to the [`adf` proxy object](adf-object.md). Each pipeline point gets its own sandbox ID (`{agentId}:mw:{point}`), separate from API route sandboxes. Authorized and unauthorized files use separate workers and share no state.

### Error Handling

Middleware that gives no answer rejects. The data does not pass without the check, and the rest of the chain does not run. The runtime writes the reason to the agent log, unless the agent's file is already closed. The sender does not receive that reason. See [Rejection Behavior](#rejection-behavior).

The code is `500` when the middleware failed. The same message or request fails again until the cause is corrected:

- The middleware throws an error.
- The file or the function does not exist, the file does not compile, or the reference is invalid. A missing file and an invalid reference reject also when `require_middleware_authorization` is on.
- The return value is not an object that JSON can represent. A `BigInt` or a circular reference in `data` also causes this.
- The returned `data` does not have the parts that its point requires. See [Returned Data](#returned-data).

The code is `503` when the middleware ended before it returned an answer. The message or request can be sent again:

- The middleware exceeds `limits.execution_timeout_ms` (60 seconds by default). Time spent waiting for a free sandbox can also reach the limit.
- The middleware fails while its agent or the daemon is being stopped, for example because the MCP server it called was disconnected.
- The sandbox crashes, cannot start, or is ended by **KILL**.

Middleware that always fails or always exceeds the time limit rejects everything at its point. Correct it, or remove it from the configuration. For the time limit, you can also raise the limit.

Middleware from a file that is not authorized is an exception: it is skipped, not run. See [Middleware Authorization](#middleware-authorization).

### Rejection Behavior

When middleware rejects, the caller receives the error:

| Point | Rejection Result |
|-------|-----------------|
| Route | HTTP response with the rejection `code` and `reason` as the error body |
| Inbox (HTTP) | HTTP response with the rejection `code` and `reason` |
| Inbox (WebSocket) | The message is not stored. The sender receives no answer |
| Inbox (local) | Sender's outbox status set to `failed`, error returned to `msg_send` |
| Outbox | Error returned to `msg_send` — message is not sent |
| Fetch | `sys_fetch` returns an error result with the rejection reason |

## Examples

### Auth Middleware for API Routes

```javascript
// lib/auth.ts

async function checkApiKey(input) {
  const headers = input.data.headers || {}
  const apiKey = headers['x-api-key'] || headers['authorization']

  if (!apiKey) {
    return { reject: { code: 401, reason: 'API key required' } }
  }

  // Validate against stored keys
  const file = await adf.fs_read({ path: 'config/api-keys.json' })
  const validKeys = JSON.parse(file.content)

  if (!validKeys.includes(apiKey)) {
    return { reject: { code: 403, reason: 'Invalid API key' } }
  }

  // Pass through with auth metadata
  return { meta: { authenticated: true, apiKey } }
}
```

### Spam Filter for Inbox

```javascript
// lib/middleware.ts

function blockSpam(input) {
  const message = input.data
  const content = typeof message.payload.content === 'string'
    ? message.payload.content
    : JSON.stringify(message.payload.content)

  const spamPatterns = ['buy now', 'free money', 'click here']
  const isSpam = spamPatterns.some(p =>
    content.toLowerCase().includes(p)
  )

  if (isSpam) {
    return { reject: { code: 403, reason: 'Message flagged as spam' } }
  }

  return { meta: { spam_checked: true } }
}
```

### PII Scrubbing for Outbox

```javascript
// lib/middleware.ts

function scrubPII(input) {
  const ctx = input.data  // EgressContext
  const message = ctx.message
  let content = typeof message.payload.content === 'string'
    ? message.payload.content
    : JSON.stringify(message.payload.content)

  // Redact email addresses
  content = content.replace(
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
    '[REDACTED_EMAIL]'
  )

  // Redact phone numbers
  content = content.replace(
    /\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g,
    '[REDACTED_PHONE]'
  )

  // Return transformed EgressContext
  return {
    data: {
      ...ctx,
      message: {
        ...message,
        payload: { ...message.payload, content }
      }
    },
    meta: { pii_scrubbed: true }
  }
}
```

### Delivery Re-routing for Outbox

```javascript
// lib/middleware.ts

function rerouteToProxy(input) {
  const ctx = input.data  // EgressContext

  // Send HTTP deliveries to a proxy
  return {
    data: {
      ...ctx,
      transport: { ...ctx.transport, address: 'https://proxy.example.com/relay' }
    }
  }
}
```

The changed address applies to HTTP delivery. Messages to agents on the same runtime are still delivered locally, and messages to agents with an open WebSocket connection still use that connection.

### Auth Header Injection for Fetch

```javascript
// lib/middleware.ts

async function injectAuthHeaders(input) {
  const fetchData = input.data

  // Send the token only to the API that it belongs to
  if (!fetchData.url.startsWith('https://api.example.com/')) return {}

  // Read the API token from the identity store
  const token = await adf.get_identity({ purpose: 'example-api:token' })

  const headers = { ...(fetchData.headers || {}), 'Authorization': `Bearer ${token.trim()}` }
  return { data: { ...fetchData, headers } }
}
```

### URL Allowlist for Fetch

```javascript
// lib/middleware.ts

function enforceAllowlist(input) {
  const { url } = input.data
  const allowed = [
    'https://api.example.com/',
    'https://hooks.slack.com/'
  ]

  const isAllowed = allowed.some(prefix => url.startsWith(prefix))
  if (!isAllowed) {
    return { reject: { code: 403, reason: `URL not in allowlist: ${url}` } }
  }

  return {}
}
```

### Logging Middleware (Pass-Through)

```javascript
// lib/middleware.ts

function logRequest(input) {
  console.log(`[MW] ${input.point}:`, JSON.stringify(input.data).slice(0, 200))
  return { meta: { logged_at: Date.now() } }
}
```

## UI Configuration

### Security Section

In **Agent Config > Security**, a "Custom Middleware" area appears with three lists:

- **Inbox** — Lambda references for inbound message middleware
- **Outbox** — Lambda references for outbound message middleware
- **Fetch** — Lambda references for `sys_fetch` request middleware

Each list has an **+ Add** button to add entries and an **x** button to remove them. Enter lambda references in `path/file.ts:functionName` format. A reference is saved when you leave its field, and only when it is valid. A saved reference that is invalid is marked, because it rejects everything at its point.

### Route Cards

In **Agent Config > Serving > API Routes**, each route card has a middleware section with the same **+ Add** / **x** pattern. Route middleware runs before that specific route's lambda function. Agents can write `serving.api[].middleware` through the `serving.api` array operations, after HIL approval by the owner; see [Managing Serving via sys_update_config](serving.md#managing-serving-via-sys_update_config).

## Pipeline Integration

### Where Middleware Runs in Each Pipeline

**Route pipeline:**
```
HTTP request → Fastify preHandlers (resolve agent) → build HttpRequest
  → route middleware chain → route lambda → HTTP response
```

**Inbox pipeline (HTTP delivery):**
```
HTTP POST → validate message → verify signatures
  → inbox middleware chain → flatten to inbox row → fire on_inbox trigger
```

**Inbox pipeline (local delivery):**
```
msg_send → build AlfMessage → egress pipeline (signing)
  → ingress pipeline (verification) → inbox middleware chain
  → flatten to inbox row → fire on_inbox trigger
```

**Outbox pipeline:**
```
msg_send → build AlfMessage → wrap in EgressContext
  → outbox middleware chain (can modify message and transport.address)
  → egress pipeline (signing) → write outbox row → deliver
```

**Fetch pipeline:**
```
sys_fetch call → fetch middleware chain → HTTP fetch → return result
```

## Middleware Authorization

By default (`require_middleware_authorization: true`), middleware lambdas must be from [authorized files](authorized-code.md). If a middleware lambda's source file is not authorized, it is **skipped**, the message passes through unmodified, and a warning is logged.

The owner must review and authorize middleware code via the Files panel before it takes effect. An agent therefore cannot activate middleware that it wrote itself.

To allow agent-written middleware, set `require_middleware_authorization: false` in the security config. Only the owner can change this setting; `sys_update_config` denies it to agents without HIL. Unauthorized middleware will run but cannot call [restricted methods](authorized-code.md#restricting-methods).

See [Authorized Code Execution](authorized-code.md) for the full authorization model.

## Best Practices

1. **Keep middleware fast.** Middleware runs on every request/message. Avoid heavy computation or slow I/O.
2. **Use pass-through by default.** Return `{}` when no action is needed. Only return `data` when you actually transform it.
3. **Order the chain.** Put auth middleware before logging middleware, and validation before transformation.
4. **Test rejection paths.** Verify that rejected requests return the expected error codes and messages.
5. **Use `meta` for cross-middleware communication.** An early middleware can set `meta.authenticated = true` and a later one can check it.
6. **Don't modify message signatures.** Outbox middleware runs before signing. Inbox middleware runs after verification. A changed signature does not verify.
7. **Outbox middleware operates on EgressContext.** Access the message via `ctx.message` and delivery info via `ctx.transport`. You can change the delivery address by modifying `ctx.transport.address`.
