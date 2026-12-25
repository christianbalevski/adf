import type { McpAccessChange, McpAccessList, McpAccessRow } from '../../shared/types/mcp-access.types'
import { hostBindingView, wrapRows } from '../../shared/utils/approval-text'
import { accessWaits } from '../../shared/utils/mcp-access'
import { cleanText } from '../../shared/utils/review-text'

/**
 * `adf mcp-access` and the terminal app's /mcp-access: which agent may use
 * which MCP server of the runtime's settings, and with which variables of its
 * own. Both go through the daemon (GET and PUT /mcp-access).
 */

export const MCP_ACCESS_HELP = [
  'adf mcp-access [AGENT]  (list the agents that use an MCP server of your settings)',
  'adf mcp-access allow AGENT SERVER [REVISION --yes]  (show what the agent gets and sets, then allow exactly that)',
  'adf mcp-access revoke AGENT SERVER  (end the server for this agent)',
  'AGENT is an id, a name or a full file path. When the variables an agent sets change, the server is off for it until you allow them.',
].join('\n')

const PROGRAM = 'adf mcp-access'

type Request = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<unknown>

export interface McpAccessResult {
  /** For --json. */
  data: unknown
  text: string
  /** Nothing was changed: `allow` without --yes only shows it. */
  unconfirmed?: true
}

function stateText(row: McpAccessRow): string {
  if (row.state === 'allowed') return 'yes'
  if (!row.needed) return 'not needed, the server holds nothing of yours'
  return row.state === 'changed' ? 'no, its variables are not the ones you allowed' : 'no'
}

export function formatMcpAccess(row: McpAccessRow, columns = Infinity): string {
  const { rows } = hostBindingView([
    { label: 'Agent', value: `${cleanText(row.agentName)} (${cleanText(row.agentId)})` },
    { label: 'File', value: cleanText(row.filePath) },
    ...row.details,
    { label: 'Allowed', value: stateText(row) },
    ...(row.reason ? [{ label: 'Note', value: cleanText(row.reason) }] : []),
    ...(row.revision ? [{ label: 'Revision', value: row.revision }] : []),
  ])
  return wrapRows([{ indent: 0, text: cleanText(row.server) }, ...rows.map(r => ({ ...r, indent: 2 }))], Math.max(20, columns)).join('\n')
}

export function formatMcpAccessList({ servers, unchecked }: McpAccessList, program = PROGRAM, columns = Infinity): string {
  const waiting = servers.filter(accessWaits)
  return [
    ...[...waiting, ...servers.filter(row => !accessWaits(row))].map(row => formatMcpAccess(row, columns)),
    ...(unchecked.length > 0 ? [['Could not be checked:', ...unchecked.map(u => `  ${cleanText(u.filePath)}: ${cleanText(u.reason)}`)].join('\n')] : []),
    servers.length === 0
      ? 'No agent uses a local MCP server of your settings.'
      : `${servers.length} in use, ${waiting.length} waiting for you.${waiting.length ? ` Look at one before you allow it: ${program} allow AGENT SERVER` : ''}`,
  ].join('\n\n')
}

/** Names from a file go into the command only when no shell reads more in them; the revision alone also says which one is meant. */
function allowCommand(row: McpAccessRow, program: string): string {
  const safe = program === PROGRAM && [row.filePath, row.server].every(name => /^[A-Za-z0-9_./\\:@+,=\- ]+$/.test(name) && !/^-|\\$/.test(name))
  const words = safe ? [row.filePath, row.server].map(name => (/^[A-Za-z0-9_./:-]+$/.test(name) ? name : `"${name}"`)) : []
  return [program, 'allow', ...words, row.revision, '--yes'].join(' ')
}

export async function runMcpAccess(argv: string[], request: Request, program = PROGRAM, columns = Infinity): Promise<McpAccessResult> {
  const unknown = argv.find(arg => arg.startsWith('--') && arg !== '--yes')
  if (unknown) throw new Error(`Unknown option ${unknown}.\n\n${MCP_ACCESS_HELP}`)
  const yes = argv.includes('--yes')
  const words = argv.filter(arg => arg !== '--yes')
  const [op, ...args] = words
  if (op === 'help') return { data: MCP_ACCESS_HELP, text: MCP_ACCESS_HELP }

  const list = async (agent?: string): Promise<McpAccessList> =>
    await request('GET', `/mcp-access${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`) as McpAccessList
  if (op !== 'allow' && op !== 'revoke') {
    const [agent, extra] = op === 'list' ? args : words
    if (extra !== undefined) throw new Error(MCP_ACCESS_HELP)
    const listed = await list(agent)
    return { data: listed, text: formatMcpAccessList(listed, program, columns) }
  }

  const revision = op === 'allow' && yes && (args.length === 1 || args.length === 3) ? args.pop() : undefined
  const row = await find(args, revision, list)
  const change = async (allowed: boolean): Promise<McpAccessResult> => {
    const { agentId, filePath, server } = row
    const body: McpAccessChange = { agentId, filePath, server, allowed, ...(allowed && row.revision ? { revision: row.revision } : {}) }
    const { server: now } = await request('PUT', '/mcp-access', body) as { server: McpAccessRow | null }
    return { data: { server: now }, text: now ? formatMcpAccess(now, columns) : `"${cleanText(server)}" is off for this agent.` }
  }
  if (op === 'revoke') return change(false)
  const shown = formatMcpAccess(row, columns)
  if (row.revision === null) throw new Error(`${shown}\n\nThis cannot be allowed now: ${cleanText(row.reason ?? 'it cannot be checked')}`)
  if (!yes) {
    const command = allowCommand(row, program)
    return { data: { server: row, allowCommand: command }, text: `${shown}\n\nNothing was allowed. To allow exactly this:\n  ${command}`, unconfirmed: true }
  }
  if (revision === undefined) throw new Error('--yes needs the revision of what you allow. Run the command without --yes first: it shows it, and the full command.')
  if (revision !== row.revision) throw new Error(`${shown}\n\nThis is not what was shown with revision ${cleanText(revision)}. Nothing was allowed. Look at it again.`)
  return change(true)
}

async function find(args: string[], revision: string | undefined, list: (agent?: string) => Promise<McpAccessList>): Promise<McpAccessRow> {
  const [agent, server, extra] = args
  if (args.length === 0 && revision !== undefined) {
    const row = (await list()).servers.find(r => r.revision === revision)
    if (!row) throw new Error(`Nothing has revision ${cleanText(revision)} now: it changed, or the runtime was restarted. List them again.`)
    return row
  }
  if (!agent || !server || extra !== undefined) throw new Error(MCP_ACCESS_HELP)
  const { servers, unchecked } = await list(agent)
  if (unchecked.length > 0) throw new Error(`${cleanText(unchecked[0].filePath)} could not be checked: ${cleanText(unchecked[0].reason)}`)
  const row = servers.find(r => r.server === server)
  if (!row) throw new Error(`Agent "${cleanText(agent)}" uses no local MCP server "${cleanText(server)}" of your settings. List them with: adf mcp-access`)
  return row
}
