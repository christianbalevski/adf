import type { AgentLogEntry } from '../stores/agent.store'
import { lacksSeq } from '../hooks/live-seq'
import { isNoticeCategory } from '../../shared/utils/loop-parser'
import { toolStepLabel } from '../../shared/utils/tool-step-label'

export function isTurnCompleteMarker(entry: AgentLogEntry): boolean {
  return entry.type === 'system' && entry.content.trim().toLowerCase() === 'turn complete'
}

/**
 * A notice row: one the model received (`runtime`: nudges, recovery, the
 * silent-turn notice) or one for the owner only (`status`: compacting, output
 * limit). Never folded into an activity group.
 */
export function isSystemNotice(entry: AgentLogEntry): boolean {
  return entry.type === 'context' && isNoticeCategory(entry.metadata?.category)
}

/** The notice the executor emits when a compaction begins. `cutOff`: the agent was turned off during it. */
export function isCompactingNotice(entry: AgentLogEntry): boolean {
  return entry.type === 'context' && entry.metadata?.category === 'status' && entry.metadata.cutOff !== true && /^(auto-)?compacting\b/i.test(entry.content.trim())
}

/** Whether the loop is compacted with no turn running (/compact): the notice is its last row until the end. */
export function compactsBetweenTurns({ log, state }: { log: AgentLogEntry[]; state: string }): boolean {
  const last = log.at(-1)
  return state !== 'active' && last !== undefined && isCompactingNotice(last)
}

/** The agent's own compaction: its call only asks for it, the summary is written once the call returned. */
const COMPACT_TOOL = 'loop_compact'

/** When the compaction announced at `index` began: at the agent's call for it, if it asked. */
function compactingSince(log: AgentLogEntry[], index: number): number {
  const asked = !/^auto-|\(/i.test(log[index].content.trim())
  for (let i = index - 1; asked && i >= 0; i--) {
    const entry = log[i]
    if (entry.type === 'tool_result' || entry.type === 'context') continue
    if (entry.type === 'tool_call' && entry.metadata?.name === COMPACT_TOOL) return entry.timestamp
    break
  }
  return log[index].timestamp
}

/** What the agent does now, and since when (ms; absent when no row says). */
export type LoopStep = { since?: number } & (
  | { kind: 'starting' | 'thinking' | 'writing' | 'compacting' }
  /** `call`: the model writes the input of a call. `tool`: the call runs. */
  | { kind: 'call' | 'tool'; tool: string; input?: unknown }
)

/** The tool call the model writes now: its row comes only once the input is complete. */
export interface WritingCall {
  tool: string
  since: number
  /** The inputs that name what it is for, once written. */
  input?: unknown
}

export interface LoopActivity {
  /** The row the agent continues from. */
  entryId: string | null
  /** For the status line; null while nothing runs or the owner is asked. */
  step: LoopStep | null
}

/** The current step of a loop, for as long as it works. */
export function getLoopActivity(
  log: AgentLogEntry[],
  { active, starting, waiting, autonomous = false, writingCall = null }:
  { active: boolean; starting: boolean; waiting: boolean; autonomous?: boolean; writingCall?: WritingCall | null },
): LoopActivity {
  const none: LoopActivity = { entryId: null, step: null }
  if (waiting) return none
  if (starting) return { entryId: null, step: { kind: 'starting' } }
  const last = log.at(-1)
  // A manual /compact runs between turns. Its notice is the last row until
  // the compacted log replaces the window, or a failure notice follows it.
  if (!active) return last && isCompactingNotice(last) ? { entryId: null, step: { kind: 'compacting', since: last.timestamp } } : none

  const call: LoopStep | null = writingCall && (writingCall.tool === COMPACT_TOOL
    ? { kind: 'compacting', since: writingCall.since }
    : { kind: 'call', ...writingCall })
  // The model decides since the newest row: a result, a message, a notice.
  const thinking: LoopStep = call ?? { kind: 'thinking', ...(last && { since: last.timestamp }) }
  let sawNotice = false
  let answered = false
  for (let index = log.length - 1; index >= 0; index--) {
    const entry = log[index]
    if (isTurnCompleteMarker(entry) || entry.type === 'error') return none
    // An autonomous loop doesn't stop at a reply: once the block is closed
    // (stamped with its row, or a quiet-turn marker) the next call is underway.
    if (entry.type === 'text') {
      const closed = entry.metadata?.quietTurn === true || !lacksSeq(entry)
      if (closed) return autonomous ? { entryId: null, step: thinking } : none
      return { entryId: null, step: call ?? { kind: 'writing', since: entry.timestamp } }
    }
    if (entry.type === 'user' || entry.type === 'trigger' || entry.type === 'compaction') break
    if (entry.type === 'thinking') return { entryId: entry.id, step: answered ? thinking : call ?? { kind: 'thinking', since: entry.timestamp } }
    if (entry.type === 'tool_result') answered = true
    if (entry.type === 'tool_call') {
      const tool = typeof entry.metadata?.name === 'string' ? entry.metadata.name : ''
      // `say` is prose, kept still: the model is already on its next step.
      if (tool === 'say') return { entryId: null, step: thinking }
      // Once it returned, the notice says so: a compacted loop keeps this call as its last row.
      if (tool === COMPACT_TOOL && !answered) return { entryId: entry.id, step: { kind: 'compacting', since: entry.timestamp } }
      return { entryId: entry.id, step: answered || !tool ? thinking : { kind: 'tool', tool, input: entry.metadata?.input, since: entry.timestamp } }
    }
    // The latest notice decides: one after "Compacting" (it failed) ends it.
    if (isSystemNotice(entry)) {
      if (!sawNotice && isCompactingNotice(entry)) return { entryId: null, step: { kind: 'compacting', since: compactingSince(log, index) } }
      sawNotice = true
    }
    // Results and context updates don't end activity: the latest step stays
    // marked while the model processes the result and decides next.
  }
  return { entryId: null, step: thinking }
}

export interface LiveStep {
  /** The call's `_reason`, or what it does when it gave none. */
  text: string
  /** False once anything (a result, thinking, prose) follows the call. */
  running: boolean
}

/**
 * The latest tool call of the turn in progress, for the titlebar's live line.
 * Null before the turn's first call and once the turn has ended, so a reason
 * from an earlier turn never stands in for what the agent is doing now.
 */
export function getLiveStep(log: AgentLogEntry[], writingCall: WritingCall | null = null): LiveStep | null {
  if (writingCall?.tool === COMPACT_TOOL) return { text: 'Compacting…', running: true }
  let settled = false
  let sawNotice = false
  for (let index = log.length - 1; index >= 0; index--) {
    const entry = log[index]
    if (isSystemNotice(entry)) {
      if (!sawNotice && isCompactingNotice(entry)) return { text: 'Compacting…', running: true }
      sawNotice = true
    }
    if (isTurnCompleteMarker(entry) || entry.type === 'error' || entry.type === 'user' || entry.type === 'trigger') return null
    if (entry.type === 'tool_call') {
      const input = entry.metadata?.input
      const reason = input && typeof input === 'object' ? (input as Record<string, unknown>)._reason : undefined
      const name = entry.metadata?.name
      if (name === COMPACT_TOOL && !settled) return { text: 'Compacting…', running: true }
      const text = (typeof reason === 'string' && reason.trim()) || (typeof name === 'string' && name ? toolStepLabel(name, input, settled ? 'done' : 'running') : '')
      return text ? { text, running: !settled } : null
    }
    if (entry.type === 'text' || entry.type === 'thinking' || entry.type === 'tool_result') settled = true
  }
  return null
}
