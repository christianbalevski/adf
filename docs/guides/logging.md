---
type: reference
description: adf_logs reference — entry schema, what gets logged, filter/retention config, ring buffer, on_logs trigger, querying
see_also:
  - umbilical-events.md — token and cost data on llm.* events
  - memory-management.md — adf_audit behavioral snapshots vs runtime log lines
---

# Logging

ADF Studio writes structured log entries to the `adf_logs` table for runtime events — lambda executions, function calls, API serving requests, and trigger evaluations.

## Log Entry Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | INTEGER | Auto-incrementing entry ID |
| `level` | TEXT | `debug`, `info`, `warn`, or `error` |
| `origin` | TEXT | Source of the log (e.g., `timer`, `lambda`, `sys_lambda`, `serving`, `adf_shell`) |
| `event` | TEXT | Event category (e.g., `on_timer`, `api_request`, `execute`, `result`) |
| `target` | TEXT | Specific target (e.g., `system:lib/router.ts:onMessage`, `lib/api.ts:handler`) |
| `message` | TEXT | Human-readable log message |
| `data` | TEXT | Optional JSON payload with additional context |
| `created_at` | INTEGER | Unix timestamp (ms) |
| `loop` | TEXT | The loop that wrote the entry (`main` for the main loop and agent-level entries); `NULL` on rows from before this column existed |

## What Gets Logged

### Lambda and Trigger Executions

When a trigger fires and executes a lambda, the runtime logs:
- **execute** — Lambda started, with the trigger type and target
- **result** — Lambda completed, with duration and any return value

### Function Calls (`sys_lambda`)

Each `sys_lambda` tool invocation logs:
- **execute** — Function call started, with source file and arguments
- **result** — Function completed, with duration

### API Serving

When an agent serves HTTP requests:
- **api_request** — Incoming request with method, path, and query parameters
- **api_response** — Response sent with status code and duration

### Shell Commands

Shell tool executions log:
- **execute** — Command summary with duration
- **parse_error** — Parse failures
- **timeout** — Commands that exceeded the timeout

### Tool Calls

Tool-level logging includes:
- **sys_code** — Execution results and errors with duration
- **sys_fetch** — Middleware rejections, fetch errors, and timeouts
- **adf_call** — Sandbox-to-tool call routing with error categories (`EXCLUDED_TOOL`, `NOT_FOUND`, `DISABLED`, `REQUIRES_AUTHORIZED_CODE`, etc.)
- **model_invoke** — One `llm_call` entry per `adf.model_invoke` call, with the model and token counts in `data`

### Other Apps

Apps connected with [`adf connect`](../cli/connect.md) log with origin `harness`:
- **tool_call** — The app called one of the agent's tools (`--tools`). `target` is the tool; `data` has the app's name, `is_error` and any `error_code`, not the input or the result. A failed call has level `warn`.
- **turn_recorded** — A turn from the app was added to the agent's history (`--record`). `target` is the turn's key; `data` has the app, `first_seq` and `last_seq`. This entry does not fire `on_logs`. It is how a turn that is sent twice is recognized, so keep level `info` for this origin.

### Mesh Delivery

Mesh message delivery logs:
- Local delivery failures
- HTTP delivery failures and non-2xx responses
- **after_delivery_failed** — The message was delivered, but a step after it failed: the `on_inbox` trigger, an event or the outbox status (`target` says which, `message` has the message ID and the error). The sender is told that the message was delivered.

### Console Output

Code running in the sandbox (via `sys_code`, `sys_lambda`, or lambdas) can write to logs using `console.log`, `console.warn`, and `console.error`. These appear as log entries with the appropriate level.

### Token and cost data

`adf_logs` has token counts for `adf.model_invoke` calls only (`origin = 'model_invoke'`), and no cost. The usage and cost of every call are in the `llm.completed` umbilical event, which carries `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `cost_usd`, and `call_source` for every completed model call (turns, compaction, and `adf.model_invoke`). See [`llm.*` in the umbilical event catalog](umbilical-events.md#llm--stable).

The usage of a turn call is also stored as JSON in the `adf_loop.tokens` column of the loop row that the call produced, and the usage of a compaction call in the `[Loop Compacted]` row. `GET /agents/:id/usage` adds up these rows. `model_invoke` calls do not create loop rows.

### Behavioral history: `adf_audit`

`adf_audit` is a separate table with compressed JSON snapshots of cleared history. Its `source` column is one of `loop:<name>` (a cleared segment of that loop's transcript — the host stream is `loop:main`; `start_seq`/`end_seq` record its seq range), `inbox_message`/`outbox_message` (a single message; `ref` = message id), or `file` (a deleted file; `ref` = path). A bare `loop` source is legacy (pre-v29, single unnamed stream), so match the family with `source = 'loop' OR source LIKE 'loop:%'`. Batch `inbox`/`outbox` sources and NULL seq/ref columns appear only on legacy rows.

## Logging Configuration

The `logging` section in the agent config controls log filtering and retention. Filtering happens before the SQLite INSERT, so filtered entries are not written.

```json
{
  "logging": {
    "default_level": "info",
    "max_rows": 10000,
    "rules": [
      { "origin": "serving", "min_level": "error" },
      { "origin": "lambda*", "min_level": "warn" },
      { "origin": "adf_shell", "min_level": "info" }
    ]
  }
}
```

### Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `default_level` | string | `"info"` | Global minimum log level. Entries below this are dropped. |
| `max_rows` | number \| null | `10000` | Ring buffer size. Old entries are trimmed when this limit is exceeded. `null` = unlimited. |
| `rules` | array | `[]` | Per-origin overrides. First matching rule wins. |

### Rules

Each rule has:
- **`origin`** — Glob pattern matched against the log entry's origin (e.g., `"serving"`, `"lambda*"`, `"sys_*"`)
- **`min_level`** — Minimum level to keep for matching origins (`debug`, `info`, `warn`, `error`)

Rules are evaluated in order — the **first match wins**. If no rule matches, `default_level` applies.

### Ring Buffer

The `adf_logs` table acts as a ring buffer. When `max_rows` is set, old entries are automatically trimmed. The trim runs every 100 inserts (amortized) to avoid per-insert overhead.

For high-throughput agents (e.g., relay ADFs handling 1k+ requests/second), set a restrictive `default_level` and/or lower `max_rows` to reduce log writes. Set `max_rows: null` for unlimited retention.

### Configuring at Runtime

Use `sys_update_config` to modify logging settings:

```json
// Set default level
{ "path": "logging.default_level", "value": "warn" }

// Set per-origin rules
{ "path": "logging.rules", "value": [
  { "origin": "serving", "min_level": "error" }
]}

// Set max rows (null for unlimited)
{ "path": "logging.max_rows", "value": 50000 }
```

## on_logs Trigger

The `on_logs` [trigger](triggers.md) fires when a matching log entry is written. Use it for alerts or log forwarding without polling.

```json
{
  "on_logs": {
    "enabled": true,
    "targets": [
      {
        "scope": "system",
        "lambda": "lib/alerter.ts:onError",
        "filter": { "level": ["error"] },
        "batch_ms": 5000,
        "batch_count": 10
      }
    ]
  }
}
```

Or set it at runtime, in the same style as [Configuring at Runtime](#configuring-at-runtime):

```json
// Enable the trigger
{ "path": "triggers.on_logs.enabled", "value": true }

// Append a target
{ "path": "triggers.on_logs.targets", "action": "append", "value": { "scope": "system", "lambda": "lib/alerter.ts:onError", "filter": { "level": ["error"] } } }
```

Like other [`sys_update_config`](tools.md#sys_update_config) writes, `logging.*` and `triggers.on_logs.*` changes are HIL-gated (your principal approves).

### Anti-Recursion

The entries the runtime writes about an `on_logs` dispatch (its lambda or command completed, failed, was dropped or refused) do **not** re-fire the trigger, for any target. Entries your lambda causes through other calls, such as `sys_lambda`, do: filter by `level`, `origin` or `event` so it doesn't set itself off. While the agent is stopping, entries are still written but `on_logs` does not fire.

### Filter Fields

| Field | Type | Description |
|-------|------|-------------|
| `level` | string[] | Match log levels (e.g., `["warn", "error"]`) |
| `origin` | string[] | Glob patterns for origin (e.g., `["serving", "lambda*"]`) |
| `event` | string[] | Glob patterns for event (e.g., `["api_*"]`) |

### Lambda Event Object

When `on_logs` fires in system scope, the lambda receives an [`AdfEvent`](triggers.md#lambda-event-object) with `type: "log_entry"`. The log row is in `event.data.entry`, with the fields `level`, `origin`, `event`, `target`, `message` and `created_at`. `id` is 0 and `data` is `null` in the event; read them from `adf_logs` when needed.

## Querying Logs

Use `db_query` to inspect logs:

```sql
-- Recent errors
SELECT * FROM adf_logs WHERE level = 'error' ORDER BY id DESC LIMIT 20

-- All logs from a specific origin
SELECT * FROM adf_logs WHERE origin LIKE 'agent:Monitor%' ORDER BY id DESC

-- API serving activity
SELECT * FROM adf_logs WHERE event IN ('api_request', 'api_response') ORDER BY id DESC LIMIT 50

-- Logs after a specific ID (for polling)
SELECT * FROM adf_logs WHERE id > 1000 ORDER BY id ASC
```

## Log Schema

The `adf_logs` table has indexes on `level` and `origin` for efficient filtering.

```sql
CREATE TABLE adf_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL DEFAULT 'info',
  origin TEXT,
  event TEXT,
  target TEXT,
  message TEXT NOT NULL,
  data TEXT,
  created_at INTEGER NOT NULL,
  loop TEXT
);
CREATE INDEX idx_adf_logs_level ON adf_logs(level);
CREATE INDEX idx_adf_logs_origin ON adf_logs(origin);
```

## UI

The **Logs** tab in the [Bottom Panel](settings.md#bottom-panel-logs--tasks) provides level and origin filtering, expandable JSON data payloads, and auto-refresh polling. Logs reload automatically when switching between ADF files.
