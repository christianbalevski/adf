---
type: guide
description: HTTP serving through the mesh server — public files, shared workspace globs, and lambda-backed API routes
see_also:
  - middleware.md — route middleware for guarding API routes
  - websocket.md — upgrading an inbound route to a persistent connection
---

# HTTP Serving

ADF agents can serve content over HTTP through the mesh server. When the mesh is enabled, each agent with a `handle` gets a URL at `http://{host}:{port}/agents/{handle}/` where it can serve static files, expose shared workspace files, and run API endpoints backed by sandboxed JavaScript lambdas.

To open the Studio interface itself, use `adf web`; see [Browser Studio](studio-web.md).
Its `/studio/` assets are served by the daemon API (port 7385 by default).
This guide covers content served by agents through the mesh server.

## Overview

The mesh server (Fastify on port 7295 by default) mounts every servable agent at `/agents/{handle}/`. Three serving modes can be combined:

| Mode | Purpose | Configuration |
|------|---------|---------------|
| **Public** | Serve static files from `public/` folder | `serving.public` |
| **Shared** | Expose workspace files matching glob patterns | `serving.shared` |
| **API** | Run JavaScript lambda functions on HTTP requests | `serving.api` |

Request resolution order: API routes without a wildcard → public files → shared files → API routes with a `*` wildcard → 404. The `inbox`, `card`, and `health` segments are reserved for the [protocol mailboxes](#server-endpoints) (the [message receive endpoint](messaging.md#message-receive-endpoint) is `POST /agents/{handle}/inbox`).

## Delivering a web app to a user (for agents)

When you build something that a person opens in a browser (a webpage, game, app, dashboard, or demo), also serve it and give the user the link. Do this without waiting for a request:

1. **Build it** in `public/` with `public/index.html` as the entry point.
2. **Enable serving** — set `serving.public.enabled` to `true` with `sys_update_config` if it is off.
3. **Get the URL** — call `sys_get_config({ section: "card" })` to read your live endpoints; the page-serving root is the card base with the mailbox segment removed (e.g. `.../agents/my-app/inbox` → `.../agents/my-app/`, see [Agent Handle](#agent-handle)). The handle and port can differ from the defaults.
4. **Send the link** — in Studio chat, use a runtime-relative Markdown link such as `[Open the app](/agents/my-app/)`. For messages to other agents or through channel adapters, use an absolute URL reachable by the recipient.

Give the user the link and the instructions for use. Mention config changes only when they matter to the user. Do not serve private files, notes, or drafts.

## Prerequisites

1. **Mesh enabled** — Turn the mesh on in **Settings → Networking → Mesh** (an agent cannot change this setting, the port, or the network settings; the owner must do it)
2. **Agent running** — The agent must be started
3. **Handle set** — The agent needs a URL handle (defaults to the filename if not set)

## Agent Handle

The handle is the URL slug that identifies your agent on the mesh. Configure it in **Agent Config > Serving > Handle**, or with the [`sys_update_config`](tools.md#sys_update_config) path `handle`, which the owner must approve.

- Defaults to the `.adf` filename (lowercased, sanitized)
- Must be URL-safe: lowercase letters, numbers, and hyphens
- When another agent on the runtime already uses the handle, the runtime adds a suffix (`my-app-1`)
- Example: handle `my-app` → URL `http://127.0.0.1:7295/agents/my-app/`

### Knowing your own URL

The host defaults to **localhost** (`127.0.0.1`) and the port to **7295**. The server only listens on the LAN (each private and Tailscale address of a network the owner allowed) when an agent's `messaging.visibility` is `lan`/`public` (or **Network**, `meshLan`, is on). An agent can read its exact live endpoints with `sys_get_config({ section: "card" })`; a mailbox endpoint (e.g. `http://127.0.0.1:7295/agents/my-app/inbox`) maps to the page-serving root by dropping the mailbox segment → `http://127.0.0.1:7295/agents/my-app/`.

### Links inside ADF

In Studio conversations and Markdown workspace files intended for viewing inside ADF, use `[Dashboard](/agents/my-app/dashboard/)`. Studio resolves `/agents/...` links when opened using the document's runtime and the client's connection to it. Queries and fragments work too: `/agents/my-app/report?month=10#totals`. The saved Markdown stays relative; absolute URLs, including custom domains and explicit localhost URLs, are opened unchanged.

This convention applies to conversation links, the rich Markdown file editor, and Markdown files previewed from peers. It does not change source text, code blocks, or image URLs. It does not apply to messages sent to other agents, channel-adapter messages, or exported files opened outside ADF: use an absolute URL appropriate to that recipient's network context there. A relative link also does not establish a tunnel or enable LAN access; the website port must already be reachable from the client.

## Public Folder

When `serving.public` is enabled, files in the `public/` directory of the agent's workspace are served as static content.

### Configuration

```json
{
  "serving": {
    "public": {
      "enabled": true,
      "index": "index.html"
    }
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | — | Enable/disable public folder serving |
| `index` | string | `"index.html"` | Default file served at the root URL |

### URL Mapping

| Workspace File | URL |
|---------------|-----|
| `public/index.html` | `GET /agents/{handle}/` |
| `public/style.css` | `GET /agents/{handle}/style.css` |
| `public/js/app.js` | `GET /agents/{handle}/js/app.js` |
| `public/images/logo.png` | `GET /agents/{handle}/images/logo.png` |

### Supported MIME Types

The server automatically sets `Content-Type` based on file extension:

| Extension | MIME Type |
|-----------|-----------|
| `.html`, `.htm` | `text/html` |
| `.css` | `text/css` |
| `.js` | `application/javascript` |
| `.json` | `application/json` |
| `.png` | `image/png` |
| `.jpg`, `.jpeg` | `image/jpeg` |
| `.svg` | `image/svg+xml` |
| `.gif` | `image/gif` |
| `.webp` | `image/webp` |
| `.ico` | `image/x-icon` |
| `.pdf` | `application/pdf` |
| `.woff`, `.woff2` | `font/woff`, `font/woff2` |
| `.txt` | `text/plain` |
| `.md` | `text/markdown` |
| `.csv` | `text/csv` |
| `.xml` | `application/xml` |
| `.yaml`, `.yml` | `text/yaml` |
| `.ts` | `text/typescript` |

Unknown extensions default to `application/octet-stream`.

## Shared Files

When `serving.shared` is enabled, workspace files matching configured glob patterns are served over HTTP. Use it for files outside `public/`, such as generated reports or data exports.

### Configuration

```json
{
  "serving": {
    "shared": {
      "enabled": true,
      "patterns": ["output/*.json", "reports/*.html", "data/*.csv"]
    }
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `enabled` | boolean | Enable/disable shared file serving (toggle preserves patterns) |
| `patterns` | string[] | Glob patterns matching files to expose |

### URL Mapping

Shared files are served at their workspace path relative to the agent's root:

| Pattern | Workspace File | URL |
|---------|---------------|-----|
| `output/*.json` | `output/data.json` | `GET /agents/{handle}/output/data.json` |
| `reports/*.html` | `reports/weekly.html` | `GET /agents/{handle}/reports/weekly.html` |

### Restrictions

- Patterns must **not** start with a reserved segment (`inbox`, `card`, `health`)
- Files are matched using [picomatch](https://github.com/micromatch/picomatch) glob syntax
- Disabling shared serving keeps the patterns in the config

## API Routes

API routes map HTTP methods and URL paths to JavaScript/TypeScript lambda functions that run in the [sandbox environment](code-execution.md) with access to the [`adf` proxy object](adf-object.md).

### Configuration

```json
{
  "serving": {
    "api": [
      { "method": "GET", "path": "/status", "lambda": "lib/api.ts:getStatus" },
      { "method": "POST", "path": "/webhook", "lambda": "lib/api.ts:handleWebhook" },
      { "method": "GET", "path": "/users/:id", "lambda": "lib/api.ts:getUser", "warm": true }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `method` | string | HTTP method: `GET`, `POST`, `PUT`, `PATCH`, or `DELETE`. `WS` declares a [WebSocket route](websocket.md) |
| `path` | string | URL path with optional `:param` placeholders and `*` wildcard |
| `lambda` | string | File and function reference: `"file.ts:functionName"` |
| `warm` | boolean | Keep sandbox alive between requests (default: `false`) |
| `cache_ttl_ms` | number | For `GET` routes: how long a 2xx response is cached in memory, in milliseconds. Absent: no caching. See [Response Cache](#response-cache) |
| `on_card` | boolean | List this route in the agent card's `api_routes` (default: `false`) |
| `middleware` | `MiddlewareRef[]` | Optional [middleware](middleware.md) chain executed before the route lambda |

### Path Matching

- Paths are matched relative to `/agents/{handle}/`
- `:param` placeholders extract URL segments: `/users/:id` matches `/users/123` with `params.id = "123"`
- `*` wildcard captures the remaining path: `/files/*` matches `/files/any/sub/path` with `params['*'] = "any/sub/path"`. Wildcard routes are checked after the public and shared files
- The segments `inbox`, `card`, and `health` are reserved and cannot be used
- Path must start with `/`

### Lambda Functions

Lambda functions receive an `HttpRequest` object and must return an `HttpResponse` object.

#### HttpRequest

```typescript
interface HttpRequest {
  method: string              // "GET", "POST", etc.
  path: string                // The matched path (e.g., "/users/123")
  params: Record<string, string>  // URL params from :placeholders
  query: Record<string, string>   // Query string parameters
  headers: Record<string, string> // Request headers
  body: unknown                   // Parsed request body (JSON or raw)
}
```

#### HttpResponse

```typescript
interface HttpResponse {
  status: number                   // HTTP status code (200, 404, 500, etc.)
  headers?: Record<string, string> // Optional response headers
  body: unknown                    // Response body (object, string, etc.)
}
```

#### Example Lambda

```javascript
// lib/api.ts

async function getStatus(request) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { ok: true, time: Date.now() }
  }
}

async function getUser(request) {
  const userId = request.params.id
  let file
  try {
    file = await adf.fs_read({ path: `data/users/${userId}.json` })
  } catch {
    return { status: 404, body: { error: 'User not found' } }
  }
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.parse(file.content)
  }
}

async function handleWebhook(request) {
  const payload = request.body
  await adf.fs_write({
    mode: 'write',
    path: `webhooks/${Date.now()}.json`,
    content: JSON.stringify(payload, null, 2)
  })
  return { status: 200, body: { received: true } }
}
```

### Critical: adf API Rules

Lambda functions have access to the `adf` proxy object for calling agent tools. Follow these rules:

1. **Single object argument** — Every `adf.*` call takes one object: `adf.fs_read({ path: "file.md" })`. A call with a string argument, such as `adf.fs_read("file.md")`, fails.

2. **Always async/await** — `adf.*` calls are asynchronous. Functions that use them must be `async` and must `await` every call. Without `await`, the function does not wait for the call and does not receive its error.

3. **Tool names match** — Use the same tool names as the built-in tools: `adf.fs_read()`, `adf.fs_write()`, `adf.db_query()`, `adf.db_execute()`, `adf.msg_send()`, etc.

```javascript
// CORRECT
async function handler(request) {
  const file = await adf.fs_read({ path: 'data/config.json' })
  await adf.fs_write({ mode: 'append', path: 'logs/access.log', content: 'accessed\n' })
  return { status: 200, body: JSON.parse(file.content) }
}

// WRONG
function handler(request) {
  const data = adf.fs_read('data/config.json')  // string argument, not awaited
  adf.fs_write('logs/access.log', 'accessed\n') // two arguments, not awaited
  return { status: 200, body: data }            // data is a Promise
}
```

### Console Output

`console.log()`, `console.warn()`, `console.error()`, and `console.info()` output from lambda functions is captured and logged to `adf_logs` with the API response entry. View these in the **Bottom Panel > Logs** tab.

### Warm Mode

When `warm: true` is set on a route, the sandbox worker is kept alive between requests instead of being destroyed after each execution. This reduces the startup time of each request. Use it for endpoints with many requests and for routes that keep state between calls.

All warm API routes of an agent share one sandbox (`{agentId}:api`). Authorized and unauthorized files use separate workers and share no state. Each request to a route without `warm` runs in a new sandbox of its own and does not affect the shared one.

Requests to routes without `warm` use at most half of the runtime's limit for concurrent lambdas (at least one), so that the triggers, timers, and hooks of all agents can still run. The limit is the `sandboxMaxWorkers` setting; its default is half the CPU cores, from 4 to 32. All agents of the runtime share the API part. Further requests wait up to 10 seconds, at most 50 at a time. A request that waits longer, or that arrives when 50 are waiting, gets status 503 with a `Retry-After` header. When the client disconnects, its request stops waiting. If the lambda is already running, it is terminated for `GET` and `HEAD` requests and runs to its end for other methods. If a lambda calls another route without `warm` on the same runtime, both count.

### Response Cache

When `cache_ttl_ms` is set on a `GET` route, the server keeps 2xx responses in memory for that time. The cache key contains the path, the query, the `Authorization` and `Cookie` headers, and any change that the route middleware made to the request. The `x-cache` response header is `HIT` or `MISS`. A lambda can control the cache with response headers, which the server removes before it sends the response:

- `x-no-cache` — do not cache this response
- `x-cache-invalidate: /path` — remove cached responses whose path starts with `/path`

## Serving from a Frontend

When serving an HTML page from `public/`, API requests should use **relative paths** since the page and API share the same base URL:

```html
<!-- public/index.html served at /agents/{handle}/ -->
<script>
  // Relative fetch — automatically resolves to /agents/{handle}/api/data
  const res = await fetch('api/data')
  const data = await res.json()
</script>
```

This works because the browser resolves relative URLs from the page's base URL (`/agents/{handle}/`).

### HTTP/1.1 Connection Limits

The mesh server uses HTTP/1.1. Browsers enforce a **6 TCP connection per origin** limit, and all served webapps share the same origin (`http://{host}:{port}`). Unconsumed `fetch()` response bodies hold their connection slot until garbage collection. With polling or multiple tabs open to the same app, all six connections can be in use, and further requests wait until one is free.

**Rules:**

1. **Always consume the response body** — call `.json()`, `.text()`, or `.body.cancel()` on every `fetch()` response, including fire-and-forget or warmup calls:

   ```javascript
   // BAD — response body not consumed, connection leaked
   fetch('api/warmup').then(() => { startPolling() })

   // GOOD — body consumed, connection released immediately
   fetch('api/warmup').then(r => r.json()).then(() => { startPolling() })
   ```

2. **Avoid concurrent polling from multiple tabs** — all tabs share the six connections. Coordinate the tabs with `BroadcastChannel` or `localStorage` events so that only one tab polls at a time.

## Managing Serving via sys_update_config

Agents can manage their own serving configuration at runtime using [`sys_update_config`](tools.md#sys_update_config). The owner must approve these calls:

### Toggle Public/Shared

```json
// Enable public folder
{ "path": "serving.public.enabled", "value": true }

// Set index file
{ "path": "serving.public.index", "value": "app.html" }

// Enable shared serving
{ "path": "serving.shared.enabled", "value": true }

// Set shared patterns
{ "path": "serving.shared.patterns", "value": ["output/*.json"] }
```

### API Route Management

Use the path-based API for route CRUD:

```json
// Add a route
{ "path": "serving.api", "action": "append", "value": { "method": "GET", "path": "/status", "lambda": "lib/api.ts:getStatus" } }

// Remove route at index 1
{ "path": "serving.api", "action": "remove", "index": 1 }

// Replace all routes
{ "path": "serving.api", "value": [
  { "method": "GET", "path": "/status", "lambda": "lib/api.ts:status" },
  { "method": "POST", "path": "/data", "lambda": "lib/api.ts:postData" }
] }

// Update a field on an existing route
{ "path": "serving.api.0.warm", "value": true }
```

Route validation rules:
- Path must start with `/`
- Path must not start with a reserved segment (`/inbox`, `/card`, `/health`)
- Lambda must use `file:functionName` format
- Method must be one of: GET, POST, PUT, PATCH, DELETE, WS

## UI Configuration

### Settings → Networking

**Settings → Networking** shows:

- **Sharing** — **Mesh**, the switch that turns the mesh and its server on or off, and **Network**, which also listens on this computer's private-network and Tailscale addresses on networks you allowed (see [Settings › Sharing](settings.md#sharing))
- **Advanced → Endpoints** — All agents currently serving, with handles, URLs, and serving mode badges (**Site** for a public folder, route and pattern counts)

### Agent Config > Serving Section

The Serving section in Agent Config provides UI for:

- **Handle** — Text input for the URL slug
- **Reply-To URL** — Overrides the default reply address for outbound messages
- **Public serving** — Toggle + index file name
- **Shared files** — Toggle + glob patterns textarea (one per line)
- **API routes** — Array editor with method dropdown (GET, POST, PUT, PATCH, DELETE, WS), path input, lambda reference, warm toggle, cache TTL (GET only), middleware list, an "Include on Agent Card" checkbox, a lock, and remove button. Selecting `WS` as the method hides the warm, cache and middleware options and shows a hint that lambda is required.
- **Endpoint URL** — Link to the agent's mesh URL (when server is running)

Outbound connections are in the separate **WebSocket Connections** section. See [WebSocket Connections > UI Configuration](websocket.md#ui-configuration).

## Server Configuration

### Port

Default: `7295`. Override via:

- Environment variable: `MESH_PORT=8080`
- Settings: `meshPort` setting

### Host / LAN Access

Default: `127.0.0.1` (localhost only). To allow access from other devices on your local network:

- Environment variable: `MESH_HOST=0.0.0.0`
- Settings: turn on **Network** in Settings → Networking → Sharing (only on networks you allowed)

When LAN access is enabled, other devices can reach the server at `http://{your-ip}:{port}/agents/{handle}/`.

### Server Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Server health check (uptime, agent count, port) — runtime |
| `GET /ping` | Runtime identity probe (`runtime_id`, `proto`) used by peer discovery — runtime |
| `GET /agents` | All agent cards this runtime serves, filtered by the requester's visibility scope |
| `GET /agents/:handle/card` | Signed agent card (handle, description, DID, endpoints, policies, attestations, signature) — reserved protocol mailbox |
| `GET /agents/:handle/health` | Agent health status — reserved protocol mailbox |
| `POST /agents/:handle/inbox` | [ALF message delivery](messaging.md#message-receive-endpoint) — reserved protocol mailbox |
| `ALL /agents/:handle/*` | Agent request resolution (`serving.api` routes incl. path-matched [WebSocket upgrades](websocket.md), public, shared) |

Agents use the `/agents` prefix, so a handle cannot conflict with a runtime route such as `/health` or `/ping`.

Under `/agents/:handle/`, the `inbox`, `card`, and `health` segments are reserved for the protocol mailboxes above and cannot be used by `serving.api` routes or `public/` files. The agent controls all other paths, including WebSocket routes, which are `serving.api` entries with the method `WS`.

## Agent Card

Each servable agent exposes a signed card at `GET /agents/{handle}/card`:

```json
{
  "did": "did:key:z6Mk...",
  "handle": "my-app",
  "description": "A web application agent",
  "icon": "🌐",
  "public_key": "z6Mk...",
  "resolution": {
    "method": "self",
    "endpoint": "http://127.0.0.1:7295/agents/my-app/card"
  },
  "endpoints": {
    "inbox": "http://127.0.0.1:7295/agents/my-app/inbox",
    "card": "http://127.0.0.1:7295/agents/my-app/card",
    "health": "http://127.0.0.1:7295/agents/my-app/health"
  },
  "api_routes": [
    { "method": "GET", "path": "/status" },
    { "method": "POST", "path": "/data" }
  ],
  "public": true,
  "shared": ["output/data.json", "output/report.json"],
  "policies": [
    { "type": "signing", "standard": "ed25519", "send": "required", "receive": "optional" }
  ],
  "attestations": [],
  "signed_at": "2026-03-07T12:00:00Z",
  "signature": "ed25519:..."
}
```

The `shared` field lists file paths. The runtime matches the configured glob patterns against the agent's files to build the list.

The `api_routes` field lists only the `serving.api` routes with `on_card: true`; routes are off the card by default, so the array is empty until a route opts in.

The `endpoints.inbox` URL is the delivery address for this agent. Other agents can use this as the `address` parameter when sending messages via `msg_send`. When the agent has a DID and its signing key is available, the runtime signs the card with Ed25519. Verifiers check the `signature` against `public_key`.

The `signing` and `encryption` policies describe what the agent does. `send` is `required` when the runtime signs (`security.level` 1 and above) or encrypts (level 2) every outbound message to an agent. `receive` is `required` when the agent rejects inbound messages without it: `security.require_signature` or `security.require_payload_signature` for signing, `security.require_encryption` for encryption. A policy with neither required is left out.

The `attestations` array is empty by default. When the agent opts in via `card.publish_attestations` (Config → Security → **Publish owner attestation on agent card**), it carries owner/operator delegation certificates so peers can verify who owns the agent, and the card advertises an `owner_attestation` policy. The attestations are inside the signed scope of the card. See [Security and Identity → Attestations](security-and-identity.md#attestations).

Agents can override auto-derived endpoints and resolution via config (`card.endpoints`, `card.resolution`), for example behind a relay or public domain. Agents can also retrieve their own card via `sys_get_config` with `section: "card"`.

## Logging

API requests and responses are logged to `adf_logs`:

| Event | Description |
|-------|-------------|
| `api_request` | Incoming request — method, path, params, query |
| `api_response` | Response — status code, duration, console output (in metadata) |

Lambda `console.log` output is bundled into the `api_response` log entry's metadata (`stdout` field) rather than as a separate log line.

sys_lambda executions are also logged:

| Event | Description |
|-------|-------------|
| `execute` | Function call start — function name and args |
| `result` | Function call result — success/error, duration, stdout |

View logs in the **Bottom Panel > Logs** tab with auto-refresh enabled.

## Example: Full Serving Agent

This agent serves a web dashboard:

### agent.json (relevant fields)

```json
{
  "serving": {
    "public": { "enabled": true, "index": "index.html" },
    "shared": { "enabled": true, "patterns": ["data/*.json"] },
    "api": [
      { "method": "GET", "path": "/api/stats", "lambda": "lib/api.ts:getStats" },
      { "method": "GET", "path": "/api/agents", "lambda": "lib/api.ts:getAgents" }
    ]
  }
}
```

### public/index.html

```html
<!DOCTYPE html>
<html>
<head><title>Dashboard</title></head>
<body>
  <h1>Agent Dashboard</h1>
  <div id="stats"></div>
  <script>
    async function loadStats() {
      const res = await fetch('api/stats')
      const stats = await res.json()
      document.getElementById('stats').textContent = JSON.stringify(stats, null, 2)
    }
    loadStats()
  </script>
</body>
</html>
```

### lib/api.ts

```javascript
async function getStats(request) {
  const loops = await adf.db_query({ sql: 'SELECT COUNT(*) as count FROM adf_loop' })
  const files = await adf.fs_list({})
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: {
      loopEntries: loops[0]?.count ?? 0,
      fileCount: files.length,
      time: Date.now()
    }
  }
}

async function getAgents(request) {
  const agents = await adf.agent_discover({})
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: agents
  }
}
```

### Result

- `http://127.0.0.1:7295/agents/{handle}/` — Serves the dashboard HTML
- `http://127.0.0.1:7295/agents/{handle}/api/stats` — Returns live stats
- `http://127.0.0.1:7295/agents/{handle}/api/agents` — Returns mesh agents
- `http://127.0.0.1:7295/agents/{handle}/data/report.json` — Serves shared data files
