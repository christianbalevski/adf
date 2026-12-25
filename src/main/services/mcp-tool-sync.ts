import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { DEFAULT_TOOLS, type AgentConfig, type McpServerConfig, type McpToolInfo, type ToolDeclaration } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import { mcpToolServer, pinServerConfigToRegistration } from '../../shared/utils/mcp-config'
import { restartWays } from '../../shared/utils/mcp-host-approval'
import { McpTool, mcpToolName } from '../tools/mcp-tool'
import type { ToolRegistry } from '../tools/tool-registry'
import type { McpClientManager } from './mcp-client-manager'
import { installedMcpVersion, type McpInstalls } from './mcp-spawn-utils'

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`
}

/**
 * Fields of a server entry that do not decide how it connects: the runtime
 * writes available_tools and env_schema after discovery, env_keys and
 * restricted gate tools and credentials. A changed credential value lives in
 * the keystore and still needs mcp_restart.
 */
const NOT_CONNECTION_FIELDS = ['available_tools', 'env_schema', 'env_keys', 'restricted'] as const

/** `entry` as a connect uses it: pinned to the Settings registration when there is one. */
function connectedEntry(entry: McpServerConfig, registration: McpServerRegistration | undefined): McpServerConfig {
  return registration ? pinServerConfigToRegistration(entry, registration) : entry
}

/** What a connect uses from `entry`, comparable. */
function connectionView(entry: McpServerConfig, registration: McpServerRegistration | undefined): Record<string, unknown> {
  const used = { ...connectedEntry(entry, registration) } as Record<string, unknown>
  for (const field of NOT_CONNECTION_FIELDS) delete used[field]
  for (const key of Object.keys(used)) if (used[key] === undefined) delete used[key]
  return used
}

/**
 * adf_meta key of a JSON object: server name → the mcpConnectionHash its
 * `available_tools` were read with. A match at load means the list is still
 * the entry's own, so the server need not start before it is used.
 */
export const MCP_TOOLS_READ_WITH_META_KEY = 'mcp_tools_read_with'

/**
 * One hash of what a connect uses from `entry`, and of the version of its
 * installed package: an update can bring other tools.
 */
export function mcpConnectionHash(entry: McpServerConfig, registration: McpServerRegistration | undefined, installs: McpInstalls): string {
  const used = connectionView(entry, registration)
  const version = installedMcpVersion(connectedEntry(entry, registration), installs) ?? null
  return createHash('sha256').update(stableStringify({ used, version })).digest('hex')
}

/** The one skip rule: a host can route a server registered in Settings or one with a `source`. */
export function isRoutableMcpServer(server: McpServerConfig, registrations: readonly McpServerRegistration[]): boolean {
  return !!server.source || registrations.some(r => r.name === server.name)
}

/**
 * At load, the tools that are on of a server that is not set up need approval
 * from now on. A restart, or a server set up under that name later, brings them
 * back, and it need not be the server they were allowed for: the file may be
 * someone else's, or the command another. Whether `config` changed.
 */
export function restrictToolsOfServersNotSetUp(config: AgentConfig, registrations: readonly McpServerRegistration[]): boolean {
  const servers = config.mcp?.servers ?? []
  let changed = false
  for (const declaration of config.tools) {
    if (!declaration.enabled || declaration.restricted) continue
    const server = mcpToolServer(declaration.name, servers)
    if (!server || isRoutableMcpServer(server, registrations)) continue
    declaration.restricted = true
    changed = true
  }
  return changed
}

/**
 * Why a call to a declared MCP tool cannot run: the registry does not have it,
 * mostly because its server has not started. The tools of a server that starts at its first
 * call, or that exited, are in the registry. Null for every other tool, also for
 * the built-in mcp_install, mcp_restart and mcp_uninstall.
 */
export function missingMcpTool(name: string, config: AgentConfig, registry: ToolRegistry): string | null {
  if (!name.startsWith('mcp_') || registry.get(name) || DEFAULT_TOOLS.some(t => t.name === name)) return null
  const server = mcpToolServer(name, config.mcp?.servers ?? [])?.name
  return server
    ? `Tool "${name}" did not run, and nobody was asked to approve it: its MCP server "${server}" is not started, or does not have this tool. If it is starting now, call the tool again later. If not, it can be restarted ${restartWays(config, server)}.`
    : `Tool "${name}" did not run, and nobody was asked to approve it: this agent has no MCP server for it.`
}

/**
 * What a save does to the MCP servers. `lastAttempted` holds the entry each
 * server was last connected or tried with: connect each routable server with
 * no record, or with one that differs from its entry as a connect would use
 * it; remove (and forget) each record whose server left the config.
 */
export function planMcpReconcile(
  config: AgentConfig,
  lastAttempted: Map<string, McpServerConfig>,
  registrations: readonly McpServerRegistration[],
): { connect: McpServerConfig[]; remove: string[] } {
  const servers = config.mcp?.servers ?? []
  const remove = [...lastAttempted.keys()].filter(name => !servers.some(s => s.name === name))
  for (const name of remove) lastAttempted.delete(name)
  const connect = servers.filter(entry => {
    if (!isRoutableMcpServer(entry, registrations)) return false
    const attempted = lastAttempted.get(entry.name)
    if (!attempted) return true
    const registration = registrations.find(r => r.name === entry.name)
    return !isDeepStrictEqual(connectionView(attempted, registration), connectionView(entry, registration))
  })
  return { connect, remove }
}

export function hashMcpToolInfo(tool: McpToolInfo): string {
  return stableStringify({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: tool.input_schema ?? {}
  })
}

/**
 * Decide the declaration for a tool a server just reported.
 *
 * `restrictNew` is the agent's `mcp.new_tools_restricted` (default true): a
 * tool seen for the first time, or one coming back after being removed, starts
 * behind the HIL gate only when it is set. One that comes back restricted
 * stays restricted: the setting is about tools the owner has not decided on. A tool whose schema changed since
 * it was last reviewed is disabled and restricted no matter what: that guards
 * against a server altering a tool the agent already trusts, which is a
 * different question from whether new tools are trusted.
 */
function markToolDeclarationForDiscoveredTool(declaration: ToolDeclaration | undefined, hash: string, restrictNew: boolean): { changed: boolean; declaration: ToolDeclaration } {
  if (!declaration) {
    return {
      changed: true,
      declaration: {
        name: '',
        enabled: true,
        visible: true,
        restricted: restrictNew,
        mcp_tool_hash: hash,
        mcp_tool_status: 'new'
      }
    }
  }

  if (declaration.mcp_tool_hash && declaration.mcp_tool_hash !== hash) {
    return {
      changed: true,
      declaration: {
        ...declaration,
        enabled: false,
        visible: false,
        restricted: true,
        mcp_tool_hash: hash,
        mcp_tool_status: 'changed'
      }
    }
  }

  if (declaration.mcp_tool_status === 'removed') {
    return {
      changed: true,
      declaration: {
        ...declaration,
        enabled: true,
        visible: true,
        restricted: declaration.restricted || restrictNew,
        mcp_tool_hash: hash,
        mcp_tool_status: 'new'
      }
    }
  }

  if (!declaration.mcp_tool_hash) {
    return {
      changed: true,
      declaration: {
        ...declaration,
        mcp_tool_hash: hash,
      }
    }
  }

  return { changed: false, declaration }
}

/**
 * Handle a `tools-discovered` event for a long-lived listener.
 *
 * CRITICAL: reads the config through `getFreshConfig` AT EVENT TIME. These
 * listeners are attached once at agent start and live for the whole agent
 * lifetime; syncing into a config object captured at start would write that
 * start-time snapshot back over the workspace on any MCP reconnect — silently
 * reverting every config change made since start (UI toggles, sys_update_config,
 * "Always approve"). The UI would then show a tool as enabled while the
 * executor/shell gate sees the clobbered (disabled) declaration.
 *
 * When the server is not declared in config, the tools are registered so they
 * are callable, but nothing is persisted (parity with the previous behavior).
 */
export function resyncServerTools(opts: {
  getFreshConfig: () => AgentConfig
  serverName: string
  tools: McpToolInfo[]
  registry: ToolRegistry
  manager: McpClientManager
  persist: (config: AgentConfig) => void
  fanOut: (config: AgentConfig) => void
}): void {
  const config = opts.getFreshConfig()
  const serverCfg = config.mcp?.servers?.find((server) => server.name === opts.serverName)
  if (!serverCfg) {
    registerMcpTools(opts.serverName, opts.tools, opts.registry, opts.manager)
    return
  }
  if (syncDiscoveredMcpTools(config, serverCfg, opts.tools, opts.registry, opts.manager)) {
    opts.persist(config)
  }
  // A first turn during an outage may have cached a tool list without
  // this server. Refresh live registries even if the file already matches.
  opts.fanOut(config)
}

export function registerMcpTools(serverName: string, tools: McpToolInfo[], registry: ToolRegistry, manager: McpClientManager): void {
  for (const tool of tools) registry.register(new McpTool(serverName, tool, manager))
}

/**
 * Whether a server's stored tools can be offered before it has started: there
 * are some, and a discovery of the same ones would change nothing (no new,
 * changed or removed tool is waiting for its declaration).
 */
export function storedMcpToolsAreCurrent(config: AgentConfig, serverCfg: McpServerConfig): boolean {
  const stored = serverCfg.available_tools
  return !!stored?.length && !applyDiscoveredTools({ ...config, tools: [...config.tools] }, { ...serverCfg }, stored)
}

/** Store and declare the tools a server reported, and register them. Whether `config` changed. */
export function syncDiscoveredMcpTools(
  config: AgentConfig,
  serverCfg: McpServerConfig,
  tools: McpToolInfo[],
  registry: ToolRegistry,
  manager: McpClientManager
): boolean {
  const changed = applyDiscoveredTools(config, serverCfg, tools)
  registerMcpTools(serverCfg.name, serverCfg.available_tools ?? tools, registry, manager)
  return changed
}

/** Bring the stored list and the declarations in line with `tools`. Whether that changed anything. */
function applyDiscoveredTools(config: AgentConfig, serverCfg: McpServerConfig, tools: McpToolInfo[]): boolean {
  const restrictNew = config.mcp?.new_tools_restricted !== false
  const servers = [serverCfg, ...(config.mcp?.servers ?? [])]
  const discoveredNames = new Set<string>()
  // Match findIndex semantics for duplicates: the first declaration owns
  // the approval decision. Also index new entries in this discovery batch.
  const indices = new Map<string, number>()
  for (let i = config.tools.length - 1; i >= 0; i--) indices.set(config.tools[i].name, i)
  // Compare the JSON catalog without materializing two sorted strings.
  // Approval hashes below still use the canonical encoding for each tool.
  let configChanged = !isDeepStrictEqual(serverCfg.available_tools ?? [], tools)
  // Equal lists can still differ in key order: keep the one the model has
  // already been sent, so its prompt cache holds.
  if (configChanged) serverCfg.available_tools = tools

  for (const toolInfo of tools) {
    const name = mcpToolName(serverCfg.name, toolInfo.name)
    discoveredNames.add(name)

    const hash = hashMcpToolInfo(toolInfo)
    const existingIndex = indices.get(name) ?? -1
    const existing = existingIndex >= 0 ? config.tools[existingIndex] : undefined
    const result = markToolDeclarationForDiscoveredTool(existing, hash, restrictNew)
    result.declaration.name = name

    if (existingIndex >= 0) {
      if (result.changed) {
        config.tools[existingIndex] = result.declaration
        configChanged = true
      }
    } else {
      indices.set(name, config.tools.length)
      config.tools.push(result.declaration)
      configChanged = true
    }
  }

  for (let i = 0; i < config.tools.length; i++) {
    const declaration = config.tools[i]
    if (mcpToolServer(declaration.name, servers)?.name !== serverCfg.name) continue
    if (discoveredNames.has(declaration.name)) continue
    if (declaration.mcp_tool_status === 'removed' && !declaration.enabled && !declaration.visible) continue
    config.tools[i] = {
      ...declaration,
      enabled: false,
      visible: false,
      mcp_tool_status: 'removed'
    }
    configChanged = true
  }

  return configChanged
}
