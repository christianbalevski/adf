import { useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import type { McpAccessList, McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits, hostBindingView } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import { useNow } from '../../hooks/useNow'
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

const STILL_RUNS = 'It still runs, and stops at its next start.'

/** `connected`: the server runs for this agent now. */
export function accessStatus(row: McpAccessRow, connected = false): string {
  if (row.reason) return `${row.state === 'allowed' ? 'Allowed. ' : ''}${cleanText(row.reason)}`
  if (row.state === 'allowed') return row.hasVariables ? 'Allowed, with what is shown.' : 'Allowed'
  if (row.state === 'changed') return 'Needs your approval again: what the agent supplies, or what the server holds of yours, is not what you allowed. If it still runs, it stops at its next start.'
  if (row.state === 'revoked') return 'Off: you revoked it.'
  return connected ? `Needs your approval: the server holds something of yours now. ${STILL_RUNS}` : 'Off until you allow it.'
}

export function accessQuestion(row: McpAccessRow): ConfirmOptions {
  return {
    title: 'Allow this agent to use your MCP server',
    body: row.hasVariables
      ? 'The agent can call this server\'s tools. The server uses your settings for it, and the values and files below, which come from the agent.'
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

/** Read again at once when `status` changes. */
function useMcpAccess(api: McpAccessApi | undefined, agent: string | undefined, everyMs: number, enabled = true, status?: string) {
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
  usePollWhenVisible(() => { void load() }, everyMs, { enabled: enabled && !!api, restartOn: status })
  return { rows: listed?.servers ?? null, unchecked: listed?.unchecked ?? [], error, load }
}

/** One agent and server: what the agent gets and sets, and Allow or Revoke. */
export function McpAccessItem({ row, api, onChanged, named, connected }: { row: McpAccessRow; api: McpAccessApi; onChanged: () => void; named?: boolean; connected?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDialog, confirm] = useConfirm()
  const off = row.state !== 'allowed'
  const change = async (allowed: boolean): Promise<void> => {
    if (allowed && !await confirm(accessQuestion(row))) return
    setBusy(true)
    setError(await setAccess(api, row, allowed))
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
      {hostBindingView(named ? row.details.slice(1) : row.details).rows.map((line, i) => (
        <div key={i} dir="ltr" className="whitespace-pre-wrap break-all text-[var(--adf-ui-text-muted)] [unicode-bidi:isolate]">{line.text}</div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <span className={accessWaits(row) ? 'text-[var(--adf-ui-warning)]' : 'text-[var(--adf-ui-text-muted)]'}>{accessStatus(row, connected)}</span>
        {off && <Button size="compact" disabled={busy || row.revision === null} onClick={() => { void change(true) }}>Allow…</Button>}
        {(!off || row.state === 'changed' || connected) && <Button size="compact" disabled={busy} onClick={() => { void change(false) }}>Revoke</Button>}
      </div>
      {confirmDialog}
      {error && <p role="alert" className="break-words text-[var(--adf-ui-danger)]">{error}</p>}
    </div>
  )
}

/** In the agent's MCP Servers, for a server of the runtime's settings. Nothing when it needs no approval. `status`: its live one. */
export function AgentMcpAccess({ server, filePath, api, status }: { server: string; filePath: string | null | undefined; api: McpAccessApi | undefined; status?: string }) {
  const { rows, unchecked, error: failed, load } = useMcpAccess(api, filePath ?? undefined, POLL_MS, !!filePath, status)
  const error = failed ?? unchecked[0]?.reason
  if (error) return <p role="alert" className="break-words text-xs text-[var(--adf-ui-danger)]">Whether this agent may use the server could not be read: {error}</p>
  const row = rows?.find(r => r.serverName === server && r.state !== 'not_needed')
  return row && api ? <McpAccessItem row={row} api={api} connected={status === 'connected'} onChanged={() => { void load() }} /> : null
}

/** Settings → MCP servers: every agent that uses one of them, those that wait first. */
export function McpAccessSettings() {
  const api = useSettingsApi()
  const { rows, unchecked, error, load } = useMcpAccess(api, undefined, POLL_MS)
  const shown = (rows ?? []).filter(r => r.state !== 'not_needed')
  if (!error && shown.length === 0 && unchecked.length === 0) return null
  return (
    <SettingsGroup title="Agents that use these servers" description="An agent uses a server here only after you allow it, and only with what you saw.">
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

/** Questions that are answered, with Cancel or with an Allow that failed, for as long as the window lives. */
const refused = new Set<string>()
/** A second press meant for the last question must not answer the next one. */
const QUESTION_PAUSE_MS = 700

/** One question. It takes an answer after a moment: Enter pressed for the last one is on Close here. */
function McpAccessQuestion({ row, onAnswer }: { row: McpAccessRow; onAnswer: (allowed: boolean) => void }) {
  const [shownAt] = useState(() => Date.now())
  const now = useNow(100)
  return <ConfirmDialog options={{ ...accessQuestion(row), paused: now - shownAt < QUESTION_PAUSE_MS }} onAnswer={(allowed) => { if (Date.now() - shownAt >= QUESTION_PAUSE_MS) onAnswer(allowed) }} />
}

/**
 * Asks when servers of the open agent (`waiting`: status `needs_approval`) do
 * not start because the owner has not allowed them. One at a time, once per
 * revision: after Cancel, the agent's MCP Servers has the button.
 */
export function McpAccessPrompt({ runtime, filePath, waiting }: { runtime: string; filePath: string; waiting: string[] }) {
  const api = openApi()
  const { rows, load } = useMcpAccess(api, filePath, POLL_MS, waiting.length > 0)
  /** The question whose answer is being saved. */
  const [saving, setSaving] = useState<string | null>(null)
  const [, setRefusals] = useState(0)
  const keyOf = (row: McpAccessRow): string => JSON.stringify([runtime, row.filePath, row.serverName, row.revision])
  const row = rows?.find(r => accessWaits(r) && r.revision !== null && waiting.includes(r.serverName) && !refused.has(keyOf(r)) && saving !== keyOf(r))
  const answer = async (allowed: boolean): Promise<void> => {
    if (!row || !api) return
    if (!allowed) {
      refused.add(keyOf(row))
      setRefusals(n => n + 1)
      return
    }
    setSaving(keyOf(row))
    const error = await setAccess(api, row, true)
    if (error) refused.add(keyOf(row))
    if (error) reportFailure(`${cleanText(row.serverName)} was not allowed`, new Error(error))
    await load()
    setSaving(null)
  }
  return row ? <McpAccessQuestion key={keyOf(row)} row={row} onAnswer={(allowed) => { void answer(allowed) }} /> : null
}
