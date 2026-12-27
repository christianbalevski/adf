import { EventEmitter } from 'events'
import { parseCron } from '../utils/cron'
import type {
  AgentConfig,
  TriggerScopeV3,
  TriggerTypeV3,
  TriggerConfig,
  TriggerTarget,
  Timer,
  TimerSchedule,
  TaskEntry,
  AdfLogEntry,
  LogLevel,
} from '../../shared/types/adf-v02.types'
import type { AdfWorkspace } from '../adf/adf-workspace'
import {
  createEvent, createDispatch,
  type AdfEvent, type AdfEventType, type AdfEventDispatch, type AdfBatchDispatch, type AnyAdfEvent,
  type FileChangeEventData,
  type LlmCallEventData,
  TRIGGER_OBSERVES_OWN_ACTIVITY,
} from '../../shared/types/adf-event.types'
import { withSource } from './execution-context'
import { currentSourceOrUnknown } from './execution-context'
import { emitUmbilicalEvent } from './emit-umbilical'
import { RuntimeGate } from './runtime-gate'
import { MAX_QUEUE_DEPTH, onDispatchDropped } from './system-dispatch-limits'
import { fileChangeDispatch } from './file-change-batch'
import { DOCUMENT_PATHS } from '../../shared/utils/document-target'
import { EXECUTOR_WORK_STATES, gateStateOf, scopeFires, timerFire, type GateFacts } from '../../shared/utils/trigger-gate'

const TIMER_POLL_INTERVAL_MS = 5000

/** Max product of the changed region's line counts (the LCS table) before we skip the diff. */
const DIFF_MAX_COMPLEXITY = 1_000_000
// Also bound one-sided edits whose line product may still be small.
const DIFF_MAX_LINES = 10_000

/**
 * Compute a unified diff between two strings (line-based LCS).
 * Returns empty string if texts are identical, or null if too large to diff efficiently.
 */
function computeUnifiedDiff(filePath: string, before: string, after: string): string | null {
  if (before === after) return ''

  const oldLines = before.split('\n', DIFF_MAX_LINES + 1)
  const newLines = after.split('\n', DIFF_MAX_LINES + 1)

  if (oldLines.length + newLines.length > DIFF_MAX_LINES) return null

  // The common suffix and prefix are context: only the lines between them go
  // through the LCS. Where several minimal diffs exist (repeated lines), the
  // one chosen can differ from a full-table LCS; each is a valid diff.
  let oldEnd = oldLines.length, newEnd = newLines.length
  while (oldEnd > 0 && newEnd > 0 && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd-- }
  let head = 0
  while (head < oldEnd && head < newEnd && oldLines[head] === newLines[head]) head++
  const m = oldEnd - head, n = newEnd - head
  if (m * n > DIFF_MAX_COMPLEXITY) return null

  // LCS via DP
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = oldLines[head + i - 1] === newLines[head + j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1])

  // Backtrack to produce edit script, built back to front
  const ops: Array<[' ' | '+' | '-', string]> = []
  for (let k = oldLines.length - 1; k >= oldEnd; k--) ops.push([' ', oldLines[k]])
  let i = m, j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[head + i - 1] === newLines[head + j - 1]) {
      ops.push([' ', oldLines[head + i - 1]])
      i--; j--
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      ops.push(['+', newLines[head + j - 1]])
      j--
    } else {
      ops.push(['-', oldLines[head + i - 1]])
      i--
    }
  }
  for (let k = head - 1; k >= 0; k--) ops.push([' ', oldLines[k]])
  ops.reverse()

  // Find indices of changed lines
  const changes: number[] = []
  for (let k = 0; k < ops.length; k++) {
    if (ops[k][0] !== ' ') changes.push(k)
  }
  if (changes.length === 0) return ''

  // Group into hunks with 3 lines of context, merging overlapping regions
  const CTX = 3
  const hunks: Array<[number, number]> = []
  let hStart = Math.max(0, changes[0] - CTX)
  let hEnd = Math.min(ops.length - 1, changes[0] + CTX)

  for (let c = 1; c < changes.length; c++) {
    const cStart = Math.max(0, changes[c] - CTX)
    if (cStart <= hEnd + 1) {
      hEnd = Math.min(ops.length - 1, changes[c] + CTX)
    } else {
      hunks.push([hStart, hEnd])
      hStart = cStart
      hEnd = Math.min(ops.length - 1, changes[c] + CTX)
    }
  }
  hunks.push([hStart, hEnd])

  // Emit unified diff
  const result: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`]

  let oldLine = 1, newLine = 1, next = 0
  for (const [start, end] of hunks) {
    for (let k = next; k < start; k++) {
      if (ops[k][0] !== '+') oldLine++
      if (ops[k][0] !== '-') newLine++
    }

    let oldCount = 0, newCount = 0
    const lines: string[] = []
    for (let k = start; k <= end; k++) {
      const [op, line] = ops[k]
      lines.push(`${op}${line}`)
      if (op !== '+') oldCount++
      if (op !== '-') newCount++
    }

    result.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`)
    result.push(...lines)
    oldLine += oldCount
    newLine += newCount
    next = end + 1
  }

  return result.join('\n')
}

/** The files changed in one debounce window, by path: the starting text, and the event to deliver (its diff covers the window). */
type DebouncedFiles = Map<string, { before?: string; event: () => AdfEvent }>

type DisplayState = 'active' | 'idle' | 'hibernate' | 'suspended' | 'off'

/**
 * Where a due timer's agent part goes. Given by assembleAgent, which owns the
 * loop pool and the workspace transaction.
 */
export interface TimerReceiver {
  /** Liveness only, beyond the shared rule (timerFireTime): the target loop's
   *  runtime exists, is enabled, and is not stopping. */
  canReceive(loop: string): boolean
  /** Whether a loop of this name is declared (main always is). A disabled
   *  loop is declared; a deleted one is not. */
  hasLoop(loop: string): boolean
  /** An inner loop's own published facts (state, recovery_at): the same ones
   *  the UI's store holds. */
  loopFacts(loop: string): GateFacts
  /** Whether the lane this system dispatch runs in has room now. A mixed
   *  row is held whole while its lambda could not run. */
  systemLaneHasRoom(dispatch: AdfEventDispatch, reserved: number): boolean
  /** Claim this occurrence and write its trigger row into the target loop's
   *  stream in one transaction, then wake the target. False when the claim
   *  lost (another runtime took this occurrence). */
  deliver(timer: Timer, nextWake: number | null, firedAt: number, event: AdfEvent<'timer'>): boolean
}

/**
 * Watches for trigger conditions and emits "trigger" events
 * when the agent should execute a turn.
 *
 * v3 target-based evaluation: each trigger type has an array of targets
 * specifying scope (system/agent), optional filter, and timing.
 *
 * Timing modifiers (mutually exclusive per target):
 *   debounce_ms — clear previous timer, set new timeout
 *   interval_ms — first event fires immediately, subsequent dropped until interval elapses
 *   batch_ms    — first event starts window, collect events, fire once when window expires
 */
export class TriggerEvaluator extends EventEmitter {
  private config: AgentConfig
  private workspace: AdfWorkspace | null = null
  private timerPollInterval: NodeJS.Timeout | null = null

  // State gating
  private displayState: DisplayState = 'idle'
  // In `error`: the recovery fact main's executor publishes with state_changed
  // (`recovery_at`), the same fact the UI reads. null = parked.
  private recoveryAt: number | null = null
  private timerReceiver: TimerReceiver | null = null
  // Whether main's agent-scope turn is running, from start to finish (see setTurnActiveProbe).
  private agentTurnActive: () => boolean = () => false

  // Hibernate nudge: fires after configured interval since the last trigger while in hibernate
  private lastTriggerAt: number = Date.now()
  private lastHibernateNudge: number | null = null
  private static readonly DEFAULT_HIBERNATE_NUDGE_MS = 24 * 60 * 60 * 1000

  // Debounce timers keyed by `${triggerType}:${targetIndex}`
  private debounceTimers = new Map<string, NodeJS.Timeout>()

  // Interval trackers: last fire time keyed by `${triggerType}:${targetIndex}`
  private intervalLastFire = new Map<string, number>()

  // Batch collectors keyed by `${triggerType}:${targetIndex}`
  private batchTimers = new Map<string, NodeJS.Timeout>()
  private batchQueues = new Map<string, AnyAdfEvent[]>()

  // Inbox interval timers: delayed-fire (start timer on first event, fire at end of window)
  private inboxIntervalTimers = new Map<string, NodeJS.Timeout>()

  private debouncedFiles = new Map<string, DebouncedFiles>()

  constructor(config: AgentConfig) {
    super()
    this.config = config
  }

  updateConfig(config: AgentConfig): void {
    this.config = config
  }

  /** Set workspace reference for task count queries. */
  setWorkspace(workspace: AdfWorkspace): void {
    this.workspace = workspace
  }

  getDisplayState(): string {
    return this.displayState
  }

  /** Ask main's executor whether an agent-scope turn is running. The display
   *  state misses the parts of a turn outside a work state (preflight,
   *  compaction before 'thinking', error handling). */
  setTurnActiveProbe(probe: (() => boolean) | null): void {
    this.agentTurnActive = probe ?? (() => false)
  }

  /** Route timer agent parts through the host (see TimerReceiver). */
  setTimerReceiver(receiver: TimerReceiver | null): void {
    this.timerReceiver = receiver
  }

  setDisplayState(state: string, recoveryAt?: number | null): void {
    const prev = this.displayState
    // Stored as reported (getDisplayState is read by diagnostics and Studio).
    // Gating maps work states to `active` — see gateState.
    this.displayState = state as DisplayState
    this.recoveryAt = state === 'error' ? recoveryAt ?? null : null
    // Reset nudge timer when leaving hibernate
    if (prev === 'hibernate' && state !== 'hibernate') {
      this.lastHibernateNudge = null
    }
  }

  /**
   * Start polling for expired timers. Call after agent is started.
   */
  startTimerPolling(workspace: AdfWorkspace): void {
    this.workspace = workspace
    this.stopTimerPolling()
    this.timerPollInterval = setInterval(() => {
      this.checkTimers()
      this.checkHibernateNudge()
    }, TIMER_POLL_INTERVAL_MS)
  }

  stopTimerPolling(): void {
    if (this.timerPollInterval) {
      clearInterval(this.timerPollInterval)
      this.timerPollInterval = null
    }
  }

  // ===========================================================================
  // State gating
  // ===========================================================================

  /** The state triggers are gated on: a turn in progress (EXECUTOR_WORK_STATES)
   *  is `active` — agent-scope triggers arriving now are queued by the executor
   *  and run at the turn boundary. Everything else gates as reported. */
  private gateState(): string {
    return gateStateOf(this.displayState)
  }

  /** Whether a trigger of this scope and type, for this loop, fires now: the
   *  shared gate rule over the same facts the UI reads. */
  private shouldFire(scope: TriggerScopeV3, triggerType: TriggerTypeV3, loop?: string | null): boolean {
    return scopeFires(scope, triggerType, { state: this.gateState(), recoveryAt: this.recoveryAt }, loop)
  }

  // ===========================================================================
  // Timing modifiers
  // ===========================================================================

  private applyDebounce(key: string, ms: number, emitFn: () => void): void {
    const existing = this.debounceTimers.get(key)
    if (existing) clearTimeout(existing)
    this.debounceTimers.set(key, setTimeout(() => {
      this.debounceTimers.delete(key)
      emitFn()
    }, ms))
  }

  private applyInterval(key: string, ms: number, emitFn: () => void, triggerType?: string): void {
    const lastFire = this.intervalLastFire.get(key) ?? 0
    const now = Date.now()
    if (now - lastFire >= ms) {
      this.intervalLastFire.set(key, now)
      emitFn()
      return
    }
    // Rate-limited away. Silent to the agent, but visible on the umbilical.
    this.emitDropped(triggerType ?? key, 'interval')
  }

  private emitDropped(triggerType: string, reason: 'interval' | 'superseded'): void {
    try {
      emitUmbilicalEvent({ event_type: 'trigger.dropped', payload: { trigger_type: triggerType, reason } })
    } catch { /* best-effort */ }
  }

  /**
   * Inbox-specific interval: first event starts a timer, fires at end of window.
   * Subsequent events during the window are absorbed.
   */
  private applyInboxInterval(key: string, ms: number, emitFn: () => void): void {
    if (this.inboxIntervalTimers.has(key)) return
    this.inboxIntervalTimers.set(key, setTimeout(() => {
      this.inboxIntervalTimers.delete(key)
      emitFn()
    }, ms))
  }

  private applyBatch(key: string, ms: number, item: AnyAdfEvent, emitFn: (items: AnyAdfEvent[]) => void, batchCount?: number): void {
    let queue = this.batchQueues.get(key)
    if (!queue) {
      queue = []
      this.batchQueues.set(key, queue)
    }
    queue.push(item)

    // Fire early if batch_count threshold reached
    if (batchCount !== undefined && queue.length >= batchCount) {
      const existing = this.batchTimers.get(key)
      if (existing) clearTimeout(existing)
      this.batchTimers.delete(key)
      const collected = this.batchQueues.get(key) ?? []
      this.batchQueues.delete(key)
      if (collected.length > 0) emitFn(collected)
      return
    }

    // Only start timer on first event in the batch window
    if (!this.batchTimers.has(key)) {
      this.batchTimers.set(key, setTimeout(() => {
        this.batchTimers.delete(key)
        const collected = this.batchQueues.get(key) ?? []
        this.batchQueues.delete(key)
        if (collected.length > 0) {
          emitFn(collected)
        }
      }, ms))
    }
  }

  // ===========================================================================
  // Filter matching
  // ===========================================================================

  /**
   * Simple glob match: supports * wildcard.
   * e.g. "document.*" matches "document.md", "document.txt"
   */
  private globMatch(pattern: string, value: string): boolean {
    const regex = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$')
    return regex.test(value)
  }

  private matchesFilter(
    triggerType: TriggerTypeV3,
    target: TriggerTarget,
    eventData: Record<string, unknown>
  ): boolean {
    const filter = target.filter
    if (!filter) return true

    switch (triggerType) {
      case 'on_inbox':
        if (typeof filter.source === 'string' && filter.source !== eventData.source) return false
        if (filter.sender && filter.sender !== eventData.sender) return false
        return true
      case 'on_outbox':
        if (filter.to && filter.to !== eventData.to) return false
        return true
      case 'on_file_change':
        if (filter.watch && !this.globMatch(filter.watch, eventData.path as string)
          // Either name of the primary document means the stored one, as in fs_read and fs_write.
          && !(DOCUMENT_PATHS.includes(filter.watch) && eventData.path === this.workspace?.getDocumentPath())) return false
        return true
      case 'on_tool_call':
        if (filter.tools?.length && !filter.tools.some(t => this.globMatch(t, eventData.tool as string))) return false
        return true
      case 'on_task_create':
        if (filter.tools?.length && !filter.tools.some(t => this.globMatch(t, eventData.tool as string))) return false
        return true
      case 'on_task_complete':
        if (filter.tools?.length && !filter.tools.some(t => this.globMatch(t, eventData.tool as string))) return false
        if (filter.status && filter.status !== eventData.status) return false
        return true
      case 'on_logs':
        if (filter.level?.length && !filter.level.includes(eventData.level as string)) return false
        if (filter.origin?.length && !filter.origin.some(o => this.globMatch(o, eventData.origin as string ?? ''))) return false
        if (filter.event?.length && !filter.event.some(e => this.globMatch(e, eventData.event as string ?? ''))) return false
        return true
      case 'on_llm_call':
        if (Array.isArray(filter.source) && filter.source.length && !filter.source.includes(eventData.source as string)) return false
        if (filter.provider?.length && !filter.provider.includes(eventData.provider as string)) return false
        return true
      default:
        return true
    }
  }

  // ===========================================================================
  // Inbox summary
  // ===========================================================================

  private buildInboxSummary(): string {
    if (!this.workspace) return '{ "error": "workspace unavailable" }'
    // Counts and groupings come from SQL: the summary never needs a body or an
    // attachment, and this runs on every inbox trigger.
    const counts = this.workspace.getInboxCounts()
    const { bySender, bySource, oldest } = this.workspace.getUnreadInboxSummary()

    return JSON.stringify({
      total: counts.unread + counts.read + counts.archived,
      unread: counts.unread,
      read: counts.read,
      archived: counts.archived,
      unread_by_sender: bySender,
      unread_by_source: bySource,
      oldest_unread_timestamp: oldest ?? null
    }, null, 2)
  }

  // ===========================================================================
  // Target-based evaluation
  // ===========================================================================

  private getTriggerConfig(triggerType: TriggerTypeV3): TriggerConfig | undefined {
    return this.config.triggers?.[triggerType]
  }

  private emitTriggerFired(triggerType: TriggerTypeV3, target: TriggerTarget): void {
    const agentId = this.config.id
    withSource(`system:trigger:${triggerType}`, agentId, () => {
      emitUmbilicalEvent({
        event_type: 'trigger.fired',
        // An agent target aimed at an inner loop stamps that loop, so clients file the wake under it.
        ...(target.scope === 'agent' && target.loop ? { loop: target.loop } : {}),
        payload: { trigger_type: triggerType, scope: target.scope, target_lambda: target.lambda ?? null }
      })
    })
  }

  /**
   * Evaluate all targets for a trigger type and emit dispatches for matching ones.
   *
   * One event, N dispatches: the event is created once by the caller. Each matching
   * target produces an AdfEventDispatch wrapping the same event with target routing.
   */
  private evaluateTargets<T extends AdfEventType>(
    triggerType: TriggerTypeV3,
    event: AdfEvent<T>,
    filterData: Record<string, unknown> = {},
    skipSystemScope?: boolean,
    skipAgentScope?: boolean,
    fileChange?: { content?: string; previousContent?: string }
  ): void {
    const cfg = this.getTriggerConfig(triggerType)
    if (!cfg?.enabled) return
    let eventWithDiff: AdfEvent<T> | undefined
    const dispatchEvent = () => {
      if (fileChange?.previousContent === undefined || fileChange.content === undefined) return event
      return eventWithDiff ??= {
        ...event,
        data: { ...event.data, diff: computeUnifiedDiff(filterData.path as string, fileChange.previousContent, fileChange.content) },
      }
    }

    const targets = cfg.targets ?? []
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]
      const isInbox = triggerType === 'on_inbox'
      const isFileChange = triggerType === 'on_file_change'
      if (skipSystemScope && target.scope === 'system') continue
      if (skipAgentScope && target.scope === 'agent') continue
      if (!this.shouldFire(target.scope, triggerType, target.loop)) continue
      // The agent's own activity never wakes it while it is working: the wake
      // would follow the very turn that caused it, endlessly. A turn is its own
      // activity from start to finish, including the parts outside a work
      // state (preflight, compaction before 'thinking', error handling).
      if (target.scope === 'agent' && (EXECUTOR_WORK_STATES.has(this.displayState) || this.agentTurnActive()) && this.observesOwnActivity(triggerType, event)) continue
      if (!this.matchesFilter(triggerType, target, filterData)) continue

      // Self-generated file writes are suppressed unless a target asks for
      // them explicitly. A lambda never receives a file event that it caused
      // itself, even with include_self, which closes the direct recursion loop.
      if (isFileChange && event.type === 'file_change' && this.isSelfGeneratedFileEvent(event)) {
        if (!target.filter?.include_self) continue
        if (target.lambda && event.source === this.lambdaSource(target.lambda)) continue
      }
      // Nor a task it created itself: an on_task_create lambda making an _async
      // call would otherwise re-trigger itself forever.
      if (triggerType === 'on_task_create' && target.lambda && event.source === this.lambdaSource(target.lambda)) continue

      const key = `${triggerType}:${i}`

      const doEmit = () => {
        this.lastTriggerAt = Date.now()
        // Agent-scope inbox: skip if all messages already handled by system-scope lambda
        if (isInbox && target.scope === 'agent') {
          const unreadCount = this.workspace?.getUnreadCount() ?? 0
          if (unreadCount === 0) return
        }
        this.emitTriggerFired(triggerType, target)
        this.emit('trigger', createDispatch(dispatchEvent(), target))
      }

      if (target.debounce_ms) {
        if (isFileChange && event.type === 'file_change') {
          const filePath = (event.data as FileChangeEventData).path
          // A lambda gets one event per run, so a system target keeps the last path only.
          const earlier = this.debouncedFiles.get(key)
          const before = earlier?.get(filePath)?.before ?? fileChange?.previousContent
          const pending: DebouncedFiles = (target.scope === 'agent' ? earlier : undefined) ?? new Map()
          this.debouncedFiles.set(key, pending)
          pending.delete(filePath)
          pending.set(filePath, { before, event: () => this.fileChangeSince(before, event as AdfEvent<'file_change'>) ?? dispatchEvent() })
          if (pending.size > MAX_QUEUE_DEPTH) {
            pending.delete(pending.keys().next().value!)
            this.emitDropped(triggerType, 'superseded')
          }
          this.applyDebounce(key, target.debounce_ms, () => {
            this.debouncedFiles.delete(key)
            const events = [...pending.values()].map(file => file.event())
            this.lastTriggerAt = Date.now()
            this.emitTriggerFired(triggerType, target)
            this.emit('trigger', fileChangeDispatch(events, { ...target, loop: target.scope === 'agent' ? target.loop : undefined }))
          })
        } else {
          this.applyDebounce(key, target.debounce_ms, doEmit)
        }
      } else if (target.interval_ms) {
        if (isInbox) {
          this.applyInboxInterval(key, target.interval_ms, doEmit)
        } else {
          this.applyInterval(key, target.interval_ms, doEmit, triggerType)
        }
      } else if (target.batch_ms) {
        this.applyBatch(key, target.batch_ms, dispatchEvent() as AnyAdfEvent, (items) => {
          this.lastTriggerAt = Date.now()
          // Agent-scope inbox batch: skip if all handled
          if (isInbox && target.scope === 'agent') {
            const unreadCount = this.workspace?.getUnreadCount() ?? 0
            if (unreadCount === 0) return
          }
          if (items.length === 1) {
            this.emitTriggerFired(triggerType, target)
            this.emit('trigger', createDispatch(items[0], target))
          } else {
            this.emitTriggerFired(triggerType, target)
            this.emit('trigger', {
              events: items,
              count: items.length,
              scope: target.scope,
              lambda: target.lambda,
              command: target.command,
              warm: target.warm,
              // MUST carry the target's loop, exactly like createDispatch does
              // on the single-item path above. Without it a batched agent-scope
              // trigger written for a side loop routes to MAIN — the same
              // privilege escalation §2.3 exists to prevent, made worse by
              // being nondeterministic in the batch size. System targets wake no loop.
              loop: target.scope === 'agent' ? target.loop : undefined,
            } satisfies AdfBatchDispatch)
          }
        }, target.batch_count)
      } else {
        doEmit()
      }
    }
  }

  // ===========================================================================
  // Public trigger methods
  // ===========================================================================

  onFileChange(path: string, operation: string, content?: string, previousContent?: string, options?: {
    source?: string
    metadata?: {
      mime_type: string | null
      size: number
      protection: FileChangeEventData['protection']
      authorized: boolean
      created_at: string
      updated_at: string
    } | null
  }): void {
    if (!this.getTriggerConfig('on_file_change')?.enabled) return

    // Build FileChangeEventData from file metadata
    const meta = options?.metadata ?? this.workspace?.getFileMeta(path)

    const event = createEvent({
      type: 'file_change' as const,
      source: options?.source ?? currentSourceOrUnknown(),
      data: {
        path,
        mime_type: meta?.mime_type ?? null,
        size: meta?.size ?? content?.length ?? 0,
        protection: meta?.protection ?? 'none',
        authorized: meta?.authorized ?? false,
        created_at: meta?.created_at ?? '',
        updated_at: meta?.updated_at ?? '',
        operation: operation as 'created' | 'modified' | 'deleted',
        diff: null,
      },
    })
    this.evaluateTargets('on_file_change', event, { path }, undefined, undefined, { content, previousContent })
  }

  /** The event with the diff from `before` to the file as it is now; null without either text. */
  private fileChangeSince(before: string | undefined, event: AdfEvent<'file_change'>): AdfEvent<'file_change'> | null {
    const { path } = event.data
    const content = before === undefined ? undefined : this.workspace?.readFile(path)
    if (before === undefined || content == null) return null
    return createEvent({
      type: 'file_change' as const,
      source: event.source,
      data: { ...event.data, ...this.workspace?.getFileMeta(path), diff: computeUnifiedDiff(path, before, content) },
    })
  }

  private isSelfGeneratedFileEvent(event: Pick<AdfEvent, 'source'>): boolean {
    return event.source.startsWith('agent:') || event.source.startsWith('lambda:')
  }

  /** Whether this event can be the agent's own activity (TRIGGER_OBSERVES_OWN_ACTIVITY;
   *  file changes carry their writer in the event source). */
  private observesOwnActivity(triggerType: TriggerTypeV3, event: Pick<AdfEvent, 'type' | 'source'>): boolean {
    if (event.type === 'file_change') return this.isSelfGeneratedFileEvent(event)
    return TRIGGER_OBSERVES_OWN_ACTIVITY[triggerType]
  }

  private lambdaSource(lambda: string): string {
    const lastColon = lambda.lastIndexOf(':')
    const hasFunctionName = lastColon > lambda.lastIndexOf('/')
    return `lambda:${hasFunctionName ? lambda : `${lambda}:main`}`
  }

  onChat(userMessage?: string): void {
    const event = createEvent({
      type: 'chat' as const,
      source: 'system',
      data: {
        message: {
          seq: 0,
          role: 'user' as const,
          content_json: [{ type: 'text', text: userMessage ?? '' }],
          created_at: Date.now(),
        },
      },
    })
    this.evaluateTargets('on_chat', event)
  }

  onInbox(sender: string, message: string, opts?: {
    mentioned?: boolean
    source?: string
    messageId?: string
    parentId?: string
    threadId?: string
    sourceMeta?: Record<string, unknown>
    /** Loop seq of the row the deliverer already wrote (owner messages) —
     *  lets the executor stamp the inlined session message for [S<seq>]. */
    loopSeq?: number
    /**
     * WHICH loop's stream that pre-appended row landed in. One event fans out
     * to every matching target, so a single boolean "already appended" would
     * make loops that never got the row skip their own write and answer from a
     * stream that never held it (review M5). Absent ⇒ nothing was pre-appended.
     */
    preAppendedLoop?: string
    /** Startup unread sweep: recovers only the agent's own awareness —
     *  a system-scope lambda may already have processed the row before a
     *  restart without marking it read, so system targets must not re-fire. */
    skipSystemScope?: boolean
    /** Catch-up drain: this message is not the backlog's last, so the agent's
     *  own wake is carried by a later one. System-scope targets still fire. */
    skipAgentScope?: boolean
  }): void {
    // Look up full InboxMessage row when messageId available
    const inboxRow = opts?.messageId ? this.workspace?.getInboxMessageById(opts.messageId) : null
    const source = opts?.source ?? 'mesh'

    const event = createEvent({
      type: 'inbox' as const,
      source: `adapter:${source}`,
      data: {
        ...(typeof opts?.loopSeq === 'number' ? { loop_seq: opts.loopSeq } : {}),
        ...(typeof opts?.preAppendedLoop === 'string' ? { pre_appended_loop: opts.preAppendedLoop } : {}),
        message: inboxRow ?? {
          // Construct minimal InboxMessage from available params
          id: opts?.messageId ?? '',
          from: sender,
          content: message,
          parent_id: opts?.parentId,
          thread_id: opts?.threadId,
          source,
          source_context: opts?.sourceMeta,
          received_at: Date.now(),
          status: 'unread' as const,
        },
      },
    })
    this.evaluateTargets('on_inbox', event, { sender, source }, opts?.skipSystemScope, opts?.skipAgentScope)
  }

  onOutbox(recipient: string, message: string): void {
    const event = createEvent({
      type: 'outbox' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data: {
        message: {
          id: '',
          from: this.config.name ?? 'unknown',
          to: recipient,
          content: message,
          created_at: Date.now(),
          status: 'pending' as const,
        },
      },
    })
    this.evaluateTargets('on_outbox', event, { to: recipient })
  }

  onToolCall(tool: string, args: string, taskId: string, origin?: string, skipSystemScope?: boolean): void {
    let parsedArgs: Record<string, unknown> = {}
    try { parsedArgs = JSON.parse(args) } catch { /* keep empty */ }

    const event = createEvent({
      type: 'tool_call' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data: { toolName: tool, args: parsedArgs, origin: origin ?? 'agent' },
    })
    this.evaluateTargets('on_tool_call', event, { tool }, skipSystemScope)
  }

  onTaskCreate(task: TaskEntry): void {
    const event = createEvent({
      type: 'task_create' as const,
      // A lambda's task carries the lambda as source, so its own target skips it.
      source: task.origin === 'lambda' ? currentSourceOrUnknown() : `agent:${this.config.name ?? 'unknown'}`,
      data: { task },
    })
    this.evaluateTargets('on_task_create', event, { tool: task.tool })
  }

  onTaskComplete(taskId: string, tool: string, status: string, result?: string, error?: string): void {
    // Look up full TaskEntry row
    const taskRow = this.workspace?.getTask(taskId)
    const event = createEvent({
      type: 'task_complete' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data: {
        task: taskRow ?? {
          id: taskId,
          tool,
          args: '{}',
          status: status as any,
          result,
          error,
          created_at: Date.now(),
        },
      },
    })
    this.evaluateTargets('on_task_complete', event, { tool, status })
  }

  onLog(level: string, origin: string | null, event: string | null, target: string | null, message: string): void {
    const logEvent = createEvent({
      type: 'log_entry' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data: {
        entry: {
          id: 0,
          level: level as LogLevel,
          origin,
          event,
          target,
          message,
          data: null,
          created_at: Date.now(),
        } satisfies AdfLogEntry,
      },
    })
    this.evaluateTargets('on_logs', logEvent, { level, origin: origin ?? '', event: event ?? '' })
  }

  onLlmCall(data: LlmCallEventData): void {
    const event = createEvent({
      type: 'llm_call' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data,
    })
    this.evaluateTargets('on_llm_call', event, { source: data.source, provider: data.provider })
  }

  onStartup(): void {
    const event = createEvent({
      type: 'startup' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data: undefined,
    })
    this.evaluateTargets('on_startup', event)
  }

  // ===========================================================================
  // Timer polling
  // ===========================================================================

  /** Throws when the cron expression is invalid or never occurs again. */
  private calculateNextWake(schedule: TimerSchedule, now: number): number {
    switch (schedule.mode) {
      case 'once':
        return schedule.at
      case 'interval':
        return now + schedule.every_ms
      case 'cron':
        return parseCron(schedule.cron, now).next().getTime()
    }
  }

  private checkTimers(): void {
    if (RuntimeGate.stopped) return
    if (!this.workspace) return

    let due: Timer[]
    try {
      due = this.workspace.getDueTimers()
    } catch {
      // Database may have been closed before the interval was cleared
      return
    }
    if (due.length === 0) return

    // One ordered pass, earliest due first.
    const now = Date.now()
    // Loops in error that took a delivery this tick: that delivery is their
    // recovery attempt, and the executor publishes the outcome before the
    // next tick. Without this, one recovery window would admit every due
    // timer while only the first runs.
    const attempted = new Set<string>()
    // Lambda dispatches this tick has already committed to, per lambda: the
    // lane cannot see them yet (dispatch enqueues asynchronously).
    const reserved = new Map<string, number>()
    // Settle failures are logged once per tick (ids capped), and a busy or
    // locked file ends the tick: every remaining row stays due.
    const failed: number[] = []
    let firstError: unknown
    let notTried = 0
    for (const [i, timer] of due.entries()) {
      const error = this.fireTimer(timer, now, attempted, reserved)
      if (error === undefined) continue
      failed.push(timer.id)
      firstError ??= error
      const code = (error as { code?: string }).code
      if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') { notTried = due.length - i - 1; break }
    }
    if (failed.length === 0) return
    const message = firstError instanceof Error ? firstError.message : String(firstError)
    const rest = notTried > 0 ? `; ${notTried} more not tried this tick (the file is busy)` : ''
    console.error(`[TriggerEvaluator] Failed to settle ${failed.length} timer(s)${rest}:`, firstError)
    try {
      this.workspace?.insertLog('error', 'timer', 'renew_failed', null,
        `Failed to settle ${failed.length} timer(s)${rest}: ${message}`,
        { timer_count: failed.length, timer_ids: failed.slice(0, 20), ...(notTried > 0 ? { not_tried: notTried } : {}) })
    } catch { /* database may be unavailable */ }
  }

  /**
   * Fire one due timer, or hold it.
   *
   * on_timer trigger config is a gate, not a router: the timer owns what runs,
   * the trigger decides which of its scopes may. A held timer is not settled:
   * it stays due and fires on the first tick it may, once, coalesced like any
   * missed timer (nextRenewal reads `now`).
   *
   * The plan (timerFire, the rule the UI shares) decides when the row fires,
   * which scopes run, whether a deleted loop drops the agent part, and
   * whether the delivery is a recovery attempt. The receiver adds only
   * liveness, one attempt per tick and lane room. A timer whose agent part
   * on_timer admits is done only once the agent receives it, that is, once
   * its payload is written into the target loop's stream: the claim and the
   * write are one transaction (TimerReceiver.deliver). Otherwise the WHOLE row
   * is held, its lambda included. A system-only timer settles through the
   * same conditional claim before its lambda is dispatched, so of two
   * runtimes polling one file only one runs it, and a crash mid-fire cannot
   * refire it.
   *
   * Returns the settle error, if the row could not be settled (it stays due).
   */
  private fireTimer(timer: Timer, now: number, attempted: Set<string>, reserved: Map<string, number>): unknown {
    const loop = timer.loop ?? 'main'
    // The shared rule the UI reads, over the same facts. A loop that is not
    // declared (deleted) drops the agent part; a disabled one holds the row.
    const loopFacts = loop !== 'main' && this.timerReceiver?.loopFacts ? { [loop]: this.timerReceiver.loopFacts(loop) } : {}
    // No receiver: the loop counts as declared, so the row is held (canReceive below), not dropped.
    const ctx = { onTimer: this.getTriggerConfig('on_timer'), loops: !this.timerReceiver || this.timerReceiver.hasLoop(loop) ? [{ name: loop }] : [], loopFacts }
    const plan = timerFire(timer.scope, { state: this.gateState(), recoveryAt: this.recoveryAt }, now, timer.loop, ctx)
    if (!plan || plan.at > now) return
    const scopes = plan.scopes
    const agentPart = scopes.includes('agent')
    const orphaned = plan.dropsAgent
    const event = createEvent({
      type: 'timer' as const,
      source: `agent:${this.config.name ?? 'unknown'}`,
      data: { timer: { ...timer, run_count: timer.run_count + 1, last_fired_at: now } },
    })
    const lambdaDispatch = scopes.includes('system') && timer.lambda
      ? createDispatch(event, { scope: 'system', lambda: timer.lambda, command: undefined, warm: timer.warm })
      : null
    if (agentPart) {
      // Runtime-only, on top of the shared rule: one attempt per tick; the
      // loop's runtime is up and not stopping (liveness); lane room.
      if (attempted.has(loop) || !this.timerReceiver?.canReceive(loop)) return
      if (lambdaDispatch && !this.timerReceiver!.systemLaneHasRoom(lambdaDispatch, reserved.get(timer.lambda!) ?? 0)) return
    }

    let nextWake: number | null = null
    let unschedulable: unknown
    try {
      nextWake = this.nextRenewal(timer, now)
    } catch (error) {
      unschedulable = error
    }
    try {
      const claimed = agentPart
        ? this.timerReceiver!.deliver(timer, nextWake, now, event)
        : this.workspace!.claimTimer(timer.id, timer.next_wake_at, timer.run_count, nextWake, now)
      if (!claimed) return
      if (plan.recovery) attempted.add(loop)
      if (lambdaDispatch) reserved.set(timer.lambda!, (reserved.get(timer.lambda!) ?? 0) + 1)
      if (unschedulable) {
        const reason = unschedulable instanceof Error ? unschedulable.message : String(unschedulable)
        try {
          this.workspace?.insertLog('error', 'timer', 'unschedulable', null,
            `Timer #${timer.id} fired for the last time and is kept as expired: its schedule gives no next run (${reason})`,
            { timer_id: timer.id, schedule: timer.schedule })
        } catch { /* observability is never fatal */ }
      }
      if (orphaned) {
        try {
          this.workspace?.insertLog('warn', 'runtime', 'loop_dispatch_dropped', loop,
            `Dropped the agent part of timer #${timer.id}: no loop named "${loop}" on this agent. Orphaned targets are never re-pointed at main.`,
            { timer_id: timer.id })
        } catch { /* observability is never fatal */ }
      }
    } catch (error) {
      // The row stays due and is retried next tick (checkTimers logs it).
      return error ?? new Error('settle failed')
    }

    const timerAgentId = this.config.id
    for (const scope of scopes) {
      withSource('system:timer', timerAgentId, () => {
        emitUmbilicalEvent({
          event_type: 'timer.fired',
          ...(timer.loop ? { loop: timer.loop } : {}),
          payload: {
            timer_id: timer.id,
            scope,
            run_count: timer.run_count + 1,
            scheduled_at: timer.next_wake_at,
          }
        })
        if (scope === 'system') {
          // System scope: execute lambda if present, log to adf_logs
          if (timer.lambda) {
            this.lastTriggerAt = now
            try {
              this.workspace?.insertLog(
                'info', 'timer', 'on_timer', timer.lambda,
                `System timer #${timer.id} fired → lambda ${timer.lambda}`,
                { timer_id: timer.id, payload: timer.payload, run_count: timer.run_count + 1 }
              )
            } catch { /* best-effort logging */ }
            const timerDispatch = lambdaDispatch!
            // The row was settled before this emit, so a dispatch that
            // backpressure discards would consume a `once` timer that never
            // ran. Undo that if it happens. A mixed row is not rewound (its
            // agent part is already delivered); it was held instead while its
            // lane had no room.
            if (!agentPart) onDispatchDropped(timerDispatch, () => this.rewindTimer(timer, nextWake === null))
            this.emit('trigger', timerDispatch)
          } else {
            // No lambda to call — log skip
            try {
              this.workspace?.insertLog(
                'info', 'timer', 'on_timer', null,
                `System timer #${timer.id} fired but no lambda — skipped`,
                { timer_id: timer.id, payload: timer.payload }
              )
            } catch { /* best-effort logging */ }
          }
        } else {
          // Agent scope: delivered above into the loop the timer was set on.
          this.lastTriggerAt = now
        }
      })
    }
  }

  /**
   * Put a fired timer back the way it was, after its dispatch was dropped by
   * backpressure without ever running.
   *
   * Only exhausted rows are rewound. A recurring timer that loses one dispatch
   * already has its next run scheduled; rewinding it to a wake time in the past
   * would just re-fire it into the same saturated lane on the next tick.
   */
  private rewindTimer(timer: Timer, wasExpired: boolean): void {
    if (!wasExpired) return
    try {
      // Clears `expired` and restores the wake time...
      this.workspace?.updateTimer(
        timer.id, timer.schedule, timer.next_wake_at, timer.payload,
        timer.scope, timer.lambda, timer.warm, timer.locked
      )
      // ...then restores run_count / last_fired_at, which updateTimer leaves alone.
      this.workspace?.advanceTimer(
        timer.id, timer.next_wake_at, timer.run_count, timer.last_fired_at ?? timer.created_at
      )
      this.workspace?.insertLog(
        'error', 'timer', 'on_timer', timer.lambda ?? null,
        `System timer #${timer.id} was dropped by backpressure before ${timer.lambda ?? 'its lambda'} ran — timer rewound, it will fire again`,
        { timer_id: timer.id, run_count: timer.run_count }
      )
    } catch (error) {
      console.error(`[TriggerEvaluator] Failed to rewind dropped timer #${timer.id}:`, error)
      try {
        this.workspace?.insertLog(
          'error', 'timer', 'rewind_failed', timer.lambda ?? null,
          `Timer #${timer.id} dispatch was dropped and could not be rewound: ${error instanceof Error ? error.message : String(error)}`,
          { timer_id: timer.id }
        )
      } catch { /* database may be unavailable */ }
    }
  }

  /** Next wake time if a fired timer should recur, or null if it is exhausted. */
  private nextRenewal(timer: Timer, now: number): number | null {
    if (timer.schedule.mode === 'once') return null

    const newRunCount = timer.run_count + 1
    if (timer.schedule.max_runs !== undefined && newRunCount >= timer.schedule.max_runs) return null

    const nextWake = this.calculateNextWake(timer.schedule, now)
    if (timer.schedule.end_at !== undefined && nextWake > timer.schedule.end_at) return null

    return nextWake
  }

  // ===========================================================================
  // Hibernate nudge
  // ===========================================================================

  private checkHibernateNudge(): void {
    if (RuntimeGate.stopped) return
    if (this.gateState() !== 'hibernate') return

    const nudgeCfg = this.config.limits?.hibernate_nudge
    // Default: enabled with 24h interval
    const enabled = nudgeCfg?.enabled ?? true
    if (!enabled) return

    const cfg = this.getTriggerConfig('on_timer')
    if (!cfg?.enabled) return

    const intervalMs = nudgeCfg?.interval_ms ?? TriggerEvaluator.DEFAULT_HIBERNATE_NUDGE_MS
    const now = Date.now()
    // Fire after configured interval since last trigger or last nudge
    const lastActivity = this.lastHibernateNudge ?? this.lastTriggerAt
    if (now - lastActivity < intervalMs) return

    this.lastHibernateNudge = now

    const hours = Math.round((now - this.lastTriggerAt) / (60 * 60 * 1000))

    this.lastTriggerAt = now
    const nudgeEvent = createEvent({
      type: 'timer' as const,
      source: 'system',
      data: {
        timer: {
          id: -1,
          schedule: { mode: 'interval' as const, every_ms: intervalMs },
          next_wake_at: 0,
          payload: `[System] You have been hibernating for ${hours} hour${hours !== 1 ? 's' : ''} without any triggers. If this is intended, call sys_set_state('hibernate') to confirm. Otherwise, take action or set a timer.`,
          scope: ['agent'],
          run_count: 0,
          created_at: now,
        },
      },
    })
    this.emit('trigger', createDispatch(nudgeEvent, { scope: 'agent' }))
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  dispose(): void {
    // Clear debounce timers
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()

    // Clear interval trackers
    this.intervalLastFire.clear()

    // Clear inbox interval timers
    for (const timer of this.inboxIntervalTimers.values()) {
      clearTimeout(timer)
    }
    this.inboxIntervalTimers.clear()

    // Clear batch timers and queues
    for (const timer of this.batchTimers.values()) {
      clearTimeout(timer)
    }
    this.batchTimers.clear()
    this.batchQueues.clear()

    // Clear file-change diff snapshots
    this.debouncedFiles.clear()

    // Stop timer polling and release workspace reference
    this.stopTimerPolling()
    this.workspace = null
    this.removeAllListeners()
  }
}
