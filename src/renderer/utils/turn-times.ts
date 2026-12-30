import type { AgentLogEntry } from '../stores/agent.store'
import { isSystemNotice, isTurnCompleteMarker } from './loop-activity'
import { isLoopMessageEntry } from './transcript-projection'

/** Turns no longer than this end without a line. */
const SHOWN_OVER_MS = 60_000
/** A message this soon after a tool's result was read within the turn: the agent had not stopped. */
const SAME_TURN_MS = 2_000

/** `metadata.turn` of the last entry of a turn that ended while it was watched. */
export interface WatchedTurn {
  startedAt: number
  endedAt: number
}

interface Turn {
  /** 0 when its first message is not in the log. */
  start: number
  end: number
  /** Spent on the owner's answers to its questions. */
  asked: number
  /** Its last entry with a row of its own. */
  shown?: string
  last?: AgentLogEntry
  tool?: unknown
  askedAt?: number
  over: boolean
}

const turnFrom = (start: number): Turn => ({ start, end: start, asked: 0, over: false })

function goesOn(turn: Turn, message: AgentLogEntry): boolean {
  return !turn.over && turn.last?.type === 'tool_result' && turn.tool !== 'sys_set_state'
    && message.timestamp - turn.last.timestamp < SAME_TURN_MS
}

/**
 * How long each long turn worked, by the id of its last visible entry.
 * `running`: the log's last turn has not ended, or its end is not in the log.
 */
export function longTurns(log: readonly AgentLogEntry[], running: boolean): Map<string, number> {
  const times = new Map<string, number>()
  let turn: Turn | null = null
  const close = (): void => {
    if (!turn?.start || !turn.shown) return
    const worked = turn.end - turn.start - turn.asked
    if (worked > SHOWN_OVER_MS) times.set(turn.shown, worked)
  }

  for (const entry of log) {
    if (isTurnCompleteMarker(entry)) continue
    if (entry.type === 'compaction') {
      // What came before it is gone, the turn's start with it.
      close()
      turn = null
      continue
    }
    if (entry.type === 'user' || entry.type === 'trigger' || isLoopMessageEntry(entry)) {
      if (turn && goesOn(turn, entry)) continue
      close()
      turn = turnFrom(entry.timestamp)
      continue
    }
    if (entry.type === 'context' && !isSystemNotice(entry)) continue
    if (!turn || turn.over) {
      close()
      turn = turnFrom(0)
    }
    if (entry.type === 'tool_call') {
      turn.tool = entry.metadata?.name
      turn.askedAt = turn.tool === 'ask' ? entry.timestamp : undefined
    } else if (entry.type === 'tool_result' && turn.askedAt !== undefined) {
      turn.asked += Math.max(0, entry.timestamp - turn.askedAt)
      turn.askedAt = undefined
    }
    turn.last = entry
    turn.end = entry.timestamp
    if (entry.type !== 'tool_result') turn.shown = entry.id
    const watched = entry.metadata?.turn as WatchedTurn | undefined
    if (watched) {
      turn.start = watched.startedAt
      turn.end = watched.endedAt
      turn.over = true
    }
  }
  if (!running || (turn as Turn | null)?.over) close()
  return times
}

/** "3 m 17 s", "1 h 2 m". */
export function formatWorked(ms: number): string {
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} m ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} m`
}
