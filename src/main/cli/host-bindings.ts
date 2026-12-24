import type { HostBindingChange, HostBindingList, HostBindingRow } from '../../shared/types/host-bindings.types'
import { hostBindingView, wrapRows } from '../../shared/utils/approval-text'
import { cleanText } from '../../shared/utils/review-text'

/**
 * `adf host-bindings` and the terminal app's /host-bindings: the owner's
 * switch for each stream binding that runs a program on the runtime's
 * computer. Both go through the daemon (GET and PUT /host-bindings).
 */

export const HOST_BINDINGS_HELP = [
  'adf host-bindings [AGENT]  (list them, for all agents or one)',
  'adf host-bindings on AGENT BINDING [REVISION --yes]  (show what one runs, then allow exactly that)',
  'adf host-bindings off AGENT BINDING  (stop it and do not run it again)',
  '--show-env also shows the environment values that are hidden as secrets.',
  'AGENT is an id, a name or a full file path. A binding that changes is off until you allow it again.',
].join('\n')

const PROGRAM = 'adf host-bindings'

type Request = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<unknown>

export interface HostBindingsResult {
  /** For --json. */
  data: unknown
  text: string
  /** Nothing was changed: `on` without --yes only shows the binding. */
  unconfirmed?: true
}

const STATUS: Record<HostBindingRow['status'], string> = {
  running: 'running',
  waiting: 'waiting',
  ended: 'not running',
  agent_stopped: 'agent not running',
}

/** One binding in full: nothing is shortened, agent text is escaped, and the rest of a line wider than `columns` is indented more. */
export function formatHostBinding(row: HostBindingRow, columns = Infinity): string {
  const place = [
    { label: 'Agent', value: `${cleanText(row.agentName)} (${cleanText(row.agentId)})` },
    { label: 'File', value: cleanText(row.filePath) },
  ]
  const state = row.allowed ? 'on' : row.changed ? 'off, it changed after you switched it on' : 'off'
  const { rows } = hostBindingView(row.unreadable ? [...place, { label: 'Not readable', value: cleanText(row.reason ?? '') }] : [
    ...place,
    ...row.details,
    ...(row.environment ?? []).map(d => ({ label: `Environment ${d.label}`, value: d.value })),
    { label: 'Allowed on this computer', value: state },
    { label: 'Status', value: STATUS[row.status] },
    ...(row.reason ? [{ label: 'Reason', value: cleanText(row.reason) }] : []),
    ...(row.revision ? [{ label: 'Revision', value: row.revision }] : []),
  ])
  return wrapRows([{ indent: 0, text: cleanText(row.bindingId) }, ...rows.map(r => ({ ...r, indent: 2 }))], Math.max(20, columns)).join('\n')
}

export function formatHostBindings({ bindings: rows, unchecked }: HostBindingList, program = PROGRAM, columns = Infinity): string {
  const readable = rows.filter(r => !r.unreadable)
  const off = readable.filter(r => !r.allowed).length
  return [
    ...rows.map(row => formatHostBinding(row, columns)),
    ...(unchecked.length > 0 ? [['Could not be checked:', ...unchecked.map(u => `  ${cleanText(u.filePath)}: ${cleanText(u.reason)}`)].join('\n')] : []),
    readable.length === 0
      ? `No ${unchecked.length + rows.length > 0 ? 'other ' : ''}agent has a stream binding that runs a program on this computer.`
      : `${readable.length} host binding${readable.length === 1 ? '' : 's'}, ${off} off. Look at one before you allow it: ${program} on AGENT BINDING`,
  ].join('\n\n')
}

/**
 * The command that allows exactly this. The file path and the binding id are
 * text from someone else: where a shell could read them as more than a name,
 * the revision alone says which binding is meant.
 */
function allowCommand(row: HostBindingRow, program: string): string {
  const names = [row.filePath, row.bindingId]
  const safe = program === PROGRAM && names.every(name => /^[A-Za-z0-9_./\\:@+,=\- ]+$/.test(name) && !/^-|\\$/.test(name))
  const words = safe ? names.map(name => (/^[A-Za-z0-9_./:-]+$/.test(name) ? name : `"${name}"`)) : []
  return [program, 'on', ...words, row.revision, '--yes'].join(' ')
}

function options(argv: string[]): { words: string[]; yes: boolean; showEnv: boolean } {
  const words: string[] = []
  let yes = false
  let showEnv = false
  for (const arg of argv) {
    if (arg === '--yes') yes = true
    else if (arg === '--show-env') showEnv = true
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.\n\n${HOST_BINDINGS_HELP}`)
    else words.push(arg)
  }
  return { words, yes, showEnv }
}

export async function runHostBindings(argv: string[], request: Request, program = PROGRAM, columns = Infinity): Promise<HostBindingsResult> {
  const { words, yes, showEnv } = options(argv)
  const [op, ...args] = words
  if (op === 'help') return { data: HOST_BINDINGS_HELP, text: HOST_BINDINGS_HELP }

  const list = async (agent?: string): Promise<HostBindingList> => {
    const query = [...(agent ? [`agent=${encodeURIComponent(agent)}`] : []), ...(showEnv ? ['environment=true'] : [])].join('&')
    return await request('GET', `/host-bindings${query && `?${query}`}`) as HostBindingList
  }
  if (op !== 'on' && op !== 'off') {
    const [agent, extra] = op === 'list' ? args : words
    if (extra !== undefined) throw new Error(HOST_BINDINGS_HELP)
    const listed = await list(agent)
    return { data: listed, text: formatHostBindings(listed, program, columns) }
  }

  // The revision is the last word. Alone it says which binding: its names can be unsafe to type in a shell.
  const revision = op === 'on' && yes && (args.length === 1 || args.length === 3) ? args.pop() : undefined
  if (op === 'on' && args.length === 3) throw new Error('A REVISION needs --yes: adf host-bindings on AGENT BINDING REVISION --yes')
  const row = await findBinding(op, args, revision, list)
  if (op === 'off') return change(request, row, false, columns)
  const shown = formatHostBinding(row, columns)
  if (row.revision === null) throw new Error(`${shown}\n\nThis binding cannot be switched on: ${cleanText(row.reason ?? 'it cannot be checked')}`)
  if (!yes) {
    const command = allowCommand(row, program)
    const text = [
      shown,
      'It is not switched on by this command. This program would run on the runtime\'s computer with your permissions.',
      ...(!showEnv && row.details.some(d => d.label.startsWith('Environment')) ? ['Add --show-env to see the environment values that are hidden as secrets.'] : []),
      `To allow exactly this:\n  ${command}`,
    ].join('\n\n')
    return { data: { binding: row, allowCommand: command }, text, unconfirmed: true }
  }
  if (revision === undefined) throw new Error('--yes needs the revision of what you allow. Run the command without --yes first: it shows the binding and the full command.')
  if (revision !== row.revision) throw new Error(`${shown}\n\nThis is not what was shown with revision ${cleanText(revision)}. Nothing was switched on. Look at it again.`)
  return change(request, row, true, columns)
}

async function findBinding(op: string, args: string[], revision: string | undefined, list: (agent?: string) => Promise<HostBindingList>): Promise<HostBindingRow> {
  const [agent, bindingId, extra] = args
  if (args.length === 0 && op === 'on' && revision !== undefined) {
    const [row, ...others] = (await list()).bindings.filter(r => r.revision === revision)
    if (others.length > 0) throw new Error(`More than one host binding has revision ${cleanText(revision)}. Nothing was switched on. Name the agent file and the binding.`)
    if (!row) throw new Error(`No host binding has revision ${cleanText(revision)} now: it changed, or the runtime was restarted. List them again.`)
    return row
  }
  if (!agent || bindingId === undefined || extra !== undefined) throw new Error(HOST_BINDINGS_HELP)
  const { bindings, unchecked } = await list(agent)
  if (unchecked.length > 0) throw new Error(`${cleanText(unchecked[0].filePath)} could not be checked: ${cleanText(unchecked[0].reason)}`)
  const named = bindings.filter(r => r.bindingId === bindingId)
  const [row, ...others] = named.filter(r => !r.unreadable)
  if (!row && named.length > 0) throw new Error(`"${cleanText(bindingId)}" is not readable, so it never runs and cannot be switched: ${cleanText(named[0].reason ?? '')}`)
  if (others.length > 0) throw new Error(`More than one host binding is called "${cleanText(bindingId)}" there. Nothing was changed. Name the agent file with its full path.`)
  if (!row) throw new Error(`Agent "${agent}" has no host binding "${bindingId}". List them with: adf host-bindings ${agent}`)
  return row
}

async function change(request: Request, row: HostBindingRow, allowed: boolean, columns: number): Promise<HostBindingsResult> {
  const { agentId, filePath, bindingId, revision } = row
  const body: HostBindingChange = { agentId, filePath, bindingId, allowed, ...(allowed && revision ? { revision } : {}) }
  const { binding } = await request('PUT', '/host-bindings', body) as { binding: HostBindingRow | null }
  return { data: { binding }, text: binding ? formatHostBinding(binding, columns) : `Host binding "${cleanText(bindingId)}" is off.` }
}
