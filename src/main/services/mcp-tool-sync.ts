import { isDeepStrictEqual } from 'node:util'
import type { AgentConfig, McpServerConfig, McpToolInfo, ToolDeclaration } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import { mcpToolServer, pinServerConfigToRegistration } from '../../shared/utils/mcp-config'
import { McpTool } from '../tools/mcp-tool'
import type { ToolRegistry } from '../tools/tool-registry'
import type { McpClientManager } from './mcp-client-manager'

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

/** What a connect uses from `entry`: pinned to the Settings registration when there is one. */
function connectionView(entry: McpServerConfig, registration: McpServerRegistration | undefined): Record<string, unknown> {
  const used = { ...(registration ? pinServerConfigToRegistration(entry, registration) : entry) } as Record<string, unknown>
  for (const field of NOT_CONNECTION_FIELDS) delete used[field]
  for (const key of Object.keys(used)) if (used[key] === undefined) delete used[key]
  return used
}

/** The one skip rule: a host can route a server registered in Settings or one with a `source`. */
export function isRoutableMcpServer(server: McpServerConfig, registrations: readonly McpServerRegistration[]): boolean {
  return !!server.source || registrations.some(r => r.name === server.name)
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
    for (const toolInfo of opts.tools) {
      opts.registry.register(new McpTool(opts.serverName, toolInfo, opts.manager))
    }
    return
  }
  if (syncDiscoveredMcpTools(config, serverCfg, opts.tools, opts.registry, opts.manager)) {
    opts.persist(config)
  }
  // A first turn during an outage may have cached a tool list without
  // this server. Refresh live registries even if the file already matches.
  opts.fanOut(config)
}

export function syncDiscoveredMcpTools(
  config: AgentConfig,
  serverCfg: McpServerConfig,
  tools: McpToolInfo[],
  registry: ToolRegistry,
  manager: McpClientManager
): boolean {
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
  serverCfg.available_tools = tools

  for (const toolInfo of tools) {
    const mcpTool = new McpTool(serverCfg.name, toolInfo, manager)
    registry.register(mcpTool)
    discoveredNames.add(mcpTool.name)

    const hash = hashMcpToolInfo(toolInfo)
    const existingIndex = indices.get(mcpTool.name) ?? -1
    const existing = existingIndex >= 0 ? config.tools[existingIndex] : undefined
    const result = markToolDeclarationForDiscoveredTool(existing, hash, restrictNew)
    result.declaration.name = mcpTool.name

    if (existingIndex >= 0) {
      if (result.changed) {
        config.tools[existingIndex] = result.declaration
        configChanged = true
      }
    } else {
      indices.set(mcpTool.name, config.tools.length)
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
