---
type: guide
description: Event-driven agent activation — trigger types, targets, scopes, filters, timing modifiers, and lambda event payloads
see_also:
  - timers.md — scheduling the events that fire on_timer
  - tasks.md — the task lifecycle behind on_task_* events
---

# Triggers

Triggers define which external events activate an ADF agent. They determine when your agent wakes up and what it responds to.

## Overview

Triggers are organized by **event type**. Each trigger has an array of **targets** that define how to respond. Each target specifies an execution scope, optional filters, and an optional timing modifier.

There are eleven trigger types and two execution scopes:

### Trigger Types

| Trigger | Event |
|---------|-------|
| `on_startup` | The agent finishes loading (fires once at boot) |
| `on_inbox` | A message arrives in the agent's inbox |
| `on_outbox` | A message is sent from the agent's outbox |
| `on_file_change` | A watched file is modified |
| `on_chat` | Human sends a chat message in the Loops panel |
| `on_timer` | A scheduled timer fires |
| `on_tool_call` | A matching tool is called during the LLM loop (observational, post-execution) |
| `on_task_create` | A task is created (HIL approval, async dispatch) |
| `on_task_complete` | A matching async task completes |
| `on_logs` | A matching log entry is written to `adf_logs` |
| `on_llm_call` | An LLM request is made (filterable by `provider` and `source`) |

### Execution Scopes

| Scope | Description |
|-------|-------------|
| `system` | Runs a lambda function or a shell command, without an LLM call. Fires in all states except `off`. Requires a `lambda` or `command` field. |
| `agent` | Starts a turn in the LLM loop. Gated by the agent's current state. |

**Self-generated file events are suppressed by default.** Writes made by an agent turn or one of its lambdas do not fire `on_file_change` unless that target explicitly sets `filter.include_self: true`. This prevents an agent from repeatedly waking itself by writing a watched file. Studio edits, uploads, imports, transfers, deletes, and renames still fire normally.

## Configuration

Triggers are configured in the `triggers` section of the agent config, organized by event type. Each trigger type has an `enabled` flag and an array of `targets`. In dot-path form these are `triggers.<type>.enabled` and `triggers.<type>.targets` (an array):

```json
{
  "triggers": {
    "on_inbox": {
      "enabled": true,
      "targets": [
        { "scope": "agent", "interval_ms": 30000 }
      ]
    },
    "on_file_change": {
      "enabled": true,
      "targets": [
        { "scope": "agent", "filter": { "watch": "README.md" }, "debounce_ms": 2000 }
      ]
    },
    "on_chat": {
      "enabled": true,
      "targets": [
        { "scope": "agent" }
      ]
    },
    "on_timer": {
      "enabled": true,
      "targets": [
        { "scope": "system" },
        { "scope": "agent" }
      ]
    },
    "on_outbox": { "enabled": false, "targets": [] },
    "on_tool_call": { "enabled": false, "targets": [] },
    "on_task_complete": { "enabled": false, "targets": [] },
    "on_logs": { "enabled": false, "targets": [] }
  }
}
```

A trigger can have **multiple targets**, each with its own scope, filter, and timing. For example, `on_timer` above fires in both system and agent scope.

To add a target from the loop, append to the array — e.g. `sys_update_config({ path: "triggers.on_inbox.targets", action: "append", value: { "scope": "agent", "interval_ms": 30000 } })`. Config writes from the LLM loop are HIL-gated; see [sys_update_config](tools.md#sys_update_config) for the full contract.

## Targets

Each target in a trigger's `targets` array has these fields:

| Field | Required | Description |
|-------|----------|-------------|
| `scope` | Yes | `system` or `agent` |
| `filter` | No | Event-specific filter (see [Filters](#filters)) |
| `lambda` | No | System scope only: script entry point (`"path/file.ts:functionName"`) or shell script path (`"jobs/task.sh"`) |
| `command` | No | System scope only: shell command to run when the target fires |
| `warm` | No | System scope only: whether to warm-start the lambda |
| `debounce_ms` | No | Timing modifier (mutually exclusive) |
| `interval_ms` | No | Timing modifier (mutually exclusive) |
| `batch_ms` | No | Timing modifier (mutually exclusive) |
| `batch_count` | No | Fire batch early when N events accumulate (requires `batch_ms`) |
| `loop` | No | Agent scope only: which [inner loop](inner-loops.md) this target wakes (default: `main`) |

Only **one** timing modifier is allowed per target. `batch_count` is an optional companion to `batch_ms`.

**Target loop.** An agent can run several named loops ([Inner Loops](inner-loops.md)). A target may name which one it wakes with `target.loop`; an absent `loop` means `main`. The field is **agent-scope only**: a `system`-scope target runs its lambda or command through the agent-wide system handler, under `main`'s authority, and wakes no loop. A `loop` on a system-scope target is **ignored**. To run a lambda and also wake a loop, add two targets: one `system`, one `agent` with the `loop`.

## System scope execution limits

System-scope lambdas run under a timeout and a concurrency cap. Both are
determined by the trigger type and cannot be configured per target.

| Trigger | Timeout | Concurrent dispatches |
|---------|---------|-----------------------|
| `on_llm_call`, `on_tool_call`, `on_logs`, `on_file_change` | 30 s, or `limits.execution_timeout_ms` if that is smaller | 1 (strictly serialized) |
| `on_timer`, `on_startup`, `on_inbox`, `on_outbox`, `on_task_create`, `on_task_complete`, `on_chat` | `limits.execution_timeout_ms` | 4 |

The first group fires once per model call, tool call, log row or file write, so
a single burst can produce hundreds of dispatches. These lambdas usually read
and rewrite the same rows. Running them one at a time prevents lost updates and
limits the number of workers. The 30 s timeout stops a lambda that hangs.

The second group can run for minutes, so it uses the agent-wide execution limit.

Concurrency is tracked per **trigger type + executable** (the lambda path, or
the command string). Two different lambdas do not limit each other, and the
same lambda under two different triggers has two independent lanes. Several
timers that use the same lambda share one lane. Beyond the
concurrency cap, up to 64 dispatches wait; past that a dispatch is dropped,
recorded in `adf_logs` at `error` level, and reported to the host as a failed
trigger. If the dropped dispatch was the last run of a system-scope timer, the
timer is restored and fires again. A recurring timer continues with its next
scheduled run.

Shell targets (`command`, or a `.sh` lambda) have no timeout. The concurrency
cap applies to them as to any other target.

## Filters

Filters narrow when a target fires. Available filter fields depend on the trigger type:

| Trigger | Filter Fields | Description |
|---------|---------------|-------------|
| `on_inbox` | `source`, `sender` | Filter by message source (e.g., `mesh`, `telegram`) or sender DID |
| `on_outbox` | `to` | Filter by recipient DID |
| `on_file_change` | `watch`, `include_self` | `watch` is a glob pattern for file paths (e.g., `README.md`, `data/*`). The exact filters `README.md` and `document.md` both match the primary document, whichever name it is stored under. Set `include_self: true` only for workflows that intentionally react to their own writes. Payload includes a unified diff when available. |
| `on_tool_call` | `tools` | Array of tool name glob patterns (e.g., `["fs_*", "msg_send"]`) |
| `on_task_create` | `tools` | Array of tool name glob patterns |
| `on_task_complete` | `tools`, `status` | Tool name globs and/or task status |
| `on_logs` | `level`, `origin`, `event` | Level array (e.g., `["error"]`), origin/event glob arrays |
| `on_llm_call` | `provider`, `source` | `provider` is an array of provider ids as stored in the settings (e.g., `custom:abc123`), not display names; `source` is an array of call origins (`turn`, `compaction`, `model_invoke`). The event matches when its value is in the array. |
| `on_chat` | — | No filters available |
| `on_timer` | — | No filters available |
| `on_startup` | — | No filters available |

### Filter Examples

```json
// Only fire when inbox receives a Telegram message
{ "scope": "agent", "filter": { "source": "telegram" } }

// Only fire when a specific sender messages
{ "scope": "agent", "filter": { "sender": "did:key:z6Mk..." } }

// Only fire when README.md changes
{ "scope": "agent", "filter": { "watch": "README.md" }, "debounce_ms": 2000 }

// Reconcile a skill catalog after the agent installs or updates a skill.
// Self-generated file changes are otherwise suppressed.
{
  "scope": "system",
  "lambda": "lib/skill-indexer.ts:refresh",
  "filter": { "watch": "skills/*", "include_self": true },
  "debounce_ms": 250
}

// Fire when any filesystem tool is called
{ "scope": "system", "lambda": "lib/observer.ts:onToolCall", "filter": { "tools": ["fs_*"] } }

// Fire on error logs from serving or lambda origins
{ "scope": "system", "lambda": "lib/alerter.ts:onError", "filter": { "level": ["error"], "origin": ["serving", "lambda*"] } }
```

## Timing Modifiers

Each target can use **zero or one** timing modifier. They are mutually exclusive.

### No Modifier (Immediate)

Fire immediately on each event. This is the default when no timing field is specified.

### Debounce

Reset a timer on each new event. Fire once when no events arrive for the specified duration. Use it to wait until a user has stopped editing.

```json
{ "scope": "agent", "debounce_ms": 2000 }
```

**Example:** With `debounce_ms: 2000` on `on_file_change`, if the user makes edits at 0ms, 500ms, and 1500ms, the trigger fires at 3500ms (1500ms + 2000ms wait).

If several files change in the window, an agent target receives the newest change of each path, at most 64 paths. A system target receives only the last change.

### Interval

Rate-limit by dropping events that arrive within the interval window.

```json
{ "scope": "agent", "interval_ms": 30000 }
```

**Example:** With `interval_ms: 30000`, the trigger fires at most once every 30 seconds.

**Note:** For `on_inbox`, interval behaves differently — the first event **delays** emission (starts a timer), and subsequent events during the window are absorbed. This batches rapid inbox updates into periodic summaries.

### Batch

Start a timer on the first event. Collect all events during the window. Fire once when the timer expires or when `batch_count` events accumulate, whichever comes first.

```json
{ "scope": "agent", "batch_ms": 5000, "batch_count": 100 }
```

**Example:** Fire after 5 seconds or after 100 events, whichever comes first. If `batch_count` is omitted, the batch fires only when the time window expires.

A system-scope lambda on a batched target runs once per batch. If the batch has two or more events, `event.data` is an array with the `data` object of each event. If it has one event, `event.data` is that event's `data` object.

## on_file_change Payload

When `on_file_change` fires, the trigger payload includes a **unified diff** between the previous file content and the new content (with 3-line context hunks). This allows targets to see exactly what changed without receiving the full file.

```
--- a/README.md
+++ b/README.md
@@ -5,3 +5,4 @@
 Some existing content
 More content here
+A newly added line
 Trailing content
```

`diff` is `null` when the previous content is unavailable, when the old and new versions together have more than 10,000 lines, or when the changed region is too large (old lines multiplied by new lines exceeds 1,000,000). The diff is available as `event.data.diff` in lambda event objects.

The event envelope's `source` identifies the mutation origin, such as `agent:<turn-id>`, `lambda:<path>:<function>`, or a host/daemon origin like `system:runtime-api` (or `system:unknown` for an operation without an execution context). Only `agent:*` and `lambda:*` writes count as self-generated and are suppressed unless a target sets `filter.include_self: true`; host/daemon writes (`system:*`, e.g. `system:runtime-api`) are never self-generated and always fire. A system lambda is never re-dispatched for a file change it caused itself, even when `include_self` is enabled. Keep self-watching agent targets narrow and idempotent: an agent-scope target can intentionally react to its own write, then make another write in the resulting turn.

## Scope Rules

### System Scope

System scope targets execute **lambda functions** from the agent's file store. Each target specifies a `lambda` field pointing to a script entry point (e.g., `"lib/router.ts:onMessage"`). The lambda receives a rich event object with access to `adf.*` methods via the sandbox RPC bridge.

Key behaviors:

- **Not gated by agent state** — fires in all states except `off`
- Skipped with a warning in `adf_logs` when no lambda or command is specified
- No LLM call is made
- Used for infrastructure tasks: routing, logging, archiving
- All system-scope executions are logged to `adf_logs`

#### Shell Targets

System targets can run shell code instead of a JS/TS lambda:

- `lambda: "jobs/task.sh"` — runs the script headlessly through the shell runner (no JS shim)
- `command: "<shell command>"` — runs a one-line shell command

Shell targets receive event context as **environment variables** (`$EVENT_TYPE`, `$MSG_ID`, `$TIMER_ID`, `$TIMER_PAYLOAD`, ...) rather than an event object argument. `.ts:function` lambdas still receive the event object described below.

#### Cold vs. Warm Execution

By default, lambdas use **cold execution** — the sandbox worker is created, the lambda runs, and the worker is destroyed. No state is shared between runs. Each run has startup overhead.

Set `warm: true` on a target to use **warm execution** — the worker stays alive between invocations. This is faster for frequently-firing triggers (e.g., timers polling every few seconds) but uses more memory.

```json
{
  "scope": "system",
  "lambda": "lib/router.ts:onMessage",
  "warm": true
}
```

#### Lambda Event Object

Lambda functions receive an `AdfEvent`, a typed envelope with event-specific `data`. Event data uses the row types of the tables that hold inbox messages, timers, tasks and logs.

##### Envelope Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique event ID |
| `type` | string | Event type: `"inbox"`, `"outbox"`, `"file_change"`, `"chat"`, `"timer"`, `"tool_call"`, `"task_create"`, `"task_complete"`, `"log_entry"`, `"llm_call"`, `"startup"` |
| `source` | string | Event origin: `"agent:<agent name>"` for most events, `"adapter:<source>"` for inbox events, `"system"` for chat events. File changes use the mutation origin described in [on_file_change Payload](#on_file_change-payload). |
| `time` | string | ISO 8601 timestamp |
| `data` | object | Event-specific payload (typed by `type`; `undefined` for `startup`) |

##### on_inbox — `event.data.message: InboxMessage`

Key fields: `from`, `content`, `id`, `parent_id`, `thread_id`, `source`, `source_context`, `attachments`, `received_at`, `status`.

##### on_outbox — `event.data.message: OutboxMessage`

Fields: `from` (the agent's name), `to`, `content`, `created_at`, `status` (`"pending"`). `id` is an empty string.

##### on_file_change — `event.data: FileChangeEventData`

| Field | Type | Description |
|-------|------|-------------|
| `path` | string | File path |
| `operation` | string | `"created"`, `"modified"`, or `"deleted"` |
| `mime_type` | string \| null | MIME type |
| `size` | number | File size in bytes |
| `protection` | string | `"none"`, `"no_delete"`, or `"read_only"` |
| `authorized` | boolean | Whether the file is authorized |
| `created_at`, `updated_at` | string | File timestamps |
| `diff` | string \| null | Unified diff, or `null` (see [on_file_change Payload](#on_file_change-payload)) |

The content is not included. Call `adf.fs_read({ path })` if needed.

##### on_chat — `event.data.message: LoopEntry`

Same shape as loop row. Contains `content_json` array with text blocks.

##### on_timer — `event.data.timer: Timer`

The timer row. Key fields: `id`, `schedule`, `payload`, `scope`, `run_count`, `created_at`.

See [Timers > Timer Lambda Execution](timers.md#timer-lambda-execution) for more on timer events.

##### on_tool_call — `event.data: ToolCallEventData`

**Observational hook** — fires AFTER the tool executes (or after HIL denial). Does not block execution or create tasks. Use for logging, metrics, or context injection.

The same order applies to tools called through `adf_shell`: the command runs, then the trigger fires. To require approval before a tool call, mark the tool `restricted: true`.

| Field | Type | Description |
|-------|------|-------------|
| `toolName` | string | Name of the tool that was called |
| `args` | object | Tool arguments (parsed from JSON). For a shell-driven call this is `{ command, intercepted_by }`, where `command` is the command line |
| `origin` | string | Call origin: `"agent:<agent name>:<agent id>"` |

##### on_task_create — `event.data.task: TaskEntry`

Fires when a task is created (HIL approval, async dispatch). Same shape as task row. Key fields: `id`, `tool`, `args`, `status`, `origin`, `requires_authorization`, `approval_meta` (`reason`: `restricted` or `protection`).

Use this to notify the owner, another agent or a webhook that a HIL task is waiting. Resolving tasks from a chat channel has extra requirements; see [Tasks: Routing approvals outside Studio](tasks.md#routing-approvals-outside-studio).

##### on_task_complete — `event.data.task: TaskEntry`

Same shape as task row. Key fields: `id`, `tool`, `args`, `status`, `result`, `error`, `created_at`, `completed_at`, `origin`.

##### on_logs — `event.data.entry: AdfLogEntry`

Same shape as log row. Key fields: `level`, `origin`, `event`, `target`, `message`, `data`, `created_at`.

**Anti-recursion:** Entries the runtime writes about an `on_logs` dispatch do not re-fire the trigger. See [Anti-Recursion](logging.md#anti-recursion).

##### on_llm_call — `event.data: LlmCallEventData`

Key fields: `source` (`"turn"`, `"compaction"` or `"model_invoke"`), `provider` (provider id from the settings), `provider_type`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `duration_ms`, `stop_reason`, `cost_usd`, `turn_id`. The cache, reasoning, cost and turn fields are optional.

##### Accessing the adf API

Lambda functions have full access to the [`adf` proxy object](adf-object.md) for calling tools, invoking the model, and running other lambdas. All code runs in the [sandbox environment](code-execution.md).

```javascript
// lib/router.ts — Inbox router lambda
export async function onMessage(event) {
  const { from, content, id, source_context } = event.data.message

  if (source_context?.intent === 'urgent') {
    await adf.msg_send({ parent_id: id, content: `Acknowledged urgent message from ${from}` })
  } else {
    await adf.db_execute({
      sql: 'INSERT INTO local_inbox_log (sender, message, ts) VALUES (?, ?, ?)',
      params: [from, content, Date.now()]
    })
  }
}
```

#### Agent Scope — No Event Object

Agent scope targets do **not** receive the event object directly. Instead, the LLM receives a formatted trigger message as context when the loop wakes. For `on_inbox`, agent scope gets an **inbox summary** (message counts by sender and source) rather than individual message payloads — the agent then uses `msg_read` to fetch messages.

### Agent Scope

Agent scope wakes the LLM loop, transitioning the agent to the active state.

Key behaviors:

- **Gated by current state** — only fires when the state allows it
- Each activation uses LLM tokens
- Used for tasks that need a model decision

### State Gating

| Current State | System Scope | Agent Scope |
|---------------|-------------|-------------|
| **Active** | Fires | Queued, runs at the turn boundary |
| **Idle** | Fires | Fires |
| **Hibernate** | Fires | `on_timer` only |
| **Suspended** | Fires | No |
| **Error** | Fires | Recovery attempts only ([Agent States](agent-states.md#error)) |
| **Off** | No | No |

System scope fires in every state except `off`, including `error` and `suspended`.

An agent-scope timer that fires while the agent is active is not queued: its payload is written into the loop and read at the next model step ([Timer Lifecycle](timers.md#timer-lifecycle)).

An agent-scope trigger that arrives while a turn is running (a task completing, a message) is queued and runs as the next turn once the current one ends. The agent's own activity never wakes it this way: while it is working, `on_llm_call`, `on_tool_call`, `on_logs`, `on_outbox`, `on_task_create` and its own file writes do not fire agent scope.

### Firing Order

Both scopes operate independently. When both fire for the same event:

1. Targets with a timing modifier fire when their own delay ends
2. Targets without a timing modifier fire in the order of the `targets` array

## on_inbox Behavior

When `on_inbox` fires, the agent receives an **inbox summary** instead of raw message payloads. The summary includes:

```json
{
  "total": 17,
  "unread": 5,
  "read": 10,
  "archived": 2,
  "unread_by_sender": { "monitor": 3, "telegram:12345": 2 },
  "unread_by_source": { "mesh": 3, "telegram": 2 },
  "oldest_unread_timestamp": 1707000000000
}
```

The agent then uses `msg_read` to fetch and process individual messages. Message content is therefore not part of the trigger context.

## Timer + Trigger Interaction

A timer runs only when two conditions are met:

1. The `on_timer` trigger must be enabled
2. The timer's `scope` field must include a matching scope from the trigger's targets

Disable the `on_timer` trigger to stop all timers from running without deleting them. A timer that comes due while `on_timer` is disabled is settled without running, so a one-shot timer expires.

**Example:** A timer with `scope: ["system", "agent"]` will:
- Fire in system scope only if `on_timer` has a target with `scope: "system"`
- Fire in agent scope only if `on_timer` has a target with `scope: "agent"`

## Hibernate Nudge

While an agent is hibernating, agent-scope triggers are suppressed (only `on_timer` reaches the loop). The evaluator wakes a hibernating agent periodically with a **hibernate nudge**, configured under `limits.hibernate_nudge`:

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Whether the nudge fires at all |
| `interval_ms` | `86400000` (24h) | Idle interval before a nudge fires |

Requirements for a nudge to fire: the agent is in `hibernate`, `hibernate_nudge.enabled` is true, and `on_timer` is enabled. After `interval_ms` elapses with no trigger activity, the evaluator synthesizes an **agent-scope timer event** with a synthetic timer (`timer.id = -1`) whose payload reads *"You have been hibernating for N hours without any triggers…"*, prompting the agent to confirm hibernation, take action, or set a timer. The nudge is polled on the same 5s timer tick.

## Injecting Events Directly (`POST /agents/:id/trigger`)

The daemon endpoint `POST /agents/:id/trigger` dispatches an event directly to a running agent and bypasses the trigger evaluator: the trigger's `enabled` flag, targets, filters and state gating are not applied. The request itself names the `scope` (default `agent`) and, optionally, `lambda`, `command`, `warm` and `loop`. The endpoint is intended for tools and tests. To verify that a trigger's `enabled`/`filter`/`scope`/state gating behaves as configured, drive the real source event (write the watched file, send the inbox message, etc.) rather than calling this endpoint.

## Deduplication

While a turn is running, agent-scope triggers wait in a queue. For two trigger types the queue removes entries that a newer one replaces:

- **`on_file_change`** — File changes that wait during a turn are delivered in one turn, with the newest change of each path. At most 64 paths wait; beyond that the oldest is dropped
- **`on_inbox`** — A newer inbox notification replaces the queued one. Messages from the owner are not replaced. A queued notification is skipped if no unread messages remain when it runs.

## Common Patterns

### Responsive Chat Agent

Agent wakes on direct messages and chat, processes on arrival:

```json
{
  "on_chat": {
    "enabled": true,
    "targets": [{ "scope": "agent" }]
  },
  "on_inbox": {
    "enabled": true,
    "targets": [{ "scope": "agent", "interval_ms": 30000 }]
  }
}
```

### Document Auto-Processor

Agent reacts to document edits with a debounce to avoid reacting to every keystroke:

```json
{
  "on_file_change": {
    "enabled": true,
    "targets": [
      { "scope": "agent", "filter": { "watch": "README.md" }, "debounce_ms": 3000 }
    ]
  }
}
```

### Message Router (System Scope Only)

Script handles incoming messages without waking the LLM:

```json
{
  "on_inbox": {
    "enabled": true,
    "targets": [
      { "scope": "system", "lambda": "lib/router.ts:onMessage" }
    ]
  }
}
```

### Scheduled Worker

Agent only activates on timer, ignores everything else:

```json
{
  "on_timer": {
    "enabled": true,
    "targets": [
      { "scope": "system" },
      { "scope": "agent" }
    ]
  },
  "on_chat": { "enabled": false, "targets": [] },
  "on_inbox": { "enabled": false, "targets": [] },
  "on_file_change": { "enabled": false, "targets": [] }
}
```

### Telegram-Only Inbox Handler

Agent only processes Telegram messages, ignores mesh messages:

```json
{
  "on_inbox": {
    "enabled": true,
    "targets": [
      { "scope": "agent", "filter": { "source": "telegram" }, "interval_ms": 10000 }
    ]
  }
}
```

### Tool Call Observer

System script logs every filesystem tool call (observational — does not block):

```json
{
  "on_tool_call": {
    "enabled": true,
    "targets": [
      { "scope": "system", "filter": { "tools": ["fs_*"] }, "lambda": "lib/observer.ts:onToolCall" }
    ]
  }
}
```

### HIL Approval Notifications via Telegram

Mark the tool as restricted (which derives HIL for LLM loop calls), then use `on_task_create` to tell the owner on Telegram that an approval is waiting. The owner decides in Studio. Note that `restricted` and `locked` are owner-only — an agent's `sys_update_config` write touching them is hard-denied (no HIL prompt); only owners set these:

```json
{
  "tools": [{ "name": "fs_write", "enabled": true, "restricted": true }],
  "triggers": {
    "on_task_create": {
      "enabled": true,
      "targets": [{
        "scope": "system",
        "lambda": "lib/hil/dispatcher.ts:onTaskCreate",
        "filter": { "tools": ["*"] }
      }]
    }
  }
}
```

```javascript
// lib/hil/dispatcher.ts — notification only; decisions stay in Studio
export async function onTaskCreate(event) {
  const { task } = event.data;
  if (!task.requires_authorization || task.status !== 'pending_approval') return;
  // Protection overrides (and anything without reason 'restricted') stay Studio-only.
  if (task.approval_meta?.reason !== 'restricted') return;

  await adf.msg_send({
    recipient: "telegram:123456789",   // the owner's numeric user ID (private chat)
    // Never put task.args here: they can hold file contents, commands or secrets.
    content: `Approval pending: task ${task.id} (${task.tool}). Open Studio to review and decide.`,
    subject: `task:${task.id}`
  });
}
```

Do not resolve tasks from Telegram replies with a handler that matches on the subject or task ID: anyone who can message the bot, or the agent itself, can produce matching text. Reply-based approval needs privacy, sender binding, request binding, expiry and Studio-only protection overrides; the requirements are listed in [Tasks: Routing approvals outside Studio](tasks.md#routing-approvals-outside-studio). A Telegram remote-approval skill implementing them is an experimental review candidate. It is not shipped with ADF and has not been validated against live Telegram.

### Error Alerter

System lambda fires on error logs, with up to 10 entries per batch:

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

### Parent-Controlled Remote Shutdown

System-scope lambdas can call `adf.sys_set_state({ state: 'off' })` to stop the agent immediately. The child aborts any in-flight LLM call, unregisters from the mesh, disconnects MCP servers, and stops channel adapters. A parent agent can use this to disable a child remotely. The lambda must check that the message signature was verified (`meta.message_verified`) and that `from` is the parent's DID.

**Child's `on_inbox` trigger:**

```json
{
  "on_inbox": {
    "enabled": true,
    "targets": [
      { "scope": "system", "lambda": "lib/control.js:handleParentControl" },
      { "scope": "agent" }
    ]
  }
}
```

**Child's `lib/control.js` (marked as authorized):**

```javascript
export async function handleParentControl(event = {}) {
  // `from` identifies the sender only when the message signature was verified
  if (event?.data?.message?.meta?.message_verified !== true) return { acted: false, reason: 'not_verified' }

  const sender = event?.data?.message?.from || ''
  const subject = event?.data?.message?.subject || ''
  const content = (event?.data?.message?.content || '').trim()

  const trustedParentDid = (await adf.sys_get_meta({ key: 'adf_parent_did' })) || ''
  if (sender !== trustedParentDid) return { acted: false, reason: 'sender_mismatch' }
  if (subject !== 'ADF_CONTROL') return { acted: false, reason: 'subject_mismatch' }
  if (content !== 'OFF') return { acted: false, reason: 'content_mismatch' }

  // Aborts the in-flight LLM call and tears down mesh, MCP and adapters.
  await adf.sys_set_state({ state: 'off' })
  return { acted: true }
}
```

The `sys_set_state({ state: 'off' })` call:
- Takes effect immediately, also during a turn. The LLM request is aborted and all pending triggers are cleared.
- Tears down the agent. The child is not reachable on the mesh afterwards.
- Works the same for foreground and background agents.

Set `protection: 'read_only'` on `control.js` so that the agent cannot change or delete it. Because the file is authorized, it can call restricted methods if needed. See [Authorized Code](authorized-code.md) for the security model.

## Defaults

New agents come with these trigger defaults:

| Trigger | Default |
|---------|---------|
| `on_inbox` | Enabled, agent scope, **no** timing modifier (fires immediately on each inbox event) |
| `on_file_change` | Enabled, agent scope watching `README.*` with `debounce_ms: 2000` |
| `on_chat` | Enabled, agent scope |
| `on_timer` | Enabled, both system and agent scope |
| `on_task_complete` | **Enabled**, agent scope |
| `on_outbox` | Disabled |
| `on_tool_call` | Disabled |
| `on_task_create` | Disabled |
| `on_logs` | Disabled |
| `on_startup` | Disabled |
| `on_llm_call` | Disabled |
