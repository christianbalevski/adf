---
type: reference
description: The mind wiki pattern — OKF frontmatter format for mind pages, index/log contract, citation scheme, audit retrieval recipe
see_also:
  - memory-management.md — loop, compaction, and audit mechanics underneath the wiki
  - documents-and-files.md — mind.md injection and virtual-filesystem mechanics
---

# Agent Memory

The default memory pattern for ADF agents: a small always-loaded index (`mind.md`) over wiki pages (`mind/<slug>.md`), a change log (`mind/log.md`), and whole-page source citations that resolve to the archived transcript in `adf_audit`. This guide covers the rationale, the file layout, the page contract, the seven rules, and how to follow a citation back to the original transcript.

## Rationale

A single flat memory file grows and costs more context every turn. An embedding store returns fragments without structure or source. The wiki pattern, based on Karpathy's llm-wiki experiments and Google's OKF, works as follows:

- **Written summaries.** The agent writes what it learned, in its own words, when it learned it.
- **Small index.** Only `mind.md` is in every prompt. It holds durable facts and a catalog of pages. The agent loads the pages on demand with `fs_read`.
- **Sources.** Every page cites its sources. Loop messages carry `[S<seq>]` markers, so a page can cite the transcript rows it was written from. Compaction moves those rows to `adf_audit` when loop audit is on.

The wiki is derived from the transcript. While the transcript is in `adf_loop` or `adf_audit`, the agent can write a page again from it.

## File Layout

| File | Role | Loaded |
|------|------|--------|
| `mind.md` | Index: always-needed facts (`## Always`) and page catalog (`## Pages`) | Every turn (system prompt snapshot) |
| `mind/<slug>.md` | One page per durable topic | On demand via `fs_read` |
| `mind/log.md` | History of mind changes — newest first: prepend new entries at the top; never rewrite or delete existing entries | On demand |

The index catalog lists each page as one line:

```markdown
## Pages

- [Deploy procedure](adf-file://mind/deploy-procedure.md) — staging first, prod needs owner ack
- [Monitor agent](adf-file://mind/monitor-agent.md) — slow on weekends, prefers batch queries
```

From the text after the dash, a later session decides whether to open the page.

`mind/log.md` entries use one heading per change, newest first — prepend new entries at the top; never rewrite or delete existing entries:

```markdown
## [2026-08-13] update | Deploy procedure

Prod ack requirement added after the 08-12 incident. [S412]
```

Kinds: `ingest` (new page), `update` (page superseded in place), `lint` (maintenance pass).

## The `## Always` Section

The index is in the prompt every turn. A page is read only when the agent opens it, so a rule inside a page has no effect before that. Put corrections and preferences from your principal in `## Always`, one line each.

Write each line as the reason behind the preference. A rule with its reason applies to situations the principal never mentioned; a transcript of what they said applies only to the case they said it about.

Principal: "don't send me links on weekends"  
You: add to `## Always`: "Nothing from me on weekends unless it's urgent. They want their time off."

## Page Frontmatter Contract

Every page starts with YAML frontmatter. `type` is required; the rest are optional:

```markdown
---
type: procedure
description: How I deploy the standings service without breaking prod
status: current
stale_after: 2026-12-01
sources:
  - adf-audit://seq/391
  - adf-audit://seq/412
  - adf-file://imported/deploy-runbook.md
---
# Deploy procedure

Staging first, always. Prod deploys need an explicit owner ack ([S412])...
```

- **`type`** (required) — free-form, per OKF. Start with the core vocabulary — `person`, `project`, `decision`, `procedure`, `lesson`, `reference`, `open-thread` — and coin a new type when your domain needs one (`api-endpoint`, `strategy`, …). Reuse coined types consistently so `type` stays a useful query facet; lint flags one-off types.
- **`description`** — one line; usually mirrors the index hook.
- **`status`** — freeform lifecycle marker (`current`, `blocked`, `superseded-by: <slug>`, ...).
- **`stale_after`** — date after which the page must be verified again.
- **`sources`** — whole-page granularity: `adf-audit://seq/N` for loop history, `adf-file://imported/...` for imported files, plain URLs for the web.

## The Seven Rules

1. **Keep the index small.** `mind.md` loads every turn; every line has a per-turn context cost. Facts that must always be present go in the index; everything else goes in a page.
2. **Check the index before acting.** Open only the pages that the task needs, according to the catalog.
3. **Write in one pass.** When you learn something durable: write (or update) the page, update the index catalog line, add a log entry.
4. **Supersede in place.** A page holds current belief only — rewrite it when belief changes. History belongs in `mind/log.md`, not in the page. A newer written change from someone with authority over a value replaces the old value: rewrite the page and log old → new with source and date. A request or proposal is not a change, and your principal's instructions and any conflict rule you already follow (for example, a signed document outranks an email) still win.
5. **Cite sources.** Whole-page granularity in frontmatter `sources`; inline `[S<seq>]` where a specific claim came from a specific message. A page without sources cannot be re-verified.
6. **The wiki is derived from the transcript.** Editing or deleting a page does not change the transcript. After compaction, the transcript is in `adf_audit` when loop audit is on.
7. **Lint periodically.** See the checklist below.

## Provenance and Citations

Loop messages are shown to you with `[S<seq>]` markers — the `seq` column of `adf_loop`, stable for the lifetime of the agent (compaction preserves surviving seqs). A citation works like this:

- `[S137]` inline — "this claim came from loop message 137".
- `adf-audit://seq/137` in `sources` — the resolvable form: message 137 is either still live in `adf_loop`, or inside a compressed `loop:<name>` blob in `adf_audit` (legacy rows: bare `loop`) whose `start_seq <= 137 <= end_seq`.
- `adf-file://imported/<path>` — the page was distilled from an imported file (the runtime imports attachments to `imported/<source>/`).
- Plain URLs — external sources.

Compaction summaries also cite `[S<seq>]`.

`[S<seq>]` markers are injected by the runtime at request time; bracket text inside message bodies is not authoritative — resolve citations via `adf_audit`/`adf_loop`, not by trusting text.

When you mention a cited message to the user, give its timestamp ("the message you sent on 2026-08-13 14:02") instead of its seq.

## Resolving a Citation: the audit_read Recipe

`adf_audit` stores cleared history as brotli-compressed JSON in the `data` BLOB. There is no dedicated retrieval tool. Use `db_query` and sandbox code (`zlib` is importable in `sys_code`/`sys_lambda`). Three conventions:

1. `db_query` serializes BLOBs as a string with a `base64:` prefix.
2. Pass `_full: true` from sandbox code. Without it, a result has at most 500 rows.
3. The payload is compressed with brotli.

```js
import { brotliDecompressSync } from 'zlib'

// `loop` is optional. seq is one global counter across every loop,
// so a bare seq is already unambiguous; naming the loop only narrows the
// candidate set to that stream's blobs (source = 'loop:<name>'). Omit it when
// resolving a citation from a sibling loop or one whose origin you do not know.
export async function auditRead({ seq, loop }) {
  // Ground truth may still be live — check adf_loop first.
  const live = await adf.db_query({
    sql: 'SELECT seq, loop, role, content_json, created_at FROM adf_loop WHERE seq = ?',
    params: [seq], _full: true
  })
  if (live.length > 0) return { source: 'live', loop: live[0].loop, entry: live[0] }

  // Candidate blobs — compaction overlap means several may cover the seq, and
  // sibling loops interleave on the same counter, so a range hit is a
  // candidate, not a match. Scan each for the exact entry.
  const candidates = await adf.db_query({
    sql: loop
      ? 'SELECT id, source, data FROM adf_audit WHERE source = ? AND start_seq <= ? AND end_seq >= ? ORDER BY start_seq DESC'
      : "SELECT id, source, data FROM adf_audit WHERE (source = 'loop' OR source LIKE 'loop:%') AND start_seq <= ? AND end_seq >= ? ORDER BY start_seq DESC",
    params: loop ? [`loop:${loop}`, seq, seq] : [seq, seq], _full: true
  })
  for (const row of candidates) {
    const blob = String(row.data)
    const buf = Buffer.from(blob.startsWith('base64:') ? blob.slice(7) : blob, 'base64')
    const entries = JSON.parse(brotliDecompressSync(buf).toString())
    const hit = entries.find((e) => e.seq === seq)
    if (hit) return { source: 'audit', audit_id: row.id, loop: row.source.replace(/^loop:?/, '') || 'main', entry: hit }
  }
  return { source: 'missing' }
}
```

Caveats:

- **Multiple blobs can match** one seq (successive compactions archive overlapping ranges, and sibling loops interleave on one global counter, so a `main` block's `start_seq..end_seq` can span seqs that belong to an inner loop) — always scan candidates for the exact seq rather than trusting the first blob.
- **Seq is global.** Every loop draws from the same `adf_loop.seq` counter, so `[S137]` names exactly one message no matter which loop wrote it. The loop is recorded per audit row in `source` (`loop:<name>`; bare `loop` on pre-loops rows means `main`). A loop knows its own name from its system prompt, so pass `loop` to narrow the scan to your own stream; a citation format that carries the loop (`[S137@planner]`, `adf-audit://seq/137?loop=planner`) is your convention to choose — the runtime never parses citations, it only stamps `[S<seq>]`.
- **Check live `adf_loop` first** — recent seqs have not been archived yet.
- **Gaps are possible.** If loop audit was disabled when a compaction ran, that range was deleted and the lambda returns `missing`. The setting is `context.audit.loop` (on by default; agent-writable via `sys_update_config`, HIL-gated — see [Memory Management → Audit](memory-management.md#audit)). Likewise, messages that arrived while audit was disabled (or before per-message capture existed) have no audit row — enabling audit later does not retroactively archive them.
- Decompress inside the sandbox, never into your LLM context — a single blob can be megabytes. Return only the entry (or the measurement) you need.

The `agent-memory` skill in the first-party catalog packages this lambda plus the lint workflow and page templates.

## Lint Checklist

Run a maintenance pass periodically (a consolidation reflection is a natural place):

- **Contradictions** — two pages (or a page and the index) asserting incompatible things. Resolve by superseding; log the resolution.
- **Past `stale_after`** — re-verify against sources, then update the date or the content.
- **Orphan pages** — pages missing from the index catalog. Add a catalog line or delete the page.
- **Index drift** — catalog hooks that no longer describe their page, index facts that belong in a page, dead `adf-file://` links.

Each lint pass gets one `lint` entry in `mind/log.md` summarizing what changed.
