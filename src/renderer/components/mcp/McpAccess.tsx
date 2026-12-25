import { useEffect, useRef, useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import type { McpAccessList, McpAccessRow } from '../../../shared/types/mcp-access.types'
import type { McpServerStatus } from '../../../shared/types/adf-v02.types'
import { hostBindingView } from '../../../shared/utils/approval-text'
import { accessWaits } from '../../../shared/utils/mcp-access'
import { cleanText } from '../../../shared/utils/review-text'
import { usePollWhenVisible } from '../../hooks/usePollWhenVisible'
import { useDocumentStore } from '../../stores/document.store'
import { reportFailure } from '../../stores/failure-notices.store'
import { openApi, useOpenRuntime } from '../../utils/runtime-api'
import { useConfirm, type ConfirmOptions } from '../common/ConfirmDialog'
import { useSettingsApi } from '../settings/settings-runtime'
import { Button, SettingsGroup } from '../ui'

/**
 * Which agent may use which MCP server of the runtime's settings, and with
 * which variables of its own. Allowing always shows all of it, in a dialog that
 * is read to its end, and names that exact revision.
 */

const POLL_MS = 5_000
const HOME_POLL_MS = 60_000

type McpAccessApi = Pick<AdfApi, 'listMcpAccess' | 'setMcpAccess'>

export function accessStatus(row: McpAccessRow): string {
  if (row.reason) return cleanText(row.reason)
  if (row.state === 'allowed') return row.hasVariables ? 'Allowed, with the variables shown.' : 'Allowed'
  return row.state === 'changed' ? 'Off: its variables are not the ones you allowed.' : 'Off until you allow it.'
}

export function accessQuestion(row: McpAccessRow): ConfirmOptions {
  return {
    title: 'Allow this agent to use your MCP server',
    body: row.hasVariables
      ? 'The agent can use the server with what you set up for it. It also sets variables of its own.'
      : 'The agent can use the server with what you set up for it.',
    hostCommands: [`Agent: ${cleanText(row.agentName)}`, `File: ${cleanText(row.filePath)}`, ...hostBindingView(row.details).rows.map(r => r.text)],
    confirmLabel: 'Allow',
    danger: row.hasVariables,
  }
}

async function setAccess(api: McpAccessApi, row: McpAccessRow, allowed: boolean): Promise<string | null> {
  const { agentId, filePath, server, revision } = row
  try {
    const result = await api.setMcpAccess({ agentId, filePath, server, allowed, ...(allowed && revision ? { revision } : {}) })
    return result.success ? null : result.error ?? 'The change was not saved.'
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

function useMcpAccess(api: McpAccessApi | undefined, agent: string | undefined, everyMs: number, enabled = true) {
  const [listed, setListed] = useState<McpAccessList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = async (): Promise<void> => {
    if (!api) return
    try {
      setListed(await api.listMcpAccess(agent ? { agent } : undefined))
      setError(null)
    } catch (err) {
      setListed(null)
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  usePollWhenVisible(() => { void load() }, everyMs, { enabled: enabled && !!api })
  return { rows: listed?.servers ?? null, unchecked: listed?.unchecked ?? [], error, load }
}

/** One agent and server: what the agent gets and sets, and Allow or Revoke. */
export function McpAccessItem({ row, api, onChanged, named }: { row: McpAccessRow; api: McpAccessApi; onChanged: () => void; named?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDialog, confirm] = useConfirm()
  const waits = accessWaits(row)
  const change = async (): Promise<void> => {
    if (waits && !await confirm(accessQuestion(row))) return
    setBusy(true)
    setError(await setAccess(api, row, waits))
    setBusy(false)
    onChanged()
  }
  return (
    <div className="space-y-1 text-xs text-[var(--adf-ui-text)]">
      {named && (
        <div className="break-all">
          <strong className="font-semibold">{cleanText(row.agentName)}</strong> · <span className="font-mono">{cleanText(row.server)}</span>
          <div dir="ltr" className="font-mono text-[var(--adf-ui-text-muted)]">{cleanText(row.filePath)}</div>
        </div>
      )}
      {hostBindingView(row.details.slice(1)).rows.map((line, i) => (
        <div key={i} dir="ltr" className="whitespace-pre-wrap break-all text-[var(--adf-ui-text-muted)] [unicode-bidi:isolate]">{line.text}</div>
      ))}
      <div className="flex items-center gap-2">
        <span className={waits ? 'text-[var(--adf-ui-warning)]' : 'text-[var(--adf-ui-text-muted)]'}>{accessStatus(row)}</span>
        <Button size="compact" disabled={busy || (waits && row.revision === null)} onClick={() => { void change() }}>{waits ? 'Allow…' : 'Revoke'}</Button>
      </div>
      {confirmDialog}
      {error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{error}</p>}
    </div>
  )
}

/** In the agent's MCP Servers, for a server of the runtime's settings. Nothing when it needs no approval. */
export function AgentMcpAccess({ server, filePath, api }: { server: string; filePath: string | null | undefined; api: McpAccessApi | undefined }) {
  const { rows, error, load } = useMcpAccess(api, filePath ?? undefined, POLL_MS, !!filePath)
  if (error) return <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">Whether this agent may use the server could not be read: {error}</p>
  const row = rows?.find(r => r.server === server && r.needed)
  return row && api ? <McpAccessItem row={row} api={api} onChanged={() => { void load() }} /> : null
}

/** Settings → MCP servers: every agent that uses one of them, those that wait first. */
export function McpAccessSettings() {
  const api = useSettingsApi()
  const { rows, unchecked, error, load } = useMcpAccess(api, undefined, POLL_MS)
  const shown = (rows ?? []).filter(r => r.needed)
  if (!error && shown.length === 0 && unchecked.length === 0) return null
  return (
    <SettingsGroup title="Agents that use these servers" description="An agent uses a server here only after you allow it, and only with the variables you saw.">
      <div className="space-y-4 px-4 pb-4">
        {error && <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">{error}</p>}
        {[...shown.filter(accessWaits), ...shown.filter(r => !accessWaits(r))].map(row => (
          <McpAccessItem key={JSON.stringify([row.filePath, row.server])} named row={row} api={api!} onChanged={() => { void load() }} />
        ))}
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

/** Home: how many wait, one click from the list. */
export function McpAccessWaiting({ onOpen }: { onOpen: () => void }) {
  const { rows } = useMcpAccess(typeof window === 'undefined' ? undefined : window.adfApi, undefined, HOME_POLL_MS)
  const waiting = (rows ?? []).filter(accessWaits).length
  if (waiting === 0) return null
  return (
    <button type="button" onClick={onOpen} className="rounded px-1 text-[var(--adf-ui-warning)] hover:underline">
      {waiting} MCP server{waiting === 1 ? '' : 's'} not allowed
    </button>
  )
}

/**
 * Asks when a server of the open agent does not start because the owner has not
 * allowed it (status `needs_approval`). Mounted once in AppShell. Once per
 * revision: after Cancel, the agent's MCP Servers has the button.
 */
export function McpAccessPrompt() {
  const filePath = useDocumentStore((s) => s.filePath)
  const openRuntime = useOpenRuntime()
  const [confirmDialog, confirm] = useConfirm()
  const asked = useRef(new Set<string>())
  useEffect(() => {
    const api = openApi()
    if (!filePath || !api) return
    let cancelled = false
    let asking = Promise.resolve()
    const ask = async (): Promise<void> => {
      const { servers } = await api.listMcpAccess({ agent: filePath })
      for (const row of servers.filter(accessWaits)) {
        const key = JSON.stringify([row.filePath, row.server, row.revision])
        if (cancelled || row.revision === null || asked.current.has(key)) continue
        asked.current.add(key)
        if (!await confirm(accessQuestion(row)) || cancelled) continue
        const error = await setAccess(api, row, true)
        if (error) reportFailure(`${cleanText(row.server)} was not allowed`, new Error(error))
      }
    }
    // One question at a time; a failed read leaves the agent's MCP Servers to say it.
    const queue = (status: McpServerStatus | undefined): void => {
      if (status === 'needs_approval') asking = asking.then(ask).catch(() => {})
    }
    void Promise.resolve(api.getMcpServerStatus?.()).then((res) => {
      if (!cancelled) queue(res?.servers?.find(s => s.status === 'needs_approval')?.status)
    }).catch(() => { /* no runtime for this agent */ })
    const unsubscribe = api.onMcpServerStatusChanged?.((event) => { if (!cancelled) queue(event.status) })
    return () => { cancelled = true; unsubscribe?.() }
  }, [filePath, openRuntime, confirm])
  return <>{confirmDialog}</>
}
