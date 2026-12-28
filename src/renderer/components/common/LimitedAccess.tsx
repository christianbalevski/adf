import { useRef, useState } from 'react'
import type { AgentConfigSummary } from '../../../shared/types/ipc.types'
import { authorizedCodeText, LIMITED_ACCESS, LIMITED_ACCESS_NOTE, limitedAccessChoice, NOTHING_TO_LIMIT, OLDER_RUNTIME_TEXT } from '../../../shared/utils/limited-access'
import { cleanText } from '../../../shared/utils/review-text'
import { Button, Switch } from '../ui'

/** A shown text of the file. It may break anywhere, the note about its length may not. */
function ShownFile({ text }: { text: string }) {
  const note = / \(shortened, \d+ characters\)"?$/.exec(text)?.[0]
  if (!note) return <>{text}</>
  return <>{text.slice(0, -note.length)} <span className="whitespace-nowrap">{note.trim()}</span></>
}

/** Which code of the reviewed file is authorized, and what that means. */
export function AuthorizedCode({ files }: { files: AgentConfigSummary['authorizedFiles'] }) {
  const [all, setAll] = useState(false)
  const listRef = useRef<HTMLUListElement>(null)
  const code = authorizedCodeText(files, all)
  if (!code || !files) return null
  return (
    <div>
      <h4 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wide mb-1">
        Authorized code
      </h4>
      <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-warning)]/30 bg-[var(--adf-ui-warning-subtle)] px-3 py-2 text-[11px] text-[var(--adf-ui-warning)] space-y-1">
        <ul ref={listRef} tabIndex={-1} className="font-mono break-all outline-none">
          {code.files.map((file, i) => <li key={i} title={cleanText(files[i])}><ShownFile text={file} /></li>)}
        </ul>
        {code.more > 0 && <Button size="compact" variant="ghost" onClick={() => { setAll(true); listRef.current?.focus({ preventScroll: true }) }}>{`Show ${code.more} more`}</Button>}
        <p>{code.note}</p>
      </div>
    </div>
  )
}

export function Changes({ changes, remaining, nothing, note }: { changes: string[]; remaining: string[]; nothing: string; note?: string }) {
  const left = remaining.length > 0 && (
    <ul className="space-y-0.5 text-[11px] text-[var(--adf-ui-warning)] break-words">
      {remaining.map((text, i) => <li key={i}>{text}</li>)}
    </ul>
  )
  if (changes.length === 0) return <><p className="text-[11px] text-[var(--adf-ui-text-muted)]">{nothing}</p>{left}</>
  return (
    <>
      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-neutral-700 dark:text-neutral-300 break-words">
        {changes.map((change, i) => <li key={i}>{change}</li>)}
      </ul>
      {left}
      {note && <p className="text-[11px] text-[var(--adf-ui-text-muted)]">{note}</p>}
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
      {checked || choice.changes.length === 0 ? <Changes changes={choice.changes} remaining={choice.remaining} nothing={NOTHING_TO_LIMIT} note={LIMITED_ACCESS_NOTE} /> : <p className="text-[11px] text-[var(--adf-ui-text-muted)]">{summary.authorizedFiles?.length ? 'Off: the agent keeps the settings and the authorized code of its file.' : 'Off: the agent keeps the settings of its file.'}</p>}
    </div>
  )
}
