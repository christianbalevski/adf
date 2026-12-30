/**
 * What a tool call does, in words, with what it does it to: "Writing notes.md"
 * while it runs, "Wrote notes.md" once it is done.
 */

/** `writing`: the model still writes the call, so its input may be missing or cut. */
export type StepPhase = 'writing' | 'running' | 'done' | 'failed'

interface Label {
  /** Followed by the target. */
  verb: string
  /** The inputs that can name the target, the first one present wins. */
  target?: readonly string[]
  show?: (value: string) => string
  /** The whole text without a target. */
  bare: string
  /** The whole text while the model still writes the call, for a call whose input is the work. */
  writing?: string
  /** Other inputs that change the text. */
  also?: readonly string[]
  vary?: (input: Record<string, unknown>) => Variant
}

/** What a call's other inputs change: one tool can do several things, in several places. */
interface Variant {
  verb?: string
  bare?: string
  /** Names the target when no input at the top does. */
  target?: unknown
}

const TARGET_MAX = 48
const PLACE_MAX = 24
/** How much of a call's input is searched for its target. */
export const TARGET_SEARCH_CHARS = 4000

const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
const firstLine = (text: string): string => text.trim().split('\n', 1)[0]
/** Only the host: the rest of an address can hold a key. */
function host(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}
const nameOrHost = (value: string): string => (value.includes('://') ? host(value) : value)

const oneLine = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Where a file or command is. Any other name is a machine the owner added. */
const PLACES: Readonly<Record<string, string>> = { vfs: 'ADF', isolated: 'isolated container', shared: 'shared container', host: 'host' }
const place = (value: unknown): string => {
  const name = oneLine(value, PLACE_MAX)
  return pick(PLACES, name) ?? name
}

/** The place comes first, here and for a transfer, so a long command or path cannot push it out of the row. */
function runningIn({ target }: Record<string, unknown>): Variant {
  const name = place(target)
  if (!name) return {}
  return { verb: `Running ${target === 'isolated' || target === 'shared' ? 'in' : 'on'} ${name}:` }
}

function transferEnds({ from, to }: Record<string, unknown>): Variant {
  const [source, destination] = [place(from), place(to)]
  return source && destination ? { verb: `Transferring from ${source} to ${destination}:` } : {}
}

/** An input is whatever the model wrote, "constructor" and objects included. */
const pick = (words: Readonly<Record<string, string>>, key: unknown): string | undefined =>
  (typeof key === 'string' && Object.hasOwn(words, key) ? words[key] : undefined)

const FILE_VERBS: Readonly<Record<string, string>> = { edit: 'Editing', append: 'Appending to' }
const LOOP_VERBS: Readonly<Record<string, string>> = { create: 'Creating', get: 'Reading', update: 'Updating', delete: 'Deleting' }
const MESSAGE_CHANGES: Readonly<Record<string, string>> = {
  read: 'Marking messages as read', archived: 'Archiving messages', delete: 'Marking messages as deleted',
}

function loopAction({ action, config }: Record<string, unknown>): Variant {
  const verb = pick(LOOP_VERBS, action)
  if (!verb) return {}
  return { verb: `${verb} loop`, bare: `${verb} a loop`, target: (config as { name?: unknown } | undefined)?.name }
}

const LABELS: Readonly<Record<string, Label>> = {
  adf_shell: { verb: 'Running in ADF shell:', target: ['command'], show: firstLine, bare: 'Running an ADF shell command', writing: 'Writing an ADF shell command' },
  compute_exec: { verb: 'Running in compute:', target: ['command'], show: firstLine, bare: 'Running a compute command', writing: 'Writing a compute command', vary: runningIn },
  agent_discover: { verb: 'Looking for', bare: 'Looking for agents' },
  ask: { verb: 'Asking', bare: 'Asking a question', writing: 'Writing a question' },
  chat_info: { verb: 'Reading', bare: 'Reading chat details' },
  db_execute: { verb: 'Modifying', bare: 'Modifying the db', writing: 'Writing a db change' },
  db_query: { verb: 'Querying', bare: 'Querying the db', writing: 'Writing a db query' },
  fs_delete: { verb: 'Deleting', target: ['path'], show: fileName, bare: 'Deleting a file' },
  fs_list: { verb: 'Listing', target: ['prefix'], bare: 'Listing files' },
  fs_read: { verb: 'Reading', target: ['path'], show: fileName, bare: 'Reading a file' },
  fs_transfer: { verb: 'Transferring', target: ['path'], show: fileName, bare: 'Transferring files', also: ['from', 'to'], vary: transferEnds },
  fs_write: { verb: 'Writing', target: ['path'], show: fileName, bare: 'Writing a file', also: ['mode'], vary: ({ mode }) => ({ verb: pick(FILE_VERBS, mode) }) },
  loop_clear: { verb: 'Clearing', bare: 'Clearing the conversation' },
  loop_compact: { verb: 'Compacting', bare: 'Compacting' },
  loop_list: { verb: 'Listing', bare: 'Listing loops' },
  loop_manage: { verb: 'Managing loop', target: ['name'], bare: 'Managing a loop', also: ['action'], vary: loopAction },
  loop_send: { verb: 'Messaging loop', target: ['to_loop'], bare: 'Messaging a loop' },
  mcp_install: { verb: 'Installing', target: ['package', 'name', 'url'], show: nameOrHost, bare: 'Installing an MCP server' },
  mcp_restart: { verb: 'Restarting', target: ['name'], bare: 'Restarting an MCP server' },
  mcp_uninstall: { verb: 'Removing', target: ['name'], bare: 'Removing an MCP server' },
  msg_delete: { verb: 'Deleting', bare: 'Deleting messages' },
  msg_list: { verb: 'Checking', bare: 'Checking messages' },
  msg_read: { verb: 'Reading', bare: 'Reading messages' },
  msg_send: { verb: 'Sending message to', target: ['recipient'], bare: 'Sending message', writing: 'Writing a message' },
  msg_update: { verb: 'Updating', bare: 'Updating messages', vary: ({ status }) => ({ bare: pick(MESSAGE_CHANGES, status) }) },
  npm_install: { verb: 'Installing', target: ['name'], bare: 'Installing a package' },
  npm_uninstall: { verb: 'Removing', target: ['name'], bare: 'Removing a package' },
  say: { verb: 'Writing', bare: 'Writing' },
  stream_bind: { verb: 'Binding', bare: 'Binding a stream' },
  stream_bindings: { verb: 'Listing', bare: 'Listing streams' },
  stream_unbind: { verb: 'Unbinding', bare: 'Unbinding a stream' },
  sys_code: { verb: 'Running', bare: 'Running code in sandbox', writing: 'Writing code' },
  sys_create_adf: { verb: 'Creating agent', target: ['name'], bare: 'Creating an agent' },
  sys_delete_meta: { verb: 'Deleting meta', target: ['key'], bare: 'Deleting metadata' },
  sys_delete_timer: { verb: 'Deleting', bare: 'Deleting a timer' },
  sys_fetch: { verb: 'Fetching', target: ['url'], show: host, bare: 'Fetching a page' },
  sys_get_config: { verb: 'Reading', bare: 'Reading settings' },
  sys_get_meta: { verb: 'Reading meta', target: ['key'], bare: 'Reading metadata' },
  sys_lambda: { verb: 'Calling', target: ['source'], show: fileName, bare: 'Calling a function' },
  sys_list_timers: { verb: 'Listing', bare: 'Listing timers' },
  sys_set_meta: { verb: 'Setting meta', target: ['key'], bare: 'Setting metadata' },
  sys_set_state: { verb: 'Setting state to', target: ['state'], bare: 'Setting state' },
  sys_set_timer: { verb: 'Setting', bare: 'Setting a timer' },
  sys_update_config: { verb: 'Changing setting', target: ['path'], bare: 'Changing settings' },
  ws_connect: { verb: 'Connecting to', target: ['id', 'url'], show: nameOrHost, bare: 'Connecting' },
  ws_connections: { verb: 'Listing', bare: 'Listing connections' },
  ws_disconnect: { verb: 'Disconnecting from', target: ['id', 'connection_id'], bare: 'Disconnecting' },
  ws_send: { verb: 'Sending', bare: 'Sending data' },
}

/** The first word of every label: once done, and after "Failed to". */
const FORMS: Readonly<Record<string, readonly [done: string, base: string]>> = {
  Appending: ['Appended', 'append'], Archiving: ['Archived', 'archive'], Asking: ['Asked', 'ask'], Binding: ['Bound', 'bind'],
  Calling: ['Called', 'call'], Changing: ['Changed', 'change'], Checking: ['Checked', 'check'], Clearing: ['Cleared', 'clear'],
  Compacting: ['Compacted', 'compact'], Connecting: ['Connected', 'connect'], Creating: ['Created', 'create'],
  Deleting: ['Deleted', 'delete'], Disconnecting: ['Disconnected', 'disconnect'], Editing: ['Edited', 'edit'],
  Fetching: ['Fetched', 'fetch'], Installing: ['Installed', 'install'], Listing: ['Listed', 'list'], Looking: ['Looked', 'look'],
  Managing: ['Managed', 'manage'], Marking: ['Marked', 'mark'], Messaging: ['Messaged', 'message'],
  Modifying: ['Modified', 'modify'], Querying: ['Queried', 'query'], Reading: ['Read', 'read'], Removing: ['Removed', 'remove'],
  Restarting: ['Restarted', 'restart'], Running: ['Ran', 'run'], Sending: ['Sent', 'send'], Setting: ['Set', 'set'],
  Transferring: ['Transferred', 'transfer'], Unbinding: ['Unbound', 'unbind'], Updating: ['Updated', 'update'],
  Writing: ['Wrote', 'write'],
}

function inPhase(text: string, phase: StepPhase): string {
  if (phase !== 'done' && phase !== 'failed') return text
  return text.replace(/^\w+/, (word) => {
    const [done, base] = FORMS[word] ?? [word, word]
    return phase === 'done' ? done : `Failed to ${base}`
  })
}

export function hasStepLabel(tool: string): boolean {
  return Object.hasOwn(LABELS, tool)
}

const labelOf = (tool: string): Label | undefined => (hasStepLabel(tool) ? LABELS[tool] : undefined)

const recordOf = (input: unknown): Record<string, unknown> =>
  (input && typeof input === 'object' ? input as Record<string, unknown> : {})

function targetOf({ target = [], show }: Label, input: Record<string, unknown>): string {
  for (const key of target) {
    const value = input[key]
    const text = typeof value === 'string' ? oneLine(show ? show(value) : value, TARGET_MAX) : ''
    if (text) return text
  }
  return ''
}

/** `target`: how to write the target, when the call names one. Default: short, a file without its folder. */
export function toolStepLabel(tool: string, input?: unknown, phase: StepPhase = 'running', target?: string): string {
  const label = labelOf(tool)
  // An MCP server's tool, or one the owner added: what it does is not known here.
  if (!label) return phase === 'failed' ? `${tool} failed` : tool
  if (phase === 'writing' && label.writing) return label.writing
  const record = recordOf(input)
  const varied = label.vary?.(record) ?? {}
  const named = targetOf(label, record)
  const text = (named && target) || named || oneLine(varied.target, TARGET_MAX)
  return inPhase(text ? `${varied.verb ?? label.verb} ${text}` : varied.bare ?? label.bare, phase)
}

/**
 * Where a finished command ran, which only its result tells when the agent
 * left it out to use its default. Goes with the input as `target`.
 */
export function ranOn(tool: string, input: unknown, result: string | undefined): string | undefined {
  if (tool !== 'compute_exec' || !result || recordOf(input).target) return undefined
  // The result starts with it; the output that follows can be long or cut.
  return /^\{"target":"([^"\\]+)"/.exec(result)?.[1]
}

const LEADING_VALUE = /\s*[{,]\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*"|(?:-?\d[\d.eE+-]*|true|false|null)(?=\s*[,}]))/y

/**
 * The inputs the label of an unfinished call needs, once the JSON written so
 * far names its target; null before that. Reads up to the first list or object.
 */
export function writtenTarget(tool: string, json: string): Record<string, unknown> | null {
  const label = labelOf(tool)
  if (!label?.target || label.writing) return null
  const input: Record<string, unknown> = {}
  LEADING_VALUE.lastIndex = 0
  for (let found = LEADING_VALUE.exec(json); found; found = LEADING_VALUE.exec(json)) {
    try {
      const key = JSON.parse(found[1]) as string
      if (label.also?.includes(key) || label.target.includes(key)) input[key] = JSON.parse(found[2])
    } catch {
      return null
    }
    if (targetOf(label, input)) return input
  }
  return null
}
