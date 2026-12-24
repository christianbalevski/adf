import { useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import type { HostBindingList, HostBindingRow } from '../../../shared/types/host-bindings.types'
import type { StreamBindingDeclaration } from '../../../shared/types/adf-v02.types'
import { usesHostProcess, WARNING, type HostBindingDetail } from '../../../shared/utils/host-stream-bindings'
import { hostBindingView } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { usePollWhenVisible } from '../../hooks/usePollWhenVisible'
import { useSettingsApi } from '../settings/settings-runtime'
import { useWholeOnScreen } from '../agent/ApprovalText'
import { SettingsGroup } from '../ui'
import { useConfirm } from './ConfirmDialog'

/**
 * The owner's switch for stream bindings that run a program on the runtime's
 * computer. What is shown is what the runtime read and pinned, escaped there;
 * switching on names that exact revision. Like an approval, it is one click only
 * where all of it is on screen, and otherwise asks in a dialog that is read to
 * its end.
 */

const POLL_MS = 5_000
const HOME_POLL_MS = 60_000

type HostBindingsApi = Pick<AdfApi, 'listHostBindings' | 'setHostBinding'>

export function hostBindingStatus(row: HostBindingRow): string {
  if (row.changed && !row.allowed) return 'Off: this binding changed after you allowed it.'
  if (row.reason) return cleanText(row.reason)
  if (row.status === 'running') return 'Running'
  if (row.status === 'agent_stopped') return row.allowed ? 'Starts with the agent.' : 'Not allowed. The agent is not running.'
  return row.allowed ? 'Not running' : 'Not allowed'
}

/** Bindings that ask to run and wait for the owner. */
export function waitingHostBindings(rows: HostBindingRow[]): HostBindingRow[] {
  return rows.filter(row => row.requested && !row.allowed && !row.unreadable)
}

function useHostBindings(api: HostBindingsApi | undefined, agent: string | undefined, everyMs: number, enabled = true) {
  const [listed, setListed] = useState<HostBindingList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = async (): Promise<void> => {
    if (!api) return
    try {
      setListed(await api.listHostBindings(agent ? { agent } : undefined))
      setError(null)
    } catch (err) {
      setListed(null)
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  usePollWhenVisible(() => { void load() }, everyMs, { enabled: enabled && !!api })
  return { rows: listed?.bindings ?? null, unchecked: listed?.unchecked ?? [], error, load }
}

function Details({ details }: { details: HostBindingDetail[] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
      {details.map((detail, i) => (
        <div key={i} className="contents">
          <dt className={detail.label === WARNING ? 'font-semibold text-[var(--adf-ui-warning)]' : 'text-[var(--adf-ui-text-muted)]'}>{detail.label}</dt>
          <dd dir="ltr" className={`m-0 whitespace-pre-wrap break-all font-mono [unicode-bidi:isolate] ${detail.label === WARNING ? 'text-[var(--adf-ui-warning)]' : ''}`}>{detail.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Hidden environment values: read from the runtime only when the owner asks, and kept only while shown. */
function EnvironmentValues({ row, api }: { row: HostBindingRow; api: HostBindingsApi }) {
  const [values, setValues] = useState<{ revision: string | null; details: HostBindingDetail[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const show = async (): Promise<void> => {
    try {
      const found = (await api.listHostBindings({ agent: row.filePath, environment: true })).bindings.find(r => r.bindingId === row.bindingId && !r.unreadable)
      setValues(found ? { revision: found.revision, details: found.environment ?? [] } : null)
      setError(found ? null : 'The binding is not there now.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  // Values of another version than the one above would mislead.
  const shown = values && values.revision === row.revision ? values.details : null
  return (
    <>
      {shown && <Details details={shown} />}
      <button type="button" onClick={() => { if (shown) setValues(null); else void show() }} className="text-[var(--adf-ui-text-muted)] underline">
        {shown ? 'Hide environment values' : 'Show environment values'}
      </button>
      {error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{error}</p>}
    </>
  )
}

/** Another agent file has the same name or id, so only the path tells them apart: a copy keeps both. */
export function needsPath(row: HostBindingRow, rows: HostBindingRow[]): boolean {
  return rows.some(other => other.filePath !== row.filePath && (other.agentId === row.agentId || cleanText(other.agentName) === cleanText(row.agentName)))
}

function BindingName({ row, path }: { row: HostBindingRow; path?: boolean }) {
  return (
    <div className="break-all" title={cleanText(row.filePath)}>
      <strong className="font-semibold">{cleanText(row.agentName)}</strong> · <span className="font-mono">{cleanText(row.bindingId)}</span>
      {path && <div dir="ltr" className="font-mono text-[var(--adf-ui-text-muted)]">{cleanText(row.filePath)}</div>}
    </div>
  )
}

/** An entry of an agent file that cannot be used: there is nothing to allow. */
function UnreadableBinding({ row, named, path }: { row: HostBindingRow; named?: boolean; path?: boolean }) {
  return (
    <div className="space-y-1 text-xs text-[var(--adf-ui-text)]">
      {named && <BindingName row={row} path={path} />}
      <p className="break-words text-[var(--adf-ui-warning)]">Not readable, so it never runs: {cleanText(row.reason ?? '')}</p>
    </div>
  )
}

/** One binding: its switch, and in full what it runs and where the data goes. */
export function HostBindingItem({ row, api, onChanged, named, path }: { row: HostBindingRow; api: HostBindingsApi; onChanged: () => void; named?: boolean; path?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shown = useWholeOnScreen()
  const [confirmDialog, confirm] = useConfirm()
  const change = async (allowed: boolean): Promise<void> => {
    setBusy(true)
    const { agentId, filePath, bindingId, revision } = row
    try {
      const result = await api.setHostBinding({ agentId, filePath, bindingId, allowed, ...(allowed && revision ? { revision } : {}) })
      setError(result.success ? null : result.error ?? 'The change was not saved.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setBusy(false)
    onChanged()
  }
  const allow = async (): Promise<void> => {
    if (shown.now() || await confirm({
      title: 'Allow on this computer',
      body: 'This program runs on the computer of the runtime, with your permissions.',
      hostCommands: [`Agent: ${cleanText(row.agentName)}`, ...(path ? [`File: ${cleanText(row.filePath)}`] : []), `Binding: ${cleanText(row.bindingId)}`, ...hostBindingView(row.details).rows.map((r) => r.text)],
      confirmLabel: 'Allow',
      danger: true,
    })) await change(true)
  }
  return (
    <div className="space-y-1 text-xs text-[var(--adf-ui-text)]">
      {named && <BindingName row={row} path={path} />}
      <div ref={shown.ref}><Details details={row.details} /></div>
      {row.details.some(detail => detail.label.startsWith('Environment')) && <EnvironmentValues row={row} api={api} />}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={row.allowed}
          disabled={busy || (!row.allowed && row.revision === null)}
          onChange={(e) => { void (e.target.checked ? allow() : change(false)) }}
          className="rounded text-blue-500"
        />
        <span>Allow on this computer</span>
        <span className="text-[var(--adf-ui-text-muted)]">{hostBindingStatus(row)}</span>
      </label>
      {confirmDialog}
      {error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{error}</p>}
    </div>
  )
}

/** In the agent's Stream Bindings: the switch of one declaration that runs a program on this computer. */
export function HostBindingToggle({ binding, filePath, api }: { binding: StreamBindingDeclaration; filePath: string | null | undefined; api: HostBindingsApi | undefined }) {
  const host = usesHostProcess(binding)
  const { rows, unchecked, error: failed, load } = useHostBindings(api, filePath ?? undefined, POLL_MS, host && !!filePath)
  if (!host) return null
  const error = failed ?? unchecked[0]?.reason
  const row = rows?.find(r => r.bindingId === binding.id && !r.unreadable)
  return (
    <div className="border-t border-neutral-200 pt-1.5 dark:border-neutral-700">
      {row && api
        ? <HostBindingItem row={row} api={api} onChanged={() => { void load() }} />
        : (
          <p className={`text-xs ${error ? 'text-[var(--adf-ui-danger)]' : 'text-[var(--adf-ui-text-muted)]'}`}>
            {error ? `The switch for this computer could not be read: ${error}` : 'Runs a program on this computer. It is off until you allow it here, once the agent file is saved.'}
          </p>
        )}
    </div>
  )
}

/** Settings → Compute: every host binding of every agent, to go through. Hidden when there is none, and none that could not be read. */
export function HostBindingsSettings() {
  const api = useSettingsApi()
  const { rows, unchecked, error, load } = useHostBindings(api, undefined, POLL_MS)
  if (!error && !rows?.length && unchecked.length === 0) return null
  return (
    <SettingsGroup title="Host bindings" description="Stream bindings that run a program directly on this computer. Each one is off until you allow it, and off again when it changes.">
      <div className="space-y-4 px-4 pb-4">
        {error && <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">{error}</p>}
        {(rows ?? []).map((row, i, all) => row.unreadable
          ? <UnreadableBinding key={JSON.stringify([row.filePath, 'not readable', i])} named path={needsPath(row, all)} row={row} />
          : <HostBindingItem key={JSON.stringify([row.filePath, row.bindingId])} named path={needsPath(row, all)} row={row} api={api} onChanged={() => { void load() }} />)}
        {unchecked.length > 0 && (
          <div className="text-xs text-[var(--adf-ui-text)]">
            <p>These agent files could not be checked:</p>
            {unchecked.map(file => <p key={file.filePath} dir="ltr" className="break-all"><span className="font-mono">{cleanText(file.filePath)}</span> <span className="text-[var(--adf-ui-text-muted)]">{cleanText(file.reason)}</span></p>)}
          </div>
        )}
      </div>
    </SettingsGroup>
  )
}

/** Home: how many host bindings wait, one click from the list. */
export function HostBindingsWaiting({ onOpen }: { onOpen: () => void }) {
  const { rows } = useHostBindings(typeof window === 'undefined' ? undefined : window.adfApi, undefined, HOME_POLL_MS)
  const waiting = waitingHostBindings(rows ?? []).length
  if (waiting === 0) return null
  return (
    <button type="button" onClick={onOpen} className="rounded px-1 text-[var(--adf-ui-warning)] hover:underline">
      {waiting} host binding{waiting === 1 ? '' : 's'} not allowed
    </button>
  )
}
