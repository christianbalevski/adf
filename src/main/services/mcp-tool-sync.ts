import { isDeepStrictEqual } from 'node:util'
import type { AgentConfig, McpServerConfig, McpToolInfo, ToolDeclaration } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import { pinServerConfigToRegistration } from '../../shared/utils/mcp-config'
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
 * Diff two agent configs by MCP server NAME.
 *
 * Pure helper (no side effects) so it can be unit-tested in isolation. Drives
 * the live foreground reconcile: `added` servers get connected, `removed`
 * servers get disconnected; servers present in both are left untouched (no
 * needless reconnect). Executable-identity changes on an unchanged name are out
 * of scope — this only reports set membership by name.
 */
export function diffMcpServerNames(
  previous: AgentConfig,
  next: AgentConfig
): { added: string[]; removed: string[] } {
  const prevNames = new Set((previous.mcp?.servers ?? []).map((s) => s.name))
  const nextNames = new Set((next.mcp?.servers ?? []).map((s) => s.name))
  const added = [...nextNames].filter((name) => !prevNames.has(name))
  const removed = [...prevNames].filter((name) => !nextNames.has(name))
  return { added, removed }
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

/**
 * Configured servers whose entry, as a connect would use it, differs from the
 * copy it was last connected (or tried) with. A server never tried has no copy
 * and is not edited (it is added, or skipped as the add path skips it).
 */
export function editedMcpServers(
  next: AgentConfig,
  lastAttempted: ReadonlyMap<string, McpServerConfig>,
  registrations: readonly McpServerRegistration[],
): string[] {
  const edited: string[] = []
  for (const entry of next.mcp?.servers ?? []) {
    const attempted = lastAttempted.get(entry.name)
    if (!attempted) continue
    const registration = registrations.find(r => r.name === entry.name)
    if (!isDeepStrictEqual(connectionView(attempted, registration), connectionView(entry, registration))) edited.push(entry.name)
  }
  return edited
}

/** Runs one reconcile at a time; each run reads the config when it starts. */
export function serialReconcile(run: () => Promise<void>): () => Promise<void> {
  let queue: Promise<void> = Promise.resolve()
  return () => {
    const next = queue.then(run)
    queue = next.catch(() => {})
    return next
  }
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
 * behind the HIL gate only when it is set. A tool whose schema changed since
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
        restricted: restrictNew,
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
  const toolPrefix = `mcp_${serverCfg.name}_`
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
    if (!declaration.name.startsWith(toolPrefix)) continue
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
