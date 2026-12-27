---
type: guide
description: Deferred and asynchronous tool executions in adf_tasks — creation paths, statuses, querying, and resolution
see_also:
  - triggers.md — reacting to on_task_create / on_task_complete
  - authorized-code.md — task-level authorization for approvals
---

# Tasks

Tasks track deferred and asynchronous tool executions. When a tool call requires approval (HIL via `restricted`) or is executed asynchronously, the runtime creates a task entry in `adf_tasks` that records the tool name, arguments, status, and eventual result.

## When Tasks Are Created

Tasks are created in three scenarios:

### 1. Restricted Tools from the LLM Loop (HIL)

Tools configured with `enabled: true` and `restricted: true` create a task with `pending_approval` status and `requires_authorization: true` when called from the LLM loop. The agent's turn blocks until the task is resolved (approved or denied).

The task can be resolved by:
- **UI approval dialog / HTTP** — the owner clicks approve/deny in the Studio UI, or a client calls the daemon endpoint `POST /agents/:id/tasks/:taskId/resolve`
- **`on_task_create` trigger lambda** — notifies or routes to an external approval system (Telegram, multi-agent vote, etc.); only owner-authorized code can then call `task_resolve`. See [Routing approvals outside Studio](#routing-approvals-outside-studio) before resolving tasks from a chat channel.
- **`task_resolve` from code** — any authorized lambda can approve or deny; unauthorized code (including the agent's own `sys_code`) can only deny. A task that starts a program on the owner's computer (`approval_meta.protection.kind` is `host_process`) can be approved only by the owner; from code, approval returns `OWNER_APPROVAL_REQUIRED`

The resolve endpoint returns **404** for an unknown task id and **409** when the task is not in a resolvable status — only `pending` and `pending_approval` rows can be resolved. A task already swept to a terminal status by orphan reconciliation therefore returns 409.

When a blocking (synchronous) HIL task is denied, the agent receives the rejection as the error result of the tool call. When an async (`_async: true`) HIL task is denied, the agent has no open tool call for it, and the outcome is reported through `on_task_complete`.

```json
{
  "tools": [
    { "name": "fs_write", "enabled": true, "restricted": true }
  ]
}
```

`restricted` is owner-set only — an agent's `sys_update_config` call touching it is hard-denied (no HIL prompt). See [Authorized Code](authorized-code.md) for the security model.

**Async HIL:** If the agent calls a restricted tool with `_async: true`, the task is created but the agent continues without waiting. The task reference is returned immediately:

```json
{ "task_id": "task_abc123", "status": "pending_approval", "tool": "fs_write" }
```

The approval stays open beside the turn: a later chat or Stop does not end it, and the agent shows `awaiting_approval` while idle. If the agent no longer wants the call, its own code can withdraw it with `task_resolve({ task_id, action: "deny" })`. Denying does not need authorized code, because it only narrows what runs; approving does.

### 2. Async Execution (`_async: true`)

A tool call that waits on something external can be made asynchronous by including `_async: true` in the input (see [`_async`](tools.md#_async) for where the LLM loop offers it; code may use it on any tool). The runtime strips the flag, creates a task in `running` status, and executes the tool in the background:

```json
{ "task_id": "task_def456", "status": "running", "tool": "sys_code" }
```

The LLM can continue its turn without waiting. The task updates to `completed` or `failed` when execution finishes.

To stop it, run `kill task_def456` in `adf_shell`. The run is aborted; once it has returned, the row becomes `cancelled` and `on_task_complete` fires once with status `cancelled`. Until then the row stays `running`, since the work may still be going on. `cancelled` is final, and the run's own result is discarded. A `sys_code` or `sys_lambda` task runs in a sandbox of its own, so `kill` terminates it; for the same reason it does not see state that `sys_code` keeps with `clear_state: false`. Other tools stop if they support the abort signal (`sys_fetch` requests, `compute_exec` host shells, MCP calls, `model_invoke` and `msg_send` HTTP requests); the rest finish first, and the row reads `running` until they do.

Turning the agent off aborts its task runs the same way: each row becomes `cancelled` ("Agent stopped before the task finished") when its run returns, and nothing is reported. A run still going when the agent file closes is written `failed` ("The agent file closed while the task was still running, so its result is not recorded."), not `cancelled`.

### 3. Protection Override from Asynchronous Code

When code makes an `_async: true` call that a protection blocks (a protected file, metadata key or locked config field), its `running` task changes to `pending_approval`, with `requires_authorization: true` and `approval_meta.reason: 'protection'`. If the task is approved, the call runs once with the override.

## Task Statuses

| Status | Description |
|--------|-------------|
| `pending` | Created, not yet executing |
| `pending_approval` | Awaiting human/authorized approval (HIL) |
| `running` | Currently executing |
| `completed` | Finished successfully |
| `failed` | Finished with an error |
| `denied` | Approval rejected |
| `cancelled` | Cancelled before completion (`kill`, the agent turned off, or swept on load), written once the run has returned; final |

Terminal statuses (`completed`, `failed`, `denied`, `cancelled`) record a `completed_at` timestamp.

## Orphaned Task Reconciliation (on load)

After a crash or hard shutdown, `adf_tasks` can contain rows in a non-terminal status. On load, before the first turn of the new session, the executor updates these rows. Every row it reads was created before the load, so running tasks of the new session are not affected:

| Orphaned row | Swept to | Why |
|--------------|----------|-----|
| `running` | `failed` (error: "Orphaned: the runtime restarted before this task reported. Outcome unknown.") | The tool may have produced side effects before the process ended. |
| `pending_approval`, **executor-managed**, blocking | `cancelled` | The turn that waited for the approval ended with the process. The status is not `denied`, because nobody made a decision. |
| `pending_approval`, **executor-managed**, task-backed | *reopened* | An `_async` approval whose task id the agent received (the id is in a tool result in the loop). The approval is registered again; the owner's decision runs or denies the task as before, and the outcome arrives through `on_task_complete`. |
| `pending_approval`, **not** executor-managed | *left open* | Owned by lambdas/UI, which can still resolve them after restart. |

Each swept executor-managed approval emits `hil.resolved { orphaned: true, approved: false }`, so every approval request has a resolve event. If any rows were swept, the executor emits a single `loop.recovered { reason: 'orphaned_tasks', running, awaiting_approval }`. A failure during reconciliation does not block agent load.

## Task Schema

The `adf_tasks` table:

| Column | Type | Description |
|--------|------|-------------|
| `id` | TEXT PRIMARY KEY | Unique identifier (`task_` + 12-character nanoid) |
| `tool` | TEXT | Tool name (e.g., `fs_write`) |
| `args` | TEXT | JSON-stringified tool arguments |
| `status` | TEXT | Current status (see above) |
| `result` | TEXT | The tool's result text on success, NULL otherwise |
| `error` | TEXT | Error message on failure, NULL otherwise |
| `created_at` | INTEGER | Unix timestamp (ms) |
| `completed_at` | INTEGER | Unix timestamp (ms), set on terminal status |
| `origin` | TEXT | Source: `hil:<agent name>:<agent id>` for approvals, `agent:<agent name>:<agent id>` for `_async` calls from the loop, or `lambda` for `_async` calls from code |
| `requires_authorization` | INTEGER | `1` if only authorized code can approve this task (any code can deny it) |
| `executor_managed` | INTEGER | `1` if the executor is waiting to execute the tool after approval |
| `approval_meta` | TEXT | JSON for approvals: `reason` (`restricted` or `protection`) and, for an override, `protection`. NULL otherwise |
| `loop` | TEXT | Name of the loop that created the task |

## Task-Level Authorization

HIL tasks are created with `requires_authorization: true`, meaning only authorized code or the owner (in the UI dialog or through the daemon endpoint) can approve them. This prevents the agent from self-approving its own gated tool calls. Denying is open to any code, since it only stops a call from running.

For non-HIL tasks, `requires_authorization` can be set via `task_resolve`:

```javascript
await adf.task_resolve({
  task_id: taskId,
  action: "pending_approval",
  requires_authorization: true
});
```

Once set, the flag cannot be unset.

## Code Execution and Restricted Tools

Code can call restricted tools (`restricted: true`) only when it is authorized. Calls from unauthorized code are blocked.

| Code Context | Restricted tool |
|---|---|
| `sys_code` (always unauthorized) | Blocked |
| `sys_lambda` from loop → unauthorized target | Blocked |
| `sys_lambda` from loop → authorized target | **HIL** — approved → Allowed |
| `sys_lambda` from authorized file (authorized) | Allowed |
| Trigger/timer lambda from authorized file | Allowed |

When the LLM calls `sys_lambda` targeting an authorized file, the runtime triggers a HIL approval prompt. If approved, the lambda runs with authorization and can call restricted tools. This is the same approval mechanism used for restricted tool calls from the loop. Authorized lambdas called from code or triggers run without prompting.

Hiding a tool from the LLM does not make it inaccessible to code. Set `visible: false` to keep an enabled tool callable from code (and lambdas) while removing it from the LLM's tool schema. A tool with `enabled: false, restricted: true` can still be called from authorized code. The LLM loop does not receive it.

## Querying Tasks

Use `db_query` to inspect tasks. Note that the `on_task_create` trigger below is disabled by default — enable via `triggers.on_task_create.enabled`.

```sql
-- Recent tasks
SELECT * FROM adf_tasks ORDER BY created_at DESC LIMIT 20

-- Pending approval tasks
SELECT * FROM adf_tasks WHERE status = 'pending_approval'

-- Failed tasks for a specific tool
SELECT * FROM adf_tasks WHERE tool = 'fs_write' AND status = 'failed'
```

## Task Triggers

### `on_task_create`

Fires when a task is created. The lambda receives the full task details. Use this trigger to send approval requests to an external system.

```json
{
  "on_task_create": {
    "enabled": true,
    "targets": [{
      "scope": "system",
      "lambda": "lib/hil/dispatcher.ts:onTaskCreate",
      "filter": { "tools": ["*"] }
    }]
  }
}
```

The following example lambda only sends a notification. The owner makes the decision in Studio:

```javascript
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

#### Routing approvals outside Studio

The notification example above does not resolve tasks. A resolver that decides tasks from chat replies must meet all of the following requirements:

- **Privacy.** Send only safe fields (task ID, tool name, a hash of the full input). Arguments, commands and file contents stay in Studio, where the owner inspects them before deciding.
- **Sender binding.** Accept a verdict only from the owner's numeric user ID, in a private chat with that ID, as a direct reply (`parent_id`) to the exact message the resolver sent. A subject line, a task ID in the text, or a matching display name is not authentication.
- **Request binding.** Keep issued requests in a `local_*` table that the owner protects as `authorized` and locks (`locked_fields`), so only the reviewed resolver can write it. Check that the task is still `pending_approval` and unchanged since the request was sent, and expire requests.
- **Studio-only overrides.** Never forward, resolve or time out a task whose `approval_meta.reason` is not `restricted`. Protection overrides (`reason: 'protection'`) unlock owner-locked files, metadata or config and must be decided in Studio.
- **Authorized code.** The resolver must be owner-reviewed and authorized; unauthorized code gets `REQUIRES_AUTHORIZED_CODE` from `task_resolve`. Treat an `INVALID_STATE` result as "already decided elsewhere" and do not report a verdict to the chat.

A Telegram remote-approval skill implementing these rules is an experimental review candidate. It is not shipped with ADF and has not been validated against live Telegram.

### `on_task_complete`

Fires when a task reaches a terminal status (`completed`, `failed`, `denied`, `cancelled`). Filter by tool name and/or status:

```json
{
  "on_task_complete": {
    "enabled": true,
    "targets": [{
      "scope": "agent",
      "filter": { "tools": ["fs_write", "msg_send"], "status": "completed" }
    }]
  }
}
```

See [Triggers](triggers.md) for the full trigger system.

## Tool Side Effects Through Task Resolution

When `task_resolve` approves a task, the tool executes and its side effects are propagated. For HIL tasks (executor-managed), the executor runs the tool in its own context, which preserves `endTurn` handling, file diffs, and state transitions. For deferred tasks, `task_resolve` executes the tool in the call handler context.

## UI

The **Tasks** tab in the [Bottom Panel](settings.md#bottom-panel-logs--tasks) displays tasks with status filtering, expandable argument/result details, a **Live** switch for automatic refresh, and an AUTH badge for tasks requiring authorized code.
