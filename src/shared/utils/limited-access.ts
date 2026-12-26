/**
 * Limited access: the owner's one-time change to an agent's file that sets the
 * gates and limits ADF has. It is no mode: nothing enforces it afterwards, and
 * the owner changes single settings later as usual.
 */
import { DEFAULT_TOOLS, type AgentConfig, type CodeExecutionConfig, type ToolDeclaration } from '../types/adf-v02.types'
import type { AgentConfigSummary } from '../types/ipc.types'
import { restrictedMethods } from './tool-declarations'
import { shownList, shownText } from './review-text'

export const LIMITED_ACCESS = 'Limited access'

/** Built-in tools that reach outside the agent or change what it may do. */
export const LIMITED_TOOLS: readonly string[] = [
  'compute_exec', 'fs_transfer', 'stream_bind', 'sys_update_config', 'sys_create_adf',
  'mcp_install', 'mcp_restart', 'mcp_uninstall', 'npm_install', 'npm_uninstall',
  'sys_fetch', 'ws_connect', 'msg_send',
]

/** Code methods that resolve held calls, or read and use the agent's identity. */
export const LIMITED_METHODS: readonly string[] = ['task_resolve', 'get_identity', 'set_identity', 'attestation_issue']

export interface LimitedAccessInput {
  /** Files whose code is authorized. */
  authorizedFiles: readonly string[]
  /** Tool calls the file holds that did not finish. */
  openTasks: number
  /** Names of the MCP servers in the owner's settings: those decide where such a server runs. */
  registeredServers: readonly string[]
  /** The agent has a container of its own. */
  ownContainer: boolean
}

export interface LimitedAccess {
  config: AgentConfig
  /** What it changes, one plain sentence each; empty when nothing is left to limit. */
  changes: string[]
}

const isMcpTool = (name: string): boolean => name.startsWith('mcp_') && !LIMITED_TOOLS.includes(name)
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** The config with limited access. Clearing the authorizations and the held calls is the caller's (limitWorkspaceAccess). */
export function limitAccess(before: AgentConfig, input: LimitedAccessInput): LimitedAccess {
  const config = structuredClone(before)
  const changes: string[] = []

  if (input.authorizedFiles.length > 0) changes.push(`Code no longer authorized: ${shownList([...input.authorizedFiles]).join(', ')}`)
  if (input.openTasks > 0) changes.push(`${count(input.openTasks, 'unfinished tool call')} in the file cancelled`)
  limitTools(config, changes)
  limitServers(config, input, changes)
  limitHost(config, changes)
  limitConnections(config, changes)
  limitCode(config, changes)
  return { config, changes }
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

function limitServers(config: AgentConfig, input: LimitedAccessInput, changes: string[]): void {
  if (!config.mcp) return
  if (config.mcp.new_tools_restricted === false) {
    config.mcp.new_tools_restricted = true
    changes.push('Tools of MCP servers added later need your approval')
  }
  const moved: string[] = []
  config.mcp.servers = (config.mcp.servers ?? []).map((server) => {
    if (server.transport === 'http' || input.registeredServers.includes(server.name)) return server
    const { host_requested, run_location, ...rest } = server
    // Its own container is where a server without a location runs then.
    const place = run_location === 'shared' || !input.ownContainer ? 'shared' as const : undefined
    if (place === run_location && host_requested === undefined) return server
    moved.push(server.name)
    return { ...rest, ...(place ? { run_location: place } : {}) }
  })
  if (moved.length > 0) changes.push(`Always run in a container, not on this computer: MCP ${moved.length === 1 ? 'server' : 'servers'} ${shownList(moved).join(', ')}`)
}

function limitHost(config: AgentConfig, changes: string[]): void {
  const { compute, stream_bind: bind } = config
  if (compute) {
    const { host_access, target, default_target, allowed_targets } = compute
    const listed: unknown = allowed_targets
    const lists = Array.isArray(listed) && listed.includes('host')
    if (host_access || target === 'host' || default_target === 'host' || lists) {
      compute.host_access = false
      if (target === 'host') delete compute.target
      if (default_target === 'host') delete compute.default_target
      if (lists) {
        const rest = allowed_targets!.filter((id) => id !== 'host')
        // Nothing left: the containers every agent has.
        if (rest.length > 0) compute.allowed_targets = rest
        else delete compute.allowed_targets
      }
      changes.push('No access to this computer')
    }
  }
  const on = bind ? (['host_process_bind', 'container_shared_bind', 'container_isolated_bind', 'allow_tcp_bind'] as const).filter((key) => bind[key]) : []
  for (const key of on) bind![key] = false
  if (on.length > 0) changes.push('stream_bind starts no programs and opens no TCP connections')
}

function limitConnections(config: AgentConfig, changes: string[]): void {
  const sockets = (config.ws_connections ?? []).filter((c) => c.enabled)
  for (const socket of sockets) socket.enabled = false
  if (sockets.length > 0) changes.push(`WebSocket ${sockets.length === 1 ? 'connection' : 'connections'} off: ${sockets.map((s) => shownText(s.url)).join(', ')}`)
  const adapters = Object.entries(config.adapters ?? {}).filter(([, adapter]) => adapter?.enabled)
  for (const [, adapter] of adapters) adapter.enabled = false
  if (adapters.length > 0) changes.push(`${adapters.length === 1 ? 'Channel' : 'Channels'} off: ${shownList(adapters.map(([name]) => name)).join(', ')}`)
  if (config.security?.allow_local_fetch) {
    config.security.allow_local_fetch = false
    changes.push('No requests to addresses in your local network')
  }
}

function limitCode(config: AgentConfig, changes: string[]): void {
  if (config.security?.require_middleware_authorization === false) {
    config.security.require_middleware_authorization = true
    changes.push('Middleware runs only from code you authorized')
  }
  if (config.code_execution?.network) {
    config.code_execution.network = false
    changes.push('Code has no network of its own')
  }
  const held = restrictedMethods(config)
  const missing = LIMITED_METHODS.filter((method) => !held.includes(method))
  if (missing.length > 0) {
    config.code_execution = { ...config.code_execution, restricted_methods: [...held, ...missing] } as CodeExecutionConfig
    changes.push(`Only for code you authorized: ${missing.join(', ')}`)
  }
}

/** The authorized code of a file, for its review: which files, what they may do, and what limited access does to them. Null when there is none. */
export function authorizedCodeText(files: readonly string[] | undefined): { files: string[]; note: string } | null {
  if (!files || files.length === 0) return null
  return {
    files: shownList([...files]),
    note: `Code in ${files.length === 1 ? 'this file' : 'these files'} can use tools without asking you, including the ones that need your approval. ${LIMITED_ACCESS} removes this authorization; accepting the agent as it is keeps it.`,
  }
}

/** The same as the lines a terminal review shows. */
export function authorizedCodeLines(files: readonly string[] | undefined): string[] {
  const code = authorizedCodeText(files)
  return code ? [`Authorized code: ${code.files.join(', ')}`, code.note] : []
}

/** Preselected for an agent of someone else, offered for the owner's own. Null when the daemon does not know limited access. */
export function limitedAccessChoice(summary: Pick<AgentConfigSummary, 'identity' | 'limitedAccess'>): { preselected: boolean; changes: string[] } | null {
  return summary.limitedAccess ? { preselected: summary.identity?.needsClaim === true, changes: summary.limitedAccess.changes } : null
}

export const NOTHING_TO_LIMIT = 'Nothing to change: the agent already has limited access.'
/** What the owner can expect of it, in every client. */
export const LIMITED_ACCESS_NOTE = 'A one-time change to the agent\'s settings. You can change each one later. Code you did not authorize cannot use tools that need your approval.'
