import { useState } from 'react'
import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { useNow } from '../../hooks/useNow'
import { reportFailure } from '../../stores/failure-notices.store'
import { openApi } from '../../utils/runtime-api'
import { ConfirmDialog } from '../common/ConfirmDialog'
import { accessQuestion } from './mcp-access-model'
import { setAccess, useMcpAccess } from './useMcpAccess'

type Answer = 'allow' | 'reject' | 'later'

/** Questions that had an answer, for as long as the window lives. */
const answered = new Set<string>()
/** A second press meant for the last question must not answer the next one. */
const QUESTION_PAUSE_MS = 700

/** One question. It takes an answer after a moment: Enter pressed for the last one is on Close here, which is Not now. */
function McpAccessQuestion({ row, onAnswer }: { row: McpAccessRow; onAnswer: (answer: Answer) => void }) {
  const [shownAt] = useState(() => Date.now())
  const now = useNow(100)
  const answer = (given: Answer): void => { if (Date.now() - shownAt >= QUESTION_PAUSE_MS) onAnswer(given) }
  return (
    <ConfirmDialog
      options={{
        ...accessQuestion(row),
        cancelLabel: 'Not now',
        extra: { label: 'Reject', onAnswer: () => answer('reject') },
        paused: now - shownAt < QUESTION_PAUSE_MS,
      }}
      onAnswer={(allowed) => answer(allowed ? 'allow' : 'later')}
    />
  )
}

/**
 * Asks when servers of the open agent (`waiting`: status `needs_approval`) do
 * not start because the owner has not allowed them. One at a time, once per
 * revision. Allow and Reject are saved. After Not now, or an answer that could
 * not be saved, the agent's MCP Servers has the buttons.
 */
export function McpAccessPrompt({ runtime, filePath, waiting }: { runtime: string; filePath: string; waiting: string[] }) {
  const api = openApi()
  const { rows, error, load } = useMcpAccess(api, { agent: filePath, enabled: waiting.length > 0 })
  const [, setAnswers] = useState(0)
  const keyOf = (row: McpAccessRow): string => JSON.stringify([runtime, row.filePath, row.serverName, row.revision])
  const row = error ? undefined : rows.find(r => accessWaits(r) && r.revision !== null && waiting.includes(r.serverName) && !answered.has(keyOf(r)))
  const answer = async (row: McpAccessRow, given: Answer): Promise<void> => {
    answered.add(keyOf(row))
    setAnswers(n => n + 1)
    if (given === 'later') return
    const failed = await setAccess(api, row, given === 'allow')
    if (failed) reportFailure(`${cleanText(row.serverName)} was not ${given === 'allow' ? 'allowed' : 'rejected'}`, new Error(failed))
    await load()
  }
  return row ? <McpAccessQuestion key={keyOf(row)} row={row} onAnswer={(given) => { void answer(row, given) }} /> : null
}
