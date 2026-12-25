import type {
  AgentConfig,
  BindOptions,
  StreamBindEndpoint,
  StreamBindingDeclaration,
  WsConnectionConfig,
} from '../types/adf-v02.types'
import { isCodeLoadingEnv, isSecretEnv } from './mcp-host-env'
import { writeOut } from './review-text'

/**
 * Stream bindings that run a program directly on the owner's computer (a
 * `process` endpoint with `isolation: 'host'`), described for the owner and
 * pinned for the owner's switch. Pure: used by the runtime, the terminal
 * clients and Studio.
 */

/** Options a binding gets when it does not set them. */
export const STREAM_BIND_DEFAULTS: Required<BindOptions> = {
  idle_timeout_ms: 0,
  max_duration_ms: 0,
  max_bytes: 0,
  flow_summary_interval_ms: 1000,
  close_a_on_b_close: true,
  close_b_on_a_close: true,
  queue_high_water_bytes: 4 * 1024 * 1024,
  drain_timeout_ms: 1000,
}

/** What to open: a declaration, or the input of a stream_bind call. */
export interface StreamBindRequest {
  a: StreamBindEndpoint
  b: StreamBindEndpoint
  bidirectional?: boolean
  reconnect?: boolean
  options?: BindOptions
}

/** What a WebSocket connection id stands for now. */
export interface StreamWsTarget {
  direction: 'inbound' | 'outbound'
  url: string | null
  did: string | null
}

/** Something about a path in a host command that the owner should know. */
export interface HostPathNote {
  what: 'program' | 'folder' | 'argument'
  path: string
  /** A place the agent can write, or may be able to. */
  place?: 'workspace' | 'agent_folder'
  /** Reached through a link: where it leads now. */
  linkTo?: string
  /** On another computer: not opened to check it. */
  remote?: true
}

/** What a host command leads to on this computer now. */
export interface HostProcessFacts {
  /** The real path of the folder it runs in. */
  folder: string
  /** The file the program name leads to; `searched`: found by its bare name. */
  program: { path: string; real: string; searched: boolean } | null
  /** Only for the description, and only when it was asked for. */
  notes?: HostPathNote[]
}

export interface HostBindingContext {
  resolveWs(connectionId: string): StreamWsTarget | null
  /** The absolute folder a command runs in; undefined is the runtime's own working folder. */
  resolveFolder(cwd: string | undefined): string
  /** Only where the files are at hand (the runtime): then the real paths are pinned too. */
  inspect?(command: readonly string[], cwd: string | undefined, withNotes: boolean): HostProcessFacts
}

export interface HostBindingDetail {
  label: string
  value: string
}

type ProcessEndpoint = Extract<StreamBindEndpoint, { kind: 'process' }>

/** Above these an agent file's bindings are not used: they are read at every check. */
const MAX_BINDINGS = 1000
const MAX_BINDING_CHARACTERS = 100_000

const plainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const quoted = (value: unknown): string => quoteArgument(typeof value === 'string' ? value.slice(0, 100) : typeof value)

/** Why one side of a binding cannot be used, or null. An agent file can hold anything. */
export function endpointProblem(endpoint: unknown, side: 'a' | 'b' = 'a'): string | null {
  if (!plainObject(endpoint)) return 'It must be an object with a kind.'
  const { kind, isolation, image, command, env, cwd, filter } = endpoint
  if (kind === 'ws') return typeof endpoint.connection_id === 'string' && endpoint.connection_id ? null : 'Its connection_id must be a text.'
  if (kind === 'tcp') {
    if (typeof endpoint.host !== 'string' || !endpoint.host) return 'Its host must be a text.'
    return Number.isInteger(endpoint.port) && (endpoint.port as number) >= 1 && (endpoint.port as number) <= 65535 ? null : 'Its port must be a number from 1 to 65535.'
  }
  if (kind === 'umbilical') {
    if (side === 'b') return 'umbilical can only be read, so it can only be side a.'
    return filter === undefined || (plainObject(filter) && (filter.event_types === undefined || texts(filter.event_types))) ? null : 'Its filter must be an object, with event_types as a list of texts.'
  }
  if (kind !== 'process') return `Its kind is ${quoted(kind)}. It must be process, tcp, ws or umbilical.`
  if (isolation !== 'host' && isolation !== 'container_shared' && isolation !== 'container_isolated') {
    return `Its isolation is ${quoted(isolation)}. It must be host, container_shared or container_isolated.`
  }
  if (!texts(command) || !command[0]) return 'Its command must be a list of texts that begins with a program.'
  if (cwd !== undefined && typeof cwd !== 'string') return 'Its cwd must be a text.'
  if (isolation === 'container_isolated' && (typeof image !== 'string' || !image)) return 'Its image must be a text.'
  if (env !== undefined && !(plainObject(env) && Object.values(env).every(value => ['string', 'number', 'boolean'].includes(typeof value)))) return 'Its env must be an object of texts.'
  const parts = [...command, cwd ?? '', ...Object.entries(env ?? {}).flat()]
  return parts.some(part => String(part).includes('\0')) ? 'It has a NUL character, so it cannot be started.' : null
}

function texts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(part => typeof part === 'string')
}

/** Why a request cannot be opened as it is written, or null. */
export function requestProblem(request: unknown): string | null {
  if (!plainObject(request)) return 'It is not an object.'
  for (const side of ['a', 'b'] as const) {
    const problem = request[side] === undefined ? 'It is missing.' : endpointProblem(request[side], side)
    if (problem) return `Side ${side}: ${problem}`
  }
  const { options } = request
  if (options !== undefined && options !== null) {
    if (!plainObject(options)) return 'Its options must be an object.'
    for (const [name, preset] of Object.entries(STREAM_BIND_DEFAULTS)) {
      if (options[name] !== undefined && typeof options[name] !== typeof preset) return `Its option ${name} must be a ${typeof preset}.`
    }
  }
  try {
    if (stableJson(request).length > MAX_BINDING_CHARACTERS) return `It is longer than ${MAX_BINDING_CHARACTERS} characters.`
  } catch {
    return 'It is nested too deeply.'
  }
  return null
}

/** An entry that is not used, and why. `name` is its id, or its place when it has none. */
export interface DamagedBinding {
  index: number
  name: string
  problem: string
}

export interface StreamBindingEntries {
  usable: StreamBindingDeclaration[]
  damaged: DamagedBinding[]
  /** Why none of them is used. */
  refused?: string
}

/** A file's `stream_bindings`: the entries that can be used, as they are in it, and why each other one is not. */
export function readStreamBindings(value: unknown): StreamBindingEntries {
  const entries: StreamBindingEntries = { usable: [], damaged: [] }
  if (value === undefined || value === null) return entries
  if (!Array.isArray(value)) return { ...entries, refused: 'Its stream_bindings is not a list, so none is used.' }
  if (value.length > MAX_BINDINGS) return { ...entries, refused: `It has ${value.length} stream bindings. With more than ${MAX_BINDINGS}, none is used.` }
  const ids = new Set<string>()
  value.forEach((entry: unknown, i) => {
    const id = plainObject(entry) && typeof entry.id === 'string' ? entry.id : ''
    const problem = ids.has(id) ? 'An entry before it has the same id. Only that one is used.'
      : requestProblem(entry) ?? (id ? null : 'It has no id.')
    if (id) ids.add(id)
    if (problem) entries.damaged.push({ index: i, name: id.slice(0, 200) || `Entry ${i + 1}`, problem })
    else entries.usable.push(entry as StreamBindingDeclaration)
  })
  return entries
}

export function isHostProcess(endpoint: StreamBindEndpoint | undefined): endpoint is ProcessEndpoint & { isolation: 'host' } {
  return endpoint?.kind === 'process' && endpoint.isolation === 'host'
}

export function usesHostProcess(request: Pick<StreamBindRequest, 'a' | 'b'> | null | undefined): boolean {
  return isHostProcess(request?.a) || isHostProcess(request?.b)
}

/**
 * Environment variables a host process may not get from an agent file: with
 * them the command no longer says what runs. ENV names a startup file of `sh`;
 * the shared list leaves it out, because servers use it for something else.
 */
function refusedEnv(endpoint: ProcessEndpoint): string[] {
  return Object.keys(endpoint.env ?? {}).filter(name => isCodeLoadingEnv(name) || /^env$/i.test(name))
}

const refusedEnvText = (names: string[]): string =>
  `${names.map(quoteArgument).join(', ')} can decide which code runs, so a host binding may not set ${names.length === 1 ? 'it' : 'them'}. Put it in the command instead.`

/** The live connection with this id, else the agent's configured one. */
export function resolveStreamWs(
  connectionId: string,
  live: StreamWsTarget | null | undefined,
  configured: readonly WsConnectionConfig[] | undefined,
): StreamWsTarget | null {
  if (live) return live
  const config = Array.isArray(configured) ? configured.find(c => c?.id === connectionId) : undefined
  return config && typeof config.url === 'string' ? { direction: 'outbound', url: config.url, did: typeof config.did === 'string' ? config.did : null } : null
}

/** The real paths a host process is started with. */
export interface HostStart {
  program: string
  folder: string
}

export interface PinnedHostBinding {
  content: string
  programs: Map<StreamBindEndpoint, HostStart>
}

/**
 * Everything that decides what runs and where the data goes, as one string:
 * both endpoints with every field, what each WebSocket id stands for, the
 * folder as an absolute path, the real paths of the folder and the program
 * (not the program's content), direction, reconnect and all options. Two
 * bindings are the same to the owner's switch exactly when these are equal.
 * It holds environment values: compare or digest it, never show or store it.
 * `programs` is what the content was made from, per end: a start uses these
 * paths and looks nothing up again.
 */
export function pinHostBinding(request: StreamBindRequest, context: HostBindingContext): PinnedHostBinding | { error: string } {
  const problem = requestProblem(request)
  if (problem) return { error: problem }
  const ends: unknown[] = []
  const programs = new Map<StreamBindEndpoint, HostStart>()
  for (const endpoint of [request.a, request.b]) {
    if (endpoint.kind === 'ws') {
      const target = context.resolveWs(endpoint.connection_id)
      if (!target) return { error: `WebSocket connection ${quoteArgument(endpoint.connection_id)} is not known, so where the data goes cannot be checked.` }
      ends.push({ ...endpoint, target })
    } else if (isHostProcess(endpoint)) {
      const refused = refusedEnv(endpoint)
      if (refused.length > 0) return { error: refusedEnvText(refused) }
      const facts = context.inspect?.(endpoint.command, endpoint.cwd, false)
      if (facts && !facts.program) return { error: `The program ${quoteArgument(endpoint.command[0] ?? '')} was not found on this computer.` }
      if (facts?.program) programs.set(endpoint, { program: facts.program.real, folder: facts.folder })
      ends.push({ ...endpoint, cwd: context.resolveFolder(endpoint.cwd), real: facts && { folder: facts.folder, program: facts.program?.real } })
    } else {
      ends.push(endpoint)
    }
  }
  return {
    content: stableJson({
      a: ends[0],
      b: ends[1],
      bidirectional: isBidirectional(request),
      reconnect: request.reconnect === true,
      options: { ...STREAM_BIND_DEFAULTS, ...definedOnly(request.options) },
    }),
    programs,
  }
}

/** The label of a detail that the owner should not miss. */
export const WARNING = 'Warning'

/** The environment values of a binding's processes, also the hidden ones: only for an owner who asks to see them. */
export function hostBindingEnvironment(request: Pick<StreamBindRequest, 'a' | 'b'>): HostBindingDetail[] {
  return [request.a, request.b].flatMap(endpoint => endpoint.kind === 'process'
    ? Object.entries(endpoint.env ?? {}).map(([name, value]) => ({ label: quoteArgument(name), value: quoteArgument(String(value)) }))
    : [])
}

/** How an owner who looks at the list sees a value that is hidden there. */
const LIST_REVEAL = 'shown with --show-env, or "Show environment values" in Studio'

/**
 * The binding in words, whole: nothing is shortened, and an invisible
 * character is written out. The value of a variable whose name looks like a
 * secret is not shown, and `reveal` says how to see it.
 */
export function describeHostBinding(request: StreamBindRequest, context: HostBindingContext, reveal = LIST_REVEAL): HostBindingDetail[] {
  const details: HostBindingDetail[] = []
  const both = isBidirectional(request)
  const ends = [['a', request.a, request.b], ['b', request.b, request.a]] as const
  for (const [end, endpoint, other] of ends) {
    if (!isHostProcess(endpoint)) continue
    const facts = context.inspect?.(endpoint.command, endpoint.cwd, true)
    details.push({ label: 'Command', value: commandText(endpoint.command) })
    if (facts && facts.program?.path !== endpoint.command[0]) details.push({ label: 'Program file', value: programText(facts.program) })
    details.push({
      label: 'Folder',
      value: quoteArgument(context.resolveFolder(endpoint.cwd)) + (endpoint.cwd === undefined ? ' (the runtime’s working folder)' : ''),
    })
    details.push(...environmentDetails('Environment', endpoint, reveal))
    const refused = refusedEnv(endpoint)
    if (refused.length > 0) details.push({ label: WARNING, value: refusedEnvText(refused) })
    for (const note of facts?.notes ?? []) details.push({ label: WARNING, value: noteText(note) })
    // With a program on both ends, the first end already says where the data goes.
    if (end === 'b' && isHostProcess(other)) continue
    details.push({
      label: both ? 'Sends to and reads from' : end === 'a' ? 'Sends to' : 'Reads from',
      value: endpointText(other, context),
    })
    if (other.kind === 'process') details.push(...environmentDetails('Environment in the container', other, reveal))
  }
  const limits = Object.entries(definedOnly(request.options)).filter(([key, value]) => STREAM_BIND_DEFAULTS[key as keyof BindOptions] !== value)
  if (limits.length > 0) details.push({ label: 'Options', value: limits.map(([key, value]) => `${writeOut(key)}=${writeOut(String(value))}`).join(', ') })
  if (request.reconnect === true) details.push({ label: 'Restarts', value: 'when it ends' })
  return details
}

export interface HostBindingListing {
  id: string
  request: StreamBindRequest
  details: HostBindingDetail[]
}

/**
 * A config's declared bindings that run a program on the owner's computer.
 * Without `context` it needs nothing but the config (an import review):
 * folders are shown as written, connections as the config names them.
 */
export function listHostBindings(
  config: Pick<AgentConfig, 'stream_bindings' | 'ws_connections'>,
  context: HostBindingContext = {
    resolveWs: id => resolveStreamWs(id, null, config.ws_connections),
    resolveFolder: cwd => cwd ?? '.',
  },
): HostBindingListing[] {
  return readStreamBindings(config.stream_bindings).usable.filter(usesHostProcess).map((declaration) => {
    const request = declaredRequest(declaration)
    return { id: declaration.id, request, details: describeHostBinding(request, context) }
  })
}

/** What a declaration opens. */
export function declaredRequest({ a, b, bidirectional, reconnect, options }: StreamBindingDeclaration): StreamBindRequest {
  return { a, b, bidirectional, reconnect, options }
}

/** In place of a secret value. A value that was replaced before stays as it is, so the number is that of the value. */
export function hiddenValue(value: unknown): string {
  const text = String(value)
  return isHiddenValue(text) ? text : `(hidden, ${[...text].length} characters)`
}

export const isHiddenValue = (text: string): boolean => /^\(hidden, \d+ characters\)$/.test(text)

/** JSON.stringify replacer: in `env` objects, values whose name looks like a secret are hidden. */
export function hideSecretEnv(key: string, value: unknown): unknown {
  return key === 'env' && value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([name, v]) => [name, isSecretEnv(name) ? hiddenValue(v) : v]))
    : value
}

/** The same input, with the values its processes get under names that look like a secret hidden. */
export function withoutSecretEnv(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const copy = { ...input as Record<string, unknown> }
  for (const end of ['a', 'b']) {
    const endpoint = copy[end] as { kind?: unknown; env?: unknown } | null | undefined
    if (endpoint && typeof endpoint === 'object' && endpoint.kind === 'process' && endpoint.env) copy[end] = { ...endpoint, env: hideSecretEnv('env', endpoint.env) }
  }
  return copy
}

/** A command with its arguments as one line. */
export function commandText(command: readonly string[]): string {
  return command.map(quoteArgument).join(' ')
}

/** With line breaks, tabs and invisible characters written out; quoted unless plain, so where one value ends and the next begins cannot be faked. */
export function quoteArgument(argument: string): string {
  if (/^[A-Za-z0-9_\-./\\:=@%+,~?&#]+$/.test(argument)) return argument
  return `"${writeOut(argument.replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t'))}"`
}

function environmentDetails(label: string, endpoint: ProcessEndpoint, reveal: string): HostBindingDetail[] {
  return Object.entries(endpoint.env ?? {}).map(([name, value]) => {
    const shown = isSecretEnv(name) ? `(hidden, ${[...String(value)].length} characters, the name looks like a secret; ${reveal})` : quoteArgument(String(value))
    return { label, value: `${quoteArgument(name)}=${shown}` }
  })
}

function endpointText(endpoint: StreamBindEndpoint, context: HostBindingContext): string {
  switch (endpoint.kind) {
    case 'tcp':
      return `TCP ${quoteArgument(endpoint.host)}:${endpoint.port}`
    case 'ws': {
      const target = context.resolveWs(endpoint.connection_id)
      const id = quoteArgument(endpoint.connection_id)
      if (!target) return `WebSocket connection ${id} (not known)`
      const who = target.did ? `, ${quoteArgument(target.did)}` : ''
      return target.url
        ? `WebSocket ${urlText(target.url)} (connection ${id}${who})`
        : `incoming WebSocket connection ${id}${who}`
    }
    case 'umbilical':
      return `this agent’s runtime events${endpoint.filter ? ` (filter ${writeOut(JSON.stringify(endpoint.filter))})` : ''}`
    case 'process': {
      const where = isHostProcess(endpoint)
        ? 'on this computer'
        : endpoint.isolation === 'container_shared' ? 'in the shared container' : `in a container from image ${quoteArgument(endpoint.image ?? '')}`
      const folder = isHostProcess(endpoint) || endpoint.cwd === undefined ? '' : `, folder ${quoteArgument(endpoint.cwd)}`
      return `${commandText(endpoint.command)} ${where}${folder}`
    }
  }
}

function programText(program: HostProcessFacts['program']): string {
  return program ? quoteArgument(program.path) + (program.searched ? ' (what this name leads to now)' : '') : 'not found'
}

function noteText({ what, path, place, linkTo, remote }: HostPathNote): string {
  const name = `${what === 'argument' ? 'The file in an argument' : `The ${what}`}, ${quoteArgument(path)},`
  if (remote) return `${name} is on another computer. It was not checked.`
  if (linkTo !== undefined) return `${name} is reached through a link. It leads to ${quoteArgument(linkTo)} now.`
  return place === 'workspace'
    ? `${name} is in the agent’s host workspace. The agent can change it, and so what runs.`
    : `${name} is in the folder of the agent file. An agent that can write there can change what runs.`
}

/** Userinfo, query and fragment can hold credentials: said to be there, not shown. */
function urlText(url: string): string {
  const [base] = url.split(/[?#]/)
  const shown = base.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\\]*@/i, '$1')
  return quoteArgument(shown) + (shown === url ? '' : ' (address has more parts, not shown)')
}

function isBidirectional(request: StreamBindRequest): boolean {
  return request.a.kind !== 'umbilical' && request.bidirectional === true
}

function definedOnly(options: BindOptions | undefined): Partial<BindOptions> {
  return Object.fromEntries(Object.entries(options ?? {}).filter(([, value]) => value !== undefined))
}

/** JSON with sorted keys and no undefined fields. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item === undefined ? null : item)).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}
