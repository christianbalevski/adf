import type { AdfWorkspace } from '../adf/adf-workspace'
import type { LLMMessage, ContentBlock } from '../../shared/types/provider.types'
import type { LoopTokenUsage } from '../../shared/types/adf-v02.types'
import type { AgentExecutionEvent } from '../../shared/types/ipc.types'
import { applyFileRefChanges, type FileRefChange } from '../../shared/utils/file-ref'
import type { FileRefHolder } from '../adf/file-ref-registry'

/** A code-authored context message that is waiting for a safe model boundary. */
export interface QueuedContextInjection {
  role: 'user'
  text: string
  category: string
  origin: string
  key?: string
  /** Loop seq of the row the injector already persisted — stamped onto the
   *  session message at drain time so [S<seq>] markers can cite it. */
  seq?: number
  /** Set by a `loop_send` with `wake: true` that arrived mid-turn: the message
   *  is read at the next model boundary if the turn continues, but if the turn
   *  ends first the pool runs one more turn to drain it. Distinguishes a wake
   *  send from a `wake: false` send or a `loop_inject`, which are content the
   *  target reads whenever it next runs and never trigger an extra turn. */
  wake?: boolean
}

/**
 * The live event of an injection whose row is already in the loop. It carries
 * the row's exact text and seq, so a client renders it as a reload does. The
 * queue drain emits nothing: this is the row's only live event.
 */
export function contextInjectedEvent(injection: QueuedContextInjection): AgentExecutionEvent {
  const { category, origin, key, text, seq } = injection
  return {
    type: 'context_injected',
    payload: { category, origin, ...(key ? { key } : {}), content: text, delivery: 'next_boundary', ...(seq !== undefined ? { seq } : {}) },
    timestamp: Date.now(),
  }
}

/** One message release() dropped: its row when the row holds the same content, else the message itself. */
type ReleasedMessage = LLMMessage | { row: number; created_at?: number }

export class AgentSession implements FileRefHolder {
  private messages: LLMMessage[] = []
  private workspace: AdfWorkspace
  private sessionId: string

  // Retry buffer for loop writes whose immediate write-through INSERT failed
  // (DB busy/closed). Normally empty: addMessage/appendContextEntry persist
  // synchronously (WAL + synchronous=NORMAL makes this sub-ms), so flushToLoop
  // is a cheap safety net that only re-attempts failed inserts. `backref` is
  // the live LLMMessage (when any) so the retry can stamp msg.seq late.
  private pendingLoopWrites: { role: 'user' | 'assistant'; content: ContentBlock[]; model?: string; tokens?: LoopTokenUsage; createdAt: number; backref?: LLMMessage }[] = []

  // Context injections arrive from code while a model/tool turn may be in
  // progress. They must never be inserted between an assistant tool_use and
  // its user tool_result, so the executor drains this queue only immediately
  // before a model request.
  private pendingContextInjections: QueuedContextInjection[] = []

  /** Set by release() until the history is read back: `messages` is empty
   *  although the stream holds rows. `lastRow` is the newest row at that time. */
  private released: { history: ReleasedMessage[]; lastRow: number } | null = null

  /** When the in-memory history was last filled or extended (the idle sweep's clock). */
  lastUsedAt = Date.now()

  constructor(workspace: AdfWorkspace) {
    this.workspace = workspace
    this.sessionId = `session-${Date.now()}`
    // File references in this session follow renames and deletes of the file
    // (the registry holds the session weakly; a dropped session is forgotten).
    // Test doubles may stand in for the workspace without a database.
    const db = (workspace as Partial<AdfWorkspace>).getDatabase?.()
    db?.getFileRefRegistry?.().addHolder(this)
  }

  /**
   * A referenced file was renamed, moved or deleted (the loop rows were
   * rewritten already): rewrite this session's copies to match. A changed
   * message gets a new content array and the session a new array reference,
   * so request caches keyed by array identity rebuild.
   */
  applyFileRefChanges(changes: readonly FileRefChange[]): void {
    let changed = false
    const kept = (this.released?.history ?? []).filter((m): m is LLMMessage => !('row' in m))
    for (const msg of [...this.messages, ...kept]) {
      if (!Array.isArray(msg.content)) continue
      const next = applyFileRefChanges(msg.content, changes)
      if (next === msg.content) continue
      msg.content = next
      changed = true
    }
    for (const entry of this.pendingLoopWrites) entry.content = applyFileRefChanges(entry.content, changes)
    if (changed) this.messages = this.messages.slice()
  }

  getMessages(): LLMMessage[] {
    return this.messages
  }

  addMessage(msg: LLMMessage, meta?: { model?: string; tokens?: LoopTokenUsage }, opts?: { skipLoop?: boolean; seq?: number }): void {
    // Dispatch reads a released history back before a turn. A caller that
    // skipped that (or whose read failed) must not start a new history here:
    // every later request would silently miss the rows before this message.
    if (this.released) {
      this.restoreFromLoop()
      if (opts?.skipLoop && typeof opts.seq === 'number' && this.messages.some(m => m.seq === opts.seq)) return
    }
    const now = Date.now()
    this.lastUsedAt = now
    msg.created_at = now
    this.messages.push(msg)

    // Callers that already persisted this exact content to the loop (e.g. an
    // owner message appended at delivery time) skip the buffered write —
    // the message is in context AND in the loop, just not twice. When the
    // caller knows the persisted row's seq it hands it over so the live
    // message still gets its [S<seq>] marker at provider conversion.
    if (opts?.skipLoop) {
      if (typeof opts.seq === 'number') msg.seq = opts.seq
      return
    }

    const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text' as const, text: msg.content }]
    // Inline media bytes are never persisted. Media that belongs in history is a
    // `file_ref` block (the file lives in adf_files), which is persisted as is.
    const persistContent = content.filter(b => !isInlineMediaBlock(b))
    this.persistLoopEntry({
      role: msg.role as 'user' | 'assistant',
      content: persistContent,
      model: meta?.model,
      tokens: meta?.tokens,
      createdAt: now,
      backref: msg
    })
  }

  /** Write a loop entry through to SQLite immediately so it is durable the
   *  moment it exists (no buffered-turn durability window). On INSERT failure
   *  (DB busy/closed) fall back to buffering so flushToLoop retries later —
   *  a write error must never crash the turn or lose the entry silently.
   *  On success the insert's seq is stamped onto the live message (backref)
   *  so provider conversion can inject its [S<seq>] marker.
   *
   *  Returns the inserted row's seq, or `undefined` when the insert failed and
   *  the entry was buffered for retry (the seq only exists after a successful
   *  INSERT). Callers use it to stamp the live event that renders the same row,
   *  so the chat panel's entries carry the same `seq` live as they do after a
   *  reload through `parseLoopToDisplay`. */
  private persistLoopEntry(entry: { role: 'user' | 'assistant'; content: ContentBlock[]; model?: string; tokens?: LoopTokenUsage; createdAt: number; backref?: LLMMessage }): number | undefined {
    // If earlier entries are already queued behind a failed insert, queue this
    // one too — writing it now would leapfrog the failed entry in seq order,
    // and a retried row landing at the tail puts tool_result before its
    // tool_use on restore (provider 400 → destructive strip). The next
    // successful flush drains everything in original order.
    if (this.pendingLoopWrites.length > 0) {
      this.pendingLoopWrites.push(entry)
      return undefined
    }
    try {
      const seq = this.workspace.appendToLoop(entry.role, entry.content, entry.model, entry.tokens, entry.createdAt)
      if (entry.backref) entry.backref.seq = seq
      return seq
    } catch (error) {
      console.error('[AgentSession] Immediate loop write failed — buffering for retry:', error)
      this.pendingLoopWrites.push(entry)
      return undefined
    }
  }

  /**
   * Retry-flush entries whose immediate write-through insert failed.
   * Normally a no-op (the buffer only holds failed inserts). Still called on
   * per-step boundaries, turn_complete, and every shutdown path so a transient
   * DB error can't silently drop an entry.
   */
  flushToLoop(): void {
    if (this.pendingLoopWrites.length === 0) return
    // Wrap all inserts in a single transaction to avoid per-INSERT fsync.
    // On failure keep the buffer for a later retry — bare call sites
    // (executor finally) must never receive a throw.
    // Collect seq assignments inside the transaction but stamp them only after
    // commit — a rolled-back INSERT's seq must never leak onto a live message.
    const assignments: Array<{ backref: LLMMessage; seq: number }> = []
    try {
      this.workspace.transaction(() => {
        for (const entry of this.pendingLoopWrites) {
          const seq = this.workspace.appendToLoop(entry.role, entry.content, entry.model, entry.tokens, entry.createdAt)
          if (entry.backref) assignments.push({ backref: entry.backref, seq })
        }
      })
    } catch (error) {
      console.error('[AgentSession] Loop retry-flush failed — keeping buffer for later retry:', error)
      return
    }
    this.pendingLoopWrites = []
    for (const a of assignments) a.backref.seq = a.seq
    // Late seq assignment mutates messages already inside the provider's
    // conversion cache (keyed by array identity + length): replace the array
    // reference so the next conversion rebuilds with the [S<seq>] markers.
    if (assignments.length > 0) {
      this.messages = this.messages.slice()
    }
  }

  /** True while retry-buffered loop writes are still undurable. `flushToLoop`
   *  keeps its buffer on failure by contract, so any caller that would follow a
   *  flush with `reset()` (idle sweep) must check this first — reset drops the
   *  buffer and the rows are gone. */
  hasPendingWrites(): boolean {
    return this.pendingLoopWrites.length > 0
  }

  /** True while code-authored context is queued but not yet delivered to the
   *  model. Unkeyed injections exist ONLY here (the loop row is audit-only and
   *  is never replayed), so releasing the session would silently drop them. */
  hasPendingContextInjections(): boolean {
    return this.pendingContextInjections.length > 0
  }

  /** True while a `wake: true` inter-loop delivery is queued but not yet drained
   *  into the model. The pool checks this at the target's turn boundary: still
   *  pending ⇒ the turn ended before reading it ⇒ run one more turn to drain it;
   *  already drained ⇒ it was read mid-turn ⇒ no extra turn. */
  hasPendingWakeInjection(): boolean {
    return this.pendingContextInjections.some(i => i.wake === true)
  }

  /** Read-only view of what is queued, for callers that must decide whether a
   *  release would actually lose anything (the loop pool's idle sweep: an
   *  inter-loop injection whose row is already durable in the stream is
   *  replayed by the rehydrate, so it is safe to drop). */
  peekPendingContextInjections(): readonly QueuedContextInjection[] {
    return this.pendingContextInjections
  }

  /** Append a context entry to the loop ONLY — not to the LLM message history.
   *  Stored as a user-role loop entry with a [Context: <category>] prefix for
   *  UI/SQL visibility ("No Secrets"). The model already receives this content
   *  through the request itself (system prompt via the `system` param, dynamic
   *  instructions as a per-call trailing user message), so including it in
   *  `messages` would send it twice — a ~30k+ token duplication per request
   *  when large files are injected into the system prompt.
   *
   *  Returns the persisted row's seq (undefined if the insert was buffered for
   *  retry) so the caller can stamp the matching `context_injected` event. */
  appendContextEntry(category: string, content: string): number | undefined {
    const block: ContentBlock = { type: 'text', text: `[Context: ${category}] ${content}` }
    return this.persistLoopEntry({
      role: 'user',
      content: [block],
      createdAt: Date.now()
    })
  }

  /**
   * Queue code-authored user context for the next safe model boundary.
   *
   * The caller has already persisted the exact text to adf_loop.  Keeping
   * persistence outside this method makes audit durable immediately, while
   * `drainContextInjections` can safely add it to the active session later.
   * A key coalesces pending state: the last value wins until delivery, but all
   * versions remain in the loop audit trail.
   */
  queueContextInjection(injection: QueuedContextInjection): void {
    if (injection.key) {
      const priorIndex = this.pendingContextInjections.findIndex(entry => entry.key === injection.key)
      if (priorIndex >= 0) this.pendingContextInjections.splice(priorIndex, 1)
    }
    this.pendingContextInjections.push(injection)
  }

  /**
   * Move queued context into the actual provider message history. Call only at
   * a model boundary after the preceding tool batch has its complete results.
   *
   * Entries skip loop persistence because `loop_inject` writes them atomically
   * at enqueue time. Appended in place, so the conversion caches keyed by the
   * array extend rather than rebuild.
   */
  drainContextInjections(): QueuedContextInjection[] {
    if (this.pendingContextInjections.length === 0) return []
    const pending = this.pendingContextInjections.splice(0)
    for (const injection of pending) {
      this.addMessage(
        { role: 'user', content: [{ type: 'text', text: injection.text }] },
        undefined,
        { skipLoop: true, seq: injection.seq }
      )
    }
    return pending
  }

  /** A pending injection of this row stops owing a boundary kick (the kick
   *  was declined). True when such an injection is pending. */
  unmarkWakeInjection(seq: number): boolean {
    const pending = this.pendingContextInjections.find(i => i.seq === seq)
    if (pending) delete pending.wake
    return pending !== undefined
  }

  getWorkspace(): AdfWorkspace {
    return this.workspace
  }

  getSessionId(): string {
    return this.sessionId
  }

  /** Rehydrate a fresh or idle-swept session. Return the row count before
   *  context filtering and tool-pair repair, as used by manual compaction. */
  restoreFromLoop(): number {
    const rows = this.workspace.getLoopMessages()
    const released = this.released
    this.released = null
    const history = released && recallReleased(released.history, released.lastRow, rows)
    if (released && history) this.rebuild(rows.filter(r => r.seq! > released.lastRow), history)
    else if (rows.length) this.rebuild(rows)
    return rows.length
  }

  /** Bulk-replace message history (for restoring from persisted chat).
   *  Drops [Context: …] loop entries that are UI/SQL-only. Versioned
   *  keyed loop_inject entries are queued again so mutable code-authored state
   *  survives a restart without replaying unkeyed one-shot notices.
   *
   *  Undelivered queued injections SURVIVE the restore. Restore is not only a
   *  cold start: the provider-error auto-repair and the image recovery path
   *  rebuild a live session, and an unkeyed injection lives
   *  only in this queue (its loop row is audit-only and deliberately never
   *  replayed) — clearing the queue silently dropped it. Order of application:
   *  keyed rows from the loop first, then the in-memory queue, so a keyed
   *  entry's newest pending value wins the key coalesce instead of being
   *  overwritten by the older persisted one, and unkeyed entries survive
   *  verbatim with no double delivery. An undelivered injection whose row
   *  the restore itself brings back (a row appended to the stream from
   *  outside the turn: a timer, a loop_send) is dropped: the restored message
   *  already delivers it.
   *
   *  A user row appended from outside the turn can sit between an assistant
   *  tool_use and its tool_result in the stream. It is moved to just after
   *  the result, so the provider never sees a call, a user message and then
   *  the call's result.
   *
   *  Repairs orphaned tool blocks so the API doesn't reject:
   *  - Orphaned tool_result at the start (missing preceding tool_use)
   *  - Tool_use with no result anywhere (answered with an unknown outcome) */
  restoreMessages(messages: LLMMessage[]): void {
    this.rebuild(messages)
  }

  /** restoreMessages, or with `history` (what release() dropped, exactly as
   *  it was) that history followed by `messages`, the rows appended since.
   *  Such a history needs no repair: it is the live session again. */
  private rebuild(messages: LLMMessage[], history?: LLMMessage[]): void {
    const undelivered = this.pendingContextInjections
    this.released = null
    this.lastUsedAt = Date.now()
    this.messages = history ?? []
    this.pendingContextInjections = []
    let hasToolBlocks = false
    for (const message of messages) {
      const injection = parseContextInjection(message)
      if (injection) {
        this.queueContextInjection(injection)
      } else if (!isContextEntry(message)) {
        this.messages.push(message)
        hasToolBlocks ||= Array.isArray(message.content) && message.content.some(b => b.type === 'tool_use' || b.type === 'tool_result')
      }
    }
    if (undelivered.length) {
      const restored = new Set(this.messages.map(m => m.seq))
      for (const injection of undelivered) {
        if (injection.seq === undefined || !restored.has(injection.seq)) this.queueContextInjection(injection)
      }
    }
    if (history) return
    if (hasToolBlocks) this.moveRowsOutOfToolPairs()
    // A plain conversation can still start with an orphaned assistant row.
    this.repairOrphanedToolResult()
    if (hasToolBlocks) this.repairOrphanedToolUse()
  }

  /** Move user rows without tool results that sit inside an open tool pair
   *  (after an assistant tool_use, before its results) to just after the last
   *  result. A pair that never completes keeps them in place (the orphan
   *  repair below answers the call with an unknown outcome). */
  private moveRowsOutOfToolPairs(): void {
    const out: LLMMessage[] = []
    const open = new Set<string>()
    const held: LLMMessage[] = []
    const flushHeld = () => {
      for (const row of held) out.push(row)
      held.length = 0
    }
    for (const message of this.messages) {
      const blocks = Array.isArray(message.content) ? message.content : []
      if (message.role === 'assistant') {
        if (held.length) flushHeld()
        open.clear()
        for (const block of blocks) {
          if (block.type === 'tool_use' && block.id) open.add(block.id)
        }
      } else if (open.size) {
        let hasResult = false
        for (const block of blocks) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            open.delete(block.tool_use_id)
            hasResult = true
          }
        }
        if (!hasResult && message.role === 'user') {
          held.push(message)
          continue
        }
      }
      out.push(message)
      if (!open.size && held.length) flushHeld()
    }
    flushHeld()
    this.messages = out
  }

  /** Scan ALL messages for tool_use blocks without a tool_result and answer
   *  them with an unknown outcome; strip tool_results without a tool_use.
   *  Orphans can sit anywhere (a restart mid-call, pruning, compaction,
   *  copying an .adf file mid-execution). */
  private repairOrphanedToolUse(): void {
    if (this.messages.length === 0) return

    // Strip tool blocks with missing/empty ids first — the orphan scans below
    // all guard on truthy ids, so an empty-id block would survive them and be
    // replayed to the API as call_id: "" (rejected with 400 on every request).
    for (const msg of this.messages) {
      if (!Array.isArray(msg.content)) continue
      const kept = msg.content.filter(
        (b) => !((b.type === 'tool_use' && !b.id) || (b.type === 'tool_result' && !b.tool_use_id))
      )
      if (kept.length !== msg.content.length) {
        msg.content = kept.length > 0
          ? kept
          : [{ type: 'text' as const, text: '[Tool block removed — missing tool call id]' }]
      }
    }

    // Collect all tool_result IDs and tool_use IDs across the entire history
    const toolResultIds = new Set<string>()
    const toolUseIds = new Set<string>()
    for (const msg of this.messages) {
      if (!Array.isArray(msg.content)) continue
      for (const block of msg.content) {
        if (block.type === 'tool_result' && block.tool_use_id) {
          toolResultIds.add(block.tool_use_id)
        } else if (block.type === 'tool_use' && block.id) {
          toolUseIds.add(block.id)
        }
      }
    }

    // Answer every tool_use that has no result, wherever it sits, with an
    // unknown outcome, in the next message. The model keeps the call; the
    // request stays valid.
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i]
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue
      const missingIds = msg.content.flatMap(
        b => b.type === 'tool_use' && b.id && !toolResultIds.has(b.id) ? [b.id] : []
      )
      if (missingIds.length === 0) continue
      const missing: ContentBlock[] = missingIds.map(id => ({
        type: 'tool_result' as const,
        tool_use_id: id,
        content: UNKNOWN_OUTCOME,
        is_error: true
      }))
      // Merge only into a row that already carries results (parallel or
      // partial batches); a plain row keeps its own rendering, so the answers
      // get a row of their own.
      const next = this.messages[i + 1]
      if (next?.role === 'user' && Array.isArray(next.content) && next.content.some(b => b.type === 'tool_result')) {
        const k = next.content.findIndex(b => b.type !== 'tool_result')
        next.content = k < 0 ? [...next.content, ...missing] : [...next.content.slice(0, k), ...missing, ...next.content.slice(k)]
      } else {
        this.messages.splice(i + 1, 0, { role: 'user', content: missing })
      }
      for (const id of missingIds) toolResultIds.add(id)
    }

    // Strip orphaned tool_result blocks from user messages (reverse of above)
    for (const msg of this.messages) {
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue
      const hasOrphan = msg.content.some(
        b => b.type === 'tool_result' && b.tool_use_id && !toolUseIds.has(b.tool_use_id)
      )
      if (!hasOrphan) continue

      msg.content = msg.content.filter(
        b => !(b.type === 'tool_result' && b.tool_use_id && !toolUseIds.has(b.tool_use_id))
      )
      if (msg.content.length === 0) {
        msg.content = [{ type: 'text' as const, text: '[Tool result removed — no matching call in history]' }]
      }
    }
  }

  /** Strip orphaned tool_result blocks from the start of message history.
   *  These occur when the loop table's first entry is a user message with
   *  tool_result blocks whose corresponding assistant tool_use was deleted
   *  (e.g. by compaction or partial loop clearing). */
  private repairOrphanedToolResult(): void {
    let start = 0
    while (start < this.messages.length) {
      const first = this.messages[start]

      // If first message is assistant, remove it (API requires starting with user)
      if (first.role === 'assistant') {
        start++
        continue
      }

      // If first message is user with tool_result blocks, strip them
      if (first.role === 'user' && Array.isArray(first.content)) {
        const hasToolResult = first.content.some(b => b.type === 'tool_result')
        if (hasToolResult) {
          const cleaned = first.content.filter(b => b.type !== 'tool_result')
          if (cleaned.length === 0) {
            start++
            continue
          }
          first.content = cleaned
        }
      }

      break
    }
    if (start) this.messages.splice(0, start)
  }

  /** Repair orphaned tool blocks on the live session mid-run (pre-send guard).
   *  Same repairs as restoreMessages, but for histories corrupted after
   *  restore — e.g. an external session reset landing mid-turn, which leaves
   *  the in-flight turn's tool_results without their assistant tool_use.
   *  Replaces the array reference so the provider's conversion cache (keyed
   *  by array identity) rebuilds instead of serving the pre-repair prefix. */
  repairToolPairing(): void {
    this.repairOrphanedToolResult()
    this.repairOrphanedToolUse()
    this.messages = this.messages.slice()
  }

  /**
   * Drop the in-memory history while the stream keeps it (the idle sweep).
   * restoreFromLoop() brings back the same messages in the same order, so the
   * agent cannot tell: the rows alone do not say which notes were delivered,
   * where, or what was changed in memory only (images removed after a provider
   * error). A message its row does not hold stays in memory, and so does the
   * queue. The caller has checked that no write is pending.
   */
  release(): void {
    const rows = new Map(this.workspace.getLoopMessages().map(row => [row.seq!, row]))
    const history = this.messages.map((msg): ReleasedMessage => {
      const row = msg.seq === undefined ? undefined : rows.get(msg.seq)
      return row && row.role === msg.role && JSON.stringify(row.content) === JSON.stringify(msg.content)
        ? { row: msg.seq!, created_at: msg.created_at }
        : msg
    })
    let lastRow = 0
    for (const seq of rows.keys()) if (seq > lastRow) lastRow = seq
    const pending = this.pendingContextInjections
    this.reset()
    this.pendingContextInjections = pending
    this.released = { history, lastRow }
  }

  reset(): void {
    this.released = null
    this.messages = []
    this.pendingLoopWrites = []
    this.pendingContextInjections = []
  }

}

/** The messages release() dropped, or null when the stream was cleared or
 *  rewritten since (the rows are then the only truth, as after a restart). */
function recallReleased(history: ReleasedMessage[], lastRow: number, rows: LLMMessage[]): LLMMessage[] | null {
  const bySeq = new Map(rows.map(row => [row.seq, row]))
  if (lastRow && !bySeq.has(lastRow)) return null
  const out: LLMMessage[] = []
  for (const entry of history) {
    if (!('row' in entry)) {
      out.push(entry)
      continue
    }
    const row = bySeq.get(entry.row)
    if (!row) return null
    out.push({ ...row, created_at: entry.created_at })
  }
  return out
}

const UNKNOWN_OUTCOME = '[System: No result was recorded for this tool call. It may or may not have run. Check its effect before you retry it.]'

/** Inline base64 media: never persisted (media in history is a `file_ref`). */
function isInlineMediaBlock(block: ContentBlock): boolean {
  return block.type === 'image_url' || block.type === 'input_audio' || block.type === 'video_url'
}

/** A loop entry written by appendContextEntry — UI/SQL-only, never sent to the LLM. */
function isContextEntry(msg: LLMMessage): boolean {
  if (typeof msg.content === 'string') return msg.content.startsWith('[Context: ')
  if (!Array.isArray(msg.content)) return false
  const first = msg.content[0]
  return first?.type === 'text' && typeof first.text === 'string' && first.text.startsWith('[Context: ')
}

/** Parse only keyed state entries written by the v2 loop_inject wire format.
 * Unkeyed entries are one-shot notices: they are auditable but intentionally
 * never replayed on every process restart. */
function parseContextInjection(msg: LLMMessage): QueuedContextInjection | null {
  if (msg.role !== 'user') return null
  const text = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) && msg.content.length === 1 && msg.content[0]?.type === 'text'
      ? msg.content[0].text
      : undefined)
  if (typeof text !== 'string') return null

  const match = text.match(/^\[Context: ([a-z][a-z0-9_.-]{0,63}) \| loop_inject=v2 \| origin=([a-zA-Z0-9_.:/-]{1,128})(?: \| key=([a-zA-Z0-9_.:-]{1,128}))?\] ([\s\S]*)$/)
  if (!match) return null
  const [, category, origin, key] = match
  if (!key) return null
  return {
    role: 'user',
    text,
    category,
    origin,
    key,
    seq: msg.seq,
  }
}
