import { create } from 'zustand'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { ResourceWriter } from '../../shared/types/resource-revision.types'
import type { ModelNotInEffect } from '../../shared/utils/model-not-in-effect'

/** W3-F: a config save refused because the config changed elsewhere; the config panel shows the notice. */
export interface ConfigConflictState {
  mine: AgentConfig
  theirs: AgentConfig | null
  revision: number
  writer: ResourceWriter | null
  /** The agent file the edit belongs to. */
  owner: string | null
}
import type { ApprovalEndedBy, ApprovalMeta, GenerationTiming } from '../../shared/types/ipc.types'
import type { AskQuestion } from '../../shared/utils/ask-form'
import type { AskDraft } from '../components/agent/AskForm'
import { toDisplayState } from '../../shared/utils/display-state'
import { isCompactingNotice, type WritingCall } from '../utils/loop-activity'
import { gateStateOf, type GateFacts } from '../../shared/utils/trigger-gate'

/** A tool call awaiting HIL approval, with why + whether "Always approve" is allowed. */
/** `input`: the arguments as the request carried them. The row of the call can hold shortened ones. */
export type PendingApprovalInfo = { requestId: string; input?: unknown } & Partial<ApprovalMeta>

/** An `ask` awaiting the human, with what they have entered so far (it dies with the ask). */
export interface PendingAsk {
  requestId: string
  questions: AskQuestion[]
  drafts?: AskDraft[]
}

/**
 * Display states shown in the UI. Executor states are mapped to these in useAgent.ts.
 * Extends the core AgentState with 'error' for display purposes.
 */
export type AgentState = import('../../shared/types/adf-v02.types').AgentState | 'error'

/** Token usage of the last REAL (post-call) LLM response. `input` is the full
 *  context sent (providers normalize cache read/write into it); cache/reasoning
 *  and cost fields are the breakdown for the status-bar tooltip. Pre-flight
 *  estimates live in `tokenEstimate` so they never clobber this breakdown. */
export interface TokenUsage {
  input: number
  output: number
  cache_read?: number
  cache_write?: number
  reasoning?: number
  cost_usd?: number
}

export interface AgentLogEntry {
  id: string
  type: 'text' | 'user' | 'tool_call' | 'tool_result' | 'error' | 'system' | 'thinking' | 'inter_agent' | 'trigger' | 'compaction' | 'context'
  content: string
  timestamp: number
  metadata?: Record<string, unknown>
}

/** The implicit host loop. Every stream field without an explicit loop is this one. */
export const MAIN_LOOP = 'main'

/**
 * Everything that belongs to ONE loop's stream.
 *
 * `main`'s slice IS the store root — every pre-existing consumer reads
 * `s.log` / `s.pendingApprovals` / … and keeps seeing main and only main.
 * Side loops live in `sideLoops[name]`, so a side loop's `chat_updated`
 * (compaction) or delta merge can never splice into or truncate main's view
 * (IMPL-5 / RT-F17).
 */
/**
 * Archived history of one loop: rows compactions and clears moved into
 * adf_audit, read a page at a time on request and shown above the live log.
 * Held only here — kept apart from `log`, so nothing that scans the live
 * stream (activity, pairing, asks, "Load older") ever sees it.
 */
export interface LoopArchive {
  /** Archived display entries, oldest first. */
  entries: AgentLogEntry[]
  /** Cursor for the next older page; null = start at the live head. */
  cursor: string | null
  /** Whether older archived rows may exist; null = not checked yet. */
  hasMore: boolean | null
  /** Snapshots that could not be read, summed over the loaded pages. */
  unreadable: number
  /** Why the last read failed, if it did. */
  error: string | null
  /** Oldest live seq when the archive was first read; a window whose head moved drops it. */
  liveHead: number | null
  /** Unique per archive instance; a read that lands after a reset is dropped. */
  generation: number
}

let archiveGeneration = 0
function freshArchive(): LoopArchive {
  return { entries: [], cursor: null, hasMore: null, unreadable: 0, error: null, liveHead: null, generation: ++archiveGeneration }
}

/** Oldest loop seq among a window's entries (null when none carries one). */
export function liveHeadOf(log: AgentLogEntry[]): number | null {
  let head: number | null = null
  for (const entry of log) {
    const seq = entry.metadata?.seq
    if (typeof seq === 'number' && (head === null || seq < head)) head = seq
  }
  return head
}

/**
 * A reloaded window keeps the archive only while it still starts where the
 * archive ends: same live head, or — when the archive was read against an
 * empty loop (just cleared) — a window that has not been compacted since.
 * Otherwise rows left the live loop after the archive was read, and showing
 * it would hide that gap.
 */
function archiveAfterReload(archive: LoopArchive, log: AgentLogEntry[]): LoopArchive {
  if (archive.hasMore === null && archive.entries.length === 0 && archive.error === null) return archive
  const head = liveHeadOf(log)
  if (head === archive.liveHead) return archive
  if (archive.liveHead === null && !log.some((entry) => entry.type === 'compaction')) return { ...archive, liveHead: head }
  return freshArchive()
}

export interface LoopSlice {
  /** Display state. For `main` this is the agent-level state (§6.3). */
  state: AgentState
  /** The state the runtime gates triggers on (gateStateOf): differs from
   *  `state` while a turn waits on an approval or ask (shown as suspended,
   *  gated as active). Read for main here; a side loop's facts are read
   *  through `loopGateFacts` (timer prediction), and its slice field is kept
   *  for display. */
  gate: string
  /** In `error`: the recovery fact the executor publishes with state_changed
   *  (`recovery_at`), which the trigger gate reads with `gate`. null when
   *  parked or not in error. */
  recoveryAt: number | null
  log: AgentLogEntry[]
  /** Monotonically increasing counter bumped on every log mutation. Subscribe to
   *  this instead of `log` when you only need to know *something* changed (e.g.
   *  for scroll-to-bottom or virtualiser re-measure). Avoids creating a new array
   *  reference on every streaming delta. */
  logVersion: number
  /** Bumped only when the SHAPE of the log changes — an entry appended, the
   *  window replaced/prepended/cleared, or any field a grouping pass reads
   *  (type, metadata, pairing) rewritten. A streaming content delta bumps
   *  `logVersion` alone, so consumers that rebuild per-entry indexes (filter,
   *  tool pairing, activity grouping) can key on this and stay untouched by the
   *  ~20 deltas/s a live answer produces. */
  structuralVersion: number
  /** Replaced when the projected prefix can no longer be reused. */
  logAppendGeneration: object
  /** Loop rows in the DB older than the loaded window (0 = fully loaded). */
  earlierCount: number
  archive: LoopArchive
  /** Maps logEntryId -> pending approval info for tool calls awaiting HIL approval */
  pendingApprovals: Map<string, PendingApprovalInfo>
  /** Maps logEntryId -> pending ask, for the row that shows its form */
  pendingAsks: Map<string, PendingAsk>
  /** Pending suspend request (logEntryId if shown in loop) */
  pendingSuspend: string | null
  /**
   * Last REAL (post-call) usage for THIS loop. Every loop runs its own executor
   * against its own context window, so "how full am I" is a per-loop number —
   * `response_metadata` is already stamped with `loop`, so routing it here is
   * free (RT-F12). What is NOT here is any cross-loop cumulative spend: there
   * is no data source for that yet, so nothing sums these.
   */
  tokenUsage: TokenUsage
  /** Live pre-flight estimate of THIS loop's next request (null when the last
   *  real call is current). Already includes overhead + messages, so it stands
   *  alone — never add it on top of `tokenUsage`. */
  tokenEstimate: number | null
  /** Timing of THIS loop's last completed call (null until one completes).
   *  Display only: comes off `response_metadata`, never stored in the file. */
  generationTiming: GenerationTiming | null
  /** The tool call the model writes now; its row comes with `tool_call_start`. */
  writingCall: WritingCall | null
  /** When the running turn began; null between turns, 0 for one that began before the agent was opened. */
  workingSince: number | null
}

function emptySlice(): LoopSlice {
  return {
    state: 'idle',
    gate: 'idle',
    recoveryAt: null,
    log: [],
    logVersion: 0,
    structuralVersion: 0,
    logAppendGeneration: {},
    earlierCount: 0,
    archive: freshArchive(),
    pendingApprovals: new Map(),
    pendingAsks: new Map(),
    pendingSuspend: null,
    tokenUsage: { input: 0, output: 0 },
    tokenEstimate: null,
    generationTiming: null,
    writingCall: null,
    workingSince: null
  }
}

/** A stopped agent's events can end before its turn or compaction does: nothing of it may reach the next run. */
function cutOff(slice: LoopSlice): Partial<LoopSlice> {
  const last = slice.log.at(-1)
  return {
    workingSince: null,
    writingCall: null,
    ...(last && isCompactingNotice(last) && {
      log: [...slice.log.slice(0, -1), { ...last, metadata: { ...last.metadata, cutOff: true } }],
      logVersion: slice.logVersion + 1,
      structuralVersion: slice.structuralVersion + 1,
    }),
  }
}

/** Stable reference for "a side loop that has never emitted anything" so
 *  selectors don't churn referentially on every render. */
const EMPTY_SLICE: LoopSlice = emptySlice()

/**
 * True when a mutation only appended streamed prose to a text/thinking entry.
 * Anything else — a rewritten `metadata` object, a changed type — can move the
 * row between activity groups or re-pair a tool call, so it is structural.
 * Deliberately conservative: unknown shapes fall through to "structural".
 */
function isContentOnlyDelta(before: AgentLogEntry, after: AgentLogEntry): boolean {
  return (after.type === 'text' || after.type === 'thinking')
    && before.type === after.type
    && before.id === after.id
    && before.timestamp === after.timestamp
    && before.metadata === after.metadata
}

/** `undefined`/`'main'` both mean the host loop. */
function isMainLoop(loop?: string): boolean {
  return !loop || loop === MAIN_LOOP
}

interface AgentStoreState extends LoopSlice {
  sessionId: string | null
  /** Streams for non-main loops, keyed by loop name. Never contains `main`. */
  sideLoops: Record<string, LoopSlice>
  config: AgentConfig | null
  /**
   * W3-F: the revision `config` is, as the backend last said (the batch, a
   * config push, this window's last save). The config panel saves over it;
   * undefined saves without one.
   */
  configRevision?: number
  /** The open agent's loops whose requests still go to the model before the saved one, as the runtime last said. */
  modelNotInEffect?: ModelNotInEffect[]
  /** W3-F: the config panel's unsaved version under a "changed elsewhere" notice (null: none). */
  configConflict: ConfigConflictState | null
  statusText: string
  /**
   * Which loop's stream the user is currently LOOKING AT (the selected tab in
   * the loops panel). Purely a view concern — nothing about execution reads it.
   * It exists so surfaces OUTSIDE the loops panel (the status-bar context
   * gauge, the breakdown modal) can follow the tab instead of being pinned to
   * main. `main` until the panel says otherwise.
   */
  viewedLoop: string

  /** Each side loop's gate facts, kept apart from `sideLoops` so a timer
   *  prediction does not re-render on every side-loop log change. Replaced
   *  only when a side loop's state changes. */
  loopGateFacts: Record<string, GateFacts>
  /** An executor or display state: stores its display state and its gate.
   *  `recoveryAt` is the `recovery_at` an `error` state_changed carries. */
  setState: (state: string, loop?: string, recoveryAt?: number | null) => void
  setSessionId: (id: string | null) => void
  addLogEntry: (entry: AgentLogEntry, loop?: string) => void
  settleOwnerCommand: (entry: AgentLogEntry, loop?: string) => void
  removePendingOwnerCommand: (id: string, loop?: string) => void
  /** Mutate the last log entry in place and bump logVersion. No array copy. */
  updateLastEntry: (mutator: (entry: AgentLogEntry) => void, loop?: string) => void
  /** Mutate a log entry at a specific index and bump logVersion. */
  updateEntryAt: (index: number, mutator: (entry: AgentLogEntry) => void, loop?: string) => void
  /**
   * Stamp `metadata.seq` (the adf_loop row a live-appended entry ended up in)
   * on entries that do not have one yet.
   *
   * The cursor is stamped in place, without a structural version bump.
   * A stamp on the trailing text block also signals that its Markdown stream
   * has finished, so bump its log version to flush the final render.
   */
  stampSeq: (indexes: number[], seq: number, loop?: string) => void
  setLog: (log: AgentLogEntry[], earlierCount?: number, loop?: string) => void
  /** Prepend older loop entries loaded via keyset pagination. */
  prependLog: (entries: AgentLogEntry[], earlierCount: number, loop?: string) => void
  setEarlierCount: (earlierCount: number, loop?: string) => void
  /** Update the archive's status, if it is still the instance `generation` names. */
  patchArchive: (generation: number, patch: Partial<Omit<LoopArchive, 'entries' | 'generation'>>, loop?: string) => void
  /** Put a read page above the archive, if it is still the instance `generation` names. */
  prependArchive: (generation: number, page: { entries: AgentLogEntry[]; cursor: string | null; hasMore: boolean; unreadable: number }, loop?: string) => void
  clearLog: (loop?: string) => void
  /** Drop a side loop's slice entirely (loop disabled/deleted). No-op for main. */
  dropLoop: (loop: string) => void
  setConfig: (config: AgentConfig | null) => void
  setConfigRevision: (revision: number | undefined) => void
  /** What the runtime says with a config: its revision and `modelNotInEffect`. Without a revision, or older than the one known, it says nothing. */
  applyConfigAnswer: (answer: { revision?: number; modelNotInEffect?: ModelNotInEffect[] } | null | undefined) => void
  setConfigConflict: (conflict: ConfigConflictState | null) => void
  setStatusText: (text: string) => void
  setTokenUsage: (usage: TokenUsage, loop?: string) => void
  setTokenEstimate: (estimate: number | null, loop?: string) => void
  setGenerationTiming: (timing: GenerationTiming | null, loop?: string) => void
  setWritingCall: (call: WritingCall | null, loop?: string) => void
  setWorkingSince: (at: number | null, loop?: string) => void
  /** Record which loop tab the user switched to. No-op guard elsewhere: a name
   *  that later stops existing falls back to main via `dropLoop`. */
  setViewedLoop: (loop: string) => void
  addPendingApproval: (logEntryId: string, requestId: string, meta?: Omit<PendingApprovalInfo, 'requestId'>, loop?: string) => void
  removePendingApproval: (logEntryId: string, loop?: string) => void
  /** Stamp the human's decision on a renderer-synthesized (outOfBand) approval
   *  entry. Those entries never receive a tool_result — the gated call runs
   *  inside the shell/code that raised it and reports its output there — so
   *  without a stamp they render as "running…" forever. No-op for entries that
   *  belong to a real tool call (their paired result is the terminal state). */
  /** `'completed'`: the runtime settled the request (no human decision). */
  markApprovalOutcome: (logEntryId: string, approved: boolean | 'completed', loop?: string) => void
  /** Record on any approval card that its wait ended with no decision (a chat message, a state change, a stop). */
  markApprovalEnded: (logEntryId: string, endedBy: ApprovalEndedBy, loop?: string) => void
  /** Show the ask's form on this row; the row is stamped with `askRequestId`. */
  addPendingAsk: (logEntryId: string, requestId: string, questions: AskQuestion[], loop?: string) => void
  removePendingAsk: (logEntryId: string, loop?: string) => void
  /** Keep a pending ask's entered answers (its row can unmount on scroll). */
  setAskDrafts: (logEntryId: string, drafts: AskDraft[], loop?: string) => void
  /** Drop every pending ask of the loop: the executor stopped waiting (stop, interrupt). */
  clearPendingAsks: (loop?: string) => void
  setPendingSuspend: (logEntryId: string | null, loop?: string) => void
  reset: () => void
}

/**
 * Read one loop's stream out of the store. `main` resolves to the store root,
 * so `selectLoopSlice(s)` is exactly today's behaviour.
 */
export function selectLoopSlice(s: AgentStoreState, loop?: string): LoopSlice {
  if (isMainLoop(loop)) return s
  return s.sideLoops[loop!] ?? EMPTY_SLICE
}

/**
 * Coarse "did anything happen in ANY loop" signal — the sum of every slice's
 * `logVersion` (main + side). Read imperatively (via store.subscribe or
 * getState), never as a render selector, so a caller can notice a change
 * without re-rendering on every streaming delta. Backs the center chat tab's
 * unread dot (B1): a monotonic sum whose only meaningful event is "it moved".
 */
export function selectAggregateLogVersion(s: AgentStoreState): number {
  let total = s.logVersion
  for (const name in s.sideLoops) total += s.sideLoops[name].logVersion
  return total
}

export const useAgentStore = create<AgentStoreState>((set, get) => {
  /**
   * Apply a patch to one loop's slice. `main` patches the store root (identical
   * to the pre-loops behaviour); anything else patches `sideLoops[loop]` and
   * leaves main's fields untouched.
   */
  const patchSlice = (loop: string | undefined, patch: (slice: LoopSlice) => Partial<LoopSlice>, append = false): void => {
    const s = get()
    const current = isMainLoop(loop) ? s : s.sideLoops[loop!] ?? emptySlice()
    const next = patch(current)
    if (!append && next.structuralVersion !== undefined) next.logAppendGeneration = {}
    if (isMainLoop(loop)) {
      set(next as Partial<AgentStoreState>)
      return
    }
    const name = loop!
    set({ sideLoops: { ...s.sideLoops, [name]: { ...current, ...next } } })
  }

  return {
    state: 'off',
    gate: 'off',
    recoveryAt: null,
    loopGateFacts: {},
    sessionId: null,
    log: [],
    logVersion: 0,
    structuralVersion: 0,
    logAppendGeneration: {},
    earlierCount: 0,
    archive: freshArchive(),
    sideLoops: {},
    config: null,
    configConflict: null,
    statusText: '',
    viewedLoop: MAIN_LOOP,
    tokenUsage: { input: 0, output: 0 },
    tokenEstimate: null,
    generationTiming: null,
    workingSince: null,
    writingCall: null,
    pendingApprovals: new Map(),
    pendingAsks: new Map(),
    pendingSuspend: null,

    setState: (state, loop, recoveryAt) => {
      const gate = gateStateOf(state)
      const at = gate === 'error' ? recoveryAt ?? null : null
      const display = toDisplayState(state) as AgentState
      patchSlice(loop, (s) => ({ ...(display === 'off' && cutOff(s)), state: display, gate, recoveryAt: at }))
      if (display === 'off' && isMainLoop(loop)) for (const name of Object.keys(get().sideLoops)) patchSlice(name, cutOff)
      // It is about this run: the next start builds the saved model.
      if (isMainLoop(loop) && display === 'off') set({ modelNotInEffect: undefined })
      if (!isMainLoop(loop)) set((s) => ({ loopGateFacts: { ...s.loopGateFacts, [loop!]: { state: gate, recoveryAt: at } } }))
    },
    setSessionId: (sessionId) => set({ sessionId }),
    // NOT capped with a head-drop. That is a separate decision — but the
    // blocker is gone: "Load earlier" pages by the `seq` of the oldest LOADED
    // entry, and live-streamed entries now carry one too (see `stampSeq` and
    // hooks/live-seq.ts), so a dropped head would stay reachable instead of
    // leaving the window with no cursor to name.
    addLogEntry: (entry, loop) => patchSlice(loop, (s) => ({
      // The time a turn took goes on over a message it reads.
      log: [...s.log, entry.type === 'user' && s.workingSince !== null ? { ...entry, metadata: { ...entry.metadata, duringTurn: true } } : entry],
      logVersion: s.logVersion + 1,
      structuralVersion: s.structuralVersion + 1
    }), true),
    settleOwnerCommand: (entry, loop) => patchSlice(loop, (s) => ({
      log: [...s.log.filter((old) => typeof old.metadata?.seq === 'number' ||
        (old.metadata?.ownerCommand as { id?: string } | undefined)?.id !== (entry.metadata?.ownerCommand as { id?: string } | undefined)?.id), entry],
      logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1
    })),
    removePendingOwnerCommand: (id, loop) => patchSlice(loop, (s) => ({
      log: s.log.filter((old) => typeof old.metadata?.seq === 'number' || (old.metadata?.ownerCommand as { id?: string } | undefined)?.id !== id),
      logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1
    })),
    updateLastEntry: (mutator, loop) => patchSlice(loop, (s) => {
      const last = s.log[s.log.length - 1]
      if (!last) return {}
      // Create a shallow copy so memo'd LogEntryRow sees a new reference
      const updated = { ...last }
      mutator(updated)
      s.log[s.log.length - 1] = updated
      return isContentOnlyDelta(last, updated)
        ? { logVersion: s.logVersion + 1 }
        : { logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1 }
    }),
    updateEntryAt: (index, mutator, loop) => patchSlice(loop, (s) => {
      const entry = s.log[index]
      if (!entry) return {}
      const updated = { ...entry }
      mutator(updated)
      s.log[index] = updated
      return index === s.log.length - 1 && isContentOnlyDelta(entry, updated)
        ? { logVersion: s.logVersion + 1 }
        : { logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1 }
    }),
    stampSeq: (indexes, seq, loop) => {
      if (indexes.length === 0) return
      const slice = selectLoopSlice(get(), loop)
      let completedText = false
      for (const index of indexes) {
        const entry = slice.log[index]
        if (!entry || typeof entry.metadata?.seq === 'number') continue
        entry.metadata = { ...entry.metadata, seq }
        if (index === slice.log.length - 1 && entry.type === 'text') completedText = true
      }
      if (completedText) patchSlice(loop, (s) => ({ logVersion: s.logVersion + 1 }))
    },
    setLog: (log, earlierCount, loop) => patchSlice(loop, (s) => ({
      log,
      logVersion: s.logVersion + 1,
      structuralVersion: s.structuralVersion + 1,
      archive: archiveAfterReload(s.archive, log),
      ...(earlierCount !== undefined ? { earlierCount } : {})
    })),
    prependLog: (entries, earlierCount, loop) => patchSlice(loop, (s) => ({
      log: [...entries, ...s.log],
      logVersion: s.logVersion + 1,
      structuralVersion: s.structuralVersion + 1,
      earlierCount
    })),
    setEarlierCount: (earlierCount, loop) => patchSlice(loop, () => ({ earlierCount })),
    patchArchive: (generation, patch, loop) => patchSlice(loop, (s) =>
      s.archive.generation === generation ? { archive: { ...s.archive, ...patch } } : {}),
    prependArchive: (generation, page, loop) => patchSlice(loop, (s) =>
      s.archive.generation === generation
        ? {
            archive: {
              ...s.archive,
              entries: [...page.entries, ...s.archive.entries],
              cursor: page.cursor,
              hasMore: page.hasMore,
              unreadable: s.archive.unreadable + page.unreadable,
              error: null
            }
          }
        : {}),
    clearLog: (loop) => patchSlice(loop, (s) => ({
      log: [],
      logVersion: s.logVersion + 1,
      structuralVersion: s.structuralVersion + 1,
      earlierCount: 0,
      archive: freshArchive()
    })),
    dropLoop: (loop) => {
      if (isMainLoop(loop)) return
      const s = get()
      if (!(loop in s.sideLoops)) return
      const next = { ...s.sideLoops }
      delete next[loop]
      set({ sideLoops: next, ...(s.viewedLoop === loop ? { viewedLoop: MAIN_LOOP } : {}) })
    },
    setConfig: (config) => set({ config }),
    setConfigRevision: (revision) => set({ configRevision: revision }),
    applyConfigAnswer: (answer) => {
      const revision = answer?.revision
      if (revision === undefined || revision < (get().configRevision ?? 0)) return
      set({ configRevision: revision, modelNotInEffect: answer?.modelNotInEffect })
    },
    setConfigConflict: (conflict) => set({ configConflict: conflict }),
    setStatusText: (text) => set({ statusText: text }),
    setTokenUsage: (usage, loop) => patchSlice(loop, () => ({ tokenUsage: usage })),
    setTokenEstimate: (estimate, loop) => patchSlice(loop, () => ({ tokenEstimate: estimate })),
    setGenerationTiming: (timing, loop) => patchSlice(loop, () => ({ generationTiming: timing })),
    setWorkingSince: (workingSince, loop) => patchSlice(loop, () => ({ workingSince })),
    setWritingCall: (writingCall, loop) => {
      if (selectLoopSlice(get(), loop).writingCall !== writingCall) patchSlice(loop, () => ({ writingCall }))
    },
    setViewedLoop: (loop) => set({ viewedLoop: loop || MAIN_LOOP }),
    addPendingApproval: (logEntryId, requestId, meta, loop) => patchSlice(loop, (s) => {
      const next = new Map(s.pendingApprovals)
      next.set(logEntryId, { ...meta, requestId })
      return { pendingApprovals: next }
    }),
    removePendingApproval: (logEntryId, loop) => patchSlice(loop, (s) => {
      const next = new Map(s.pendingApprovals)
      next.delete(logEntryId)
      return { pendingApprovals: next }
    }),
    markApprovalOutcome: (logEntryId, approved, loop) => patchSlice(loop, (s) => {
      const index = s.log.findIndex((e) => e.id === logEntryId)
      const entry = s.log[index]
      if (!entry || entry.metadata?.outOfBand !== true) return {}
      s.log[index] = {
        ...entry,
        metadata: { ...entry.metadata, overrideOutcome: approved === 'completed' ? 'completed' : approved ? 'approved' : 'denied' }
      }
      // A new entry object — the grouping passes must hand the row out again.
      return { logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1 }
    }),
    markApprovalEnded: (logEntryId, endedBy, loop) => patchSlice(loop, (s) => {
      const index = s.log.findIndex((e) => e.id === logEntryId)
      const entry = s.log[index]
      if (!entry) return {}
      s.log[index] = { ...entry, metadata: { ...entry.metadata, approvalEndedBy: endedBy } }
      return { logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1 }
    }),
    addPendingAsk: (logEntryId, requestId, questions, loop) => patchSlice(loop, (s) => {
      const next = new Map(s.pendingAsks)
      next.set(logEntryId, { requestId, questions })
      // The row keeps the request id: its ask_response finds it by that, also
      // after the pending ask is gone (the state change ahead of it clears it).
      const index = s.log.findIndex((e) => e.id === logEntryId)
      const entry = s.log[index]
      if (!entry || entry.metadata?.askRequestId === requestId) return { pendingAsks: next }
      s.log[index] = { ...entry, metadata: { ...entry.metadata, askRequestId: requestId } }
      return { pendingAsks: next, logVersion: s.logVersion + 1, structuralVersion: s.structuralVersion + 1 }
    }),
    removePendingAsk: (logEntryId, loop) => patchSlice(loop, (s) => {
      const next = new Map(s.pendingAsks)
      next.delete(logEntryId)
      return { pendingAsks: next }
    }),
    setAskDrafts: (logEntryId, drafts, loop) => patchSlice(loop, (s) => {
      const ask = s.pendingAsks.get(logEntryId)
      if (!ask) return {}
      const next = new Map(s.pendingAsks)
      next.set(logEntryId, { ...ask, drafts })
      return { pendingAsks: next }
    }),
    clearPendingAsks: (loop) => patchSlice(loop, (s) => (s.pendingAsks.size > 0 ? { pendingAsks: new Map() } : {})),
    setPendingSuspend: (logEntryId, loop) => patchSlice(loop, () => ({ pendingSuspend: logEntryId })),
    reset: () =>
      set({
        ...emptySlice(),
        state: 'off',
        gate: 'off',
        loopGateFacts: {},
        sessionId: null,
        sideLoops: {},
        config: null,
        configRevision: undefined,
        modelNotInEffect: undefined,
        configConflict: null,
        statusText: '',
        viewedLoop: MAIN_LOOP
      })
  }
})

// Dev-only handle for verification — inject synthetic log entries / pending
// approvals to exercise the loop UI (e.g. HIL approve/reject controls) without
// a live provider. Mirrors the mesh-store exposure in useMeshGraph.
if (import.meta.env.DEV && typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__agentStore = useAgentStore
}
