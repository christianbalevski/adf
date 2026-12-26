import type { McpAccessChange, McpAccessList, McpAccessRow } from '../../shared/types/mcp-access.types'
import { ACCESS_CHANGED, accessWaits, hostBindingView, wrapRows } from '../../shared/utils/approval-text'
import { cleanText } from '../../shared/utils/review-text'
import { exactCommand, uncheckedText } from './owner-approval'

/**
 * `adf mcp-access` and the terminal app's /mcp-access: which agent may use
 * which MCP server of the runtime's settings, and with which variables of its
 * own. Both go through the daemon (GET and PUT /mcp-access).
 */

const PROGRAM = 'adf mcp-access'

export const mcpAccessHelp = (program = PROGRAM): string => [
  `${program} [AGENT]  (list the agents that use an MCP server of your settings)`,
  `${program} allow AGENT SERVER [REVISION --yes]  (show what the agent gets, and the command that allows it)`,
  `${program} reject AGENT SERVER  (reject one that waits: it stays off)`,
  `${program} revoke AGENT SERVER  (end one that is allowed: it stays off)`,
  'AGENT is an id, a name or a full file path. When what an agent supplies changes, or the server holds more of yours, it is off for that agent until you allow it.',
].join('\n')

type Request = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<unknown>

export interface McpAccessResult {
  /** For --json. */
  data: unknown
  text: string
  /** Nothing was changed: `allow` without --yes only shows it. */
  unconfirmed?: true
  /** The agent asked for could not be checked. */
  failed?: true
  /** What a change did, in one line. */
  done?: string
}

const ALLOWED: Record<McpAccessRow['state'], string> = {
  allowed: 'yes',
  not_needed: 'not needed: it holds nothing of yours and does not run on your computer',
  off: 'no',
  changed: `not any more: ${ACCESS_CHANGED}`,
  revoked: 'no, you rejected or revoked it',
}

export function formatMcpAccess(row: McpAccessRow, columns = Infinity): string {
  const { rows } = hostBindingView([
    { label: 'Agent', value: `${cleanText(row.agentName)} (${cleanText(row.agentId)})` },
    { label: 'File', value: cleanText(row.filePath) },
    ...row.details,
    { label: 'Allowed', value: ALLOWED[row.state] },
    ...(row.reason ? [{ label: 'Note', value: cleanText(row.reason) }] : []),
    ...(row.revision ? [{ label: 'Revision', value: row.revision }] : []),
  ])
  return wrapRows([{ indent: 0, text: cleanText(row.serverName) }, ...rows.map(r => ({ ...r, indent: 2 }))], Math.max(20, columns)).join('\n')
}

export function formatMcpAccessList({ servers, unchecked }: McpAccessList, program = PROGRAM, columns = Infinity, agent?: string): string {
  if (agent && servers.length === 0 && unchecked.length > 0) return uncheckedText(unchecked).join('\n\n')
  const waiting = servers.filter(accessWaits)
  const has = (state: McpAccessRow['state']): boolean => servers.some(row => row.state === state)
  const hints = [
    ...(waiting.length ? [`Look at one before you allow it: ${program} allow AGENT SERVER`, `Keep one that waits off: ${program} reject AGENT SERVER`] : []),
    ...(has('allowed') ? [`End one that is allowed: ${program} revoke AGENT SERVER`] : []),
    ...(has('revoked') ? [`Allow one again that you rejected or revoked: ${program} allow AGENT SERVER`] : []),
  ]
  return [
    ...[...waiting, ...servers.filter(row => !accessWaits(row))].map(row => formatMcpAccess(row, columns)),
    ...uncheckedText(unchecked),
    servers.length === 0
      ? 'No agent uses an MCP server of your settings.'
      : [`${servers.length} in use, ${waiting.length} waiting for you.`, ...hints].join('\n'),
  ].join('\n\n')
}

export async function runMcpAccess(argv: string[], request: Request, program = PROGRAM, columns = Infinity): Promise<McpAccessResult> {
  const unknown = argv.find(arg => arg.startsWith('--') && arg !== '--yes')
  if (unknown) throw new Error(`Unknown option ${unknown}.\n\n${mcpAccessHelp(program)}`)
  const yes = argv.includes('--yes')
  const words = argv.filter(arg => arg !== '--yes')
  const [op, ...args] = words
  if (op === 'help') return { data: mcpAccessHelp(program), text: mcpAccessHelp(program) }

  const list = async (agent?: string): Promise<McpAccessList> =>
    await request('GET', `/mcp-access${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`) as McpAccessList
  if (op !== 'allow' && op !== 'reject' && op !== 'revoke') {
    const [agent, extra] = op === 'list' ? args : words
    if (extra !== undefined) throw new Error(mcpAccessHelp(program))
    const listed = await list(agent)
    const failed = !!agent && listed.servers.length === 0 && listed.unchecked.length > 0
    return { data: listed, text: formatMcpAccessList(listed, program, columns, agent), ...(failed ? { failed } : {}) }
  }

  const revision = op === 'allow' && yes && (args.length === 1 || args.length === 3) ? args.pop() : undefined
  const row = await find(args, revision, list, program)
  const change = async (allowed: boolean): Promise<McpAccessResult> => {
    const { agentId, filePath, serverName } = row
    const body: McpAccessChange = { agentId, filePath, serverName, allowed, ...(allowed && row.revision ? { revision: row.revision } : {}) }
    const { server: now } = await request('PUT', '/mcp-access', body) as { server: McpAccessRow | null }
    const done = `"${cleanText(serverName)}" is ${allowed ? 'allowed' : 'off'} for ${cleanText(row.agentName)}.`
    return { data: { server: now }, text: now ? formatMcpAccess(now, columns) : done, done }
  }
  if (op !== 'allow') return change(false)
  const shown = formatMcpAccess(row, columns)
  if (!yes && row.state === 'not_needed') {
    // Nothing to approve. A running agent that still waits for it, from before a change of the settings, starts it.
    const { data } = row.revision ? await change(true) : { data: { server: row } }
    return { data, text: `${shown}\n\nIt needs no approval.` }
  }
  if (row.revision === null) throw new Error(`${shown}\n\nThis cannot be allowed now: ${cleanText(row.reason ?? 'it cannot be checked')}`)
  if (!yes) {
    const command = exactCommand(program, 'allow', [row.filePath, row.serverName], row.revision, program === PROGRAM)
    return { data: { server: row, allowCommand: command }, text: `${shown}\n\nNothing was allowed. To allow exactly this:\n  ${command}`, unconfirmed: true }
  }
  if (revision === undefined) throw new Error('--yes needs the revision of what you allow. Run the command without --yes first: it shows it, and the full command.')
  if (revision !== row.revision) throw new Error(`${shown}\n\nThis is not what was shown with revision ${cleanText(revision)}. Nothing was allowed. Look at it again.`)
  return change(true)
}

async function find(args: string[], revision: string | undefined, list: (agent?: string) => Promise<McpAccessList>, program: string): Promise<McpAccessRow> {
  const [agent, server, extra] = args
  if (args.length === 0 && revision !== undefined) {
    const row = (await list()).servers.find(r => r.revision === revision)
    if (!row) throw new Error(`Nothing has revision ${cleanText(revision)} now: it changed, or the runtime was restarted. List them again.`)
    return row
  }
  if (!agent || !server || extra !== undefined) throw new Error(mcpAccessHelp(program))
  const { servers, unchecked } = await list(agent)
  if (unchecked.length > 0) throw new Error(`${cleanText(unchecked[0].filePath)} could not be checked: ${cleanText(unchecked[0].reason)}`)
  const row = servers.find(r => r.serverName === server)
  if (!row) throw new Error(`Agent "${cleanText(agent)}" uses no MCP server "${cleanText(server)}" of your settings. List them with: ${program}`)
  return row
}
