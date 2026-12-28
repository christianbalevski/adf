---
type: guide
description: The virtual filesystem — README.md, mind.md, soul.md, protection levels, templating, meta keys, local tables, adf-file:// links
see_also:
  - memory-management.md — compacting the loop into mind and managing memory over time
  - skills.md — skill packages installed under skills/ in this filesystem
---

# Documents and Files

Every ADF agent has a virtual filesystem stored inside its `.adf` database. This guide covers the primary document, the mind file, and how to work with the filesystem.

## The Primary Document (README.md)

`README.md` is the agent's primary document, a markdown file that states what the agent does and how to interact with it. Its place among the file's other contents is defined in [spec §1.3](../../ADF_SPEC_v0.2.md#13-one-file-one-agent).

Both the agent and the owner can edit the document. Its content depends on the agent's purpose, for example notes, a dashboard, a draft or a report.

### Protection

The primary document has `no_delete` protection by default. Agents can write to it but cannot delete it. See [File Protection Levels](#file-protection-levels).

### Reaching the Document

`README.md` content is not injected into the system prompt. The agent reads it on demand with `fs_read`. If you want the document in the prompt, place a `{{README.md}}` placeholder in the agent's `instructions` (see [Instruction templating](#instruction-templating) below).

## The Mind File (mind.md)

`mind.md` is the agent's working memory, a markdown file with `no_delete` protection. A new agent gets it with two empty sections, `## Always` and `## Pages`, and a change log at `mind/log.md`. See [Agent Memory](agent-memory.md).

### Purpose

Agents store knowledge that changes over time in the mind file: observations, summaries, and notes. The agent can write to it without approval. A change to the `instructions` goes through `sys_update_config`, which needs approval by default.

- **Instructions**: the agent's identity, rules, and constraints
- **Mind**: the agent's knowledge, context, and memory

### Injection Behavior

`mind.md` is injected into the system prompt via a `{{mind.md}}` placeholder in the base prompt (see [Instruction templating](#instruction-templating) below) as a session-start snapshot. Injection is conditional: it happens only when `include_base_prompt` is enabled (or the `{{mind.md}}` token appears in the agent's `instructions`). Mid-session writes via `fs_write` update the file but do not refresh the injected version. The agent reads the file with `fs_read` to see its own mid-session writes. After compaction or loop clear, the runtime re-reads the latest `mind.md` and injects the fresh version.

### Instruction templating

Your `instructions` (and the base system prompt) can pull any workspace file into the system prompt with a `{{<path>}}` placeholder — `{{mind.md}}`, `{{README.md}}`, `{{policy/tone.md}}`, etc. The runtime replaces each with that file's contents at session start.

- **Files only** — placeholders resolve against the virtual filesystem (`adf_files`), never identity keys or config. For dynamic or queried values, use a lambda with `loop_inject`.
- **Snapshot** — files are read once per session and refreshed on compaction / loop clear, never mid-session (keeps the prompt cache warm).
- **Single pass** — content pulled in by a placeholder is not itself scanned for more placeholders (no recursion).
- **Provenance tags** — resolved content is wrapped in `<injected_file path="...">…</injected_file>` tags so the agent can tell injected file data from surrounding harness instructions (any literal `</injected_file>` inside the content is escaped). This tagging applies **only** to system-prompt `{{}}` placeholders — not to inbox messages, tool results, or `fs_read` output.
- **Missing files** render a self-closing `<injected_file path="..." missing="true"/>` marker, so a wrong path is visible in the prompt.
- Templating is independent of the `fs_read` tool — it works even if the agent can't read files itself.

`mind.md` and `soul.md` are injected with the same mechanism.

### Compaction

Compaction replaces older conversation history (loop) with a summary in the loop. Knowledge that must remain after further compactions belongs in `mind.md` or a page under `mind/`. See [Memory Management](memory-management.md) for details.

## The Soul File (soul.md)

`soul.md` describes the agent's voice and identity. Like `mind.md`, it is created with `no_delete` protection, and the agent can rewrite it.

It is injected into the system prompt via a `{{soul.md}}` placeholder in the base prompt, under the same rules as `mind.md`: a session-start snapshot, conditional on `include_base_prompt` (or the token appearing in `instructions`), refreshed on compaction / loop clear.

In contrast to `README.md` and `mind.md`, `soul.md` is not exempt from the `limits.max_file_write_bytes` write cap — see [File Write Size Limits](#file-write-size-limits).

## Virtual Filesystem (adf_files)

All files are stored in the `adf_files` table inside the SQLite database. The filesystem is flat but supports path-like names for organization.

### File Protection Levels

Every file in the virtual filesystem has a protection level that controls what operations agents can perform on it:

| Level | Read | Write | Delete | Description |
|-------|------|-------|--------|-------------|
| `read_only` | Yes | No | No | Agents can read it but cannot write or delete it |
| `no_delete` | Yes | Yes | No | Can be read and written, but not deleted |
| `none` | Yes | Yes | Yes | No restrictions (default) |

`README.md`, `mind.md`, `mind/log.md` and `soul.md` are created with `no_delete`. Studio does not offer to change the protection of `README.md` and `mind.md`. Other files default to `none`.

In the UI, open the file's preview and select a level under **Access → Protection**: **None** (`none`), **No deletion** (`no_delete`) or **Read-only** (`read_only`). The file list shows a badge for protected files.

Tool enforcement:
- `fs_read` — not affected by protection
- `fs_write` — blocked if protection is `read_only`
- `fs_delete` — blocked if protection is `read_only` or `no_delete`

### Reserved Paths

| Path | Protection | Description |
|------|-----------|-------------|
| `README.md` | `no_delete` | The primary document |
| `mind.md` | `no_delete` | Working memory |
| `soul.md` | `no_delete` | Voice and identity |
| `public/*` | `none` | Files readable by other agents without waking the owner |
| `lib/*` | `none` | Support scripts and utilities |

### Recommended Conventions

These paths are recommended and not enforced:

| Path | Purpose |
|------|---------|
| `data/` | Agent-managed data files |
| `imported/<sender>/` | Received agent attachments (namespaced by sender) |
| `lib/` | Support scripts and utilities |
| `public/` | Files visible to other agents |

### Working with Files in the UI

The **Files** tab shows all files in the agent's virtual filesystem, organized in a **collapsible folder tree**. Files are grouped by directory with expand/collapse toggles, folder icons, and file count badges. Each file row shows the filename, the size, the age, and a badge when the file is protected or authorized.

![The Files tab of an agent: the file count, a sort control, collapse, upload and new-file buttons, a search field, a mind folder holding log.md, and file rows with size, age and amber protection badges, no-delete on log.md, mind.md, README.md and soul.md and read-only on skills-registry.json, with no badge on decisions.md. A TABLES section below lists the adf_audit table with its row count. mind.md is open in the center editor.](../assets/screenshots/studio-files-mind.png)

From here you can:

- **Browse the folder tree** — Expand and collapse directories, search, and sort by name or by most recent
- **Open files in the editor** — Double-click a file to open it in the tabbed code editor (see below)
- **Create files** — Click **New file** and enter a path
- **Upload files** — Click **Upload files or folders**, or drag and drop files or folders into the panel. Uploads keep existing files: different content with the same path gets a numbered name, such as `README-2.md`. The upload checks names in order and stops at an identical file or the first available name. Dropped folders retain their directory structure. Files with unrecognized extensions (e.g., `.adf`, `.db`, `.dat`) are stored as binary with `application/octet-stream` MIME type
- **Rename, delete, protect, authorize** — Click a file to open its preview, which has these actions and **Download**. **Delete** is available only at protection `none`. `README.md` and `mind.md` have only **Open in editor** and **Download**
- **View metadata** — The preview shows size, MIME type, protection level, authorization, and created/modified timestamps

![The file preview modal for reports/ridge-survey.md: Open in editor, Download and Rename buttons, a metadata row (size, MIME type, created and modified timestamps), a content preview, an Access section with an Authorized checkbox and Protection choices (None, No deletion, Read-only), and Delete and Close buttons.](../assets/screenshots/file-preview-modal.png)

### Tabbed Code Editor

ADF Studio has a multi-tab code editor (CodeMirror) in the main panel for viewing and editing the agent's files.

- **Multiple tabs** — Open several files at once; tabs show the filename and a dirty indicator
- **Syntax highlighting** — Automatic language detection based on file extension (TypeScript, JavaScript, Python, JSON, Markdown, etc.)
- **Dirty-state tracking** — Unsaved changes are indicated with a dot on the tab; save with `Cmd/Ctrl + S`
- **Live updates** — When an agent modifies a file (e.g., via `fs_write`), the editor tab updates automatically
- **Comment on a selection** — Select text in a file and click **Comment**, or press `Cmd + Option + M` (`Ctrl + Alt + M` elsewhere). The comment waits as a chip in the chat composer; on send, each chip goes ahead of your message as the file path and lines, the selected file text in triple quotes, and `comment:` with what you wrote. Nothing is saved in the file. In the rich markdown view the quote is the markdown source; a selection Studio cannot place in the source is sent as the rendered text and marked so
- **Image viewing** — PNG, JPEG, GIF, WebP, SVG, BMP, ICO, and AVIF files open in a read-only image tab, fitted to the view; click the image or use **Actual size** to see it at 100%. The footer shows dimensions, file size, and type. Images over 25 MB are not displayed. An image tab does not update while it is showing — use **Reload** after the agent rewrites the file
- **Binary file handling** — Other binary files show a placeholder

The first time you open an ADF file, `README.md`, `mind.md` and `soul.md` open in editor tabs, with `README.md` in front; after that Studio reopens the tabs you left open. Double-clicking a file in the Files panel opens it in a new tab.

![The editor with Loops, README.md, mind.md and soul.md tabs, mind.md in front, the markdown formatting toolbar (bold, italic, strikethrough, headings, lists, quote, code, table) above the rendered document, a Raw toggle on the right, and a token count in the corner.](../assets/screenshots/studio-files-mind.png)

### Working with Files via Tools

Agents interact with the filesystem through the `fs_*` tools:

| Tool | Description |
|------|-------------|
| `fs_read` | Read file content (text files return UTF-8, binary files return base64; supports line ranges) |
| `fs_write` | Write, edit, or append files. `mode` is required (`write` \| `edit` \| `append`); edit does single find-and-replace or an atomic `edits[]` batch, plus `replace_all`. Binary supported. |
| `fs_list` | List files, optionally filtered by path prefix |
| `fs_delete` | Delete a file (respects protection) |

### Large Files

The executor applies two output guards to `fs_read` results when they go to the LLM context:

- **Token limit** — Files exceeding `limits.max_file_read_tokens` (~30k tokens) are truncated with a footer showing the full size
- **Large file preview** — Files over 300 lines (but within the token limit) show only the first 50 lines with a size summary

The agent can use `start_line`/`end_line` to paginate past either guard. From code execution (`sys_code`/`sys_lambda`), `fs_read` always returns full content with no truncation:

```javascript
// In sys_code — always gets the full file
const result = await adf.fs_read({ path: 'data/large_dataset.csv' })
const lines = result.content.split('\n')
// process lines...
```

## Meta Keys (adf_meta)

The `adf_meta` table stores key-value pairs with protection levels. Agents use this for operational state (status, counters, notes) and the runtime uses it for system identity (DIDs, version, timestamps).

### Meta Protection Levels

Every key has a protection level that controls what the agent can do:

| Level | Read | Write | Delete | Use Case |
|-------|------|-------|--------|----------|
| `none` | Yes | Yes | Yes | Agent-managed operational state (default) |
| `readonly` | Yes | No | No | System identity and config (DIDs, version) |
| `increment` | Yes | Increment only | No | Monotonic counters (offspring count, spend tracking) |

Protection is set at creation time and cannot be changed by the agent. The human owner can change any protection level through the UI.

Increment validation: both the stored value and the new value must be valid numbers, and the new value must be strictly greater than the current value.

### Working with Meta Keys via Tools

| Tool | Description |
|------|-------------|
| `sys_get_meta` | Read one key's value, or list all entries as `key\tvalue` lines. `db_query` cannot read `adf_meta` |
| `sys_set_meta` | Create or update a key. `inc: true` adds the value to the current number. Optional `protection` parameter on creation |
| `sys_delete_meta` | Delete a key (blocked if `readonly` or `increment`) |

### Working with Meta Keys in the UI

The **Config** tab includes a **Meta Keys** section at the bottom showing all key-value pairs with color-coded protection badges: red for `readonly`, blue for `increment`, gray for `none`.

From here you can:

- **View/edit a key** — Click a row to open the meta key modal
- **Change the value** — Edit the value in the modal textarea and save
- **Cycle protection** — Click the protection button to cycle: `none` → `readonly` → `increment` → `none`
- **Delete a key** — Click Delete in the modal (the owner can delete any key regardless of protection)
- **Add a new key** — Click "+ Add key" to create a new key with a chosen protection level

### System Keys

Keys prefixed with `adf_` are system-managed and set to `readonly` protection. These include `adf_did`, `adf_name`, `adf_handle`, `adf_schema_version`, `adf_created_at`, `adf_updated_at`, and `adf_parent_did`.

The `status` key is created by default with `none` protection for agents to track their current state.

## Local Database Tables

Agents can create their own SQLite tables for structured data.

### Convention

Table names must start with `local_` (e.g., `local_chat_history`, `local_embeddings`). `db_execute` refuses any other name. The `adf_` prefix is reserved for system tables.

### Creating Tables

Agents create tables with the `db_execute` tool, which is disabled by default:

```sql
CREATE TABLE local_subscribers (agent_id TEXT, topic TEXT, subscribed_at INTEGER);
```

### Querying Tables

Use `db_query` for SELECT statements and `db_execute` for INSERT/UPDATE/DELETE. The tables are stored in the `.adf` file.

### Vector Search

The [sqlite-vec](https://github.com/asg017/sqlite-vec) extension is loaded on every ADF database, enabling vector similarity search via `vec0` virtual tables. Use the `local_` prefix as with any agent-created table.

**Creating a vector table:**

```sql
CREATE VIRTUAL TABLE local_embeddings USING vec0(
  document_id TEXT,
  embedding float[384]
);
```

The dimension (e.g. `384`) must match the embedding model you use. Common sizes: 384 (MiniLM), 768 (BERT), 1536 (OpenAI ada-002).

**Inserting vectors:**

```sql
INSERT INTO local_embeddings(document_id, embedding) VALUES (?, ?);
```

Pass the vector as a JSON array (e.g. `[0.1, 0.2, ...]`) via bind parameters.

**Querying nearest neighbors:**

```sql
SELECT document_id, distance FROM local_embeddings
WHERE embedding MATCH ? AND k = 10;
```

The `MATCH` clause performs brute-force nearest-neighbor search using Euclidean (L2) distance. The `k` parameter controls how many results to return. This scales well for up to tens of thousands of vectors per table.

**Important notes:**

- Vectors are stored in binary format internally. Reading the raw `embedding` column returns binary data, not a JSON array — use `MATCH` queries for search, not raw column reads.
- Dimension mismatches on insert produce a clear error (e.g. inserting a 3D vector into a `float[4]` column).
- Updates to both metadata fields and embeddings are supported. Updated vectors participate in search immediately.
- To generate embeddings, use your existing tools — call an embedding API from `sys_code` or a lambda, then insert the resulting vectors via `db_execute`.

### Viewing Tables in the UI

The **Files** tab includes a section for database tables where you can:

- See all `local_*` tables and their row counts
- View table data in pages
- Drop `local_*` tables
- View the `adf_audit` table (read-only), which holds archived history

## File Write Size Limits

The `limits.max_file_write_bytes` setting (default: 5 MB) controls the maximum size of files an agent can write via `fs_write`. If the content exceeds this limit, the write is rejected with an error message. Base64 content counts by its decoded size. The agent can request a higher limit with [`sys_update_config`](tools.md#sys_update_config), which needs the owner's approval.

This limit does not apply to `README.md` or `mind.md`. It applies to `soul.md`.

## The adf-file:// Protocol

ADF Studio registers a custom `adf-file://` protocol for referencing files stored inside the ADF database. It supports both inline images and clickable links to other workspace files.

### Usage

Reference ADF files in markdown using the `adf-file://` scheme:

```markdown
[see notes](adf-file://notes/research.md)
![Screenshot](adf-file:///screenshot.png)
```

- **Links** — Clicking an `adf-file://` link opens the target file in a new editor tab (or activates it if already open). Works in both the markdown editor and the agent loop.
- **Images** — The protocol serves file content directly from the `adf_files` table, so images render inline without extracting to disk.

### Image Support in the Editor

The markdown editor supports:

- **Inline images** — Standard markdown image syntax with `adf-file://` URLs
- **Resizable images** — Drag handles to resize; dimensions are preserved through markdown round-trips as HTML `<img>` tags
- Spaces in file paths are automatically percent-encoded (`%20`)
