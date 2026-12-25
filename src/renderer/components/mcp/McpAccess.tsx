import { useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import type { McpAccessList, McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits, hostBindingView } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { usePollWhenVisible } from '../../hooks/usePollWhenVisible'
import { reportFailure } from '../../stores/failure-notices.store'
import { openApi } from '../../utils/runtime-api'
import { ConfirmDialog, useConfirm, type ConfirmOptions } from '../common/ConfirmDialog'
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
  if (row.state === 'changed') return 'Off: its variables, or what the server holds of yours, are not what you allowed.'
  return row.state === 'revoked' ? 'Off: you revoked it.' : 'Off until you allow it.'
}

export function accessQuestion(row: McpAccessRow): ConfirmOptions {
  return {
    title: 'Allow this agent to use your MCP server',
    body: row.hasVariables
      ? 'The agent can call this server\'s tools. The server uses your settings for it, and the variables below, which come from the agent.'
      : 'The agent can call this server\'s tools. The server uses your settings for it.',
    hostCommands: [`Agent: ${cleanText(row.agentName)}`, `File: ${cleanText(row.filePath)}`, ...hostBindingView(row.details).rows.map(r => r.text)],
    confirmLabel: 'Allow',
    danger: row.hasVariables,
  }
}

async function setAccess(api: McpAccessApi, row: McpAccessRow, allowed: boolean): Promise<string | null> {
  const { agentId, filePath, serverName, revision } = row
  try {
    const result = await api.setMcpAccess({ agentId, filePath, serverName, allowed, ...(allowed && revision ? { revision } : {}) })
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
  const off = row.state !== 'allowed'
  const change = async (): Promise<void> => {
    if (off && !await confirm(accessQuestion(row))) return
    setBusy(true)
    setError(await setAccess(api, row, off))
    setBusy(false)
    onChanged()
  }
  return (
    <div className="space-y-1 text-xs text-[var(--adf-ui-text)]">
      {named && (
        <div className="break-all">
          <strong className="font-semibold">{cleanText(row.agentName)}</strong> · <span className="font-mono">{cleanText(row.serverName)}</span>
          <div dir="ltr" className="font-mono text-[var(--adf-ui-text-muted)]">{cleanText(row.filePath)}</div>
        </div>
      )}
      {hostBindingView(row.details.slice(1)).rows.map((line, i) => (
        <div key={i} dir="ltr" className="whitespace-pre-wrap break-all text-[var(--adf-ui-text-muted)] [unicode-bidi:isolate]">{line.text}</div>
      ))}
      <div className="flex items-center gap-2">
        <span className={accessWaits(row) ? 'text-[var(--adf-ui-warning)]' : 'text-[var(--adf-ui-text-muted)]'}>{accessStatus(row)}</span>
        <Button size="compact" disabled={busy || (off && row.revision === null)} onClick={() => { void change() }}>{off ? 'Allow…' : 'Revoke'}</Button>
      </div>
      {confirmDialog}
      {error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{error}</p>}
    </div>
  )
}

/** In the agent's MCP Servers, for a server of the runtime's settings. Nothing when it needs no approval. */
export function AgentMcpAccess({ server, filePath, api }: { server: string; filePath: string | null | undefined; api: McpAccessApi | undefined }) {
  const { rows, unchecked, error: failed, load } = useMcpAccess(api, filePath ?? undefined, POLL_MS, !!filePath)
  const error = failed ?? unchecked[0]?.reason
  if (error) return <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">Whether this agent may use the server could not be read: {error}</p>
  const row = rows?.find(r => r.serverName === server && r.state !== 'not_needed')
  return row && api ? <McpAccessItem row={row} api={api} onChanged={() => { void load() }} /> : null
}

/** Settings → MCP servers: every agent that uses one of them, those that wait first. */
export function McpAccessSettings() {
  const api = useSettingsApi()
  const { rows, unchecked, error, load } = useMcpAccess(api, undefined, POLL_MS)
  const shown = (rows ?? []).filter(r => r.state !== 'not_needed')
  if (!error && shown.length === 0 && unchecked.length === 0) return null
  return (
    <SettingsGroup title="Agents that use these servers" description="An agent uses a server here only after you allow it, and only with the variables you saw.">
      <div className="space-y-4 px-4 pb-4">
        {error && <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">{error}</p>}
        {[...shown.filter(accessWaits), ...shown.filter(r => !accessWaits(r))].map(row => (
          <McpAccessItem key={JSON.stringify([row.filePath, row.serverName])} named row={row} api={api!} onChanged={() => { void load() }} />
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
      {waiting} MCP server{waiting === 1 ? '' : 's'} waiting for approval
    </button>
  )
}

/**
 * Asks when servers of the open agent (`waiting`: status `needs_approval`) do
 * not start because the owner has not allowed them. One at a time, once per
 * revision: after Cancel, the agent's MCP Servers has the button.
 */
export function McpAccessPrompt({ filePath, waiting }: { filePath: string; waiting: string[] }) {
  const api = openApi()
  const { rows, load } = useMcpAccess(api, filePath, POLL_MS, waiting.length > 0)
  const [answered, setAnswered] = useState<string[]>([])
  const keyOf = (row: McpAccessRow): string => JSON.stringify([row.serverName, row.revision])
  const row = rows?.find(r => accessWaits(r) && r.revision !== null && waiting.includes(r.serverName) && !answered.includes(keyOf(r)))
  const answer = async (allowed: boolean): Promise<void> => {
    if (!row || !api) return
    setAnswered(before => [...before, keyOf(row)])
    if (!allowed) return
    const error = await setAccess(api, row, true)
    if (error) reportFailure(`${cleanText(row.serverName)} was not allowed`, new Error(error))
    await load()
  }
  return <ConfirmDialog options={row ? accessQuestion(row) : null} onAnswer={(allowed) => { void answer(allowed) }} />
}
