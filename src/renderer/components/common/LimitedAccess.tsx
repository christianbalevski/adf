import { useState } from 'react'
import type { AgentConfigSummary } from '../../../shared/types/ipc.types'
import { authorizedCodeText, LIMITED_ACCESS, LIMITED_ACCESS_NOTE, limitedAccessChoice, NOT_REVIEWED_TEXT, NOTHING_TO_LIMIT, OLDER_RUNTIME_TEXT } from '../../../shared/utils/limited-access'
import { useAgentStore } from '../../stores/agent.store'
import { useDocumentStore } from '../../stores/document.store'
import { openApi } from '../../utils/runtime-api'
import { Button, Switch } from '../ui'
import { Dialog } from './Dialog'

/** Which code of the reviewed file is authorized, and what that means. */
export function AuthorizedCode({ files }: { files: AgentConfigSummary['authorizedFiles'] }) {
  const [all, setAll] = useState(false)
  const code = authorizedCodeText(files, all)
  if (!code) return null
  return (
    <div>
      <h4 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wide mb-1">
        Authorized code
      </h4>
      <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-warning)]/30 bg-[var(--adf-ui-warning-subtle)] px-3 py-2 text-[11px] text-[var(--adf-ui-warning)] space-y-1">
        <ul className="font-mono break-all">
          {code.files.map((file) => <li key={file}>{file}</li>)}
        </ul>
        {code.more > 0 && <Button size="compact" variant="ghost" onClick={() => setAll(true)}>{`Show ${code.more} more`}</Button>}
        <p>{code.note}</p>
      </div>
    </div>
  )
}

function Changes({ changes, remaining }: { changes: string[]; remaining: string[] }) {
  const left = remaining.length > 0 && (
    <ul className="space-y-0.5 text-[11px] text-[var(--adf-ui-warning)] break-words">
      {remaining.map((text) => <li key={text}>{text}</li>)}
    </ul>
  )
  if (changes.length === 0) return <><p className="text-[11px] text-[var(--adf-ui-text-muted)]">{NOTHING_TO_LIMIT}</p>{left}</>
  return (
    <>
      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-neutral-700 dark:text-neutral-300 break-words">
        {changes.map((change) => <li key={change}>{change}</li>)}
      </ul>
      {left}
      <p className="text-[11px] text-[var(--adf-ui-text-muted)]">{LIMITED_ACCESS_NOTE}</p>
    </>
  )
}

/** The choice in a review. `on` is null until the owner chooses: the preselection counts. */
export function LimitedAccessChoice({ summary, on, onChange }: { summary: AgentConfigSummary; on: boolean | null; onChange: (on: boolean) => void }) {
  const choice = limitedAccessChoice(summary)
  if (!choice) return <p className="mt-4 text-[11px] text-[var(--adf-ui-warning)]">{OLDER_RUNTIME_TEXT}</p>
  const checked = on ?? choice.preselected
  return (
    <div className="mt-4 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-3 py-2 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-medium text-[var(--adf-ui-text)]">{LIMITED_ACCESS}</span>
        <Switch checked={checked} onChange={onChange} label={LIMITED_ACCESS} />
      </div>
      {checked ? <Changes changes={choice.changes} remaining={choice.remaining} /> : <p className="text-[11px] text-[var(--adf-ui-text-muted)]">Off: the agent keeps the settings and the authorized code of its file.</p>}
    </div>
  )
}

/** Limited access for the open agent, accepted already. */
export function AgentLimitedAccess({ onDone }: { onDone: () => void }) {
  const running = useAgentStore((s) => s.state !== 'off')
  const [shown, setShown] = useState<{ filePath: string; changes: string[]; remaining: string[]; error?: string; done?: true } | null>(null)
  const [busy, setBusy] = useState(false)

  const show = async () => {
    const filePath = useDocumentStore.getState().filePath
    if (!filePath) return
    setBusy(true)
    try {
      const { reviewed, error, ...found } = await openApi().checkLimitedAccess()
      setShown({ filePath, ...found, error: error ?? (reviewed ? undefined : NOT_REVIEWED_TEXT) })
    } catch (err) {
      setShown({ filePath, changes: [], remaining: [], error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const apply = async () => {
    if (!shown) return
    setBusy(true)
    try {
      const result = await openApi().limitAgentAccess({ expectedPath: shown.filePath })
      if (!result.success) { setShown({ ...shown, error: result.error ?? 'It could not be changed.' }); return }
      setShown({ ...shown, error: undefined, done: true })
      onDone()
    } catch (err) {
      setShown({ ...shown, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 mb-3">
      <span className="text-xs text-neutral-500 dark:text-neutral-400">{LIMITED_ACCESS}</span>
      <Button size="compact" disabled={busy} onClick={() => void show()}>Show changes…</Button>
      <Dialog open={shown !== null} onClose={() => setShown(null)} title={LIMITED_ACCESS} preventClose={busy}>
        {shown && (
          <div className="space-y-3">
            {shown.done && <p role="status" className="text-[12px] text-[var(--adf-ui-text)]">Done. The agent has limited access now.</p>}
            {!shown.done && (!shown.error || shown.changes.length > 0) && <Changes changes={shown.changes} remaining={shown.remaining} />}
            {running && !shown.done && shown.changes.length > 0 && <p className="text-[11px] text-[var(--adf-ui-warning)]">Stop the agent first: what already runs keeps its old settings.</p>}
            {shown.error && <p role="alert" className="text-[11px] text-[var(--adf-ui-danger)]">{shown.error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => setShown(null)}>Close</Button>
              {!shown.done && shown.changes.length > 0 && <Button variant="primary" disabled={busy || running} loading={busy} onClick={() => void apply()}>Limit access</Button>}
            </div>
          </div>
        )}
      </Dialog>
    </div>
  )
}
