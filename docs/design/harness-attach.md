# Harness attach: one agent, any harness

**Status:** phases 1 and 2 are implemented. Phases 3 and 4 are a proposal. Their code references were checked against `main` at `fe859c8e` (2026-12-25).
**Format impact:** none. No table, column, config field, `adf_*` meta key, built-in tool or tool input schema changes.
**Difficulty:** phase 1: 4/10. Phase 2: 4/10. Phase 3: 7/10. Phase 4: 5/10.

## Summary for the owner

**Before.** `adf connect ava --add claude` lets you work with ava in Claude Code. Claude Code can read ava's instructions, memory and history, and can edit its files. It cannot query ava's tables, send its messages or run its code. The conversation is not in ava's history when you return to Studio.

**With phases 1 and 2.** With `--tools`, ava can also use the tools you allow. With `--record`, what you and ava said in Claude Code appears in ava's history in Studio. Ava's pages, timers and triggers keep running in ADF during the conversation.

**After phases 3 and 4.** A program with its own agent loop can run ava's turns. Approvals appear where they appear now, a message sent from Studio reaches the running turn, and the next turn can run in ADF or in another harness.

## 1. Scope

An agent is its whole body ([spec §1.3](../../ADF_SPEC_v0.2.md#13-one-file-one-agent)), including its tables, lambdas, timers and served pages. A harness that drives the agent must not cause any of it to be left behind.

The daemon stays the only program that writes the file. The harness runs the model path. The daemon runs the code path ([spec §1.6](../../ADF_SPEC_v0.2.md#16-model-path-and-code-path)) and every ADF tool call.

| Level | What the harness does | Provided by |
|---|---|---|
| Carry | Leaves the body complete | The daemon owning the file |
| Converse | Uses the instructions, memory and history, and records its turns | `adf connect`, phases 1 to 3 |
| Live | Keeps lambdas, triggers, timers, routes and tables running | The daemon, while the agent runs |

Out of scope:

- A library that reads and writes `.adf` files without the daemon. [ADF State in Other Harnesses](../guides/other-harnesses.md) covers direct file access and its limits.
- Moving a harness's private state, for example its permission rules, into the file.
- Remote harnesses. Phases 1 to 4 cover a harness on the daemon's computer.

## 2. What exists

| Piece | What it does | What it does not do |
|---|---|---|
| [`adf connect`](../cli/connect.md) (`src/main/cli/connect.ts`) | MCP server on stdio: `load_agent`, `list_files`, `read_file`, `write_file`, `read_history`. Works while the agent is stopped. Refuses an unreviewed agent. | Without `--tools`: run the agent's tools. Without `--record`: record the conversation. |
| `POST /agents/{id}/chat` | Sends a message. ADF runs the turn with the agent's own model. | Let the caller run the model. |
| Claude subscription provider (`src/main/providers/claude-subscription/session.ts`) | ADF runs Claude Code as a model, with its built-in tools off. | Let Claude Code own the loop. |
| `adf_runtime_turn_checkpoint` | Records a turn cut off by a crash. | |
| Agent lease | Keeps an agent in one runtime per OS user and computer. | Protect a file on a network share. |

`adf connect` remains the only MCP server for using an agent in another app. This design extends it and does not add a second one.

## 3. Phase 1: the agent's tools in `adf connect`

### Behaviour

`adf connect <agent> --tools` adds two MCP tools. Without the flag, the server is unchanged.

| MCP tool | Does |
|---|---|
| `list_agent_tools` | Lists the tools the app can call, one line each. With `name`: the full description and input schema of one tool |
| `use_agent_tool` | Calls one: `{ name, input }` |

Rationale: two fixed tools keep the app's tool list short and stable. An agent can have more than 40 built-in tools plus its MCP servers, and an app reads an MCP server's list at start.

### Route

```text
POST /agents/{id}/tools/{name}/call
{ "input": { "sql": "SELECT …" }, "harness": { "name": "claude-code" } }

200 { "content": "…", "isError": false }
```

The call goes through `AdfCallHandler.handleCall` in an unauthorized context, with the rules that apply to the agent's own unauthorized code:

- A tool that is off is refused.
- A restricted tool is refused. The code path does not ask the owner (`REQUIRES_AUTHORIZED_CODE`). `connect.ts` applies the same rule to `fs_read` and `fs_write` today. Phase 3 adds approval.
- Authorized code cannot be started.
- `say`, `ask`, `loop_compact`, `loop_clear` and a foreground `sys_code` are refused.
- A write to a protected file, table or key follows the existing override request to the owner, with its time limit. The request names the harness.
- The same rules apply to the tools a shell command or a lambda uses. A restricted tool in an `adf_shell` command is refused; no approval is opened.

The call ends with the agent: stop, unload, Kill and `POST /agents/{id}/abort` abort it as they abort a call of a turn, and the answer has `isError: true` and `errorCode: ABORTED`. An interrupt ends the agent's turn. The call is not part of the turn and continues. The call also continues when the client disconnects.

`list_agent_tools` leaves out tools these rules always refuse.

The route MUST write one `adf_logs` row per call: origin `harness`, event `tool_call`, target the tool name, and the harness name in the data. This row MUST NOT hold the input or the result, which can contain private data. Rows that the runtime or the tool writes for every call of agent code can hold a part of them: `call_error` has the first 200 characters of the error, and `sys_lambda` logs its arguments and output.

Only declared tools can be called. The methods that code has besides tools, for example `get_identity`, are refused.

The agent MUST be running; otherwise the route answers `409 agent_not_running`. An agent without a working model provider does not start (`409 provider_missing`), so these tools need a provider although the app's model does the thinking. `adf connect` MUST NOT start it. Rationale: starting an agent also starts its timers, triggers and channels, which the owner did not ask for by opening another app.

## 4. Phase 2: record a finished conversation turn

### The constraint

An MCP server sees tool calls. It does not see what the user typed or what the model answered. Recording needs a second source.

In Claude Code that source is two hooks of type `mcp_tool`, checked with version 2.1.354. `UserPromptSubmit` gives the user's text and `Stop` gives the last reply. Both call `record_turn`, a tool of the MCP server that the session already uses. The server does not list this tool, so the model does not see it. One process therefore knows the session, its text and whether `load_agent` was called.

Codex and Cursor are not supported, because an equivalent was not checked.

### Route

```text
POST /agents/{id}/turns/record
{
  "key": "claude-code:<session>:<random id>",
  "loop": "main",
  "harness": { "name": "claude-code", "version": "…" },
  "model": "…",
  "messages": [
    { "role": "user", "text": "Which posts are unanswered?" },
    { "role": "assistant", "text": "Three: …" }
  ]
}

201 { "duplicate": false, "firstSeq": 812, "lastSeq": 813 }
200 { "duplicate": true }
```

- The body holds text only. Tool calls and results of the other app are not recorded.
- The rows are ordinary `adf_loop` rows. `model` goes in the `model` column of the assistant row.
- The rows and one `adf_logs` row (origin `harness`, event `turn_recorded`, target `key`) are written in one transaction. A `key` already in `adf_logs` is a duplicate. The key protects a request that is sent again. It does not work if the agent's logging settings drop the row or the log was cleared.
- Recording does not run the model and does not evaluate triggers.
- The runtime tells the kind of a row by the start of its text. Text that starts like a runtime entry (`[Context: …]`, `[Owner command]`, `[Loop Compacted]`, `[System]` and the others that `readsAsRuntimeEntry` recognizes) is stored as `From <harness>: <text>`, for both roles.
- The rows MUST NOT split a tool call from its result. If the loop has a turn in progress, the route waits up to 30 seconds for it to end, then answers `409 loop_busy`. A system-scope lambda is not a turn of the loop and is not waited for.
- An interrupted turn has no `Stop` hook. Its user text is recorded with the next turn.
- If the agent is running, the rows are also added to its `AgentSession`, so its next turn includes them, and an open transcript shows them at once. If it is stopped, an open transcript shows them after it is opened again. Rows for a stopped agent are added through an open document under the existing lease check.

### Setup

`adf connect <agent> --add claude --record` adds the server and the hooks as one Claude Code plugin, `<agent>@adf`. Its files are in `connect/claude` in the ADF settings folder. Rationale: ADF does not edit Claude Code's settings file, and `claude plugin uninstall` removes the server and the hooks together. Recording is off by default and set per agent. The command prints what will be stored.

Recording starts for a session when `load_agent` is called in it, and continues when that session is resumed. For this, an empty file named after the session is kept for 30 days in `connect/sessions`. A session that never loaded the agent is not recorded. Rationale: the server is added for all of a user's projects, and most sessions there have nothing to do with the agent.

If recording fails, the hook MUST show the failure in the app. The turn is sent again after the next one. `load_agent` MUST state whether the conversation is recorded, in place of today's fixed sentence that it is not.

## 5. Phase 3: live turns

A **live turn** is one turn of one loop in which an outside harness calls the model and the daemon does the rest.

There is no long-lived attachment. The harness holds a loop only while a turn is open. Between turns, ADF, Studio and other harnesses can use the loop, and a harness that returns asks for the rows it missed.

Rationale: a user can leave another app open for hours. Holding `main` for that time would block the agent's triggers.

### Routes

| Route | Does |
|---|---|
| `POST /agents/{id}/turns` | Opens a turn |
| `POST /agents/{id}/turns/{turnId}/steps` | Commits one model response and runs its ADF tool calls |
| `POST /agents/{id}/turns/{turnId}/results` | Supplies the results of tools the harness ran itself |
| `GET /agents/{id}/turns/{turnId}?wait=25` | Reads the state, waits for a change, and renews the turn |
| `DELETE /agents/{id}/turns/{turnId}` | Ends the turn as interrupted |

### Open

```text
POST /agents/{id}/turns
{
  "loop": "main",
  "text": "Which posts are unanswered?",
  "after": 811,
  "harness": { "name": "my-harness", "version": "1.0" },
  "harnessTools": ["Read", "Bash"],
  "systemAdded": "<prompt text the harness adds>"
}

201 {
  "turnId": "…",
  "system": "<the assembled system prompt>",
  "dynamicInstructions": "…",
  "tools": [ { "name": "db_query", "description": "…", "input_schema": { } } ],
  "messages": [ { "seq": 812, "role": "user", "content": [ ] } ],
  "contextReset": false,
  "expiresAt": 1798200000000
}
```

- The turn takes the executor's turn slot. If the loop has a turn in progress, the answer is `409 loop_busy`.
- `text` is recorded as an owner message, with the authority `POST /chat` has today.
- `messages` holds the rows after `after`, or the current transcript when `after` is absent. If the transcript was compacted or cleared since `after`, `contextReset` is `true` and `messages` holds the whole current transcript.
- `system` and `dynamicInstructions` are recorded as they are for an ADF turn. `systemAdded` is recorded as a `[Context: provider_context | from=<name>]` row. The harness MUST report the prompt text it adds and can see ([spec §1.5](../../ADF_SPEC_v0.2.md#15-no-secrets-in-context)).
- Opening does not compact. The harness can call `POST /agents/{id}/compact` between turns. That uses the agent's own model.

### Step

```text
POST /agents/{id}/turns/{turnId}/steps
{
  "step": 1,
  "model": "…",
  "usage": { "input": 9120, "output": 210 },
  "content": [
    { "type": "text", "text": "Checking the board." },
    { "type": "tool_use", "id": "tu_1", "name": "db_query", "input": { } }
  ],
  "final": false
}

200 {
  "status": "ready",
  "results": [ { "type": "tool_result", "tool_use_id": "tu_1", "content": "…" } ],
  "messages": [ ]
}
```

`status` is one of:

| Status | Meaning | The harness then |
|---|---|---|
| `ready` | All results are committed | Calls the model with `results`, then `messages` |
| `needs_results` | The step has calls to `harnessTools` | Runs them and posts `/results` |
| `running` | An ADF tool is still running | Reads the turn with `wait` |
| `waiting_owner` | An approval or `ask` is open | Shows this and reads the turn with `wait` |
| `ended` | The turn is over; `reason` says why | Stops |

Rules:

1. The assistant row is durable before any of its tools runs, as in an ADF turn.
2. ADF tools run in order through the gates of an ADF turn: enabled, input checks, authorized code, restricted, protection, `on_tool_call`, result limits.
3. All results of a step are committed in one row. A step with `needs_results` commits that row when the last result arrives.
4. `messages` holds owner messages and `loop_inject` content that arrived during the step. They are delivered at the boundary an ADF turn uses, after the results.
5. A repeated `step` number with the same content returns the stored answer and runs nothing. With different content it answers `409 step_conflict`. An unexpected number answers `409 step_out_of_order`.
6. `final: true` ends the turn. It is refused if `content` has tool calls.
7. `loop_compact` and `loop_clear` are refused, as they are from code.
8. A tool that ends the turn, for example `sys_set_state`, returns `ended`.

A harness tool is stored under `<harness>__<tool>`, for example `my-harness__Bash`. This prevents a clash with an ADF tool name and shows who ran it. The daemon maps the names in both directions. A harness tool name that is already an enabled tool of the agent after this prefix is refused at open.

Reasoning blocks tied to one provider are not stored. The harness keeps them in memory for the open turn if its provider needs them.

### While a turn is open

| Event | Result |
|---|---|
| Message from Studio or the terminal app | Queued, then delivered in `messages` of the next step |
| Trigger or timer for the agent, including a message from a channel or another agent | Queued. ADF runs it with the agent's own model after the turn |
| System-scope trigger, timer lambda, API route, WebSocket handler | Runs at once |
| Another loop | Not affected |
| Stop or interrupt by the owner | The next call answers `ended`, `reason: "interrupted"` |
| Config change | Applies from the next step. If the tool list changed, the answer includes `tools` |

### Expiry and crashes

A turn expires 120 seconds after the last call to it. Time spent in `running` or `waiting_owner` does not count. A harness that waits for a slow model or its own tool renews the turn with `GET`.

On expiry or `DELETE`, each tool call without a result gets the existing interrupted-result text, the checkpoint is closed as interrupted, and `turn.completed` is sent with `interrupted: true`.

If the daemon stops, turns are not resumed. The existing checkpoint recovery adds its notice at the next start. A later call answers `404 turn_not_found`; the harness opens a new turn with `after` and reads what was committed. Tools MUST NOT be run again automatically.

### Visibility

Live turns send the existing events: `agent.state.changed`, `tool.started`, `tool.completed`, `hil.requested`, `turn.completed`. Payloads gain an optional `harness` name. Studio and the terminal app show that name beside the running state, so the owner can see which program is driving the agent.

## 6. Phase 4: one adapter and one proof

Build the first adapter on the Claude Agent SDK. ADF already uses the SDK, and its provider solves the same ordering problem: tool handlers wait until the model's message is complete, then receive results from the batch.

The adapter opens a turn per user message, exposes the agent's tools through an in-process MCP server, posts each completed assistant message as a step, and hands the results to the waiting handlers.

Proof, on a test agent that serves a message board from its own tables:

1. Chat with the agent in Studio.
2. Continue in the adapter. The model answers from the Studio conversation and queries the board.
3. During that turn, post to the board from a browser. The page responds.
4. Approve a restricted tool call from Studio. The turn in the adapter continues.
5. Return to Studio. The history has all turns, in order, with one result for each tool call.

A second adapter, for a different SDK, follows only if this one is used.

## 7. Security

- **Review.** Every route refuses an agent the owner has not reviewed on this computer, as `adf connect` does.
- **The harness is not the owner.** Tool rules are enforced in the daemon, not in the adapter. A tool's restriction cannot be lifted by the harness.
- **Approvals stay with the owner.** An adapter MUST NOT offer approval as a model-callable tool.
- **Token.** The harness process uses the daemon's access token, which has the owner's authority. A model with shell access under the same OS user can read that token. This is true of `adf connect` today, and this design does not fix it. Attach is not a sandbox. A token limited to one agent and these routes is needed before remote harnesses are supported.
- **Disclosure.** The harness's model provider receives the instructions, memory, history and tool results the harness reads. `--tools` and `--record` MUST say this at setup.
- **Untrusted text.** Recorded text enters the agent's history and later turns read it. This is why phase 2 stores only the conversation text and only for sessions that loaded the agent.

## 8. Implementation

| Part | Where |
|---|---|
| Phases 1 and 2: routes | `src/main/daemon/routes/harness-routes.ts` |
| Phases 1 and 2: tool call, recorded rows | `src/main/runtime/harness.ts` |
| Phase 2: hooks | `src/main/cli/connect-record.ts` |
| Phase 3: routes | `src/main/daemon/routes/turn-routes.ts` (new) |
| Turn state, expiry, step replay | `src/main/runtime/external-turn.ts` (new) |
| Tool gates shared by both kinds of turn | Extracted from `executeTurnImpl` in `src/main/runtime/agent-executor.ts` |
| MCP tools and flags | `src/main/cli/connect.ts`, `connect-apps.ts` |
| Contract | `docs/daemon/openapi.json` (`tests/openapi-coverage.test.ts` requires it) |
| Docs | `docs/cli/connect.md`, `docs/cli/reference.md`, `docs/daemon/api-reference.md` (generated) |

The extraction is the main risk of phase 3. The gates are inline in a method of about 1,800 lines. Move them first, in a change with no behaviour difference, and keep the existing executor tests unmodified. A second copy of the gates is not acceptable, because the copies would drift and the difference would be a permission bypass.

The routes carry `x-adf-stability: experimental` until the first adapter works.

## 9. Tests

Phase 1:
- A tool that is off, a restricted tool and authorized code are each refused.
- `_authorized` and `_protection_override` in the input have no effect.
- Stop, unload and Kill end a running call. An interrupt does not.
- A restricted tool in a shell command is refused and opens no approval.
- A stopped agent stays stopped.
- Without `--tools`, the MCP tool list is the same as today.

Phase 2:
- The same `key` twice adds rows once.
- A record during a tool call does not split the pair.
- The next ADF turn sees recorded rows, for a running and a stopped agent.
- A session that did not call `load_agent` records nothing.
- Text that starts like a runtime entry is not read back as one.
- An open document that is not reviewed is refused.

Phase 3:
- One gate test suite runs against an ADF turn and a live turn, with the same results.
- Two harnesses open the same loop: one gets the turn, one gets `loop_busy`.
- A repeated step runs its tools once.
- Killing the harness, and killing the daemon, in each status leaves a transcript with a result for every tool call.
- A message sent from Studio during a step reaches the next step once.
- A served page answers while a turn is in `waiting_owner`.

All phases: `tests/unit/adf-format-contract.test.ts` passes with no snapshot change.

## 10. Order of work

1. **Phase 1.** Done.
2. **Phase 2.** Done.
3. **Decision point.** Continue only if phases 1 and 2 are used, or a harness author asks to run turns.
4. **Phase 3**, starting with the gate extraction.
5. **Phase 4.**

## 11. Decisions for the owner

| Question | Proposal |
|---|---|
| Is `--tools` on by default? | No. An app the owner already connected would gain new powers on update. |
| Is recording on by default? | No. It copies a conversation into a file that can be shared. |
| Which loop does recording use? | `main`, so the agent has one history. |
| Who answers triggers while a harness is connected? | ADF. Giving them to the harness is a later option. |
