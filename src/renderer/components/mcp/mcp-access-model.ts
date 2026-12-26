import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { ACCESS_CHANGED, accessWaits, hostBindingView } from '../../../shared/utils/approval-text'
import { cleanText, look } from '../../../shared/utils/review-text'
import type { ConfirmOptions } from '../common/ConfirmDialog'

/** What Studio says about an agent's use of an MCP server of the settings (McpAccess.tsx). */

export type AccessGroup = 'waiting' | 'allowed' | 'rejected'
export type AccessFilter = 'all' | AccessGroup

export function accessGroup(row: McpAccessRow): AccessGroup {
  return accessWaits(row) ? 'waiting' : row.state === 'revoked' ? 'rejected' : 'allowed'
}

/** One agent's use of one server. */
export const rowKey = (row: McpAccessRow): string => JSON.stringify([row.filePath, row.serverName])

/** The status in a word or two. */
export function accessLabel(row: McpAccessRow): string {
  return row.state === 'changed' ? 'Waiting again' : { waiting: 'Waiting', allowed: 'Allowed', rejected: 'Rejected' }[accessGroup(row)]
}

/** The status as a sentence. `connected`: the server runs for this agent now. */
export function accessStatus(row: McpAccessRow, connected = false): string {
  if (row.reason) return `${accessLabel(row)}. ${cleanText(row.reason)}`
  if (row.state === 'allowed') return row.hasVariables ? 'Allowed, with the values the agent supplies.' : 'Allowed.'
  if (row.state === 'changed') return `Waiting again: ${ACCESS_CHANGED}.`
  if (row.state === 'revoked') return 'Rejected: off for this agent until you allow it.'
  return [
    connected ? 'Waiting: the server holds something of yours now. It still runs, and stops at its next start.' : 'Waiting: off until you allow it.',
    ...(row.hasVariables ? ['The agent supplies values of its own.'] : []),
  ].join(' ')
}

/** What the agent gets of the owner, in a few words: "the host, your sign-in". The names are in the details. */
export function accessUses({ details }: Pick<McpAccessRow, 'details'>): string {
  const uses = details.filter(d => d.label === 'Uses').map(d => cleanText(d.value).replace(/(,| for |(?<=headers) ).*$/s, ''))
  return [...(details.some(d => d.label === 'Runs') ? ['the host'] : []), ...uses].join(', ')
}

/** Those that wait first, then by agent and server. */
export function sortAccess(rows: McpAccessRow[]): McpAccessRow[] {
  const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true })
  return [...rows].sort((a, b) => Number(accessWaits(b)) - Number(accessWaits(a))
    || byName(agentName(a), agentName(b)) || byName(a.filePath, b.filePath) || byName(a.serverName, b.serverName))
}

const part = (path: string, fromEnd: number): string | undefined => path.split(/[\\/]/).at(-fromEnd)

/** The agent's name, or its file's when there is nothing to read in it. */
export function agentName(row: McpAccessRow): string {
  return cleanText(row.agentName).trim() || cleanText(part(row.filePath, 1) ?? row.filePath)
}

/** For each agent file whose name another one has too: its file name, its folder or its path, whichever is its own. */
export function agentPlaces(rows: McpAccessRow[]): Map<string, string> {
  const files = new Map<string, Set<string>>()
  for (const row of rows) {
    const name = look(agentName(row))
    files.set(name, (files.get(name) ?? new Set()).add(row.filePath))
  }
  const places = new Map<string, string>()
  for (const same of files.values()) {
    if (same.size === 1) continue
    const used = new Map<string, number>()
    const parts = (path: string): string[] => [1, 2].map(n => `${n} ${part(path, n) ?? ''}`)
    for (const path of same) for (const p of parts(path)) used.set(p, (used.get(p) ?? 0) + 1)
    for (const path of same) {
      const own = parts(path).find(p => p.length > 2 && used.get(p) === 1)
      places.set(path, cleanText(own ? own.slice(2) : path))
    }
  }
  return places
}

/** The agent as the names of buttons say it. */
export function agentLabel(row: McpAccessRow, place?: string): string {
  return agentName(row) + (place ? ` (${place})` : '')
}

export function accessQuestion(row: McpAccessRow): ConfirmOptions {
  return {
    title: 'Allow this agent to use your MCP server',
    body: row.hasVariables
      ? 'The agent can call this server\'s tools. The server uses your settings for it, and the values and files below, which come from the agent.'
      : 'The agent can call this server\'s tools. The server uses your settings for it.',
    hostCommands: [`Agent: ${agentName(row)}`, `File: ${cleanText(row.filePath)}`, ...hostBindingView(row.details).rows.map(r => r.text)],
    confirmLabel: 'Allow',
    danger: row.hasVariables,
  }
}
