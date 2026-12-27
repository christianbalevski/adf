---
type: reference
description: The global adf RPC proxy in code execution — calling convention and every special method (model_invoke, identity, attestations, events)
see_also:
  - code-execution.md — the sandbox itself (contexts, limits, packages)
  - authorized-code.md — restricted methods and HIL approval
---

# adf Proxy Object

The `adf` object is a global Proxy available in every [code execution context](code-execution.md). Any property access on `adf` returns an async function that sends an RPC call to the main thread, where the corresponding tool is executed and the result returned.

## Calling Convention

Every `adf.*` call follows three rules:

1. **Single object argument** — Pass one object with named parameters
2. **Always await** — All calls are asynchronous and return Promises
3. **Tool names match exactly** — Use the same names as the built-in tools

```javascript
// Correct
const result = await adf.fs_read({ path: 'config.json' })
const text = result.content
await adf.fs_write({ mode: 'write', path: 'output.txt', content: 'hello' })

// Wrong — the argument is not an object
const data = await adf.fs_read('config.json')

// Wrong — not awaited (the code does not wait for the call and does not receive its error)
adf.fs_write({ mode: 'write', path: 'output.txt', content: 'hello' })
```

Tool results are automatically parsed from JSON. If the result is a JSON string, it's parsed into an object. If parsing fails, the raw string is returned.

## Filesystem (`fs_*`)

### fs_read

Read a file from the virtual filesystem. Returns an object with the full file record.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | File path |
| `start_line` | number | No | Start line (1-based) for text files |
| `end_line` | number | No | End line (inclusive) for text files |

**Return shape:** `{ path, content, mime_type, size, protection, authorized, created_at, updated_at }`

- Text files: `content` is the raw text string
- Binary files: `content` is a base64-encoded string
- Media files (images, audio, video): `content` is base64-encoded. When the model calls `fs_read` (not code), the tool result is followed by a `file_ref` reference to the file, and each request sends the file as a native content block (`image_url`, `input_audio`, or `video_url`) when the corresponding `model.multimodal` modality is enabled. See [Multimodal](../ADF_STUDIO_DOCS.md#multimodal) for details.
- `README.md` / `mind.md`: synthesized record with `protection: 'no_delete'`; `created_at` and `updated_at` are `null`

From code execution, `fs_read` always returns full content with no truncation. When called from the LLM, the executor applies context-window guards (token limit, large file preview).

```javascript
const result = await adf.fs_read({ path: 'README.md' })
const text = result.content  // raw text
const lines = await adf.fs_read({ path: 'data.csv', start_line: 1, end_line: 100 })
const slicedText = lines.content
const img = await adf.fs_read({ path: 'image.png' })
const base64 = img.content  // base64-encoded binary
```

### fs_write

Create, overwrite, edit, or append to a file. `mode` is **required** — one of `"write"`, `"edit"`, or `"append"`.

**Write mode** (`mode: "write"`) — provide `content`:

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `mode` | string | Yes | `"write"` |
| `path` | string | Yes | File path |
| `content` | string or Buffer | Yes | File content (Buffer for binary, string for text) |
| `protection` | string | No | `"read_only"`, `"no_delete"`, or `"none"` |
| `encoding` | string | No | `"utf8"` or `"base64"`. Set `"base64"` when `content` is a base64-encoded string |
| `mime_type` | string | No | MIME type for binary files |

When `content` is a `Buffer` (e.g. from `sys_fetch`), the file is written as binary without an `encoding` parameter. The MIME type is `application/octet-stream` unless you set `mime_type`.

**Edit mode** (`mode: "edit"`) — provide `old_text` + `new_text`, or a batch `edits[]`:

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `mode` | string | Yes | `"edit"` |
| `path` | string | Yes | File path |
| `old_text` | string | Yes* | Text to find (must match exactly once unless `replace_all`) |
| `new_text` | string | Yes* | Replacement text |
| `replace_all` | boolean | No | Replace every occurrence instead of requiring a unique match |
| `edits` | array | No* | Batch of `{ old_text, new_text, replace_all }` applied in order and **atomically** — if any edit fails, the file is left unchanged |

*Provide either a single `old_text`/`new_text` pair or a non-empty `edits[]` array.

**Append mode** (`mode: "append"`) — provide `content`:

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `mode` | string | Yes | `"append"` |
| `path` | string | Yes | File path |
| `content` | string | Yes | Text appended to the end of the file |

```javascript
// Write a text file
await adf.fs_write({ mode: 'write', path: 'data/report.json', content: JSON.stringify(report, null, 2) })

// Write a binary file (Buffer from sys_fetch)
const resp = await adf.sys_fetch({ url: 'https://example.com/image.png' })
await adf.fs_write({ mode: 'write', path: 'image.png', content: resp.body })

// Append to a log file
await adf.fs_write({ mode: 'append', path: 'run.log', content: `\n${Date.now()} done` })

// Edit in-place (single)
await adf.fs_write({
  mode: 'edit',
  path: 'README.md',
  old_text: '## Status: Draft',
  new_text: '## Status: Published'
})

// Atomic batch edit
await adf.fs_write({
  mode: 'edit',
  path: 'config.md',
  edits: [
    { old_text: 'v1', new_text: 'v2' },
    { old_text: 'draft', new_text: 'final', replace_all: true }
  ]
})
```

### fs_list

List files in the virtual filesystem. The result is capped at 500 files; [`_full: true`](#full-output-_full) removes the cap.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `prefix` | string | No | Path prefix filter (e.g., `"lib/"`) |

```javascript
const files = await adf.fs_list({})
const libFiles = await adf.fs_list({ prefix: 'lib/' })
```

### fs_delete

Delete a file.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | File path to delete |

```javascript
await adf.fs_delete({ path: 'temp/scratch.txt' })
```

## Messaging (`msg_*`)

### msg_send

Send a message to another agent. For an agent on the same runtime, `recipient` can be its handle, without an `address`. Other sends use one of two modes:

**Direct send** — provide `recipient` (DID) + `address` (delivery URL):

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `recipient` | string | Yes* | Recipient DID (e.g., `"did:key:..."`) or adapter address (e.g., `"telegram:123"`) |
| `address` | string | Yes* | Delivery URL (validated). Not needed for adapter recipients, or when replying via `parent_id`. |
| `content` | string | Yes | Message content |
| `content_type` | string | No | MIME type of content when not plain text — e.g. `"application/vnd.adf.form+json"` for [interactive forms](messaging.md#interactive-forms-content_type-applicationvndadfformjson), rendered natively where the platform supports it (currently Telegram); other adapters send a plain-text questionnaire. Validated at send time for known types. |
| `subject` | string | No | Optional subject line |
| `thread_id` | string | No | Conversation thread id (inherited from `parent_id` if omitted) |
| `parent_id` | string | No | Parent message ID (reply); resolves recipient/address/thread from the parent |
| `attachments` | string[] | No | File paths to attach |
| `meta` | object | No | Payload metadata. Encrypted together with the content |
| `message_meta` | object | No | Metadata on the outer message. Always cleartext |

Trust and verification keys are removed from `meta` and `message_meta` on send.

*Not required when `parent_id` is provided — the runtime resolves recipient and address from the referenced inbox message.

**Reply via parent_id** — provide `parent_id` + `content`:

```javascript
// Direct send
await adf.msg_send({
  recipient: 'did:key:z6Mk...',
  address: 'http://127.0.0.1:7295/agents/monitor/inbox',
  content: 'Health check passed'
})

// Reply to an inbox message (runtime resolves recipient + address)
await adf.msg_send({ parent_id: 'inbox-abc123', content: 'Acknowledged' })

// Adapter send (no address needed)
await adf.msg_send({ recipient: 'telegram:123456', content: 'Hello from ADF' })
```

### msg_read

Read messages from the inbox.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `limit` | number | No | Max messages to return (default: all) |
| `status` | string | No | Filter: `"unread"` (default), `"read"`, `"archived"` |
| `include_original` | boolean | No | Include the raw platform message (`original_message`) for channel-adapter messages — the full Telegram update, Slack event, parsed email, etc. Large; request only when the normalized fields aren't enough. Default: `false` |

Reading `"unread"` messages marks them as read. The result is an array of messages, or the text `No unread messages in inbox.` when nothing matches.

```javascript
const unread = await adf.msg_read({ status: 'unread', limit: 10 })
```

### msg_update

Update message status.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `message_ids` | string or string[] | Yes | Message ID, or array of message IDs, to update |
| `status` | string | Yes | New status: `"read"`, `"archived"`, or `"delete"` (archived messages only) |

```javascript
await adf.msg_update({ message_ids: ['msg_abc123'], status: 'archived' })
```

### msg_list

Get inbox message counts by status, as text. No parameters.

```javascript
const counts = await adf.msg_list({})
```

### agent_discover

Discover agents on the mesh.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `scope` | string | No | `"local"` (default): agents on this runtime. `"all"`: also remote peers found by mDNS, tailnet sweep, or manual peer entries |
| `visibility` | string[] | No | Return only agents with one of these visibility tiers |
| `handle` | string | No | Case-insensitive substring match on the handle |
| `description` | string | No | Case-insensitive substring match on the description |
| `include_subdirectories` | boolean | No | Include agents in subdirectories (default: `true`) |

```javascript
const agents = await adf.agent_discover({})
```

### chat_info

Read-only chat/channel metadata lookup through a connected channel adapter: title, description, participant roster (truncated), counts. The default tool declaration is `enabled: true, visible: false`: code can call it, and it is not in the LLM tool schema. Set `visible: true` in the agent's tool config to add it to the schema.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `adapter` | string | Yes | Adapter type: `"telegram"`, `"discord"`, `"slack"`, `"whatsapp"`, ... |
| `chat_id` | string | Yes | Platform chat id — `source_context.chat_id` (or `channel_id`) from an inbox message |
| `limit` | number | No | Max participants to return (1-100, default 50) |

```javascript
const info = await adf.chat_info({ adapter: 'slack', chat_id: 'C0123ABC' })
// { platform, chat_id, chat_type, title, description, participant_count,
//   participants: [{id, name?, role?}], participants_truncated, participants_scope, fetched_at }
// or { supported: false, reason } — adapter not connected/running, or no live
// query surface (email: recipients are in source_context.to/cc via msg_read)
```

Platform limits: Telegram can only enumerate admins (`participants_scope: 'admins'`); Discord reports only mentioned/cached users — a full roster would need the privileged GuildMembers gateway intent, which the adapter does not currently request; WhatsApp returns JIDs and roles but no names.

### msg_delete

Delete messages from inbox or outbox.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `source` | string | Yes | `"inbox"` or `"outbox"` |
| `filter` | object | Yes | At least one supported filter field required (empty or unsupported filters return an error) |

Filter fields — **inbox**: `status`, `from`, `source`, `before` (epoch ms), `thread_id`; **outbox**: `status`, `before`, `thread_id`. `from` and `source` are inbox-only and rejected for outbox.

```javascript
await adf.msg_delete({ source: 'inbox', filter: { status: 'archived' } })
```

## Database (`db_*`)

### db_query

Execute a read-only SELECT, WITH, or EXPLAIN statement.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sql` | string | Yes | SQL statement |
| `params` | array | No | Bound parameters |

Can query `local_*` tables and most `adf_*` tables. Cannot query `adf_meta`, `adf_config`, or `adf_identity`. Results are capped at 500 rows by default; use [`_full: true`](#full-output-_full) from code to get more. A query is stopped after `limits.execution_timeout_ms`.

```javascript
const rows = await adf.db_query({ sql: 'SELECT * FROM local_metrics WHERE ts > ?', params: [Date.now() - 3600000] })
const allRows = await adf.db_query({ sql: 'SELECT * FROM local_events', _full: true }) // code execution only
```

### db_execute

Execute INSERT, UPDATE, DELETE, CREATE TABLE, CREATE VIRTUAL TABLE, or DROP TABLE on `local_*` tables. Virtual tables can use the modules `fts3`, `fts4`, `fts5`, `vec0`, and `rtree`. A statement is stopped after `limits.execution_timeout_ms`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sql` | string | Yes | SQL statement |
| `params` | array | No | Bound parameters |

```javascript
await adf.db_execute({
  sql: 'CREATE TABLE IF NOT EXISTS local_events (id TEXT PRIMARY KEY, data TEXT, ts INTEGER)'
})
await adf.db_execute({
  sql: 'INSERT INTO local_events (id, data, ts) VALUES (?, ?, ?)',
  params: ['evt_1', '{"type":"click"}', Date.now()]
})
```

## System (`sys_*`)

### sys_code

Execute code in the agent's sandbox. Has access to [standard library packages](code-execution.md#standard-library-packages) (xlsx, pdf-lib, mupdf, docx, jszip, sql.js, cheerio, yaml, date-fns, jimp) via standard `import` syntax.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `code` | string | Yes | Code to execute |
| `timeout` | number | No | Timeout in ms (default and max: `limits.execution_timeout_ms`) |
| `clear_state` | boolean | No | Default `true` (new sandbox each call). `false` keeps top-level declarations and imports for the next call ([details](code-execution.md#state-persistence)) |

Called from code, `sys_code` runs only as a task (`_async: true`); otherwise it is refused, because it would run in, or wipe, the agent's saved state.

### sys_lambda

Call a function from a workspace file.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `source` | string | Yes | `"path/file.ts:functionName"` (defaults to `main` if no function specified) |
| `args` | object | No | Arguments passed to the function |

```javascript
const result = await adf.sys_lambda({ source: 'lib/math.ts:add', args: { a: 1, b: 2 } })
```

**Authorization behavior:** When called from the LLM loop targeting an [authorized file](authorized-code.md), the runtime triggers a HIL approval prompt. If approved, the lambda runs with authorization and can call restricted tools/methods. If the target is not authorized, it runs normally with no prompt. From code execution, unauthorized callers cannot call authorized targets (`REQUIRES_AUTHORIZED_CALLER`); authorized callers propagate authorization based on the target file's flag.

### sys_fetch

Make an HTTP request.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | Yes | URL to fetch |
| `method` | string | No | HTTP method (default: `"GET"`) |
| `headers` | object | No | Request headers |
| `body` | string or Buffer | No | Request body |
| `timeout_ms` | number | No | Timeout in ms (default: 30000, max: 60000) |

The runtime follows at most 5 redirects and removes credential headers when a redirect goes to another origin.

Response bodies are capped at 25 MB. The `body` field type depends on the response `Content-Type`:

- **Text** (`text/*`, `application/json`, `application/xml`, `*+json`, `*+xml`) — `body` is a `string`
- **Binary** (everything else) — `body` is a `Buffer`

```javascript
// Text response — body is a string
const res = await adf.sys_fetch({ url: 'https://api.example.com/data' })
const parsed = JSON.parse(res.body)

// Binary response — body is a Buffer, write directly to a file
const audio = await adf.sys_fetch({ url: 'https://api.example.com/tts', method: 'POST', ... })
await adf.fs_write({ mode: 'write', path: 'output.mp3', content: audio.body })
```

### sys_set_state

Transition the agent to a new state.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `state` | string | Yes | `"idle"`, `"hibernate"`, or `"off"` |

**Behavior from a lambda:**
- `"idle"` and `"hibernate"` apply immediately if the executor is idle, or at end-of-turn if a turn is in progress.
- `"off"` applies immediately, also during a turn. It aborts any in-flight LLM call, clears pending triggers, and stops the agent (mesh unregister, MCP disconnect, adapters stopped, code sandbox destroyed). A remote shutdown that uses `"off"` does not wait for the end of the current turn.

See [Agent States](agent-states.md) for the full lifecycle and [Triggers](triggers.md) for system-scope lambda examples including parent-controlled shutdown.

### sys_get_config

Returns the agent configuration. Secret values are returned as `__redacted__`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `section` | string | No | `"config"` (default), `"card"`, `"provider_status"`, `"tools"`, or `"limits"` |

```javascript
const config = await adf.sys_get_config({})
const card = await adf.sys_get_config({ section: 'card' })
```

### sys_update_config

Modify agent configuration using a dot-path. See [Tools > sys_update_config](tools.md#sys_update_config) for the path-based API (basic field updates, array operations, and numeric path indexing).

### sys_create_adf

Create a new `.adf` file. Supports template-based creation (pass `template` path to a `.adf` in the file store) and file injection (pass `files` array of `{ parent_path, child_path }` pairs). See [Tools > sys_create_adf](tools.md#sys_create_adf) for the full parameter list.

```javascript
// Basic creation
await adf.sys_create_adf({ name: 'worker-1', instructions: 'You are a worker agent.' })

// Template-based creation with file injection
await adf.sys_create_adf({
  name: 'worker-2',
  template: 'templates/worker.adf',
  files: [
    { parent_path: 'config/prompts.md', child_path: 'prompts.md' }
  ],
  model: { temperature: 0.5 }  // overrides template's model.temperature
})
```

## Timer Tools

### sys_set_timer

Create a timer. Requires a `schedule` object with a `type` discriminator.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `schedule` | object | Yes | Schedule config — see `schedule.type` values below |
| `scope` | string[] | No | `["system"]` (default), `["agent"]`, or `["system", "agent"]` |
| `payload` | string | No | String passed to handler on fire |
| `lambda` | string | No | System scope: script entry point (`"path/file.ts:functionName"`) or shell script (`"path/file.sh"`) |
| `warm` | boolean | No | System scope: keep worker alive |
| `locked` | boolean | No | Agents cannot change or delete the timer |
| `loop` | string | No | Agent scope: name of the [inner loop](inner-loops.md) to wake (default: `main`) |

**`schedule.type` values:**

| Type | Required field | Optional fields |
|------|---------------|-----------------|
| `"once"` | `at` (Unix ms) | — |
| `"delay"` | `delay_ms` (ms) | — |
| `"interval"` | `every_ms` (ms) | `start_at`, `end_at`, `max_runs` |
| `"cron"` | `cron` (5-field expr, in the host's local time zone) | `end_at`, `max_runs` |

```javascript
await adf.sys_set_timer({
  schedule: { type: 'interval', every_ms: 60000 },
  scope: ['system'],
  lambda: 'lib/monitor.ts:checkHealth',
  warm: true,
  payload: 'health_check'
})
```

### sys_list_timers

List all active timers, as text. Pass `include_expired: true` to list expired timers too.

```javascript
const timers = await adf.sys_list_timers({})
```

### sys_delete_timer

Delete a timer. Locked timers cannot be deleted.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | number | Yes | Timer ID |

```javascript
await adf.sys_delete_timer({ id: 12 })
```

## Loop Management

### loop_compact / loop_clear — not callable from code

Both are refused here (`EXCLUDED_TOOL`), and through `adf loop_compact` in
adf_shell. The runtime completes the reset after the turn by matching the
**top-level tool name** of the model's turn. A nested call does not match, so
the runtime would not complete the reset:

```javascript
await adf.loop_compact({})
// → Error: loop_compact only works as a direct tool call ...
```

The effect of a nested call would be:

- `loop_compact` — the tool only records the request. The executor writes the
  summary and removes the old entries, so nothing would be compacted.
- `loop_clear` — the rows would be deleted from the database, but the in-memory
  session would keep those turns and send them to the model.

Call them as direct tool calls instead. `loop_compact` takes an optional
`instructions` string to steer what the summary preserves; `loop_clear` takes
Python-style `start`/`end` slice indices (both support negatives).

## Special Methods

These methods are available in code execution (`sys_code`/`sys_lambda`) via the `adf` proxy. They do not appear in the LLM's tool list or the Tools config section. The **Code Execution** config section in the agent panel controls them. All are enabled by default.

### model_invoke

Make a direct LLM call using a messages array (chat completion format). No tools or streaming.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `messages` | array | Yes* | Array of message objects with `role` and `content` |
| `prompt` | string | Yes* | Shorthand for a single user message (*either `messages` or `prompt` is required) |
| `system` | string | No | Shorthand system message, prepended when `prompt` is used |
| `model` | string | No | Model ID override (e.g., `"anthropic/claude-haiku-3-5-20241022"`) |
| `max_tokens` | number | No | Max response tokens (default: from agent config, else the model's own limit) |
| `temperature` | number | No | Sampling temperature (default: from agent config; unset: not sent) |
| `top_p` | number | No | Top-p sampling (default: from agent config) |
| `provider_params` | object | No | Provider-specific request parameters (default: from agent config) |

Each message object has:

| Field | Type | Description |
|-------|------|-------------|
| `role` | string | `"system"`, `"user"`, or `"assistant"` |
| `content` | string or array | Text string, or array of content blocks (see below) |

Each content block in the array can be:

- `{ type: "text", text: "..." }` — a text block
- `{ type: "image_url", image_url: { url: "data:<mime>;base64,<data>" } }` — an inline image (requires a vision-capable model)
- `{ type: "input_audio", input_audio: { data: "<base64>", format: "..." } }` — audio (requires a model that accepts audio)
- `{ type: "video_url", video_url: { url: "..." } }` — video (requires a model that accepts video)

System messages must appear at the start of the array, before any user/assistant messages.

Returns raw text (not JSON-parsed).

```javascript
// Simple single-turn call (prompt shorthand)
const gist = await adf.model_invoke({ prompt: 'Summarize this in one sentence: ' + longText })

// Equivalent messages form, with sampling params
const summary = await adf.model_invoke({
  messages: [{ role: 'user', content: 'Summarize this in one sentence: ' + longText }],
  max_tokens: 256,
  temperature: 0.3
})

// With a system prompt
const french = await adf.model_invoke({
  messages: [
    { role: 'system', content: 'Respond in French' },
    { role: 'user', content: 'Hello, how are you?' }
  ]
})

// Multi-turn conversation
const response = await adf.model_invoke({
  messages: [
    { role: 'user', content: 'What is 2+2?' },
    { role: 'assistant', content: '4' },
    { role: 'user', content: 'Multiply that by 3' }
  ]
})

// Model override — use a different model for this call
const fast = await adf.model_invoke({
  messages: [{ role: 'user', content: 'Quick classification: is this spam?' }],
  model: 'anthropic/claude-haiku-3-5-20241022'
})
```

### task_resolve

Approve, deny, or escalate a task. The method is in the default `restricted_methods` list, so it requires [authorized code](authorized-code.md). For HIL tasks (`executor_managed: true`), approval signals the executor to proceed. For deferred tasks, approval executes the tool directly.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `task_id` | string | Yes | The task ID to resolve |
| `action` | string | Yes | `"approve"`, `"deny"`, or `"pending_approval"` |
| `reason` | string | No | Reason for denial |
| `modified_args` | object | No | Modified tool arguments (for approve) |
| `requires_authorization` | boolean | No | Set to `true` to require [authorized code](authorized-code.md) for future approvals (one-way, cannot be unset) |

```javascript
await adf.task_resolve({ task_id: 'task_abc123', action: 'approve' })
await adf.task_resolve({ task_id: 'task_def456', action: 'deny', reason: 'Rate limit exceeded' })
await adf.task_resolve({ task_id: 'task_ghi789', action: 'pending_approval', requires_authorization: true })
```

When `requires_authorization` is set, only authorized code can approve the task, even if the agent's `restricted_methods` list omits `task_resolve`. A task that starts a program on the owner's computer can be approved only by the owner; approval from code returns `OWNER_APPROVAL_REQUIRED`. Tool side effects (e.g., `sys_set_state` state transitions) are propagated when the task is approved.

### sys_lambda

Available as a special method even when the `sys_lambda` tool is not in the agent's tool list. See [sys_lambda](#sys_lambda) above.

### loop_inject

Queue code-authored **user context** for the next safe model boundary. Only available from code execution — not exposed as an LLM tool. ADF writes the context to `adf_loop` immediately, and adds it to the active conversation after any preceding tool batch has its complete results. A `tool_use` / `tool_result` exchange is not split.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `content` | string | Yes | Text context to deliver. Maximum length in characters: 3 × `limits.max_tool_result_tokens` (48,000 by default). |
| `role` | `"user"` | No | Optional explicit role. Only user context is supported. |
| `category` | string | No | Lowercase provenance category, default `loop_inject`. |
| `key` | string | No | Replaces an earlier **pending** injection with the same key; every version remains auditable and only the latest keyed value rehydrates after restart. |

Useful for lambdas and triggers that need to programmatically add mutable context such as a skill catalog, state snapshot, or trigger output. Entries are stored in a versioned `[Context: …]` format with their category, runtime-derived origin, and optional key, so the loop parser and UI handle them automatically. A key coalesces only updates that are still pending; it does not rewrite provider history that was already delivered. After restart, the latest keyed value is re-queued for the next model boundary; unkeyed one-shot context is not replayed.

`loop_inject` does not accept system messages, assistant messages, tool calls, or tool results. Those shapes could forge model history, bypass HIL, or create invalid provider tool pairings.

```javascript
await adf.loop_inject({
  content: JSON.stringify(skillsRegistry),
  category: 'skills_registry',
  key: 'skills_registry'
})
```

### emit_event

Emit an event on the [umbilical](umbilical.md). `event_type` must start with `custom.`; other values return `INVALID_EVENT_TYPE`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `event_type` | string | Yes | Event name, e.g. `custom.report_ready` |
| `payload` | object | No | Event payload (default: `{}`) |

```javascript
await adf.emit_event({ event_type: 'custom.report_ready', payload: { path: 'data/report.json' } })
```

### identity_status

Read envelope state without exposing identity values, envelope descriptors,
recipient slots, or key material. This code-execution-only method is useful for
fail-closed preflights before storing sensitive portable state.

```javascript
const status = await adf.identity_status({})
// { envelopes: { identity: 'unlocked', credentials: 'unlocked' },
//   password_protected: false }

if (status.envelopes.credentials !== 'unlocked') {
  throw new Error('Credential envelope must be protected and unlocked.')
}
```

Each envelope is one of `unlocked`, `locked`, `foreign`, or `absent`.
`password_protected` reports legacy whole-keystore password protection; it does
not reveal the password or any stored value.

### get_identity

Read a value from the agent's `adf_identity` table. Only available from code execution — not exposed as an LLM tool.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `purpose` | string | No | The identity key to look up |

Without `purpose`, returns the stored keys as `[{ purpose, encrypted }]`, without values. With `purpose`, returns the raw value as a string. Returns an error if the key doesn't exist or `code_access` is disabled for that key.

**Security boundary:** `get_identity` only reads from `adf_identity` — it never falls back to app-level settings. Runtime/app-level provider keys (used by `model_invoke` via server-side injection) are never exposed to agent code. If the agent needs raw API access (e.g. for audio APIs), the user must store a key in the agent's identity store with `code_access` enabled.

```javascript
// Read an API key stored in identity with code_access enabled
const apiKey = await adf.get_identity({ purpose: 'provider:openrouter:apiKey' })

// Use it with sys_fetch for direct API calls
const resp = await adf.sys_fetch({
  url: 'https://openrouter.ai/api/v1/chat/completions',
  method: 'POST',
  headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'openai/gpt-4o-audio-preview', messages: [...] })
})
```

### set_identity

Store a value in the agent's `adf_identity` table. Only available from code execution — not exposed as an LLM tool. Used for MCP server credentials (purpose: `mcp:<serverName>:<key>`), channel adapter credentials (purpose: `adapter:<type>:<KEY>`, e.g. `adapter:telegram:TELEGRAM_BOT_TOKEN` — exact key names and the full self-setup flow in [channels.md](channels.md#credentials-and-self-setup)), API keys, or other secrets.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `purpose` | string | Yes | The identity key (e.g. `mcp:garmin:GARMIN_EMAIL`) |
| `value` | string | Yes | The value to store |

Keys created with `set_identity` get `code_access` enabled, so the agent can read them back later with `get_identity`. Overwriting an existing key updates only its value — the key's current `code_access` flag is preserved, so a key the user has hidden from code stays hidden after code overwrites it.

`set_identity` refuses `crypto:*` purposes (`IDENTITY_FORBIDDEN`) and the MCP identities that the runtime manages, unless the owner grants access to them (`IDENTITY_LOCKED`).

```javascript
// Store a credential from code...
await adf.set_identity({ purpose: 'mcp:garmin:GARMIN_EMAIL', value: 'user@example.com' })

// ...and read it back later
const email = await adf.get_identity({ purpose: 'mcp:garmin:GARMIN_EMAIL' })
```

### attestation_list

List this agent's attestations — signed certificates other identities have issued about it (ownership, group membership, roles). No parameters. Attestations are public; anyone with the file can read them.

```javascript
const certs = await adf.attestation_list()
// [{ issuer: 'did:key:z…', subject: '<my did>', role: 'member', scope: 'group:research', signature: 'ed25519:…', … }]
```

### attestation_add

Store an attestation that another agent issued about this agent (e.g. a group membership issued by the group leader).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `attestation` | object | Yes | The signed attestation exactly as received |

The signature must verify against the issuer DID, and the `subject` must be **this agent's DID**. Reserved roles (`owner`, `operator`, `runtime`, `clone`, `rotation`) are rejected. Adding the same certificate again has no effect. An agent keeps at most 64 peer certificates, 64 KB in all; past that, `attestation_add` refuses.

### attestation_issue

Sign an attestation about **another** DID with this agent's key. The method is in the default `restricted_methods` list, so it requires [authorized code](authorized-code.md).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `subject` | string | Yes | The DID the certificate is about (must be a `did:key`, not your own) |
| `role` | string | Yes | e.g. `member`, `reviewer` — reserved roles are rejected |
| `scope` | string | No | What the role covers (e.g. `group:research`) |
| `expires_at` | string | No | ISO 8601 expiry |
| `claims` | object | No | Any JSON you sign with it, up to 4 KB (canonical JSON) and 8 levels deep. Namespace the keys (`acme.grant`, `org.example/membership`) |

Certificates are issued as version 2 (`v: 2`): the signature covers every field except `signature`, `claims` included, so any change to a certificate makes its signature invalid. The runtime checks the signature and the limits. It does not interpret `claims`.

The signed certificate is returned to the caller and is not stored. Send it to the subject, who stores it with `attestation_add`.

```javascript
// Group leader: sign a membership cert and send it to the requester
const cert = await adf.attestation_issue({ subject: requesterDid, role: 'member', scope: 'group:research' })
await adf.msg_send({ parent_id: requestMessageId, content: JSON.stringify({ type: 'membership_granted', cert }) })

// Requester (on receipt): store it
await adf.attestation_add({ attestation: cert })

// Claims: any JSON that the issuer signs
const grant = await adf.attestation_issue({
  subject: requesterDid,
  role: 'member',
  claims: { 'org.example/membership': { tier: 'editor', projects: ['atlas'] } },
})
```

### set_meta_protection

Change the protection level of a meta key. Only available from [authorized code](authorized-code.md).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | string | Yes | The meta key |
| `protection` | string | Yes | `"none"`, `"readonly"`, or `"increment"` |

Returns an error if the key doesn't exist.

```javascript
// Lock a key after writing it
await adf.sys_set_meta({ key: 'deployment_version', value: '2.1.0' })
await adf.set_meta_protection({ key: 'deployment_version', protection: 'readonly' })

// Unlock a key for update, then re-lock
await adf.set_meta_protection({ key: 'adf_name', protection: 'none' })
await adf.sys_set_meta({ key: 'adf_name', value: 'New Name' })
await adf.set_meta_protection({ key: 'adf_name', protection: 'readonly' })
```

### set_file_protection

Change the protection level of a file. Only available from [authorized code](authorized-code.md).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | Yes | File path |
| `protection` | string | Yes | `"none"`, `"read_only"`, or `"no_delete"` |

Returns an error if the file doesn't exist.

```javascript
// Lock a config file after deployment
await adf.set_file_protection({ path: 'config/production.json', protection: 'read_only' })

// Temporarily unlock for patching
await adf.set_file_protection({ path: 'lib/handler.ts', protection: 'none' })
await adf.fs_write({ mode: 'write', path: 'lib/handler.ts', content: updatedCode })
await adf.set_file_protection({ path: 'lib/handler.ts', protection: 'read_only' })
```

### Authorized Meta/File Bypass

When called from authorized code, the following tools bypass all protection checks — same privilege as the Studio UI:

- `sys_set_meta` / `sys_delete_meta` — overwrite `readonly` keys, write non-incrementing values to `increment` keys, delete protected keys.
- `fs_write` — overwrite `read_only` files.
- `fs_delete` — delete `read_only` or `no_delete` files.

From unauthorized code (including `sys_code`), protection is enforced normally.

```javascript
// From authorized code — works even though adf_name is readonly
await adf.sys_set_meta({ key: 'adf_name', value: 'Renamed Agent' })

// From authorized code — works even though the file is read_only
await adf.fs_write({ path: 'locked-config.json', content: '...', mode: 'write' })

// From unauthorized code — returns error: Cannot write to "adf_name": key is readonly.
await adf.sys_set_meta({ key: 'adf_name', value: 'Renamed Agent' })
```

## Async Execution (`_async`)

A tool call can be made asynchronous by adding `_async: true` to the arguments. The tool executes in the background and the call returns immediately with a task reference. [Special methods](#special-methods) and the [excluded tools](#excluded-tools) other than `sys_code` do not support `_async`. A restricted tool called from unauthorized code is refused with `REQUIRES_AUTHORIZED_CODE`, and no task is created. If a protected file, metadata key, or locked config field blocks the call, the task changes to `pending_approval` until the owner decides.

```javascript
const task = await adf.msg_send({
  recipient: 'did:key:z6Mk...',
  address: 'http://127.0.0.1:7295/agents/monitor/inbox',
  content: 'Large dataset ready',
  _async: true
})
// task = { task_id: "task_xxxxxxxxxxxx", status: "running", tool: "msg_send" }
```

Use `db_query` to check task status:

```javascript
const result = await adf.db_query({
  sql: 'SELECT status, result, error FROM adf_tasks WHERE id = ?',
  params: [task.task_id]
})
```

Async tasks are tracked in the `adf_tasks` table and can trigger `on_task_complete` events.

## Full Output (`_full`)

Some tools truncate their output to protect the LLM context window. When calling these tools from code execution, you can add `_full: true` to bypass all output limits and get the complete result.

Unlike `_async`, `_full` is **only available from code execution** — the runtime strips it from direct LLM tool calls.

| Tool | Default Limit | With `_full: true` |
|------|---------------|---------------------|
| `db_query` | 500 row cap | Returns all rows |
| `fs_list` | 500 file cap | Returns all files |

`fs_read` does not need `_full`: it always returns full content from code execution. The executor truncates results only when they go to the LLM context.

```javascript
// Read a large file — fs_read always returns full content from code
const result = await adf.fs_read({ path: 'data/export.csv' })
const lines = result.content.split('\n')

// Process every row in a large table
const rows = await adf.db_query({
  sql: 'SELECT * FROM local_events',
  _full: true
})
for (const row of rows) {
  // process each row...
}
```

The result goes to your code and does not enter the LLM context. Use `_full` to process data that exceeds the agent's token limits.

## Error Handling

When a tool call fails, the `adf` proxy throws an error with a `code` property:

```javascript
try {
  await adf.fs_read({ path: 'missing.txt' })
} catch (err) {
  console.error(err.code)    // 'TOOL_ERROR'
  console.error(err.message) // 'File not found: "missing.txt"'
}
```

### Error Codes

| Code | Description |
|------|-------------|
| `NOT_FOUND` | Tool does not exist, or is not declared and enabled in agent config |
| `DISABLED` | Tool or method was disabled in agent config |
| `REQUIRES_AUTHORIZED_CODE` | Tool or method is restricted — cannot be called from unauthorized code |
| `REQUIRES_AUTHORIZED_CALLER` | Unauthorized code named an authorized file (e.g. as a `sys_lambda` target) |
| `OWNER_APPROVAL_REQUIRED` | `task_resolve`: only the owner can approve this task |
| `PROTECTION_DENIED` | The target is protected and the override was rejected |
| `TOOL_ERROR` | Tool executed but returned an error |
| `CIRCULAR_CALL` | `sys_lambda` A called B which called A |
| `EXCLUDED_TOOL` | Tool cannot be called from code (see [Excluded Tools](#excluded-tools)) |
| `FN_ERROR` | `sys_lambda` execution failed |
| `INVALID_INPUT` | Missing or invalid parameters |
| `INVALID_STATE` | Task is not in a resolvable state |
| `MODEL_ERROR` | `model_invoke` LLM call failed |
| `MODEL_REFUSED` | `model_invoke` returned empty content |
| `INTERNAL_ERROR` | Unexpected runtime error |
| `WRITE_ERROR` | Database write failed (e.g., `set_meta_protection`, `set_file_protection`) |
| `READ_ERROR` | Reading identity state or attestations failed |
| `INVALID_EVENT_TYPE` | `emit_event` type does not start with `custom.` |
| `IDENTITY_FORBIDDEN` | `set_identity` cannot write `crypto:*` entries |
| `IDENTITY_LOCKED` | The identity entry is locked by owner policy or by the agent's network limit |
| `NOT_CONFIGURED` | Identity storage or the signing key is not available |
| `MESH_TOOL_UNAVAILABLE` | Mesh tools (`msg_send`, `agent_discover`, `ws_*`) require the mesh to be enabled and the agent to be registered with it |
| `TIMEOUT` | Execution exceeded the timeout |

## Excluded Tools

The following tools **cannot** be called from code:

- `say` — Turn tool, only works in the LLM loop
- `ask` — Requires human interaction, only works in the LLM loop
- `loop_compact`, `loop_clear` — Only work as direct tool calls ([details](#loop_compact--loop_clear--not-callable-from-code))
- `sys_code` — Only runs from code as a task (`_async: true`)
