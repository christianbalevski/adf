---
type: guide
description: Managing the loop (conversation history) and mind (working memory) — compaction, audit, context blocks, long-running strategies
see_also:
  - agent-memory.md — the mind wiki page format, citations, and audit retrieval recipe
---

# Memory Management

ADF agents have two forms of memory: the **loop** (conversation history) and the **mind** (persistent working memory). Managing these effectively is key to long-running agents.

## The Loop (adf_loop)

The loop is the agent's conversation history — every message, tool call, and response is stored as a row in the `adf_loop` table. This is what gets sent to the LLM as context.

### Loop Structure

Each entry has:

- **seq** — Auto-incrementing sequence number
- **role** — `user` or `assistant`
- **content_json** — JSON array of content blocks (text, tool use, tool results)

### Viewing the Loop

The **Loops** tab in Studio shows the full conversation history, including:

- User messages (your chat input)
- Assistant responses
- Tool calls (with expandable input/output)
- Tool errors
- Inter-agent messages
- State transitions
- Plan/reasoning steps
- Approval requests
- Context blocks (injected system prompt and dynamic instructions)

![The Loops tab showing several entry types in one conversation: the user's request, a collapsed "Instructions updated" context block, assistant text with timestamps, a step group with two fs_write tool calls and their JSON arguments, and a sys_update_config call awaiting approval.](../assets/screenshots/studio-agent-loop-approval.png)

### Loop Growth

Every interaction adds to the loop. Over time, this grows and eventually hits limits:

- More tokens sent per turn = higher cost
- Eventually exceeds the model's context window
- Older context becomes less relevant

[Compaction](#compaction) reduces the size of the loop.

## Context Blocks (No Secrets)

Every LLM API call includes content that the user does not write directly: the system prompt and per-turn dynamic instructions. Under the "No Secrets" principle of ADF, any content injected into the agent's context is viewable and auditable.

Context blocks are stored as regular entries in `adf_loop` and appear in the Loops tab as collapsible blocks. They persist across sessions, survive restarts, and are swept by compaction like any other loop entry.

![The Loops tab with an expanded "Instructions updated" block below the first message. It shows the system prompt text that was sent to the model and, in the block header, the token count.](../assets/screenshots/agent-loop-context-block.png)

### What Gets Recorded

| Category | When Written | Contents |
|----------|-------------|----------|
| **System Prompt** | First turn, and whenever the prompt changes (for example instructions, base prompt, enabled tools or loops changed, or injected files read again after a compaction or clear) | The full system prompt sent to the LLM: base prompt, tool guidance, agent instructions, files injected with `{{path}}` placeholders (such as `mind.md`), identity, inner loops, messaging guidance |
| **Dynamic Instructions** | Each turn where non-null and changed from previous | Per-turn context injected as a trailing user message: inbox status notifications, context limit warnings, mesh changes |

### Deduplication

Context blocks are only written when their content changes:

- **System prompt** uses two hashes: one over the injected files and one over the config values that the prompt depends on. A new entry is written only when either hash differs from the last recorded one.
- **Dynamic instructions** are compared as strings. A new entry is written only when the content differs from the previous turn.

This prevents duplicate entries in turns with several model calls.

### Querying Context Blocks

Context entries are regular `adf_loop` rows with a `[Context: <category>]` prefix:

```sql
-- All context entries
SELECT * FROM adf_loop WHERE content_json LIKE '%[Context:%' ORDER BY seq DESC

-- System prompt history
SELECT * FROM adf_loop WHERE content_json LIKE '%[Context: system_prompt]%' ORDER BY seq DESC
```

## Compaction

Compaction is the process of summarizing old conversation history and preserving the important parts so the agent can continue working with full context.

### LLM-Powered Compaction

Compaction uses a dedicated LLM call to generate a summary. The `loop_compact` tool only requests a compaction: the agent calls it (optionally with an `instructions` string to steer the summary) and the runtime handles the rest:

1. Agent calls `loop_compact()` (no summary parameter needed; an optional `instructions` string can guide the summarizer)
2. Runtime reads the full conversation transcript
3. A dedicated LLM call generates a structured briefing covering: current task state, key decisions, files/agents/resources involved, pending work, and constraints
4. Old loop entries are deleted (audited if audit is enabled)
5. The LLM-generated summary is inserted as a user message that starts with `[Loop Compacted]`, or `[Loop Compacted, audited]` when loop audit is enabled
6. A compaction banner appears in the UI
7. Token counter resets

The compaction LLM is prompted to produce a concise briefing (under 1500 words) with specific details — file paths, function names, error messages — organized by topic in bullet points.

### Automatic Compaction

When the loop reaches `context.compact_threshold` (default: 100,000 tokens), the runtime gives the agent a memory-flush opportunity and then compacts automatically. A preflight check can compact sooner when the next request would exceed the working budget. Automatic compaction does not require the `loop_compact` tool to be enabled.

### Manual Compaction

When `loop_compact` is enabled (it is disabled by default), an agent can call it at any time. Uses:

- Recording important information in the summary before the threshold is reached
- Keeping the loop focused on the current task
- Reducing token costs

### The loop_compact Tool

```
loop_compact()
```

The only parameter is an optional `instructions` string (guidance for the summarizer). The tool does not accept a summary. When called:

1. The runtime makes a dedicated LLM call to summarize the conversation
2. Old loop entries are deleted (audited if enabled)
3. The summary is inserted as the new conversation starting point

### Compact Threshold

The `context.compact_threshold` setting (default: 100,000) defines the token count that triggers automatic compaction.

### Compaction Model

By default the agent's own model writes the summary. Set `context.compaction_model` to use a different one, from any configured provider:

```json
"context": {
  "compaction_model": { "provider": "openrouter", "model_id": "google/gemini-2.5-flash" }
}
```

If that model can't be reached (the provider isn't configured, or its key is missing), the compaction fails: the history is kept and a `compaction_failed` row in `adf_logs` names the model and the reason. The runtime does not switch to the agent's model. Fix the provider, or remove `compaction_model`.

### Summarizer input budget

Compaction serializes full textual tool arguments, results and thinking, including
call IDs and error status. Individual arguments and results are not shortened.

The runtime uses the selected summarizer's tokenizer to estimate the complete
input, including its system prompt, transcript wrapper and compaction instructions.
For the agent's own model, the existing compaction threshold supplies a planning
allowance. The runtime reserves 28,192 output tokens and 1,024 tokens of margin.
A 300,000-token threshold therefore normally permits up to 270,784 estimated input
tokens, including prompt overhead. The input budget is at least 8,192 tokens, so
compaction also works with a low threshold.

A different summarizer uses a conservative allowance of at most 100,000 tokens
and no more than the host's allowance, unless its existing model configuration
already supplies a `compact_threshold` hint. Its explicit positive `max_tokens`
can lower the output reserve. These values are estimates. The runtime does not read the
context capacity of the model, and provider tokenizers may differ from local estimates.
Provider rejection, empty summaries, and unfinished summaries (output limit or
a tool request) leave history intact.

The whole transcript is retained when it fits. Otherwise a bounded search keeps
approximately 20% beginning and 80% recent text, with an explicit omitted-middle
marker. `compaction_input` log rows record estimated input tokens, the budget,
original/retained character counts, omitted characters, the exact compaction
system prompt, any `loop_compact` instructions, and the summarized seq range.
Larger inputs consume more summarizer tokens.

For unresolved research questions that must remain available independently of a
summary, see [Persistent investigations](../knowledge/persistent-investigations.md)
for the skill and activation workflow. Keep a
durable pointer in mind or loop instructions, then read the journal with existing
file tools when resuming. Optional agent-authored lambdas can publish updates
through `loop_inject`; there is no investigation-specific runtime integration.

## Audit

The **audit system** stores compressed copies of loop entries, messages, and files, so that the data remains available after a clear, compaction, or deletion.

The owner configures what is recorded. The agent can read `adf_audit` with `db_query` (SELECT only; the table is append-only, so writes are rejected). See the `self-observation` skill for how to decompress rows.

In Studio, scrolling to the top of a fully loaded loop shows **Load archived** when that loop has audit snapshots; each click reads one page of archived rows, newest first, merged across snapshots in display order. Rows still live, or archived from inside the live window (a slice cleared from the middle), are not shown there. Archived messages are display-only and never re-enter the model's context; the line above a live compaction summary marks that boundary.

### How Audit Works

**Loop audit (on clear/compaction):**

1. Before deletion, the cleared loop entries are serialized to JSON
2. The JSON is compressed using **brotli compression** for efficient storage
3. The compressed snapshot is stored in the `adf_audit` table with metadata: `source`, the seq range of the archived entries (`start_seq`/`end_seq`), `entry_count`, `size_bytes`, `created_at`
4. The original rows are then deleted. Their seqs can be found through the snapshot's seq range

**Per-message audit (on ingestion/send):**

When audit is enabled for inbox or outbox, the runtime also captures individual messages at ingestion/send time:

1. The full ALF message — including inline base64 attachment data — is captured before the data is stripped and files are extracted to the filesystem
2. The JSON is brotli-compressed and stored in `adf_audit` with source `inbox_message` or `outbox_message` and `ref` set to the message id
3. This provides a forensic record of exactly what was sent/received, even if extracted attachment files are later modified or deleted by the agent

Per-message capture is the message archive: deleting inbox/outbox messages later does not write additional audit rows (batch `inbox`/`outbox` audit rows exist only in files created by older versions).

**File audit (on deletion):**

When file audit is enabled, `fs_delete` snapshots the file's content (as base64), path (also stored in the row's `ref` column), mime type, and size before the file is deleted. Binary content (images, audio, etc.) is stored only in `adf_files`; the loop records the tool call metadata without the bytes.

### Configuring Audit

Audit is configured per data source, under `context.audit` in the agent config:

```json
{
  "context": {
    "audit": {
      "loop": true,
      "inbox": true,
      "outbox": true,
      "files": true
    }
  }
}
```

A top-level `audit` object is read only when `context.audit` is absent. New agents always have `context.audit`. When an agent that has it writes `audit` or `audit.<key>` with `sys_update_config`, the runtime changes `context.audit`.

Each source (loop, inbox, outbox, files) can be independently toggled. **`loop` defaults to `true`; `inbox`, `outbox`, and `files` default to `false`.** Loop audit is on by default because compaction removes history during normal operation. When `inbox` or `outbox` is enabled, each message is captured at ingestion/send time. When `files` is enabled, file content is snapshot before deletion via `fs_delete`. In Studio, set these options under **Audit Control** in the agent's configuration. An agent can request a change with `sys_update_config({ "path": "context.audit.inbox", "value": true })` (see [sys_update_config](tools.md#sys_update_config)). `sys_update_config` requires the owner's approval by default.

### Audit Sources

| Source | Trigger | Key Columns | What's Stored |
|--------|---------|-------------|---------------|
| `loop` | Loop clear / compact | `start_seq`, `end_seq` (seq range) | Serialized loop entries |
| `inbox_message` | Message received | `ref` = message id | Full ALF message with inline attachment data |
| `outbox_message` | Message sent | `ref` = message id | Full ALF message with inline attachment data |
| `file` | File deleted via `fs_delete` | `ref` = path | File path, content (base64), mime type, size |
| `inbox` / `outbox` | *(legacy only — no longer written)* | — | Batch of deleted messages |

Rows written by older versions may have NULL `start_seq`/`end_seq`/`ref`.

### Which Operations Trigger Audit

- `loop_compact` — Audits old loop entries before removing them
- `loop_clear` — Audits entries before deletion
- `fs_delete` — Audits file content before deletion (if files audit enabled)
- **Message receive** — Audits the full inbound ALF message (per-message, if inbox audit enabled)
- **Message send** — Audits the full outbound ALF message (per-message, if outbox audit enabled)

Message deletion (`msg_delete`) writes no audit rows — the per-message capture at arrival/send is the archive. If audit is disabled for a source, data is permanently deleted on clear/compact/delete, and no per-message or per-file audit entries are created. Messages that arrived while audit was disabled (or before per-message capture existed) have no audit row — enabling audit later does not retroactively archive them.

## The Mind File (mind.md)

`mind.md` is the agent's persistent working memory. Unlike the loop (which gets compacted), the mind file persists indefinitely.

### What Goes in Mind

`mind.md` is the index of the agent's memory pages and is loaded every turn. The default file has two sections:

- **`## Always`** — a few lines that must load every turn (the owner, the owner's preferences and corrections, current focus)
- **`## Pages`** — a catalog of one-line links to pages in `mind/<slug>.md`

Long-term knowledge is stored in the pages (`mind/<slug>.md`, with typed YAML frontmatter, loaded on demand); `mind/log.md` is the append-only history of mind changes. See [Agent Memory](agent-memory.md) for the full pattern — page contract, citations, and the retrieval recipe.

### Mind vs. Instructions

| Aspect | Instructions | Mind |
|--------|-------------|------|
| Purpose | Identity and rules | Knowledge and memory |
| Mutability | Immutable (by agent) | Freely writable |
| Content | Who the agent is | What the agent knows |
| Growth | Static | Grows over time |

### Injection Behavior

`mind.md` is injected into the system prompt as a session-start snapshot, conditional on `include_base_prompt` being enabled (or a `{{mind.md}}` placeholder appearing in the agent's `instructions`). Mid-session writes update the file on disk but do not refresh the injected version. After compaction or loop clear, the runtime re-reads the latest `mind.md` and injects the fresh content. The agent must call `fs_read("mind.md")` to see its own mid-session writes.

## Loop Management Tools

### loop_compact

```
loop_compact()
loop_compact(instructions: "Preserve the deploy checklist verbatim.")
```

Trigger LLM-powered compaction. The runtime generates a summary, clears old entries, and inserts the summary. Accepts an optional `instructions` string to steer what the summary preserves. See [Compaction](#compaction) above.

### loop_clear

```
loop_clear()                    # Clear all entries
loop_clear(end: 5)              # Clear first 5 entries
loop_clear(end: -5)             # Clear all except last 5
loop_clear(start: -10)          # Clear last 10 entries
loop_clear(start: 2, end: 8)   # Clear entries 2 through 7
```

Delete loop entries using Python-style slicing. If audit is enabled, entries are compressed and stored in `adf_audit` before deletion. See [Tools > loop_clear](tools.md#loop_clear) for full details.

### loop_inject (code execution only)

```javascript
await adf.loop_inject({
  content: 'inbox_summary: 3 unread messages from monitor',
  category: 'inbox_summary',
  key: 'inbox_summary'
})
```

Inject **user context** into the active loop from code execution (`sys_code`/`sys_lambda`). Not a regular tool — controlled via the **Code Execution** config section (`code_execution.loop_inject`). ADF writes an auditable versioned `[Context: …]` loop entry immediately, then queues it for the next model boundary. This preserves valid tool-call ordering: context is never inserted between an assistant `tool_use` and its user `tool_result`.

Use `category` to name the kind of context; ADF records the runtime-derived origin so code cannot forge it. Use a stable `key` for mutable state such as a skills registry; if several keyed updates arrive before the next model call, only the latest is sent, while every version stays in `adf_loop` for audit. A key does not remove a value that has already been delivered in provider history. On restart, only the latest keyed entry is re-queued; unkeyed one-shot notices are not replayed. Only text with the user role is accepted. System, assistant, tool-call, and tool-result injection are not available.

## Strategies for Long-Running Agents

### Regular Compaction

For agents that run frequently, set a reasonable `context.compact_threshold` and let automatic compaction handle it. The runtime summarizes, clears the old context, and inserts the summary back into the loop (it is not written to mind).

### Structured Mind

By default, `mind.md` is a small index (`## Always` facts and a `## Pages` catalog), pages are stored in `mind/<slug>.md` with typed frontmatter, and `mind/log.md` records changes:

```markdown
# Mind

## Always
- Owner: Alex; current focus: Q1 report

## Pages
- [Monitor agent](adf-file://mind/monitor-agent.md) — slow on weekends, prefers batch queries
```

See [Agent Memory](agent-memory.md) for the full pattern.

### Database for Structured Data

For data that's better stored in tables than in markdown, use `db_execute` to create local tables:

```sql
CREATE TABLE local_observations (
    timestamp INTEGER,
    category TEXT,
    observation TEXT
);
```

This keeps the mind file for narrative memory and uses tables for structured data.

## Clearing Agent State

In Studio, **Clear Agent State** at the end of the agent's configuration resets an agent without recreating the file. After a confirmation it clears:

- `README.md` (the document)
- `mind.md`
- The `main` loop (conversation history); inner loops are not cleared
- All inbox messages

The config, `soul.md`, identity, and other workspace files are kept. If loop audit is enabled, the cleared loop entries are archived to the audit log first.
