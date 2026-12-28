---
type: guide
description: File-level trust boundary for privileged code — restricting methods and tools, authorization flow, governance patterns
see_also:
  - code-execution.md — the sandbox this boundary applies to
  - adf-object.md — the restricted methods on the adf proxy
---

# Authorized Code Execution

ADF agents can write and execute code. Code written by the agent and code written by the owner call the same `adf.*` methods. The runtime therefore needs a way to tell which code may call sensitive methods, such as the one that approves a human-in-the-loop (HIL) request.

Authorized code is that file-level trust boundary. The owner marks specific files as **authorized**, and the runtime lets only authorized code call restricted methods. By default `task_resolve` is one of them. In addition, approval tasks that the runtime creates have `requires_authorization: true`, authorized code can set the flag on other tasks, and an approve call checks it.

## Core Concepts

### The Problem

Without the `authorized` flag, the runtime could not distinguish these two scenarios:

1. **Owner writes** `lib/hil/vote-counter.ts` that calls `task_resolve` after verifying a 3/5 quorum from council agents
2. **Agent writes** `lib/hack.ts` that calls `task_resolve({ task_id: "...", action: "approve" })` to approve its own pending task

Both files are stored in `adf_files` and call the same `adf.*` methods.

`task_resolve` is in the default `restricted_methods` list, so only authorized code can call it. A second check applies to each task: the runtime sets the flag `requires_authorization` on every approval task it creates, and only the owner or authorized code can approve such a task, even if the agent's list omits `task_resolve`. Trigger lambdas that resolve tasks for other purposes (rate limiting, batching) must also be authorized, unless the list omits `task_resolve`.

### The Solution

A single boolean flag — `authorized` — on each file in `adf_files`. The runtime checks this flag at execution time and gates specific `adf.*` methods behind it.

| Concept | Description |
|---------|-------------|
| **Authorized file** | A file in `adf_files` with `authorized = true`. Only settable by the owner (via Studio UI) or by already-authorized code (gateway pattern). |
| **Restricted method** | A code execution method listed in `code_execution.restricted_methods`. Can only be called from authorized code. |
| **Write deauthorizes** | Any write to an authorized file via `fs_write` automatically sets `authorized = false`, because the owner has not seen the new content. Moving or renaming a file (or its folder) deauthorizes it too: triggers and timers name code by path. |
| **Authorization is independent of protection** | A file can be authorized but unprotected (`authorized: true, protection: "none"`), or protected but unauthorized. |

## How Authorization Flows

Whether code runs authorized depends on the file's `authorized` flag and on who invoked the code.

### Execution Contexts

| Invocation | Authorization | Rationale |
|-----------|--------------|-----------|
| **Trigger/timer lambda** | Based on file's `authorized` flag | System-initiated — the owner configured the trigger or timer, or approved the agent's timer when it was set |
| **Owner slash command** | File's `authorized` flag, or the owner's standalone `!authorize` token for this invocation | Runs in a temporary sandbox; the grant does not authorize the file or nested lambda targets. See [commands.md](commands.md). |
| **Middleware lambda** | Based on file's `authorized` flag | System-initiated — runs in the ingress/egress pipeline |
| **`sys_lambda` from the loop** | **HIL** if target is authorized; `false` otherwise | Agent-initiated — authorized targets require human approval before running with privileges |
| **`sys_set_timer` / `ws_connect` from the loop** | **HIL** if the `lambda` is authorized | Agent-initiated — the agent would choose when authorized code runs |
| **`adf_shell`** | **HIL** to run (`./job.ts`, `./job.sh`) or schedule (`at`, `adf sys_set_timer`) an authorized file | Agent-initiated — the same rule as the loop |
| **`sys_code` (inline)** | Always `false` | Agent-initiated — inline code has no provenance |
| **Code calling `adf.sys_lambda()`** | Based on target file's `authorized` flag | Unauthorized callers blocked from calling authorized targets (`REQUIRES_AUTHORIZED_CALLER`) |

Triggers, timers and middleware run authorized code because the owner configured or approved them. The agent cannot decide alone when authorized code runs: a call from the loop that runs or schedules an authorized file — `sys_lambda`, a `sys_set_timer` lambda, a `ws_connect` handler, or the same through `adf_shell` — triggers a HIL approval prompt, whether or not the tool itself is restricted. In code-to-code chains, unauthorized callers cannot escalate into authorized targets, and cannot schedule them either.

"Always approve" is not offered on these prompts. It would unrestrict the tool, and the next call naming authorized code would ask again. To let something run authorized code on a schedule without asking each time, set the timer yourself in Studio, or have authorized code set it.

The check happens when the timer is set. A timer row does not record who set it, so a timer the agent pointed at an unauthorized file runs that file with its authority if you authorize the file later. Before you authorize a file, check the Timers panel for timers that point at it.

A system-scope trigger or timer runs an authorized script with its authority when its `lambda` is the script. A trigger's `command` does the same when it is only `./path/to/script`. A `command` that does more cannot ask anyone, so a step in it that would run authorized code is refused.

When unauthorized code calls `adf.adf_shell`, a command that runs or schedules authorized code asks the owner, as a restricted tool does. It is not refused with an error code. The same is true for authorized code calling `adf.adf_shell`: the shell does not take on its caller's authorization.

### Call Chain Rules

| Caller | Target | Result |
|--------|--------|--------|
| Authorized code | Authorized file | Allowed — target runs authorized |
| Authorized code | Unauthorized file | Allowed — target runs unauthorized |
| Unauthorized code | Authorized file | **Blocked** — `REQUIRES_AUTHORIZED_CALLER` (calling it, or naming it as a timer or WebSocket lambda) |
| Unauthorized code | Unauthorized file | Allowed — target runs unauthorized |
| Loop `sys_lambda` | Authorized file | **HIL prompt** — approved → runs authorized; denied → blocked |
| Loop `sys_lambda` | Unauthorized file | Allowed — target runs unauthorized |

## Configuration

### Restricting Methods

Configure which `adf.*` methods require authorized code in the agent's code execution config:

```jsonc
{
  "code_execution": {
    "restricted_methods": ["task_resolve", "attestation_issue", "get_identity"]
  },
  "security": {
    "require_middleware_authorization": true
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `code_execution.restricted_methods` | `string[]` | `['task_resolve', 'attestation_issue']` | Methods that can only be called from authorized code |
| `security.require_middleware_authorization` | `boolean` | `true` | Whether middleware lambdas must be from authorized files. **Owner-only** — the agent cannot change it via `sys_update_config` (hard-denied, no HIL) |

Common methods to restrict:

| Method | Why Restrict It |
|--------|-----------|
| `get_identity` | Restricts access to stored credentials and API keys |
| `set_identity` | Prevents agent from overwriting stored credentials |
| `model_invoke` | Prevents unauthorized code from making LLM calls (cost control) |
| `loop_inject` | Prevents unauthorized code from injecting context into the conversation |

`authorize_file`, `set_meta_protection` and `set_file_protection` can always be called only from authorized code. They do not need an entry in `restricted_methods`. Similarly, `sys_set_meta` and `sys_delete_meta` only bypass protection checks from authorized code; from unauthorized code they enforce protection normally.

`task_resolve` is in the default list. With an explicit list that omits it, only the task-level rule applies: unauthorized code can deny any task and approve tasks without `requires_authorization`.

[Limited access](security-and-identity.md#limited-access) adds `task_resolve`, `get_identity`, `set_identity` and `attestation_issue` to the agent's `restricted_methods`.

The code-execution methods that can be restricted are `model_invoke`, `sys_lambda`, `task_resolve`, `loop_inject`, `identity_status`, `get_identity`, `set_identity`, `emit_event`, `attestation_list`, `attestation_add`, and `attestation_issue`. Any of these may be named in `restricted_methods`.

The default is `['task_resolve', 'attestation_issue']`, so resolving a task and signing a certificate about another DID require authorized code. An explicit `restricted_methods` list **replaces** this default and does not merge with it. If you restrict other methods, add both names to the list again unless any code may call them. An agent file created before this default stores its own list, often `['attestation_issue']`, and keeps it. This also applies to templates that the owner made and to agents made from them. In the shipped templates, ADF replaces the list `['attestation_issue']` with the new default once.

### Restricting Tools

Tools and MCP servers use `restricted` directly on the ToolDeclaration:

```jsonc
{
  "tools": [
    { "name": "execute_trade", "enabled": true, "restricted": true }
  ]
}
```

`visible` controls whether a tool appears in the model's advertised schema (the **Advertised** column). It does not gate execution: an enabled tool runs from the LLM loop when `visible: false`.

| `enabled` | `visible` | `restricted` | Advertised | LLM loop | Authorized code | Unauthorized code |
|-----------|-----------|--------------|------------|----------|-----------------|-------------------|
| `false`   | —         | `false`      | No  | Off  | Off  | Off  |
| `false`   | —         | `true`       | No  | Off  | Free | Off  |
| `true`    | `false`   | `false`      | No  | Free | Free | Free |
| `true`    | `false`   | `true`       | No  | HIL  | Free | Off  |
| `true`    | `true`    | `false`      | Yes | Free | Free | Free |
| `true`    | `true`    | `true`       | Yes | HIL  | Free | Off  |

When a tool is `enabled` and `restricted`, LLM loop calls need HIL approval, whether or not the tool is visible. Authorized code can call the tool without approval. Unauthorized code cannot call restricted tools. A `stream_bind` call that starts a program on the owner's computer asks the owner each time, also from authorized code; see [Host bindings](tools.md#host-bindings).

### Middleware Authorization

`require_middleware_authorization` controls whether middleware lambdas must be from authorized files. Default: `true`. It is a guard-system setting that the agent cannot write: `sys_update_config` denies it with a plain error, without a HIL prompt or one-time override. Only the owner can turn it off, in the app UI.

When `true` and a middleware lambda's source file is not authorized, the middleware is **skipped** without an error. The message passes through unmodified and a warning is logged:

```
[warn] Middleware lib/transform.ts skipped — not authorized
```

An error would reject the inbound message because of a setting on the receiver's side.

When `false`, all middleware runs regardless of authorization status, but the authorization context within the middleware reflects the file's actual flag. Unauthorized middleware cannot call restricted methods; authorized middleware can.

## Authorizing Files

### Via Studio UI

Click the file in the **Files** panel to open its preview. Click the **Unauthorized** button to toggle it to **Authorized**. A green **authorized** badge appears in the file list. `README.md` and `mind.md` cannot be authorized.

### Via Authorized Code (Gateway Pattern)

Authorized code can authorize other files using the `authorize_file` method:

```javascript
// lib/gateway.ts — this file must itself be authorized
async function authorizeDeployment(event) {
  // Custom validation logic
  const approval = await verifyHumanApproval(event)
  if (approval.verified) {
    await adf.authorize_file({ path: event.targetFile })
  }
}
```

With this pattern the owner authorizes a gateway lambda that implements an authorization policy, for example approval over Telegram or a multi-agent vote. The gateway then authorizes the target files. `authorized: false` in the call removes an authorization.

`authorize_file` works only from authorized code, whether or not it is in `restricted_methods`.

### What Cannot Authorize

These paths **cannot** set the `authorized` flag:

| Path | Why |
|------|-----|
| `fs_write` | Agent tool — writes content, does not control authorization |
| `sys_update_config` | Agent tool — modifies config, not file flags |
| `db_execute` | Agent tool — `adf_files` is blocked from `db_execute` |
| `sys_code` (inline) | No file — inline code has no authorization context |
| Unauthorized `sys_lambda` | `authorize_file` requires authorized caller |

## Agents From Someone Else

Authorizations are stored in the `.adf` file, so an agent you receive can bring authorized code. Its review names the files. Accepting the agent as it is keeps them authorized; [limited access](security-and-identity.md#limited-access) removes the authorizations, and so does [claiming an agent you accepted before](security-and-identity.md#claiming-an-agent-you-accepted-before). Agents made from a template start with no authorized code.

## Write Deauthorization

Any write to an authorized file via `fs_write` automatically sets `authorized = false`, and so does moving or renaming it. This is enforced at the database layer — the `UPDATE` statement unconditionally sets `authorized = 0`:

```sql
UPDATE adf_files SET content = ?, mime_type = ?, size = ?, authorized = 0, updated_at = ? WHERE path = ?
```

This means:

- Code that the agent writes into an authorized file does not run authorized
- During development, authorize the file again after each `fs_write`
- For production, combine `authorized = true` with `protection = 'read_only'` to prevent both modification and deletion

### Protection + Authorization Matrix

| Phase | `authorized` | `protection` | Notes |
|-------|-------------|-------------|-------|
| Owner developing | `false` | `none` | Normal development, no authorization needed |
| Owner testing | `false` | `none` | Verify logic before authorizing |
| Production | `true` | `read_only` | Authorized, and the agent cannot change it |
| Owner patching | `true` → `false`, edit, `true` | `read_only` → `none` → `read_only` | Unlock, edit (deauthorizes), re-authorize, re-lock |

## Error Codes

When authorization checks fail, the sandbox receives these error codes:

| Error Code | Condition | Message |
|-----------|-----------|---------|
| `REQUIRES_AUTHORIZED_CODE` | Restricted method/tool called from unauthorized code | `"<method>" can only be called from authorized code. Ask the owner to authorize the source file.` |
| `REQUIRES_AUTHORIZED_CODE` | The list omits `task_resolve`, and unauthorized code calls it with `action: "approve"` on a task with `requires_authorization: true` | `Task "<id>" requires authorized code to resolve. Ask the owner to authorize the source file.` |
| `REQUIRES_AUTHORIZED_CALLER` | Unauthorized code calls `adf.sys_lambda()` targeting an authorized file, or names one as a `sys_set_timer` or `ws_connect` lambda | `Cannot call authorized code from unauthorized context: "<file>" is authorized, so <method> may name it only from authorized code. ...` |
| `OWNER_APPROVAL_REQUIRED` | Code, authorized or not, approves a task that starts a program on the owner's computer | `Task "<id>" starts a program on the owner's computer. Only the owner can approve it, not code.` |

## Governance Patterns

These examples use authorized code for approval workflows across several agents.

### Multi-Agent Approval (HIL Replacement)

```
Trading agent calls execute_trade(AAPL, 1000) — tool has restricted: true
  → Runtime creates HIL task (pending_approval, requires_authorization: true, executor_managed: true)
  → on_task_create trigger fires → authorized system-scope lambda receives task details
  → Lambda sends approval requests to 5 council agents via msg_send
  → Council agents reply via msg_send (normal messages)
  → on_inbox trigger fires authorized vote-counting lambda
  → Lambda queries adf_inbox for verified sender DIDs (not local_* tables)
  → 3/5 approve → adf.task_resolve({ task_id, action: "approve" })
  → Executor runs execute_trade in its own context
```

Key implementation rules for the vote-counting lambda:

1. **Read from system tables only.** Query `adf_inbox` for votes — the agent cannot forge entries in `adf_inbox`. Never read votes from `local_*` tables — the agent can freely write those.
2. **Verify sender identity.** Accept a message only when `meta.message_verified` is `true`, and check the `from` field (DID) against a hardcoded or config-stored list of council agent DIDs.
3. **Don't accept parameters.** The lambda should derive its decisions from the current state of system tables, not from arguments passed by the caller.

### Remote Authorization Gateway

```javascript
// lib/auth-gateway.ts (authorized, read_only, locked)
async function onApprovalMessage(event) {
  if (event.type !== 'inbox') return

  const messages = await adf.msg_read({ status: 'unread' })
  for (const msg of messages) {
    // Only accept messages signed by the owner's management agent
    if (msg.meta?.message_verified !== true || msg.from !== 'did:key:z6MkOwnerAgent...') continue

    const parsed = JSON.parse(msg.content)
    if (parsed.action === 'authorize' && parsed.path) {
      await adf.authorize_file({ path: parsed.path })
    }
  }
}
```

### Secure Middleware Pipeline

Middleware modifies messages before the agent sees them. With `require_middleware_authorization: true` (the default), only authorized middleware runs. Unauthorized middleware is skipped, and the agent log has a warning.

Middleware that the agent writes therefore does not run until the owner authorizes the file. The agent cannot change the middleware lists (`security.middleware.*`, `security.fetch_middleware`) with `sys_update_config`.

## Security Analysis

### What Authorized Code Prevents

| Attack | Mitigation |
|--------|-----------|
| Agent calls `task_resolve` from `sys_code` to self-approve restricted tool's HIL task | Blocked — `task_resolve` is restricted by default, HIL tasks have `requires_authorization: true`, and `sys_code` always runs unauthorized |
| Agent writes code that calls `task_resolve` via `sys_lambda` on restricted tool's HIL task | Blocked — a file the agent wrote runs unauthorized, `task_resolve` is restricted by default, and the HIL task has `requires_authorization: true` |
| Agent writes `adf.sys_lambda()` in `sys_code` targeting authorized file | Blocked — `REQUIRES_AUTHORIZED_CALLER` (unauthorized caller) |
| Agent sets a timer (or a `ws_connect` handler) whose lambda is authorized code, so it runs later without a prompt | **HIL** from the loop and the shell; blocked from unauthorized code (`REQUIRES_AUTHORIZED_CALLER`) |
| Agent runs an authorized script from `adf_shell` (`./job.sh`, `./job.ts`) | **HIL** — the same prompt as `sys_lambda` |
| Agent modifies an authorized file to inject malicious code | Blocked — `fs_write` auto-deauthorizes |
| Agent calls `authorize_file` from unauthorized code | Blocked — requires authorized caller |
| Unauthorized middleware modifies messages | Blocked (default) — `require_middleware_authorization: true` skips it |

### Authorized Code Protection Bypass

Authorized code can bypass `readonly` and `increment` protection on `adf_meta` keys and `read_only`/`no_delete` protection on files, and can change protection levels on both meta keys and files. This is equivalent to the owner making changes via the Studio UI.

| Method | Unauthorized Code | Authorized Code |
|--------|------------------|-----------------|
| `sys_set_meta` | Protection enforced | Protection bypassed — can overwrite any key |
| `sys_delete_meta` | Protection enforced | Protection bypassed — can delete any key |
| `fs_write` | Protection enforced | Protection bypassed — can overwrite any file, including `read_only` |
| `fs_delete` | Protection enforced | Protection bypassed — can delete any file, including `read_only` and `no_delete` |
| `set_meta_protection` | Not available | Can change meta key protection level |
| `set_file_protection` | Not available | Can change file protection level |
| `authorize_file` | Not available | Can authorize/deauthorize any file |

For example, an authorized lambda can protect files and meta keys after deployment, overwrite a protected file, or change which files are authorized, without the user.

**Implementation:** When `adf-call-handler` dispatches a tool call from authorized code, it injects an internal `_authorized: true` flag onto the tool's input. The tool registry treats this as a cross-cutting param (alongside `_full`) — stripped before schema validation, re-attached on the tool input. Tools that support the bypass (`fs_write`, `fs_delete`, etc.) check for this flag and skip their protection checks. The agent executor unconditionally strips `_authorized` from LLM tool calls, so the LLM cannot forge it; only `adf-call-handler` can set it, and only when `this.isAuthorized` is `true`.

### Evaluating File Contents

`eval()` and `new Function()` run under the caller's authorization ([Code Execution](code-execution.md#security-model)). Authorized code that evaluates the contents of a file gives that file its own authorization:

```javascript
// In an authorized lambda: UNSAFE
const lib = await adf.fs_read({ path: 'lib/helpers.js' })
eval(lib.content) // runs as authorized, whoever wrote lib/helpers.js
```

The agent can write `lib/helpers.js`. A write deauthorizes the written file, but not the authorized lambda that evaluates it, so the agent's code runs authorized: it can call restricted tools and methods and `task_resolve` without a HIL prompt.

Authorized code MUST NOT evaluate a file's contents unless `fs_read` returns `authorized: true` for that file. That file SHOULD have `protection: 'read_only'`. Prefer `import` for packages, and `adf.sys_lambda` to run another file: the target then runs under its own authorization ([Call Chain Rules](#call-chain-rules)).

### What Authorized Code Does NOT Prevent

| Scenario | Reason |
|----------|-------------------|
| Agent changes its triggers to point at authorized code | `sys_update_config` is restricted by default, so the owner approves each change. An owner who unrestricts it lets the agent bind any trigger without asking. |
| Agent causes an event that an owner-configured trigger handles with authorized code (writing a watched file, sending itself a message) | The owner bound that code to that event. Authorized code validates its own inputs from system tables. |
| Agent passes arbitrary payload to an approved timer's lambda | The lambda receives a structured `event` object. It should check the event type and ignore events it was not written for. |
| Agent calls authorized `sys_lambda` from the loop | **HIL prompt** — the user must approve before the lambda runs with authorization. Denial blocks execution. |
| Agent re-enables a disabled tool via `sys_update_config` | The agent can toggle `enabled` on unlocked tools. To keep a tool off, lock it or disable `sys_update_config`. The agent **cannot** modify `restricted`, `restricted_methods`, or `locked`. |
| Owner authorizes a lambda that acts on unchecked parameters | Authorization means that the owner trusts the code. The runtime does not check what the code does. |

### Residual Risk

The authorization model assumes that authorized code checks its inputs:

- **Don't accept security-critical parameters.** A vote-counting lambda should read votes from `adf_inbox`, not from function arguments.
- **Read from system tables, not `local_*`.** The agent can write freely to `local_*` tables. System tables (`adf_inbox`, `adf_config`, `adf_files`) are write-protected from agent code.
- **Keep authorized files small and single-purpose.** Short files are easier to audit.
- **Use `protection: 'read_only'` in production.** It prevents the agent from changing or deleting authorized files. Without it, such a change only removes the authorization or the file, and the agent gains no privileges.

## Schema

The `authorized` column is stored on the `adf_files` table:

```sql
CREATE TABLE adf_files (
  path TEXT PRIMARY KEY,
  content BLOB NOT NULL,
  mime_type TEXT,
  size INTEGER NOT NULL,
  protection TEXT NOT NULL DEFAULT 'none' CHECK(protection IN ('read_only','no_delete','none')),
  authorized INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Task-level authorization is stored on the `adf_tasks` table:

```sql
CREATE TABLE adf_tasks (
  id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  origin TEXT,
  requires_authorization INTEGER NOT NULL DEFAULT 0,
  executor_managed INTEGER NOT NULL DEFAULT 0,
  approval_meta TEXT,
  loop TEXT
);
```

Approval tasks that the runtime creates start with `requires_authorization = 1`. Other tasks start with 0. An authorized trigger lambda sets the flag by passing `requires_authorization: true` on `task_resolve`:

```javascript
await adf.task_resolve({
  task_id: taskId,
  action: "pending_approval",
  requires_authorization: true
});
```

The flag cannot be unset. When it is set, only the owner or authorized code can approve the task. A task that starts a program on the owner's computer can be approved only by the owner.

The `authorized` field is also returned by `fs_read`:

```json
{
  "path": "lib/hil/vote-counter.ts",
  "content": "...",
  "mime_type": "text/typescript",
  "size": 847,
  "protection": "read_only",
  "authorized": true,
  "created_at": "2026-03-15T10:30:00.000Z",
  "updated_at": "2026-03-15T10:30:00.000Z"
}
```

## Implementation Reference

| Component | File | Role |
|-----------|------|------|
| Schema + migration | `src/main/adf/adf-database.ts` | `authorized` column on files (v17), `requires_authorization` on tasks (v18), auto-deauthorize on write |
| Workspace methods | `src/main/adf/adf-workspace.ts` | `isFileAuthorized()`, `setFileAuthorized()` |
| Method restriction | `src/main/runtime/adf-call-handler.ts` | `restricted_methods` check, task-level authorization check in `task_resolve`, call-chain enforcement, `authorize_file` handler, authorized meta/file protection bypass |
| Calls that name authorized code | `src/main/runtime/authorized-code-binding.ts` | Finds the authorized file that a `sys_lambda`, `sys_set_timer` or `ws_connect` call names |
| `sys_lambda` context | `src/main/tools/built-in/sys-lambda.tool.ts` | Runs with the target file's `authorized` flag; the caller is checked before |
| `sys_code` context | `src/main/tools/built-in/sys-code.tool.ts` | Always `isAuthorized = false` |
| Trigger/timer context | `src/main/runtime/system-scope-handler.ts` | Sets `isAuthorized` from file flag |
| Middleware restriction | `src/main/services/middleware-executor.ts` | `require_middleware_authorization` check + context |
| Type definitions | `src/shared/types/adf-v02.types.ts` | `CodeExecutionConfig.restricted_methods`, `SecurityConfig.require_middleware_authorization`, `ToolDeclaration.restricted`, `FileEntry.authorized` |
| Zod validation | `src/main/adf/adf-schema.ts` | Schema validation for security config fields |
| IPC and route | `src/shared/constants/ipc-channels.ts`, `src/main/backend/daemon-mode/documents/doc-handlers.ts` | `DOC_SET_FILE_AUTHORIZED` channel, which calls `PATCH /agents/:id/files/authorized` on the daemon |
| UI | `src/renderer/components/agent/AgentFiles.tsx`, `src/renderer/components/agent/AgentConfig.tsx` | File authorization toggle, security config UI |
