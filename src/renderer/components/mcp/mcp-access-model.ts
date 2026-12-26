import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessWaits, hostBindingView } from '../../../shared/utils/approval-text'
import { cleanText } from '../../../shared/utils/review-text'
import type { ConfirmOptions } from '../common/ConfirmDialog'

/** What Studio says about an agent's use of an MCP server of the settings (McpAccess.tsx). */

export type AccessGroup = 'waiting' | 'allowed' | 'rejected'
export type AccessFilter = 'all' | AccessGroup

export function accessGroup(row: McpAccessRow): AccessGroup {
  return accessWaits(row) ? 'waiting' : row.state === 'revoked' ? 'rejected' : 'allowed'
}

/** The status in a word or two. */
export function accessLabel(row: McpAccessRow): string {
  return row.state === 'changed' ? 'Waiting again' : { waiting: 'Waiting', allowed: 'Allowed', rejected: 'Rejected' }[accessGroup(row)]
}

/** The status as a sentence. `connected`: the server runs for this agent now. */
export function accessStatus(row: McpAccessRow, connected = false): string {
  if (row.reason) return `${accessLabel(row)}. ${cleanText(row.reason)}`
  if (row.state === 'allowed') return row.hasVariables ? 'Allowed, with the values the agent supplies.' : 'Allowed.'
  if (row.state === 'changed') return 'Waiting again: what the agent supplies, or what the server holds of yours, is not what you allowed. If it still runs, it stops at its next start.'
  if (row.state === 'revoked') return 'Rejected: off for this agent until you allow it.'
  return [
    connected ? 'Waiting: the server holds something of yours now. It still runs, and stops at its next start.' : 'Waiting: off until you allow it.',
    ...(row.hasVariables ? ['The agent supplies values of its own.'] : []),
  ].join(' ')
}

/** What the agent gets of the owner, in a few words: "this computer, your sign-in". The names are in the details. */
export function accessUses({ details }: Pick<McpAccessRow, 'details'>): string {
  const uses = details.filter(d => d.label === 'Uses').map(d => cleanText(d.value).replace(/(,| for |(?<=headers) ).*$/s, ''))
  return [...new Set([...(details.some(d => d.label === 'Runs') ? ['this computer'] : []), ...uses])].join(', ')
}

/** Those that wait first, then by agent and server. */
export function sortAccess(rows: McpAccessRow[]): McpAccessRow[] {
  const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true })
  return [...rows].sort((a, b) => Number(accessWaits(b)) - Number(accessWaits(a))
    || byName(a.agentName, b.agentName) || byName(a.filePath, b.filePath) || byName(a.serverName, b.serverName))
}

/** For an agent whose name another one has too: its file name, its folder or its path, whichever is its own. */
export function agentPlace(row: McpAccessRow, rows: McpAccessRow[]): string | undefined {
  const same = rows.filter(r => r.filePath !== row.filePath && cleanText(r.agentName) === cleanText(row.agentName))
  if (same.length === 0) return undefined
  const part = (path: string, fromEnd: number): string | undefined => path.split(/[\\/]/).at(-fromEnd)
  const own = [1, 2].find(n => part(row.filePath, n) && !same.some(r => part(r.filePath, n) === part(row.filePath, n)))
  return cleanText(own ? part(row.filePath, own)! : row.filePath)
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
