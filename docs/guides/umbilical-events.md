---
type: reference
description: Reference for every umbilical event type — envelope, per-namespace payloads, and stability tiers
see_also:
  - umbilical.md — how to configure taps and consume the stream
---

# Umbilical Event Taxonomy

Reference for every event type the runtime publishes to the umbilical. Events
flow to agent taps via the per-agent UmbilicalBus and to external `/events`
SSE subscribers via the daemon bus.

Every event has this envelope. It is the same on the per-agent bus, on
the daemon bus, and in the `/events` stream:

```typescript
interface UmbilicalEvent {
  seq: number              // monotonic per-agent (0 when there is no owning agent bus)
  event_type: string       // dotted path, see below
  timestamp: number        // epoch ms
  source: string           // agent:<turn>, lambda:<file>:<fn>, system:<subsystem>
  agent_id?: string | null // owning agent; null for daemon-scope events
  loop?: string            // inner cognition loop that produced it; absent = main / not loop-scoped
  turn_id?: string         // the turn that produced it; absent outside a turn
  payload: Record<string, unknown>
  sig?: string             // reserved: detached signature over the envelope
}
```

`source` is an envelope field on every transport and is not part of `payload`.

`loop` names the inner cognition loop (a side loop declared in
`AgentConfig.loops`, e.g. `consolidator`) whose executor produced the event:
its turns, tool calls, model calls, state changes, HIL requests and asks.
Work a loop's turn causes (a lambda it calls, a tool it runs) inherits the
stamp. It is absent for the main loop and for events that are not
loop-scoped (daemon, adapters, system-scope timers). `agent.state.changed` with a `loop` is that
loop's executor state, not the agent's. `timer.fired` and `trigger.fired`
carry the loop they wake (a timer's `loop`, a trigger target's `loop`), so a
consumer can file a scheduled wake under the side loop it starts.

`turn_id` names the turn whose work produced the event: the `turnId` that
`POST /agents/:id/chat` or `/trigger` answered with (kept when an interrupting
chat is replayed after the turn it cut short), else the runtime's own turn id
(the one in `source: agent:<id>`). Lambdas and tools a turn runs inherit it.
A chat delivered into a turn other than its own (queued behind a busy loop,
see `chat.*` below), and the request of a turn a chat cut short, are listed on
the next non-interrupted `turn.completed` / `agent.error` payload as
`absorbed_turn_ids`.

`GET /events` wraps this envelope in a transport frame carrying a resume
cursor: `{ cursor, event }`. `cursor` is a per-daemon-process counter used only
for `?since=` / `Last-Event-ID` replay (the stream's `stream.hello` epoch says
which process); per-agent order is given by `event.seq`. See
[http-api.md](../daemon/http-api.md#get-events).

## Typed registry

In `src/shared/types/umbilical-events.ts`, `UMBILICAL_EVENT_TYPES` lists every
type the runtime emits, and `isKnownUmbilicalEventType()` also accepts the open
`custom.*` namespace.

The test `tests/unit/umbilical-event-registry.test.ts` fails if a
runtime emit site uses a type that is not in the registry. A tap or stream-binding
filter that names an unknown type causes a warning and no validation error, so that
filters written for newer runtimes still load.

## Stability

Event types labelled **stable** keep their payload
field names and semantics across minor versions. The payload of events labelled
**provisional** may change.

Adding a new field to a stable payload is non-breaking. Removing or renaming
one requires a major version bump in the umbilical contract.

---

## `tool.*` — stable

Every built-in and MCP tool invocation, from every caller.

| Event | Payload |
|---|---|
| `tool.started` | `{ filePath, name, id?, input }` |
| `tool.completed` | `{ filePath, name, id?, result, isError: false }` |
| `tool.failed` | `{ filePath, name, id?, result, isError: true }` |

Emitted from `ToolRegistry.executeTool`, which every caller uses: the LLM tool
loop, sandboxed code (`adf.*`), and the shell pipeline. LLM-driven calls
have `source: "agent:<turn_id>"`, code-driven calls
`source: "lambda:<file>:<fn>"`.

Guarantees:
- Exactly one `tool.started` and exactly one `tool.completed`/`tool.failed`
  per invocation, including unknown tools, schema-validation failures, and
  calls that fail by throwing.
- `id` is the LLM `tool_use.id`. It is absent on code-driven and
  shell-driven calls, which have no such id.
- `input` has the runtime's internal flags (`_authorized`,
  `_protection_override`, `_full`, `_async`) stripped.
- `result.content` is truncated to 16 KB. Read the full output from the loop.
- A protection denial that a human overrides produces two pairs for one
  `tool_use.id`: the denied execution and the approved re-execution.

Tool outcomes the loop synthesizes without ever calling a tool — the `ask`
intercept, a disabled-tool rejection, a HIL denial, and the task reference
returned by an `_async` call — also emit a pair.

## `turn.*` — stable

| Event | Payload |
|---|---|
| `turn.completed` | `{ filePath, content, targetState?, seq?, interrupted?, partial?, absorbed_turn_ids? }` |
| `turn.delta` | `{ kind: 'text' \| 'thinking', text }` — opt-in, see below |

`turn.completed` fires when the LLM loop finishes a turn (end-of-turn signal or
tool-driven stop). `content` is the array of content blocks of the turn's last
model response; it is empty for an interrupted turn.
`interrupted: true` marks a turn a chat or the owner cut short, and
`partial: true` means that the text streamed until then was saved to the loop.
`seq` is the loop row of the response.
`absorbed_turn_ids` lists the chats this turn answered besides its own.

`turn.delta` is off by default because of its volume. Enable it per agent:

```yaml
umbilical:
  stream_deltas: true
```

One event fires per flushed delta batch (not per token), with `text` being the
concatenated deltas in that batch. Adjacent same-kind deltas are coalesced;
mixed `[thinking, text, thinking]` stays three ordered events.

## `chat.*` — stable

| Event | Payload |
|---|---|
| `chat.delivered` | `{ delivery: 'turn_start' \| 'next_step', count, turn_ids }` |
| `chat.discarded` | `{ reason: 'stopped' \| 'off', count, turn_ids, unanswered_turn_ids? }` |

Owner chats that arrive while a loop is busy queue in arrival order, and do
not cut off a working turn. In a tool loop the
queue joins the running turn after the current tool results (`delivery:
'next_step'`, carrying that turn's `turn_id`). Otherwise the oldest queued chat
runs next under its own `turn_id` (a chat to a loop waiting on the owner ends
that wait first). `chat.delivered` fires inside
that turn (carrying its `turn_id`) when the rest of the queue joins it as
consecutive user rows: `turn_ids` are those chats' request ids (`count` also
covers chats sent without one, e.g. from Studio). They complete with the turn
(`absorbed_turn_ids`).

`chat.discarded` fires when a stop, unload or `off` transition drops queued
chats: `turn_ids` were never delivered; `unanswered_turn_ids` were delivered
but their turn was cut off. A System notice quoting the dropped messages is
also written to the loop and `adf_logs` (`chat_discarded`).

## `agent.*` — stable

| Event | Payload |
|---|---|
| `agent.state.changed` | `{ filePath, state, recovery_at? }` |
| `agent.error` | `{ event, filePath?, absorbed_turn_ids? }` |
| `agent.loaded` | `{ filePath, name, handle, autostart }` |
| `agent.unloaded` | `{ filePath }` |
| `agent.recovered` | `{ reason: 'auth', state: 'idle', notice }` |
| `agent.credentials.unlocked` | `{ filePath, reason, adaptersRestarted, mcpRestartNeeded, message }` |

`agent.recovered` fires per loop (`loop` set for side loops) when a
subscription sign-in completes on the daemon (`adf auth login chatgpt|grok`,
loopback or relay) and that loop was in `error` after an auth failure from a
provider of the same type. The loop returns to `idle`; the failed turn is not
re-run — the next trigger works normally. Other error reasons are untouched.

`agent.credentials.unlocked` fires when a loaded agent that was `degraded` on
sealed credential envelopes (`CREDENTIALS_LOCKED`) unlocks without a reload —
on the owner identity becoming ready (`adf identity new|restore|unlock`, or a
phrase Studio put in the shared keychain) or on the daemon's once-a-minute
re-check while any agent is degraded. `degraded` is cleared, adapters that
were held by the locked-credentials stub are restarted, and
`mcpRestartNeeded` names MCP servers with sealed per-agent credentials that
connected without them (restart the agent to reconnect those).

`agent.loaded` / `agent.unloaded` come from the shared lifecycle resource in
`src/main/runtime/umbilical-lifecycle.ts`. `agent.loaded` fires
*after* the agent's umbilical taps register, so a tap sees its own agent's
load event; `agent.unloaded` fires *before* the per-agent bus is destroyed.

## `llm.*` — stable

Every completed model call, including regular turns, compaction calls, and
`adf.model_invoke`.

| Event | Payload |
|---|---|
| `llm.completed` | `{ provider, provider_type?, model, input_tokens, output_tokens, cache_read_tokens?, cache_write_tokens?, reasoning_tokens?, duration_ms, stop_reason, cost_usd?, cost_source?, usage_estimated?, turn_id?, call_source }` |
| `llm.failed` | Same payload, with `stop_reason: "error"` |

`provider` is the key of the provider in Settings (for example `custom:abc123`),
and `provider_type` is its family. `cost_source` is `provider` (reported by the
provider) or `table` (estimated from a price table). `usage_estimated: true` means
that the provider reported no usage and the token counts are estimates.

`call_source` is one of `turn`, `compaction`, `model_invoke`, or another
runtime source label. The event envelope's `source` remains the provenance
that caused the call (`agent:<turn>`, `lambda:<file>:<fn>`, etc.).

## `lambda.*` — stable

Every lambda invocation: WS handlers, sys_lambda, middleware, API routes,
system-scope trigger/timer lambdas, tap lambdas, and the lambdas of owner
commands.

| Event | Payload |
|---|---|
| `lambda.started` | `{ lambda_path, function_name, kind, ...kind-specific }` |
| `lambda.completed` | `{ lambda_path, function_name, kind, duration_ms, ...kind-specific }` |
| `lambda.failed` | `{ lambda_path, function_name, kind, duration_ms?, error, ...kind-specific }` |

`kind` is one of `ws`, `sys_lambda`, `sys_code`, `middleware`, `api_route`,
`system_scope`, `tap`, `owner_command`.

Kind-specific fields:
- `ws` — `connection_id` (only on `lambda.started`)
- `system_scope` — `trigger` (the trigger name that fired this lambda). A
  `lambda.failed` with `dropped: true` means that the queue of the trigger was
  full and the lambda did not run
- `tap` — `tap` (the tap name)
- `owner_command` — `command`, `loop`, `authorized`
- `sys_code` — no `lambda_path` / `function_name`: inline sandboxed code has no
  backing file. Correlate via the enclosing `tool.*` pair for `sys_code`.

## `db.*` — stable

Every read/write through the `db_query` / `db_execute` tools. Sandboxed
`adf.db_query(...)` calls and the SQL commands of the shell use the same tools.
Reads and writes by Studio's table browser and by the runtime itself emit no
event.

| Event | Payload |
|---|---|
| `db.read` | `{ sql, params, row_count }` |
| `db.write` | `{ sql, params, changes }` |

There is no `table` field. To select events of one table, filter by a substring of
the SQL, or parse the SQL in the tap lambda:

```ts
when: "event.payload.sql.includes('local_orders')"
```

## `file.*` — stable

Changes to the agent's `adf_files` table.

| Event | Payload |
|---|---|
| `file.read` | `{ path, bytes }` |
| `file.written` | `{ path, bytes }` |
| `file.deleted` | `{ path }` |

`file.written` and `file.deleted` are emitted from `AdfWorkspace`, so they cover
every writer — the `fs_write`/`fs_delete` tools, shell redirects, and sandboxed
code — including writes to the `README.md` / `document.md` / `mind.md`
aliases.

`file.read` is emitted only by the `fs_read` tool. Reads by the runtime itself
(lambda source loading, prompt file injection) emit no event.

## `message.*` — stable

Inbox and outbox lifecycle.

| Event | Payload |
|---|---|
| `message.received` | `{ message_id, from, content_type, size }` |
| `message.queued` | `{ message_id, to }` |
| `message.sent` | `{ message_id, status_code }` |
| `message.delivery_failed` | `{ message_id, status_code }` |

`message.queued` fires when a message is accepted into the outbox, before any
delivery attempt. `message.sent` fires on terminal success from any transport
(local, WS, HTTP, adapter). `message.delivery_failed` fires on failure.
`status_code` is the HTTP status, and `null` for other transports.

Delivery is attempted once, without retries. The outbox row changes from
`pending` to `delivered` or `failed`; a `failed` message stays failed until
something sends it again. When WS delivery fails, the same attempt continues over
HTTP.

## `trigger.*` — stable

| Event | Payload |
|---|---|
| `trigger.fired` | `{ trigger_type, scope, target_lambda }` |
| `trigger.dropped` | `{ trigger_type?, reason, dropped? }` |

`trigger.dropped` reports a trigger that was discarded before the agent received it.
`reason` is one of:

| `reason` | Meaning |
|---|---|
| `interval` | Dropped by a target's `interval_ms` window |
| `superseded` | A queued `inbox` trigger was replaced by a newer one, or a waiting `file_change` was replaced by a newer change of the same path or was the oldest of more than 64 waiting paths. Owner inbox messages are never evicted |
| `hibernate` | The queued backlog was discarded on a non-idle state transition. Carries `dropped` (how many) instead of `trigger_type` |

## `provider.*` — stable

Automatic recovery from transient provider errors (rate limits, overload, network
failures), governed by `config.recovery`. Enabled by default; auth/billing errors
never retry.

| Event | Payload |
|---|---|
| `provider.retry_scheduled` | `{ attempt, max_attempts, delay_ms, next_retry_at, kind: 'provider' \| 'turn_error' }` |
| `provider.retry_started` | `{ attempt, max_attempts, kind }` |
| `provider.retry_cancelled` | `{ reason: 'superseded' \| 'abort' \| 'hibernate' \| 'state_transition' \| 'disabled' \| 'agent_state' }` |

`retry_cancelled` with `superseded` means fresh work (a user message or new
trigger) started before the backoff elapsed. That turn continues from the same
loop history. `kind: 'turn_error'` marks a retry after a turn error that was not a
provider error.

## `error.*` — stable

Recovery from the terminal `error` state. Non-auth errors (`tool_mismatch`,
`turn_error`) let an agent-scope trigger run as a recovery attempt, within the
`recovery` budget; auth errors stay parked until fixed.

| Event | Payload |
|---|---|
| `error.recovery_trigger` | `{ reason: 'auth' \| 'tool_mismatch' \| 'turn_error', trigger, after_cooldown }` |
| `error.recovery_suppressed` | `{ reason, trigger, attempts, max_attempts }` |

`recovery_trigger` fires when a trigger is spent as a recovery turn; `trigger`
is the event type that woke the agent (`timer`, `inbox`, and so on), and
`after_cooldown` is true when the attempt cap had been hit but the cooldown
window had elapsed. `recovery_suppressed` fires once per error episode when the
budget is spent and the cooldown has not elapsed; `trigger` is `null`. Until a
chat message arrives or the cooldown passes, agent-scope triggers do not run:
a timer stays due and fires on the first tick after the cooldown, a message
stays unread, and other trigger events are dropped.

In `error`, `agent.state.changed` carries `recovery_at`: the earliest time
(epoch ms) a trigger may run as a recovery attempt, `0` when one may start now,
or `null` while none may (an auth error, or a turn still holds the agent). The
event repeats with the same `state` when only `recovery_at` changes: when a turn
takes the agent while it is in `error` (`null`), and when the turn that failed
lets go of it (the new value).

## `timer.*` — stable

| Event | Payload |
|---|---|
| `timer.fired` | `{ timer_id, scope, run_count, scheduled_at }` |

For `scope: 'agent'`, `timer.fired` is emitted once per occurrence, when the
timer is received (its payload is written into the loop). For `scope: 'system'`
it is emitted when the lambda is dispatched.

## `hil.*` — stable

Human-in-the-loop approvals. `request_id` and `task_id` are the same value (the
`adf_tasks` row id) — both are present so consumers can key on either.

| Event | Payload |
|---|---|
| `hil.requested` | `{ request_id, task_id, tool, reason, input, description?, can_always_approve, always_approve_blocked_reason? }` |
| `hil.resolved` | `{ request_id, task_id, approved, feedback?, timed_out?, settled?, orphaned? }` |

`reason` is one of:

| `reason` | Raised by |
|---|---|
| `restricted` | A tool declared `restricted: true` in the agent config |
| `protection` | A data-protection denial (locked file, meta key, or config field) that a human may override |
| `shell_gate` | A tool gated inside a shell pipeline preflight |

`input` has internal flags stripped, same as `tool.*`.

`timed_out: true` marks an auto-deny: no human decided within the timeout.
`approved` is then always `false`. "Approve all" emits one `hil.resolved` per
approved task. It does not include protection overrides, which are approved one by
one.

`settled: true` marks a request that the runtime ended without a decision because
the work it waited on finished (for example an MCP sign-in page). `approved` is
then `false`, and the task is `completed`.

Every `hil.requested` is followed by exactly one `hil.resolved`, including the
non-blocking `_async` approval flows where the request and the resolution are
turns apart.

`orphaned: true` marks an executor-managed `pending_approval` task that a crash or
hard shutdown left open. The next load cancels the task and emits
`hil.resolved { approved: false, orphaned: true }` for the `hil.requested` of the
earlier process.

## `ask.*` — stable

The `ask` tool: the agent asking its human a form of questions and blocking on the answers.

| Event | Payload |
|---|---|
| `ask.requested` | `{ request_id, question, questions }` — `question` is a one-line summary (`Which database? (+1 more)`), `questions` the form |
| `ask.resolved` | `{ request_id, has_response, answered, skipped, response_length, preview? }` |

The event does not contain the full answers. It contains
how many questions were `answered` and `skipped`, `has_response` (any answered),
`response_length` of the Q:/A: text the agent receives (0 when every question
was skipped), and a `preview` of it truncated to 200 characters (absent when
every question was skipped). A two-question
form answered once resolves as `{ answered: 1, skipped: 1, has_response: true,
preview: "Q: Which database?\nA: SQLite\n\nQ: Anything I should avoid?\nA: (skipped)" }`. A tap that needs the whole answer reads it from the loop.

## `suspend.*` — stable

The owner decision raised when an agent hits `limits.max_active_turns`.

| Event | Payload |
|---|---|
| `suspend.requested` | `{ reason }` |
| `suspend.resolved` | `{ resumed, timed_out? }` |

`resumed: true` means resume the agent; `false` means shut down. A suspend that
nobody answers before `limits.suspend_timeout_ms` resolves
`{ resumed: false, timed_out: true }`.

## `config.changed` — stable

Fires whenever the agent config is written back to the workspace.

| Event | Payload |
|---|---|
| `config.changed` | `{ updated_at, changed_keys }` |

`changed_keys` lists the **names** of top-level `AgentConfig` keys whose JSON
representation differs from the previous config (a shallow diff — nested edits
surface as the containing top-level key).

The event does not include values, because the config can contain credentials.

## `context.injected` — stable

Fires when content is injected into the conversation loop out-of-band: a system
prompt refresh, per-turn dynamic instructions, an auto-compaction notice, or an
agent `loop_inject` call.

| Event | Payload |
|---|---|
| `context.injected` | `{ filePath, category?, origin?, key?, delivery?, bytes? }` |

`category` names the kind of injection (`system_prompt`, `dynamic_instructions`,
`System`, or a `loop_inject` category). `bytes` is the UTF-8 size of the injected
text.

The event does not include the injected text, because it can contain the full system
prompt or content supplied by the user.

### Deliberately not on the umbilical

These executor notifications have no umbilical event of their own:

- **`document_updated` / `file_updated`** — covered by
  [`file.written`](#file--stable).
- **`inter_agent_message`** — covered by `message.received` / `message.sent` /
  `message.queued`.
- **`trigger_message`** — the turn it initiates is observable via
  `turn.completed`; message-driven triggers are additionally covered by
  `message.received`.
- **`chat_updated`, `autosaved`, `response_metadata`** — UI-only. Model-call
  metadata (model, token usage, cost) is in `llm.completed`.
- **`tool_call_writing`** — UI-only. The model started to write a tool call, sent
  again once the call names its target; the call itself is in `tool.started`.
- **`text_delta` / `thinking_delta`** — available as `turn.delta` when
  `umbilical.stream_deltas` is on.

## `loop.*` — stable

Conversation-loop lifecycle: compaction, clearing and recovery.

| Event | Payload |
|---|---|
| `loop.compacted` | `{ reason, new_token_count }` |
| `loop.compaction_failed` | `{ reason, trigger }` |
| `loop.compaction_superseded` | `{ reason, detail, new_token_count }` |
| `loop.cleared` | `{ method: 'clear' \| 'replace' \| 'compact' }` |
| `loop.recovered` | `{ reason: 'stale_checkpoint' \| 'malformed_checkpoint' }`, or `{ reason: 'orphaned_tasks', running, awaiting_approval }` |

`loop.compacted` fires after a successful compaction — from the automatic
top-of-loop guard, the pre-flight context guard, or the voluntary `loop_compact`
tool. `reason` is the human-readable trigger.

`loop.compaction_failed` fires when the summarizer call errored or returned no
text. The loop is not compacted: history is preserved, an error note is
appended to the loop, an `adf_logs` row (`event: compaction_failed`) records the
detail, and compaction retries at the next threshold check. `reason` is the
failure detail, `trigger` the compaction trigger (auto / preflight / voluntary).

`loop.compaction_superseded` fires when a compaction finished summarizing but
another turn had already compacted (or cleared) the same loop in the meantime.
The late summary is discarded; the session reloads
from the current loop and `new_token_count` reports the result.
`reason` is the compaction trigger, `detail` says what changed.

`method` of `loop.cleared` is `clear` when all entries were removed, `replace`
when the contents were rewritten (e.g. to remove blocks that a provider does not
accept), and `compact` when a compaction removed the older entries.

`loop.recovered` fires at load time when a durable turn checkpoint was left
`in_progress` by a crash, reload, or hard shutdown. The turn was cut off, and its
trigger is not replayed, because timer and tool side effects could then happen
twice. `reason` is
`stale_checkpoint` (a checkpoint recovered on load) or `malformed_checkpoint` (a
checkpoint that could not be parsed and was discarded).

The same event also fires with `reason: 'orphaned_tasks'` when load-time task
reconciliation closes open rows: `running` tasks of the earlier process
become `failed`, and executor-managed `pending_approval` tasks become
`cancelled`. `running` and `awaiting_approval` are the counts of these tasks.
The event fires only when at least one task was reconciled. (Each cancelled
approval additionally emits its own `hil.resolved { orphaned: true }`.)

## `ws.*` — provisional

WebSocket lifecycle. There are no per-frame events. To observe outbound frames,
filter `tool.completed` with `event.payload.name === 'ws_send'`.

| Event | Payload |
|---|---|
| `ws.opened` | `{ connection_id, direction, remote_did, url_params }` |
| `ws.closed` | `{ connection_id, direction, remote_did, code, reason, duration_ms }` |
| `ws.reconnecting` | `{ config_id, attempt, max_attempts, delay_ms }` |

`ws.reconnecting` fires when a reconnect of an outbound connection is scheduled.

## `binding.*` — provisional

Stream-binding lifecycle, emitted by the stream binding manager with
`source: "system:stream_bind"`.

| Event | Payload |
|---|---|
| `binding.created` | `{ binding_id, a, b, bidirectional, origin, declaration_id, options }` |
| `binding.materialized` | `{ binding_id, declaration_id }` |
| `binding.pending` | `{ binding_id, declaration_id, a, b }` |
| `binding.reconnecting` | `{ binding_id, declaration_id, reason }` |
| `binding.error` | `{ binding_id, endpoint, direction?, error }` |
| `binding.threshold_exceeded` | `{ binding_id, threshold, observed, limit }` |
| `binding.flow_summary` | `{ binding_id, bytes_a_to_b, bytes_b_to_a, frames_dropped, interval_ms, status }` |
| `binding.terminated` | `{ binding_id, reason, origin, declaration_id, bytes_a_to_b, bytes_b_to_a, frames_dropped, duration_ms }` |

Notes:
- `a` / `b` are summarised endpoint descriptors.
- `origin` is `declarative` (from `stream_bindings` in the ADF) or `imperative`
  (from a runtime `stream_bind` call). Only declarative bindings emit
  `binding.materialized`, `binding.pending`, and `binding.reconnecting`.
- `reason` on `binding.terminated` is `manual` (`stream_unbind`),
  `agent_stopped`, `declaration_removed`, `declaration_changed` or
  `permission_revoked` (a config save removed or edited the declaration, or
  the binding is no longer permitted), `threshold_exceeded:<limit>`, or a reason of
  an endpoint (`source_closed`, `target_closed`, `source_process_exit`,
  `target_process_exit`, `source_error`, `target_error`, `write_error`).
  A declarative binding with `reconnect: true` reconnects after
  `threshold_exceeded:<limit>` and after the endpoint reasons.
- `endpoint` on `binding.error` is `'a'` or `'b'`. When writing to that endpoint
  failed, `direction` (`'a_to_b'` or `'b_to_a'`) is also present.
- `threshold` on `binding.threshold_exceeded` names the limit that was reached
  (`max_bytes`, `max_duration_ms`, `idle_timeout_ms`).
- `binding.flow_summary` fires on the `flow_summary_interval_ms` timer — the
  first tick always, later ticks only when bytes, drops or status changed since
  the last summary — and once more immediately before termination.

## `adapter.*` / `mcp.*` — stable

Status and log events of the agent's channel adapters and MCP servers.

| Event | Payload |
|---|---|
| `adapter.status.changed` | `{ filePath, type, status, error }` |
| `adapter.log` | `{ filePath, type, entry }` |
| `mcp.status.changed` | `{ filePath, name, status, error }` |
| `mcp.tools.discovered` | `{ filePath, name, toolCount }` |
| `mcp.log` | `{ filePath, name, entry }` |

## `daemon.*` — stable

Runtime startup events.

| Event | Payload |
|---|---|
| `daemon.started` | `{ host, port, settingsPath }` |
| `daemon.autostart.report` | `{ report }` |

## `custom.*` — agent-defined

Events emitted by agent code via `adf.emit_event`. The `custom.` prefix is
reserved for them: the runtime emits no `custom.*` event, and agent code cannot
emit any other type.

See [umbilical.md](./umbilical.md) for the emission API.

## Reserved types

`umbilical.checkpoint` is in the registry, but the runtime does not emit it. It is
reserved for a signed checkpoint over the agent's event history (see
[../design/sealed-epochs.md](../design/sealed-epochs.md)). A filter can name it
without an unknown-type warning. Its payload is not defined.
