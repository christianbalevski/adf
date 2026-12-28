import { useState } from 'react'
import { CLAIM_AGENT, CLAIMED_TEXT, NOTHING_TO_CLAIM } from '../../../shared/utils/claim-agent'
import { LIMITED_ACCESS, LIMITED_ACCESS_NOTE, NOT_REVIEWED_TEXT, NOTHING_TO_LIMIT } from '../../../shared/utils/limited-access'
import { useAgentStore } from '../../stores/agent.store'
import { useDocumentStore } from '../../stores/document.store'
import { firstClick } from '../../utils/first-click'
import { openApi } from '../../utils/runtime-api'
import { Button } from '../ui'
import { Dialog } from './Dialog'
import { Changes } from './LimitedAccess'

/** For a result as it appears: the button that asked for it is gone or was disabled. */
const takeFocus = (el: HTMLElement | null) => el?.focus()

interface AcceptedAgentChangeProps {
  title: string
  /** The verb of the button that makes the change. */
  action: string
  /** `error`: why it cannot be changed. */
  check: () => Promise<{ reviewed: boolean; changes: string[]; remaining?: string[]; error?: string }>
  apply: (args: { expectedPath: string }) => Promise<{ success: boolean; changes?: string[]; error?: string }>
  nothing: string
  note?: string
  whileRunning: string
  done: string
  onDone: () => void
}

/** A change to the open agent, accepted already: shown first, then made on one confirmation. */
function AcceptedAgentChange({ title, action, check, apply: change, nothing, note, whileRunning, done, onDone }: AcceptedAgentChangeProps) {
  const running = useAgentStore((s) => s.state !== 'off')
  const [shown, setShown] = useState<{ filePath: string; changes: string[]; remaining: string[]; error?: string; done?: true; refused?: true } | null>(null)
  const [busy, setBusy] = useState(false)

  const show = async () => {
    const filePath = useDocumentStore.getState().filePath
    if (!filePath) return
    setBusy(true)
    try {
      const { reviewed, changes, remaining = [], error } = await check()
      setShown({ filePath, changes, remaining, error, ...(reviewed && !error ? {} : { refused: true as const }) })
    } catch (err) {
      setShown({ filePath, changes: [], remaining: [], error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const apply = async () => {
    if (!shown) return
    setBusy(true)
    setShown({ ...shown, error: undefined })
    try {
      const result = await change({ expectedPath: shown.filePath })
      if (!result.success) { setShown({ ...shown, error: result.error ?? 'It could not be changed.' }); return }
      // What the runtime changed: the file may be another one than at the preview.
      setShown({ filePath: shown.filePath, changes: result.changes ?? shown.changes, remaining: [], done: true })
      onDone()
    } catch (err) {
      setShown({ ...shown, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const canChange = !!shown && !shown.done && !shown.refused && shown.changes.length > 0
  return (
    <div className="flex items-center justify-between gap-3 mb-3">
      <span className="text-xs text-neutral-500 dark:text-neutral-400">{title}</span>
      <Button size="compact" disabled={busy} onClick={() => void show()}>Show changes…</Button>
      <Dialog open={shown !== null} onClose={() => setShown(null)} title={title} preventClose={busy}>
        {shown && (
          <div className="space-y-3">
            {shown.done && <p ref={takeFocus} tabIndex={-1} role="status" className="outline-none text-[12px] text-[var(--adf-ui-text)]">{shown.changes.length > 0 ? `Done. The agent ${done}.` : nothing}</p>}
            {(shown.changes.length > 0 || (!shown.done && !shown.error)) && <Changes changes={shown.changes} remaining={shown.remaining} nothing={nothing} note={shown.done ? undefined : note} />}
            {running && canChange && <p className="text-[11px] text-[var(--adf-ui-warning)]">{whileRunning}</p>}
            {shown.error && <p ref={takeFocus} tabIndex={-1} role="alert" className="outline-none text-[11px] text-[var(--adf-ui-danger)]">{shown.error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => setShown(null)}>Close</Button>
              {canChange && <Button variant="primary" disabled={busy || running} loading={busy} onClick={firstClick(apply)}>{action}</Button>}
            </div>
          </div>
        )}
      </Dialog>
    </div>
  )
}

/** Limited access for the open agent, accepted already. */
export function AgentLimitedAccess({ onDone }: { onDone: () => void }) {
  return (
    <AcceptedAgentChange
      title={LIMITED_ACCESS}
      action="Limit access"
      check={async () => {
        const found = await openApi().checkLimitedAccess()
        return { ...found, error: found.error ?? (found.reviewed ? undefined : NOT_REVIEWED_TEXT) }
      }}
      apply={(args) => openApi().limitAgentAccess(args)}
      nothing={NOTHING_TO_LIMIT}
      note={LIMITED_ACCESS_NOTE}
      whileRunning="Stop the agent first: what already runs keeps its old settings."
      done="has limited access now"
      onDone={onDone}
    />
  )
}

/** The claim of the open agent, accepted before without one. */
export function AgentClaim({ onDone }: { onDone: () => void }) {
  return (
    <AcceptedAgentChange
      title={CLAIM_AGENT}
      action="Claim"
      check={() => openApi().checkAgentClaim()}
      apply={(args) => openApi().claimAgent(args)}
      nothing={NOTHING_TO_CLAIM}
      whileRunning="Stop the agent first: a claim gives it a new identity."
      done={CLAIMED_TEXT}
      onDone={onDone}
    />
  )
}
