---
type: guide
description: The real-time event stream of an agent's own activity — taps, loop protection, replay, and the durable-tap recipe
see_also:
  - umbilical-events.md — per-type reference for every event taps can receive
---

# The Umbilical

The umbilical is a real-time stream of events describing an agent's own
activity. A **tap** is a lambda that subscribes to the stream and runs for each
matching event.

The runtime emits an event for tool calls, LLM turns, DB reads and writes, file
reads and writes, message delivery, triggers, timers, WS open/close and lambda
invocations. A tap can use the `adf.*` API.

For the full catalog of event types and payload shapes, see
[umbilical-events.md](./umbilical-events.md).

---

## Uses

- **Replication.** Forward every `db.write` against `local_orders`
  to a peer agent. See the recipe below.
- **Tracing.** A tap on `tool.completed` that emits
  `custom.trace.span`. Clients of the daemon's `GET /events` receive it.
- **Usage monitoring.** A tap on `llm.completed` that adds up token
  usage.

---

## Tap configuration

Add `umbilical_taps` to your agent config. A saved change applies to the running agent at once, with no restart: adding the first tap starts tapping, an edit re-registers the taps, removing the last stops it. Events still queued for a tap are dropped when the taps are re-registered; a save that does not change `umbilical_taps` does not affect them.

```jsonc
{
  "umbilical_taps": [
    {
      "name": "order_replicator",
      "lambda": "lib/replicator.ts:onEvent",
      "filter": {
        "event_types": ["db.write"],
        "when": "event.payload.sql.includes('local_orders')"
      }
    }
  ]
}
```

Fields:

| Field | Required | Default | Description |
|---|---|---|---|
| `name` | Yes | — | Unique identifier for this tap |
| `lambda` | Yes | — | `file:function` ref; function runs with event as first arg |
| `filter.event_types` | No | `["*"]` | Exact match or prefix (`"tool.*"`). `"*"` (also as the default) and bare prefixes require `allow_wildcard: true` |
| `filter.when` | No | — | Expression over `event`, see [`when` expressions](#when-expressions) |
| `filter.allow_wildcard` | No | `false` | Permits wildcard filters |
| `exclude_own_origin` | No | `true` | Suppress dispatch when `event.source` equals `"lambda:<this tap's lambda>"` |
| `max_rate_per_sec` | No | `100` | Token-bucket limit; events over it are dropped and logged |

A tap handles one event at a time. Up to 64 further events are queued; events
that arrive while the queue is full are dropped, with an `error` entry
`dispatch_dropped` in the logs.

Each tap has its own sandbox worker, which stays warm between events. The lambda
file runs again for each event, so top-level variables are initialized again
each time. Values stored on `globalThis` can carry over. They are lost when the
worker is removed, which can happen after 5 idle minutes, when the runtime needs
the slot, or on restart. Keep anything that must last in a `local_*` table.

The lambda file is read when the taps are registered. A change to the file
applies when `umbilical_taps` changes or the agent restarts. Authorization is
checked at each event. It applies only while the file is the version that was
read at registration. After you change and authorize the file, restart the agent
to run the new version.

### `when` expressions

`when` is an expression in a subset of JavaScript. An event matches if the
result is truthy. The filter of an `umbilical` stream-binding endpoint uses the
same expressions.

| Supported | |
|---|---|
| Names | `event`, `undefined` |
| Literals | Strings, numbers, `true`, `false`, `null`, arrays |
| Reading | `a.b`, `a?.b`, `a["b"]`, `a[0]`; `length` of strings and arrays |
| Operators | `!`, unary `-`, `typeof`, `===`, `!==`, `==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `\|\|`, `??`, `? :`, `( )` |
| String methods | `startsWith`, `endsWith`, `includes`, `indexOf`, `toLowerCase`, `toUpperCase`, `trim` |
| Array methods | `includes`, `indexOf` |

- Only the data of the event can be read. Every other property is `undefined`.
- Regular expressions, arithmetic, functions and assignments are not supported.
- Lists and objects are not converted to text or numbers. `==` and `!=` compare
  a list or object only with another one, `null` or `undefined`. The arguments
  of methods and the names in `[ ]` are not converted either: the string methods
  take a string to search for, and a position is a number.
- An expression can have at most 4000 characters and 250 levels of nesting. Each
  `||` or `&&` of a chain adds a level.
- An event does not match if the evaluation fails, for example by reading a
  property of `undefined`, by calling a string method on a number or by a
  conversion that is not supported, or if it reads more than 20 million
  characters.

If the expression uses something else, the agent starts without that tap, and
the logs contain an `error` entry `register_failed` with the reason and the
position. A stream binding with such an expression is not opened; the log entry
is `binding.not_readable`.

---

## Lambda contract

```typescript
// lib/replicator.ts
import type { UmbilicalEvent } from '../types'

export async function onEvent(event: UmbilicalEvent): Promise<void> {
  // The filter is applied before the call; only matching events arrive here.
  // globalThis carries over between events while the worker is warm.
  const pending: unknown[] = ((globalThis as any).pending ??= [])
  pending.push(event.payload)
  // ...
}
```

Event shape (the optional fields `agent_id`, `loop` and `turn_id` are described in
[umbilical-events.md](./umbilical-events.md)):

```typescript
interface UmbilicalEvent {
  seq: number              // monotonic per-agent
  event_type: string
  timestamp: number        // epoch ms
  source: string           // agent:<turn>, lambda:<file>:<fn>, system:<subsystem>
  payload: Record<string, unknown>
}
```

---

## Loop protection

Taps that act on events generate new events. Three mechanisms limit
loops:

1. **`exclude_own_origin` (default `true`).** When the tap's own action
   produces an event, the bus suppresses redelivery to the same tap by
   comparing `event.source` to `"lambda:<this tap's lambda>"`.
2. **`max_rate_per_sec` token bucket.** Limits loops over several taps
   (tap A causes an event for tap B, which causes one for tap A) and
   filter mistakes. Events over the limit are dropped and logged.
3. **Wildcard opt-in.** `"*"` or bare-prefix filters (`"tool.*"`) require
   `allow_wildcard: true`. A config without it does not validate.

### Wildcard taps and `lambda.*`

A tap subscribed to `"*"` or `"lambda.*"` matches its own invocation because
tap invocations produce `lambda.started/completed/failed` events.
`exclude_own_origin` suppresses those events. If the tap causes another lambda
to run, that lambda's events match the filter and only the rate limit applies.

Exclude `lambda.*` in the `when` expression:

```jsonc
{
  "name": "universal_observer",
  "lambda": "lib/trace.ts:onEvent",
  "filter": {
    "event_types": ["*"],
    "allow_wildcard": true,
    "when": "!event.event_type.startsWith('lambda.')"
  }
}
```

---

## Custom events

Agent code emits events with `adf.emit_event`:

```typescript
await adf.emit_event({
  event_type: 'custom.signal.regime_change',
  payload: { regime: 'risk_off', confidence: 0.82 }
})
```

The `custom.` prefix is required, so agent code cannot emit an event under a
runtime event type. The runtime sets `source` to `agent:<turn_id>` or
`lambda:<file>:<fn>`, depending on where the code runs.

---

## Replay window

The umbilical is in-memory and best-effort. The **replay window** is an
opt-in, bounded, in-memory ring buffer of recent events. An observer that
reconnects can read the events of a short gap from it.

```jsonc
{
  "umbilical": {
    "log": {
      "enabled": true,
      "max_events": 2000,
      "exclude_types": ["mcp.log"]
    }
  }
}
```

| Field | Default | Description |
|---|---|---|
| `enabled` | `false` | Turns the window on |
| `max_events` | `2000` | Ring capacity. The oldest event is evicted on overflow |
| `exclude_types` | `[]` | Event types to exclude in addition to the built-in exclusions |

`turn.delta` and `binding.flow_summary` are always excluded because of their
volume.

A saved change to `umbilical.log` applies at once: turning it on opens an
empty window, a changed `max_events` or `exclude_types` starts a new empty
window, and turning it off drops the window. A save that leaves
`umbilical.log` unchanged keeps the window.

Payloads whose JSON serialization exceeds **4 KB** are replaced by
`{ "_truncated": true, "preview": "<first ~4000 chars>" }` and flagged
`truncated: true`. This limits the memory that one event uses. Read the full
detail through the other read routes of the daemon API.

### Nothing is persisted

The window is in the memory of the runtime process, keyed by agent id, and is
removed when the agent stops. Nothing is written to the agent's database.

A durable, verifiable event history is not implemented. The design for it is in
[../design/sealed-epochs.md](../design/sealed-epochs.md).

Do not use the window as an audit trail. Audit records are in `adf_audit`.

### Snapshot-then-tail

To observe an agent remotely:

1. **Snapshot** — read state through the existing endpoints:
   `GET /agents/:id/config`, `/loop`, `/files`, `/logs`, `/tasks`, …
2. **Probe and tail** —
   `GET /agents/:id/umbilical/events?since_seq=<n>&limit=<m>`. It answers `200`
   with `{ "events": [], "last_seq": null, "log_enabled": false }` when the
   window is off. `limit` defaults to 500, with a maximum of 2000.
3. Feed `last_seq` back as the next `since_seq`.

**Detecting a gap.** Every response with a non-empty window carries `oldest_seq`.
If `since_seq < oldest_seq - 1`, events between your cursor and the window were
evicted and the response is incomplete. Take a new snapshot.

`seq` is a monotonic per-agent counter that is kept in workspace meta, so it does
not repeat after a restart. The window does not survive an agent restart: handle a
restart like any other gap. Set `max_events` for the longest disconnection you
expect.

Use `GET /events` (SSE) for live events, and the replay window for a short gap in
that stream.

### Not the same as the durable-tap recipe

The recipe below stores events in a `local_*` table. The agent's own lambdas
deliver them, with acks and retries. The replay window is in memory, is managed by
the runtime, and does not keep every event (it is bounded, truncated and filtered).
Do not use it for replication.

---

## Canonical durable-tap recipe — DB replication

The umbilical is best-effort. An event is lost when the rate limit or the
64-event queue of the tap is exceeded, while the agent is not running, or when
the tap handler throws. A tap that needs delivery retries must store the events
itself.

The recipe writes events to a `local_*` table, sends them in a separate
flush lambda, and deletes each row after the send. If the process crashes during
a flush, the remaining rows are sent after the next start.

### Tap 1 — enqueue

```typescript
// lib/replication-queue.ts
export async function enqueue(event: UmbilicalEvent): Promise<void> {
  // One INSERT, so the handler is short. If it fails, the event is lost.
  await adf.db_execute({
    sql: `INSERT INTO local_replication_queue (seq, payload_json, enqueued_at)
          VALUES (?, ?, ?)`,
    params: [event.seq, JSON.stringify(event.payload), Date.now()]
  })
}
```

Config:

```jsonc
{
  "umbilical_taps": [
    {
      "name": "replication_enqueue",
      "lambda": "lib/replication-queue.ts:enqueue",
      "filter": {
        "event_types": ["db.write"],
        "when": "event.payload.sql.includes('local_orders')"
      },
      "max_rate_per_sec": 10000
    }
  ]
}
```

`max_rate_per_sec` is far above the default so that the rate limit does not drop
events. A burst of writes can still exceed the 64-event queue. Search the logs for
`dispatch_dropped` to detect this.

### Table schema

```sql
CREATE TABLE local_replication_queue (
  seq INTEGER PRIMARY KEY,       -- event.seq, monotonic per agent
  payload_json TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  attempt_count INTEGER DEFAULT 0
);
```

`seq` is the primary key. If the same event is enqueued twice, the second INSERT
fails and no duplicate row is stored.

### Flush loop — a second tap on `timer.fired`

```typescript
// lib/replication-flush.ts
export async function flushTick(): Promise<void> {
  const pending = await adf.db_query({
    sql: `SELECT seq, payload_json FROM local_replication_queue
          ORDER BY seq ASC LIMIT 100`
  })
  for (const row of pending) {
    try {
      await adf.ws_send({
        connection_id: PEER_CONN_ID,
        data: JSON.stringify({ seq: row.seq, payload: JSON.parse(row.payload_json) })
      })
      // Ack by delete — if the process crashes before this, the row stays
      // and gets retried on next tick.
      await adf.db_execute({
        sql: `DELETE FROM local_replication_queue WHERE seq = ?`,
        params: [row.seq]
      })
    } catch (err) {
      // Leave the row. Next tick will retry. Consider incrementing
      // attempt_count and dead-lettering beyond a threshold.
      break
    }
  }
}
```

### Behavior after a crash

- When `adf.db_execute` returns, the row is committed to the agent's database.
- The flush tap reads, sends, then deletes. A crash between send and
  delete leaves the row, and the next flush sends it again.
- Each message contains `seq`. The receiver needs a table with `seq` as primary
  key. `INSERT OR IGNORE` then ignores duplicates.
- After a restart the remaining rows are in the table and the next flush sends them.

`tests/integration/umbilical-replication-crash.test.ts` tests the SQL part of this
recipe (queue and ack, a crash between send and delete, duplicate detection by
`seq`). It does not run the umbilical dispatch or a tap.

---

## External forwarding

The daemon publishes every umbilical event on `GET /events` (SSE), for clients
that have the daemon token. To send events to another system, configure a tap that
sends them, for example with `adf.sys_fetch`.

```jsonc
{
  "name": "external_trace",
  "lambda": "lib/forward-external.ts:onEvent",
  "filter": { "event_types": ["tool.*"], "allow_wildcard": true }
}
```

`tool.*` events contain the tool parameters, which may include credentials.
Filter or redact them in the tap.

---

## Relationship to triggers

- **Triggers** run a lambda or start a turn for one category of event
  (`on_inbox`, `on_timer`, `on_file_change`, `on_tool_call`, and others). Each
  trigger type has its own event shape and filters.
- **Umbilical taps** run a lambda for any set of event types. All events have the
  same envelope (`UmbilicalEvent`).

An `on_inbox` trigger and a tap filtered on `message.received` can both react to
an inbound message. Use triggers for agent logic that reacts to one category. Use
taps for observation and forwarding, and when one lambda handles several event
types.
