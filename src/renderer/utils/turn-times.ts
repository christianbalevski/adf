import type { AgentLogEntry } from '../stores/agent.store'
import { lacksSeq } from '../hooks/live-seq'
import { isLoopMessageEntry } from './transcript-projection'

/** Turns no longer than this end without a line. */
const SHOWN_OVER_MS = 60_000
/** A stored message this soon after a tool's result was read within the turn: the agent had not stopped. */
const SAME_TURN_MS = 2_000

/** `metadata.turn` of the last entry of a turn that ended while it was watched. */
export interface WatchedTurn {
  /** Absent for a turn that began before the view was opened. */
  startedAt?: number
  endedAt: number
}

interface Turn {
  /** 0 when it is not known. */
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

/** Whether the agent read `message` while it worked. */
function readWithin(turn: Turn, message: AgentLogEntry): boolean {
  if (turn.over) return false
  return message.metadata?.duringTurn === true || (turn.last?.type === 'tool_result' && turn.tool !== 'sys_set_state'
    && message.timestamp - turn.last.timestamp < SAME_TURN_MS)
}

/** What the agent did itself. Notices, commands and starts can come long after a turn. */
const WORK: ReadonlySet<AgentLogEntry['type']> = new Set(['text', 'thinking', 'tool_call', 'tool_result'])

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
  const work = (entry: AgentLogEntry): Turn => {
    if (!turn || turn.over) {
      close()
      turn = turnFrom(0)
    }
    turn.last = entry
    turn.end = entry.timestamp
    if (entry.type !== 'tool_result') turn.shown = entry.id
    return turn
  }

  for (const entry of log) {
    if (entry.type === 'compaction') {
      // What came before it is gone, the turn's start with it.
      close()
      turn = null
      continue
    }
    if (entry.type === 'user' || entry.type === 'trigger' || isLoopMessageEntry(entry)) {
      if (!turn || !readWithin(turn, entry)) {
        close()
        turn = turnFrom(entry.metadata?.duringTurn === true ? 0 : entry.timestamp)
      }
    } else if (WORK.has(entry.type)) {
      const current = work(entry)
      if (entry.type === 'tool_call') {
        current.tool = entry.metadata?.name
        current.askedAt = current.tool === 'ask' ? entry.timestamp : undefined
      } else if (entry.type === 'tool_result' && current.askedAt !== undefined) {
        current.asked += Math.max(0, entry.timestamp - current.askedAt)
        current.askedAt = undefined
      }
    } else if (entry.type === 'error' && !lacksSeq(entry)) {
      // The error a turn ended with: only those have a row.
      work(entry).over = true
    }
    const watched = entry.metadata?.turn as WatchedTurn | undefined
    if (watched && turn) {
      turn.start = watched.startedAt ?? turn.start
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
