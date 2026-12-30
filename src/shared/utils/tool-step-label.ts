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
}

const TARGET_MAX = 48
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

const COMMAND: Label = { verb: 'Running', target: ['command'], show: firstLine, bare: 'Running a command', writing: 'Writing a command' }

const LABELS: Readonly<Record<string, Label>> = {
  adf_shell: COMMAND,
  compute_exec: COMMAND,
  agent_discover: { verb: 'Looking for', bare: 'Looking for agents' },
  ask: { verb: 'Asking', bare: 'Asking a question', writing: 'Writing a question' },
  chat_info: { verb: 'Reading', bare: 'Reading chat details' },
  db_execute: { verb: 'Changing', bare: 'Changing the database', writing: 'Writing a query' },
  db_query: { verb: 'Reading', bare: 'Reading the database', writing: 'Writing a query' },
  fs_delete: { verb: 'Deleting', target: ['path'], show: fileName, bare: 'Deleting a file' },
  fs_list: { verb: 'Listing', target: ['prefix'], bare: 'Listing files' },
  fs_read: { verb: 'Reading', target: ['path'], show: fileName, bare: 'Reading a file' },
  fs_transfer: { verb: 'Copying', target: ['path'], show: fileName, bare: 'Copying files' },
  fs_write: { verb: 'Writing', target: ['path'], show: fileName, bare: 'Writing a file' },
  loop_clear: { verb: 'Clearing', bare: 'Clearing the conversation' },
  loop_compact: { verb: 'Compacting', bare: 'Compacting' },
  loop_list: { verb: 'Listing', bare: 'Listing loops' },
  loop_manage: { verb: 'Managing loop', target: ['name'], bare: 'Managing loops' },
  loop_send: { verb: 'Messaging loop', target: ['to_loop'], bare: 'Messaging a loop' },
  mcp_install: { verb: 'Installing', target: ['package', 'name', 'url'], show: nameOrHost, bare: 'Installing an MCP server' },
  mcp_restart: { verb: 'Restarting', target: ['name'], bare: 'Restarting an MCP server' },
  mcp_uninstall: { verb: 'Removing', target: ['name'], bare: 'Removing an MCP server' },
  msg_delete: { verb: 'Deleting', bare: 'Deleting messages' },
  msg_list: { verb: 'Checking', bare: 'Checking messages' },
  msg_read: { verb: 'Reading', bare: 'Reading messages' },
  msg_send: { verb: 'Messaging', target: ['recipient'], bare: 'Writing a message' },
  msg_update: { verb: 'Updating', bare: 'Updating messages' },
  npm_install: { verb: 'Installing', target: ['name'], bare: 'Installing a package' },
  npm_uninstall: { verb: 'Removing', target: ['name'], bare: 'Removing a package' },
  say: { verb: 'Writing', bare: 'Writing' },
  stream_bind: { verb: 'Connecting', bare: 'Connecting a stream' },
  stream_bindings: { verb: 'Listing', bare: 'Listing streams' },
  stream_unbind: { verb: 'Disconnecting', bare: 'Disconnecting a stream' },
  sys_code: { verb: 'Running', bare: 'Running code', writing: 'Writing code' },
  sys_create_adf: { verb: 'Creating', target: ['name'], bare: 'Creating an agent' },
  sys_delete_meta: { verb: 'Deleting', target: ['key'], bare: 'Deleting metadata' },
  sys_delete_timer: { verb: 'Deleting', bare: 'Deleting a timer' },
  sys_fetch: { verb: 'Fetching', target: ['url'], show: host, bare: 'Fetching a page' },
  sys_get_config: { verb: 'Reading', bare: 'Reading settings' },
  sys_get_meta: { verb: 'Reading', target: ['key'], bare: 'Reading metadata' },
  sys_lambda: { verb: 'Running', target: ['source'], show: fileName, bare: 'Running a function' },
  sys_list_timers: { verb: 'Listing', bare: 'Listing timers' },
  sys_set_meta: { verb: 'Setting', target: ['key'], bare: 'Setting metadata' },
  sys_set_state: { verb: 'Changing', bare: 'Changing state' },
  sys_set_timer: { verb: 'Setting', bare: 'Setting a timer' },
  sys_update_config: { verb: 'Changing', target: ['path'], bare: 'Changing settings' },
  ws_connect: { verb: 'Connecting to', target: ['id', 'url'], show: nameOrHost, bare: 'Connecting' },
  ws_connections: { verb: 'Listing', bare: 'Listing connections' },
  ws_disconnect: { verb: 'Disconnecting', target: ['id', 'connection_id'], bare: 'Disconnecting' },
  ws_send: { verb: 'Sending', bare: 'Sending data' },
}

/** The first word of every label: once done, and after "Failed to". */
const FORMS: Readonly<Record<string, readonly [done: string, base: string]>> = {
  Asking: ['Asked', 'ask'], Changing: ['Changed', 'change'], Checking: ['Checked', 'check'], Clearing: ['Cleared', 'clear'],
  Compacting: ['Compacted', 'compact'], Connecting: ['Connected', 'connect'], Copying: ['Copied', 'copy'],
  Creating: ['Created', 'create'], Deleting: ['Deleted', 'delete'], Disconnecting: ['Disconnected', 'disconnect'],
  Editing: ['Edited', 'edit'], Fetching: ['Fetched', 'fetch'], Installing: ['Installed', 'install'], Listing: ['Listed', 'list'],
  Looking: ['Looked', 'look'], Managing: ['Managed', 'manage'], Messaging: ['Messaged', 'message'], Reading: ['Read', 'read'],
  Removing: ['Removed', 'remove'], Restarting: ['Restarted', 'restart'], Running: ['Ran', 'run'], Sending: ['Sent', 'send'],
  Setting: ['Set', 'set'], Updating: ['Updated', 'update'], Writing: ['Wrote', 'write'],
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

function targetOf({ target = [], show }: Label, input: unknown): string {
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  for (const key of target) {
    const value = record[key]
    if (typeof value !== 'string') continue
    const text = (show ? show(value) : value).replace(/\s+/g, ' ').trim()
    if (text) return text.length > TARGET_MAX ? `${text.slice(0, TARGET_MAX - 1)}…` : text
  }
  return ''
}

/** `target`: how to write the target, when the call names one. Default: short, a file without its folder. */
export function toolStepLabel(tool: string, input?: unknown, phase: StepPhase = 'running', target?: string): string {
  const label = labelOf(tool)
  // An MCP server's tool, or one the owner added: what it does is not known here.
  if (!label) return phase === 'failed' ? `${tool} failed` : tool
  if (phase === 'writing' && label.writing) return label.writing
  const named = targetOf(label, input)
  if (!named) return inPhase(label.bare, phase)
  const verb = tool === 'fs_write' && (input as Record<string, unknown>).mode === 'edit' ? 'Editing' : label.verb
  return inPhase(`${verb} ${target || named}`, phase)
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
      if (key === 'mode' || label.target.includes(key)) input[key] = JSON.parse(found[2])
    } catch {
      return null
    }
    if (targetOf(label, input)) return input
  }
  return null
}
