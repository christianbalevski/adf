import { useState } from 'react'
import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { usePollWhenVisible } from '../../hooks/usePollWhenVisible'
import { rowKey, type AccessFilter } from './mcp-access-model'
import { ANSWER_PAUSE_MS } from './useMcpAccess'

/**
 * The rows whose buttons take no press for a moment, as the press can be meant
 * for what was there before: a row that got another place or other buttons,
 * and all of them after a question closed over the table. Not by Date, which
 * can be set back.
 */
export function usePressPause(shown: McpAccessRow[], filter: AccessFilter) {
  const looks = new Map(shown.map((row, index) => [rowKey(row), `${index} ${row.state} ${row.revision === null}`]))
  const [last, setLast] = useState({ filter, looks, changedAt: new Map<string, number>() })
  /** The row that asks, and when a question last closed. */
  const [question, setQuestion] = useState<{ row: string | null; closedAt: number }>({ row: null, closedAt: -Infinity })
  const [, setEnded] = useState(0)

  if (last.filter !== filter) {
    // The owner chose other rows.
    setLast({ filter, looks, changedAt: new Map() })
  } else if (last.looks.size !== looks.size || [...looks].some(([key, look]) => last.looks.get(key) !== look)) {
    const now = performance.now()
    setLast({ filter, looks, changedAt: new Map([...looks].map(([key, look]) => [key, last.looks.get(key) === look ? last.changedAt.get(key) ?? -Infinity : now])) })
  }
  // The question went away with its row.
  if (question.row !== null && !looks.has(question.row)) setQuestion({ row: null, closedAt: performance.now() })

  const endOf = (key: string): number => Math.max(question.closedAt, last.changedAt.get(key) ?? -Infinity) + ANSWER_PAUSE_MS
  const end = Math.max(...[...looks.keys()].map(endOf))
  usePollWhenVisible(() => { if (performance.now() >= end) setEnded(end) }, 100, { enabled: performance.now() < end })
  return {
    paused: (row: McpAccessRow): boolean => performance.now() < endOf(rowKey(row)),
    onQuestion: (row: McpAccessRow, open: boolean): void => setQuestion(open ? { row: rowKey(row), closedAt: -Infinity } : { row: null, closedAt: performance.now() }),
  }
}
