/**
 * Limited access: the owner's one-time change to an agent's file that sets the
 * gates and limits ADF has. It is no mode: nothing enforces it afterwards, and
 * the owner changes single settings later as usual.
 */
import { DEFAULT_TOOLS, type AgentConfig, type CodeExecutionConfig, type StreamBindConfig, type ToolDeclaration } from '../types/adf-v02.types'
import type { AgentConfigSummary } from '../types/ipc.types'
import { shownMcpUrl } from './mcp-config'
import { restrictedMethods } from './tool-declarations'
import { cleanText, shownList } from './review-text'

export const LIMITED_ACCESS = 'Limited access'

/**
 * Built-in tools that reach outside the agent, or change what it may do. Not
 * ws_send: it only uses a connection that ws_connect opened with approval, or
 * one that came in. A new built-in tool belongs here or in the test's list.
 */
export const LIMITED_TOOLS: readonly string[] = [
  'compute_exec', 'fs_transfer', 'stream_bind', 'sys_update_config', 'sys_create_adf',
  'mcp_install', 'mcp_restart', 'mcp_uninstall', 'npm_install', 'npm_uninstall',
  'sys_fetch', 'ws_connect', 'msg_send',
]

/** Code methods that resolve held calls, or read and use the agent's identity. */
export const LIMITED_METHODS: readonly string[] = ['task_resolve', 'get_identity', 'set_identity', 'attestation_issue']

/** Every switch of stream_bind. */
const STREAM_BIND_OFF: Record<Exclude<keyof StreamBindConfig, 'tcp_allowlist'>, false> = {
  host_process_bind: false, container_shared_bind: false, container_isolated_bind: false, allow_tcp_bind: false,
}

export interface LimitedAccessInput {
  /** Files whose code is authorized. */
  authorizedFiles: readonly string[]
  /** Tool calls the file holds that did not finish. */
  openTasks: number
  /** Names of the MCP servers in the owner's settings: those decide where such a server runs. */
  registeredServers: readonly string[]
  /** The agent's own compute settings give it a container of its own. */
  ownContainer: boolean
  /** It has a network limit: its container is its own then too, and no remote MCP server is contacted. */
  networkLimit: boolean
}

export interface LimitedAccess {
  config: AgentConfig
  /** What it changes, one plain sentence each; empty when nothing is left to limit. */
  changes: string[]
  /** What reaches outside all the same, because no setting covers it. */
  remaining: string[]
}

// The config is somebody else's file: a value may be missing or of another type.
const isMcpTool = (name: unknown): boolean => typeof name === 'string' && name.startsWith('mcp_') && !LIMITED_TOOLS.includes(name)
const textOr = (value: unknown, none: string): string => (typeof value === 'string' && value ? value : none)
const nameOf = (server: { name?: unknown }): string => textOr(server.name, 'unnamed')
const NAMED_AT_ONCE = 10
/** The first ones, and how many more. */
export const listed = (values: readonly string[]): string => {
  const more = values.length - NAMED_AT_ONCE
  return `${shownList([...values]).slice(0, NAMED_AT_ONCE).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}
/** What limited access and a claim both change. */
export const deauthorizedText = (files: readonly string[]): string => `Code no longer authorized: ${listed(files)}`
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** The config with limited access. Clearing the authorizations and the held calls is the caller's (limitWorkspaceAccess). */
export function limitAccess(before: AgentConfig, input: LimitedAccessInput): LimitedAccess {
  const config = structuredClone(before)
  const changes: string[] = []
  const remaining: string[] = []

  if (input.authorizedFiles.length > 0) changes.push(deauthorizedText(input.authorizedFiles))
  if (input.openTasks > 0) changes.push(`${count(input.openTasks, 'unfinished tool call')} in the file cancelled`)
  limitTools(config, changes)
  limitServers(config, input, changes, remaining)
  limitHost(config, changes)
  limitConnections(config, changes)
  limitCode(config, changes)
  return { config, changes, remaining }
}

function limitTools(config: AgentConfig, changes: string[]): void {
  const tools: ToolDeclaration[] = [...(config.tools ?? [])]
  // A missing default comes back with its default flags when the file is read.
  for (const tool of DEFAULT_TOOLS) {
    if (LIMITED_TOOLS.includes(tool.name) && !tools.some((t) => t.name === tool.name)) tools.push({ ...tool })
  }
  const asks = new Set<string>()
  config.tools = tools.map((tool) => {
    if (!LIMITED_TOOLS.includes(tool.name) && !isMcpTool(tool.name)) return tool
    if (tool.restricted !== true) asks.add(tool.name)
    return { ...tool, restricted: true }
  })
  const own = [...asks].filter((name) => !isMcpTool(name))
  const mcp = asks.size - own.length
  if (own.length > 0) changes.push(`Need your approval for each call: ${own.join(', ')}`)
  if (mcp > 0) changes.push(`${count(mcp, 'MCP tool')} ${mcp === 1 ? 'needs' : 'need'} your approval for each call`)
  // Locked, so that one answer cannot approve every later change of the config.
  if (config.tools.some((t) => t.name === 'sys_update_config' && t.locked !== true)) {
    config.tools = config.tools.map((t) => (t.name === 'sys_update_config' ? { ...t, locked: true } : t))
    changes.push('Changes to its own config: no "Always approve" (sys_update_config is locked)')
  }
}

/** The address of a remote server with its whole host: only a long path is shortened. */
function remoteAddress(url: string | undefined): string {
  const shown = shownMcpUrl(url)
  const host = /^[^:/]+:\/\/[^/]*/.exec(shown)?.[0] ?? ''
  const path = [...shown.slice(host.length)]
  const text = cleanText(host + (path.length > 60 ? [...path.slice(0, 30), '…', ...path.slice(-29)].join('') : path.join('')))
  return /[,()[\]"]/.test(text) && host ? JSON.stringify(text) : text
}

function limitServers(config: AgentConfig, input: LimitedAccessInput, changes: string[], remaining: string[]): void {
  if (!config.mcp || typeof config.mcp !== 'object') return
  if (config.mcp.new_tools_restricted === false) {
    config.mcp.new_tools_restricted = true
    changes.push('Tools of MCP servers added later need your approval')
  }
  const servers = Array.isArray(config.mcp.servers) ? config.mcp.servers : []
  const moved: string[] = []
  const fromSettings: string[] = []
  // A server without a location runs in the container of its own that the agent
  // has. Under a network limit, one with a location does not start at all.
  const place = input.ownContainer || input.networkLimit ? undefined : 'shared' as const
  const limited = servers.map((server) => {
    if (!server || typeof server !== 'object' || server.transport === 'http') return server
    const { host_requested, run_location, ...rest } = server
    const to = run_location === 'shared' ? run_location : place
    if (to === run_location && host_requested === undefined) return server
    // The entry in Settings decides while there is one.
    ;(input.registeredServers.includes(server.name) ? fromSettings : moved).push(nameOf(server))
    return { ...rest, ...(to ? { run_location: to } : {}) }
  })
  if (moved.length + fromSettings.length > 0) config.mcp.servers = limited
  // Without a location the network limit is what keeps it in one (see `remaining`).
  if (moved.length > 0) changes.push(`${input.networkLimit && !input.ownContainer ? 'Run' : 'Always run'} in a container, not on this computer: MCP ${moved.length === 1 ? 'server' : 'servers'} ${listed(moved)}`)
  if (fromSettings.length > 0) changes.push(`If you remove ${fromSettings.length === 1 ? 'it' : 'them'} from Settings, run in a container: MCP ${fromSettings.length === 1 ? 'server' : 'servers'} ${listed(fromSettings)}`)

  const own = servers.filter((server) => server && typeof server === 'object' && !input.registeredServers.includes(server.name))
  if (input.networkLimit) {
    const local = servers.filter((server) => server && typeof server === 'object' && server.transport !== 'http')
    if (local.length > 0 && !input.ownContainer) remaining.push(`Without the network limit, Settings > Compute decides where MCP ${local.length === 1 ? 'server' : 'servers'} ${listed(local.map(nameOf))} ${local.length === 1 ? 'runs' : 'run'}`)
    return
  }
  const remote = own.filter((server) => server.transport === 'http')
  for (const [i, name] of shownList(remote.map(nameOf)).slice(0, NAMED_AT_ONCE).entries()) {
    remaining.push(`Still connects at each start: MCP server ${name} (${remoteAddress(remote[i].url)})`)
  }
  if (remote.length > NAMED_AT_ONCE) remaining.push(`Still connect at each start: ${remote.length - NAMED_AT_ONCE} more MCP servers`)
}

function limitHost(config: AgentConfig, changes: string[]): void {
  const { compute, stream_bind: bind } = config
  if (compute) {
    const { host_access, target, default_target, allowed_targets } = compute
    const lists = Array.isArray(allowed_targets) && allowed_targets.includes('host')
    if (host_access || target === 'host' || default_target === 'host' || lists) {
      compute.host_access = false
      if (target === 'host') delete compute.target
      if (default_target === 'host') delete compute.default_target
      const rest = lists ? allowed_targets.filter((id) => id !== 'host') : []
      if (rest.length > 0) compute.allowed_targets = rest
      // Nothing left: the containers every agent has. `target` counts only without
      // a list, so with the list goes what it had no say in.
      const none = lists ? rest.length === 0 : target === 'host' && allowed_targets === undefined
      if (lists && none) {
        delete compute.allowed_targets
        delete compute.target
        if (compute.default_target !== 'isolated' && compute.default_target !== 'shared') delete compute.default_target
      }
      changes.push(none ? 'No access to this computer: its commands run in the containers every agent has' : 'No access to this computer')
    }
  }
  if (bind && Object.keys(STREAM_BIND_OFF).some((key) => bind[key as keyof typeof STREAM_BIND_OFF])) {
    Object.assign(bind, STREAM_BIND_OFF)
    changes.push('stream_bind starts no programs and opens no TCP connections')
  }
}

function limitConnections(config: AgentConfig, changes: string[]): void {
  const sockets = (config.ws_connections ?? []).filter((c) => c?.enabled)
  for (const socket of sockets) socket.enabled = false
  if (sockets.length > 0) changes.push(`WebSocket ${sockets.length === 1 ? 'connection' : 'connections'} off: ${listed(sockets.map((s) => textOr(s.url, 'no address')))}`)
  const adapters = Object.entries(config.adapters ?? {}).filter(([, adapter]) => adapter?.enabled)
  for (const [, adapter] of adapters) adapter.enabled = false
  if (adapters.length > 0) changes.push(`${adapters.length === 1 ? 'Channel' : 'Channels'} off: ${listed(adapters.map(([name]) => name))}`)
  if (config.security?.allow_local_fetch) {
    config.security.allow_local_fetch = false
    changes.push('No requests to addresses in your local network')
  }
}

function limitCode(config: AgentConfig, changes: string[]): void {
  // As the middleware executor reads it: only a missing value counts as on.
  if (config.security && !(config.security.require_middleware_authorization ?? true)) {
    config.security.require_middleware_authorization = true
    changes.push('Middleware runs only from code you authorized')
  }
  const methods: unknown = restrictedMethods(config)
  const held: string[] = Array.isArray(methods) ? methods : []
  const missing = LIMITED_METHODS.filter((method) => !held.includes(method))
  if (missing.length > 0) {
    config.code_execution = { ...config.code_execution, restricted_methods: [...held, ...missing] } as CodeExecutionConfig
    changes.push(`Only for code you authorized: ${missing.join(', ')}`)
  }
}

/** The authorized code of a file, for its review: which files, what they may do, and what limited access does to them. Null when there is none. `all`: also those after the first ones. */
export function authorizedCodeText(files: readonly string[] | undefined, all = false): { files: string[]; more: number; note: string } | null {
  if (!files || files.length === 0) return null
  const names = shownList([...files])
  const shown = all ? names : names.slice(0, NAMED_AT_ONCE)
  return {
    files: shown,
    more: names.length - shown.length,
    note: `Code in ${files.length === 1 ? 'this file' : 'these files'} can use tools without asking you, including the ones that need your approval. ${LIMITED_ACCESS} removes this authorization; accepting the agent as it is keeps it.`,
  }
}

/** The same as the lines a terminal review shows. */
export function authorizedCodeLines(files: readonly string[] | undefined, all = false): string[] {
  const code = authorizedCodeText(files, all)
  if (!code) return []
  if (all) return ['Authorized code:', ...code.files.map((file) => `  ${file}`), code.note]
  return [`Authorized code: ${code.files.join(', ')}${code.more > 0 ? ` and ${code.more} more` : ''}`, code.note]
}

/** How many there are, for a place that is always on screen. */
export const authorizedCodeCount = (files: readonly string[] | undefined): string | null =>
  files?.length ? `Authorized code: ${count(files.length, 'file')}` : null

/** Preselected for an agent of someone else, offered for the owner's own. Null when the daemon does not know limited access. */
export function limitedAccessChoice(summary: Pick<AgentConfigSummary, 'identity' | 'limitedAccess'>): { preselected: boolean; changes: string[]; remaining: string[] } | null {
  return summary.limitedAccess ? { preselected: summary.identity?.needsClaim === true, ...summary.limitedAccess } : null
}

/** For the review of a file that changed: the owner's choice was for the file they saw. Null when they had kept the preselection. */
export function choiceResetText(seen: Pick<AgentConfigSummary, 'identity' | 'limitedAccess'>, chosen: boolean): string | null {
  const choice = limitedAccessChoice(seen)
  return choice && choice.preselected !== chosen ? `Your choice of ${LIMITED_ACCESS.toLowerCase()} was for the earlier file and was reset.` : null
}

export const NOTHING_TO_LIMIT = 'Nothing to change: the agent already has limited access.'
const note = (where: string): string => `A one-time change to the agent's settings. You can change each one later${where}. Code you did not authorize cannot use tools that need your approval.`
/** What the owner can expect of it, in Studio. */
export const LIMITED_ACCESS_NOTE = note('')
/** The same in the terminal app and the CLI, which cannot change every one of them. */
export const TERMINAL_LIMITED_ACCESS_NOTE = note(' in ADF Studio or with PUT /agents/:id/config')
export const NOT_REVIEWED_TEXT = 'This agent is not reviewed yet. Its review offers limited access.'
/** For a client that is newer than its daemon. */
export const OLDER_RUNTIME_TEXT = 'This runtime is older: it does not show which code is authorized, and it does not offer limited access. Update it for both.'
