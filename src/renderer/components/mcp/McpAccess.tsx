import { useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { useConfirm } from '../common/ConfirmDialog'
import { DetailList } from '../common/DetailList'
import { Button, type ButtonProps } from '../ui'
import { accessGroup, accessQuestion, accessStatus, agentLabel, agentName } from './mcp-access-model'
import { setAccess, useMcpAccess, type McpAccessApi } from './useMcpAccess'

/**
 * Which agent may use which MCP server of the runtime's settings, and with
 * which variables of its own. Allowing always shows all of it, in a dialog that
 * is read to its end, and names that exact revision. Here: the parts that
 * Settings (McpAccessSettings.tsx) and the agent's MCP Servers share, and the
 * latter's card. The question at the agent's start is McpAccessPrompt.tsx.
 */

const HOME_POLL_MS = 60_000

export interface AccessChange {
  /** The actions take no press now. */
  busy: boolean
  error: string | null
  /** The question before Allow, to render once. */
  dialog: ReactNode
  allow: () => void
  /** Reject, and Revoke of one that is allowed: at once, as Allow… undoes it. */
  reject: () => void
  /** Another action of the row; it answers why it failed, or null. */
  run: (action: () => Promise<string | null>) => void
  /** For the element with the actions in it. */
  box: RefObject<HTMLDivElement | null>
}

interface AccessChangeOptions {
  /** Reads the list again, after an answer. */
  reload: () => Promise<void>
  /** Called before that when the pressed button had the focus, as it goes away. */
  focus: () => void
  paused?: () => boolean
  onQuestion?: (open: boolean) => void
}

export function useAccessChange(row: McpAccessRow, api: McpAccessApi, { reload, focus, paused = () => false, onQuestion }: AccessChangeOptions): AccessChange {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dialog, confirm] = useConfirm()
  const box = useRef<HTMLDivElement>(null)
  const run = async (action: () => Promise<string | null>): Promise<void> => {
    setBusy(true)
    setError(await action())
    setBusy(false)
  }
  const change = async (allowed: boolean): Promise<void> => {
    if (allowed) {
      onQuestion?.(true)
      const confirmed = await confirm(accessQuestion(row))
      onQuestion?.(false)
      if (!confirmed) return
    }
    await run(async () => {
      const failed = await setAccess(api, row, allowed)
      const active = document.activeElement
      if (!failed && (!active || active === document.body || box.current?.contains(active))) focus()
      await reload()
      return failed
    })
  }
  const press = (action: () => Promise<void>): void => { if (!busy && !paused()) void action() }
  return { busy: busy || paused(), error, dialog, box, allow: () => press(() => change(true)), reject: () => press(() => change(false)), run: (action) => press(() => run(action)) }
}

/** For the button that gets the focus after an answer: Enter still held on that answer does not press it. */
export function ignoreHeldEnter(e: KeyboardEvent): void {
  if (e.repeat && e.key === 'Enter') e.preventDefault()
}

/** Not `disabled` while it takes no press: that takes the focus away, and lets a press through to what is under it. */
function ActionButton({ busy, ...props }: ButtonProps & { busy: boolean }) {
  return <Button size="compact" aria-disabled={busy || undefined} className="aria-disabled:opacity-50" {...props} />
}

/** `onOpen` opens the agent: in place of Allow… when the runtime cannot read all of it now. `place`: agentPlaces. */
export function AccessActions({ row, place, change, onOpen }: { row: McpAccessRow; place?: string; change: AccessChange; onOpen?: () => Promise<string | null> }) {
  const group = accessGroup(row)
  const agent = agentLabel(row, place)
  const use = `${cleanText(row.serverName)} for ${agent}`
  if (group === 'allowed') return <ActionButton busy={change.busy} onClick={change.reject} aria-label={`Revoke ${use}`}>Revoke</ActionButton>
  return (
    <>
      {row.revision === null && onOpen
        ? <ActionButton busy={change.busy} onClick={() => change.run(onOpen)} title={row.reason && cleanText(row.reason)} aria-label={`Open agent ${agent}`}>Open agent</ActionButton>
        : <ActionButton busy={change.busy} disabled={row.revision === null} onClick={change.allow} aria-label={`Allow… ${use}`}>Allow…</ActionButton>}
      {group === 'waiting' && <ActionButton busy={change.busy} onClick={change.reject} aria-label={`Reject ${use}`}>Reject</ActionButton>}
    </>
  )
}

/** All that the agent gets and sets, with the names whole. */
export function AccessDetails({ row }: { row: McpAccessRow }) {
  return <DetailList details={[{ label: 'Agent', value: agentName(row) }, { label: 'File', value: cleanText(row.filePath) }, ...row.details]} />
}

function AgentAccessCard({ row, api, connected, reload }: { row: McpAccessRow; api: McpAccessApi; connected: boolean; reload: () => Promise<void> }) {
  const toggle = useRef<HTMLButtonElement>(null)
  const change = useAccessChange(row, api, { reload, focus: () => toggle.current?.focus() })
  const [open, setOpen] = useState(false)
  const details = useId()
  return (
    <div ref={change.box} className="space-y-1.5 text-xs text-[var(--adf-ui-text)]">
      <p className={`break-words ${accessWaits(row) ? 'text-[var(--adf-ui-warning)]' : 'text-[var(--adf-ui-text-muted)]'}`}>{accessStatus(row, connected)}</p>
      <div className="flex flex-wrap items-center gap-2">
        <AccessActions row={row} change={change} />
        <Button ref={toggle} size="compact" variant="ghost" aria-expanded={open} aria-controls={details} onClick={() => setOpen(!open)} onKeyDown={ignoreHeldEnter}>{open ? 'Hide details' : 'Details'}</Button>
      </div>
      {change.error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{change.error}</p>}
      <div id={details} hidden={!open}>{open && <AccessDetails row={row} />}</div>
      {change.dialog}
    </div>
  )
}

/** In the agent's MCP Servers, for a server of the runtime's settings. Nothing when it needs no approval. `status`: its live one. */
export function AgentMcpAccess({ server, filePath, api, status }: { server: string; filePath: string | null | undefined; api: McpAccessApi | undefined; status?: string }) {
  const { rows, unchecked, error: failed, load } = useMcpAccess(api, { agent: filePath ?? undefined, enabled: !!filePath, status })
  const error = failed ?? unchecked[0]?.reason
  const row = rows.find(r => r.serverName === server)
  return (
    <>
      {error && <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">Whether this agent may use the server could not be read: {error}</p>}
      {row && api && <AgentAccessCard row={row} api={api} connected={status === 'connected'} reload={load} />}
    </>
  )
}

/** Home: how many wait, one click from the list. */
export function McpAccessWaiting({ onOpen }: { onOpen: () => void }) {
  const { rows, error } = useMcpAccess(typeof window === 'undefined' ? undefined : window.adfApi, { everyMs: HOME_POLL_MS })
  const waiting = rows.filter(accessWaits).length
  if (error || waiting === 0) return null
  return (
    <button type="button" onClick={onOpen} className="rounded px-1 text-[var(--adf-ui-warning)] hover:underline">
      {waiting} MCP server{waiting === 1 ? '' : 's'} waiting for approval
    </button>
  )
}
