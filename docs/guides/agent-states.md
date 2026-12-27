---
type: guide
description: The agent state model and how to control it — states, transitions, loop modes, turn tools, and the birth-to-death lifecycle
see_also:
  - creating-agents.md — where start-in state, autostart, and loop mode are configured
---

# Agent States and Lifecycle

An ADF agent is in one of six states. The state decides which events start a turn.

## States

| State | Description | Responds To |
|-------|-------------|-------------|
| **Active** | LLM loop is running | N/A (already processing) |
| **Idle** | Waiting for an event | File changes, messages, direct chats, timers |
| **Hibernate** | Waiting for a timer | Timers only |
| **Suspended** | Blocked by runtime | Owner approval only |
| **Error** | Failed, waiting for recovery | User messages; other triggers as bounded recovery attempts |
| **Off** | Fully stopped | Nothing (manual restart required) |

### Active

The LLM loop is running: the agent processes input, calls tools, and generates responses. The loop runs in no other state.

### Idle

The agent is not running a turn. It wakes for most events: a message from you or another agent, a change of a watched file, or a timer.

### Hibernate

The agent wakes only for timer triggers. Use hibernate for agents that work on a schedule and should not wake for messages or file changes.

Entering hibernate (or off) **drops the queued agent-scope triggers**. They are not delivered on the next wake, and a `trigger.dropped` event is emitted for them.

**Hibernate nudge.** When a hibernating agent has had no trigger for 24 hours, the runtime wakes it with a system timer message that says how long it has been hibernating. Set the interval or turn it off with `limits.hibernate_nudge` (`enabled`, `interval_ms`), in Studio under **Triggers → Hibernate nudge**. It needs the `on_timer` trigger.

### Suspended

The runtime sets this state when an agent reaches its `limits.max_active_turns` limit. The agent cannot resume on its own; the owner has to approve it in a dialog. If the owner doesn't respond within the `limits.suspend_timeout_ms` window (default: 20 minutes), or denies, the agent transitions to `off`. An agent-scope timer that comes due in suspended is held; see [Missed Timers](timers.md#missed-timers).

### Error

The agent encountered a **structural** failure, something wrong with the executor itself, such as a corrupt session, a bad code path, or a tool registry fault. A direct user message always wakes the LLM loop and can recover the agent. Other **agent-scope** triggers (a timer, an inbox or channel message, a file change) wake it only as bounded recovery attempts: none after an auth error, none while a turn still holds the agent, none for an inner loop, and once `recovery.max_attempts` is used up (a trigger attempt counts like a backoff retry), at most one every 30 minutes. A successful turn returns the agent to idle. A timer that is not taken stays due and fires once when the agent can take it. A timer that was already written into the loop while a turn ran, before that turn ended in `error` outside the budget or after an auth error, is read on the agent's next turn and does not itself trigger recovery. A message that is not taken stays unread. Other trigger events that are not taken are dropped, as in any state that blocks them. Triggers that were queued behind a turn that ended in `error` are kept, and run after the agent recovers, possibly much later, with their original payloads. An inner loop in `error` follows the same rule for its own timers. The Timers tab and the Overview show a held timer's countdown to the end of the cooldown, when the next attempt can happen. **System-scope** triggers keep firing: system scope fires in every state except `off`, so lambdas, log handlers, and system timers continue to run in error state. A timer with both scopes waits whole; see [Missed Timers](timers.md#missed-timers).

**What does not trigger error state.** Transient external failures (provider rate limits (429), provider outages (5xx), network timeouts, connection resets) are **operational** failures. The executor returns the agent to `idle` after one. The agent's timers and triggers keep firing, and the next attempt may succeed.

In `error`, agent-scope wakes are limited to the recovery attempts described above. In contrast to `off`, system-scope triggers keep firing (see the gating table in [Triggers](triggers.md#state-gating)) and the agent stays registered on the mesh.

**Provider error logging.** Every transient failure writes to `adf_logs` with:

- `level = "warn"`
- `origin = "executor"`
- `event = "provider_error"`

Structural failures write with `level = "error"`, `event = "turn_error"`. A lambda can read these rows with `db_query` and apply its own retry, fallback-model, or escalation logic.

### Off

Completely stopped. No triggers fire. The agent must be manually restarted. A timer that comes due while the agent is off stays due and fires once after it is started (see [Missed Timers](timers.md#missed-timers)). Use this to fully disable an agent. In ADF Studio this is **Off** in the title bar; on the daemon it is `POST /agents/{id}/stop` (`adf stop <agent>`). Off ends the running turn at once, so no further tool starts, and kills every host shell the agent started.

**What `off` closes.** The runtime unregisters the agent from the mesh, disconnects all MCP servers, stops all channel adapters, closes WebSocket connections, and destroys the code sandbox. Messages addressed to the agent fail to route. A restart establishes these connections again.

A parent can use this to shut down a child: when the parent sends an `OFF` command and the child's system-scope lambda calls `adf.sys_set_state({ state: 'off' })`, the child stops its current turn and stops responding on the mesh. See [Triggers](triggers.md) for a worked example.

`off` is the only state that is **never deferred** to end-of-turn. When `sys_set_state` is called with `off` from a lambda, HIL approval, or any code path, it aborts the in-flight LLM call immediately and clears all pending triggers. Other states (`idle`, `hibernate`) wait for the current turn to complete.

### Setting state from the shell

`adf_shell` exposes the same tool as `state [idle|hibernate|off]`, so a state change can follow other commands in the same tool call:

```bash
meta set status "report shipped" && state idle
```

`state` without an argument prints the current state and uses no tool, so it also works when `sys_set_state` is disabled (setting a state then exits 126). The transition happens after the whole invocation: later commands in the chain still run, so put `state` last. A `state` inside `$(...)` has no effect. `adf sys_set_state '{"state":"idle"}'` does the same as `state idle`.

## State Transitions

```
Who can set each state:

  LLM (via sys_set_state):    idle, hibernate, off
  LLM (via adf_shell):        idle, hibernate, off — `state idle`
  Lambda (via adf.sys_set_state): idle, hibernate, off
  Runtime (automatic):        suspended (on max_active_turns)
                              off (on suspend timeout)
  Owner (human):              active or off (from suspended, via approval dialog)
  Daemon HTTP:                any display state, via POST /agents/:id/state
```

### Setting Display State Over HTTP

The daemon exposes `POST /agents/:id/state` with a body of `{ "state": "idle" | "hibernate" | "off" | ... }` to set the state of a running agent.

Editing the config's `state` field through `PUT /agents/:id/config` does **not** change the state of a running agent. Use `POST /agents/:id/state`, `sys_set_state` from the agent, or Start and Stop in Studio. A save carries the whole config, so applying `state` from it could wake or stop the agent from an old copy. Other saved settings apply to the running agent without a restart, except `compute` (read when the compute environment starts), `start_in_state` and `autostart` (read at a start), and the fields that only describe the file (`id`, `metadata`).

### Wake and Return

When a trigger wakes an agent from idle or hibernate:

1. The runtime records the previous idle state
2. The agent transitions to **active**
3. The LLM loop runs
4. When the loop ends, the agent returns to its **previous idle state**

For example, an idle agent that receives a message becomes active, processes the message, and returns to idle, unless it calls `sys_set_state` to change to another state.

**Crash recovery notice.** If a turn was interrupted by a crash, reload, or hard shutdown, the next load injects a one-time system notice describing the interruption. The notice contains absolute timestamps (when the interrupted turn started, when it last made progress, and the current time) and the elapsed offline time. A normal wake has no injected timestamp.

### Suspension Flow

When an agent reaches its `max_active_turns` limit:

1. Runtime sets state to **suspended**
2. A human-in-the-loop dialog appears: "Resume or shut down?"
3. If the owner approves → back to **active**
4. If the owner denies or the `suspend_timeout_ms` window elapses (default: 20 minutes) → transitions to **off**

The limit is off by default (`max_active_turns: null`). If a workload needs more turns, raise it in the config. The agent can request this with [`sys_update_config`](tools.md#sys_update_config), which needs the owner's approval.

## Loop Modes

The `autonomous` setting controls whether the LLM loop continues after a response without a tool call.

### Interactive Mode (Default)

`autonomous` is `false`. Use this mode for agents that work with people in the chat.

| Behavior | Effect |
|----------|--------|
| Text without a tool call | **Ends the turn** — agent returns to idle |
| `say` tool | Turn continues — used for status updates |
| `ask` tool | **Pauses the loop** — waits for human input, then resumes |
| `sys_set_state` | Ends loop and changes state |
| Hit `max_active_turns` | Agent is suspended |

**Example flow:**

```
Human sends "summarize the data"
  → Agent wakes to active
  → Agent calls say("checking inbox...")
  → Agent calls db_query to fetch results
  → Agent writes "Here's your summary: ..." without a tool call  ← ends the turn
  → Agent returns to idle
```

### Autonomous Mode

`autonomous` is `true`. Use this mode for agents that work without a person in the chat.

| Behavior | Effect |
|----------|--------|
| Text without a tool call | Turn **continues**. After four such responses in a row, the runtime sets the agent to idle and logs `narration_loop_break` |
| `say` tool | Turn continues |
| `ask` tool | **Pauses the loop** — waits for human input, then resumes |
| `sys_set_state` | Ends loop and changes state |
| Hit `max_active_turns` | Agent is suspended |

In autonomous mode, the runtime appends an **Autonomous Mode** section to the system prompt: *"You are in autonomous mode: the runtime continues after text-only responses. Follow your current instructions, including new directions from your principal and the assignment's stopping conditions. Completing a subtask does not end an ongoing assignment."* When `sys_set_state` is enabled and `context.dynamic_instructions.idle_reminder` is on, an **Idle Reminder** section follows it: *"When your current instructions call for stopping and no authorized work remains, call `sys_set_state` with state "idle" to yield."*

#### Messages Sent While the Agent Works

If you send a message while an agent is thinking or running tools (in any mode), the current step is not interrupted. The runtime delivers your message as follows:

- If the agent is in a tool loop, your message (with its attachments) is added as its own message after the current tool results, and the agent reads it before its next step
- If the agent is writing its final reply, your message runs as the next turn as soon as that reply is done
- Several messages are delivered together, in order

If the agent is waiting on you (an approval, a question, or a suspend), your message ends that wait: the turn restarts with your message, and pending tool calls are filled with placeholder results.

#### Interrupting a Turn

To end the running turn and keep the agent on, interrupt it:

| Client | Interrupt |
|---|---|
| ADF Studio | **Stop** next to the composer's send button, or Esc (from an empty composer, or from the loop view when focus is not in another field) |
| Terminal app | Esc, or `/interrupt` |
| CLI | `adf interrupt <agent> [--loop <name>]` |
| Daemon | `POST /agents/{id}/interrupt` (`?loop=<name>` for an inner loop) |

The interrupt applies to one loop (main by default). The runtime:

- cancels the in-flight model request. Text (and thinking) the model had already streamed is kept: it is saved to the loop as the model's own reply, labelled **Interrupted**, and the next model call sees it as what it already said;
- signals the running tools to stop: host `compute_exec` shells are killed with their process tree, `sys_fetch` requests and MCP requests are cancelled. A tool that cannot stop finishes in the background; the turn does not wait for it;
- ends the turn's pending approval, question or suspend with no decision;
- writes an interrupted result for every tool call of the turn that has no result, so the loop never holds a tool call without one;
- writes **Turn interrupted** into the loop, and the loop goes `idle`.

Queued messages are kept and run as the next turn. The agent keeps its mesh registration, MCP servers, adapters, timers and triggers. Approvals raised beside the turn (by a lambda) stay open. To shut the agent down instead, use **Off** (see [Off](#off)).

**Example flow:**

```
Agent wakes from idle (timer trigger, autonomous mode)
  → Agent calls say("checking inbox, processing requests...")
  → Agent calls msg_read → gets 5 messages
  → Agent calls fs_write → updates report
  → Agent writes "Processed 5 messages, report updated"  ← does not end the turn
  → Agent calls sys_set_state("idle")  ← ends loop, back to idle
```

### Choosing a Loop Mode

| Use Case | Recommended Mode |
|----------|-----------------|
| Chat assistant | Interactive |
| Background worker | Autonomous |
| Scheduled reporter | Autonomous |
| Human-supervised agent | Interactive |
| Data processor | Autonomous |

## Turn Tools

Two tools address the user during the LLM loop.

### say(message)

Emit text to the conversation without ending the turn. Use for status updates, intermediate observations, or progress reports.

### ask(questions)

Ask the human one or more questions as a form and block until they submit it. The loop is in `awaiting_ask` until they answer. Then it resumes with Q:/A: pairs. For example, `ask({ questions: [{ question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }, { question: "Anything I should avoid?" }] })` comes back as `Q: Which database?\nA: SQLite\n\nQ: Anything I should avoid?\nA: (skipped)`. See [tools](tools.md#ask).

### Raw Text (No Tool Call)

Text that the LLM writes without a tool call is shown in the conversation. In interactive mode it ends the turn. In autonomous mode the turn continues.

## Agent Lifecycle

### Birth

An agent is created either by a human (through the UI or CLI) or by another agent (via `sys_create_adf`). A parent can give the child credentials through a template, which copies them into the child's `adf_identity` rows. When using template-based creation, the child receives a fresh cryptographic identity (new DID and keypair) while inheriting the template's config, files, and non-signing credentials. The parent's identity (DID or nanoid) is always recorded in the child's `adf_parent_did` metadata for lineage tracking.

If `autostart: true` is set in the agent's config, the agent is started immediately on creation (when created by a parent) and at each start of the daemon. Autostart skips agents with a whole-file password and agents that were not reviewed. See [Autostart](creating-agents.md#autostart).

### Life

The agent processes triggers, exchanges messages with other agents, and updates its files and memory. Events change its state between active and idle.

### Identity Provisioning

The runtime generates the agent's Ed25519 signing keys when the agent is created. The agent's DID is derived from the public key. The config `id` stays a 12-character nanoid and is not the agent's identity.

### Independent resources

For each model call the runtime reads the provider key from the agent's own `adf_identity` row (`provider:<id>:apiKey`). If the file has no key for that provider, the runtime uses its own key for the same provider id. A child created from a template holds copies of the template's credentials, not references to the parent's keys. An agent whose keys were issued to it, or set by its owner, does not depend on its parent to run.

### Losing model access

If the provider key an agent uses is revoked at the provider, its model turns fail. Lambdas, timers and other code-path work keep running, and all data in the file remains readable.
