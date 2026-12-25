import type { NetworkRule } from '../../shared/utils/agent-network'
import { activePolicy } from './compute-policy'
import { privateWorkspace } from '../../shared/utils/compute-policy'
import { approveCommand, hostApprovalMatches, serverSourceIdentity, type HostApprovals } from '../../shared/utils/mcp-host-approval'
import { shownText } from '../../shared/utils/review-text'
/**
 * Routing decision: should an MCP server run in the container or on the host?
 *
 * Default: ALL MCP servers run in the shared container.
 *
 * The owner can accept running every MCP server on this computer
 * (mcpOnHost, Settings → Compute, an explicit acceptance). It applies only
 * while Host access (hostAccessEnabled) is on, and never to an agent with
 * its own isolated container (compute.enabled, locked on review): that
 * agent's servers follow the rules below even when one asks for host, so
 * the agent can't use its own run_location to reach the host. A server
 * pinned to the container (run_location: 'shared') stays there too.
 *
 * Otherwise a server runs on host ONLY when all these conditions are met:
 *   1. Server has run_location: 'host' (or legacy host_requested: true)
 *   2. Runtime has hostAccessEnabled: true  (Studio settings)
 *   3. The agent has compute.host_access, OR the owner approved the server
 *      (hostApproved in the Studio settings) and the approval covers what its
 *      entry runs (mcp-host-approval.ts)
 *
 * Agent-level host_access already grants arbitrary host command execution
 * via compute_exec, so the per-name allowlist only gates agents without it.
 *
 * If any condition fails, the server runs in the container.
 */

import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'

export interface ComputeSettings extends HostApprovals {
  hostAccessEnabled: boolean
  /** The owner accepted running MCP servers on this computer instead of in a container. */
  mcpOnHost?: boolean
  /** The agent's network limit: everything it starts then stays in its own workspace. */
  network: NetworkRule | undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): Record<string, string> => Object.fromEntries(
  Object.entries(isRecord(value) ? value : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

/** settings.compute as the routing takes it, for the runtime and for the review of a file. */
export function computeRoutingSettings(value: unknown, network: NetworkRule | undefined): ComputeSettings {
  const raw = isRecord(value) ? value : {}
  // What each host-approved NAME was approved for (see hostApprovalMatches):
  // its package, and the digest of its command in each agent.
  const { hostApprovedSources: sources, hostApprovedCommands: commands } = raw
  return {
    network,
    hostAccessEnabled: raw.hostAccessEnabled === true,
    hostApproved: Array.isArray(raw.hostApproved) ? raw.hostApproved.filter((name): name is string => typeof name === 'string') : [],
    ...(isRecord(sources) ? { hostApprovedSources: strings(sources) } : {}),
    ...(isRecord(commands) ? { hostApprovedCommands: Object.fromEntries(Object.entries(commands).map(([name, byAgent]) => [name, strings(byAgent)])) } : {}),
    ...(raw.mcpOnHost === true ? { mcpOnHost: true } : {}),
  }
}

/** Resolve the effective run location for a server, considering run_location and legacy host_requested. */
function effectiveRunLocation(serverConfig: McpServerConfig): 'host' | 'shared' | undefined {
  if (serverConfig.run_location) return serverConfig.run_location
  // Legacy fallback
  if (serverConfig.host_requested) return 'host'
  return undefined
}

/** The owner accepted MCP servers on this computer (mcpOnHost), and that reaches this server. */
function ownerAcceptedHost(serverConfig: McpServerConfig, agentConfig: AgentConfig, settings: ComputeSettings): boolean {
  return settings.mcpOnHost === true && settings.hostAccessEnabled === true && !shouldIsolate(agentConfig, settings.network) && effectiveRunLocation(serverConfig) !== 'shared'
}

/** On the host, does the server depend on its own approval? Then nothing the approval does not cover may reach its command line. */
export function needsHostApproval(serverConfig: McpServerConfig, agentConfig: AgentConfig, settings: ComputeSettings): boolean {
  return !agentConfig.compute?.host_access && !ownerAcceptedHost(serverConfig, agentConfig, settings)
}

/**
 * Returns true if the server should run inside a container.
 * Returns false if the server should run on the host.
 */
export function shouldContainerize(
  serverName: string,
  serverConfig: McpServerConfig,
  agentConfig: AgentConfig,
  settings: ComputeSettings
): boolean {
  if (settings.network) return true
  const location = effectiveRunLocation(serverConfig)

  // The owner accepted MCP servers on this computer: every server that isn't
  // pinned to the container, for agents without their own container
  if (ownerAcceptedHost(serverConfig, agentConfig, settings)) return false

  // Server didn't request host access — containerize (default)
  if (location !== 'host') return true

  // Host access master toggle off — containerize
  if (!settings.hostAccessEnabled) return true

  // Agent has blanket host access — it can already run arbitrary host
  // commands via compute_exec, so the per-name allowlist adds nothing
  if (agentConfig.compute?.host_access) return false

  // Not in approved list, or the approval was given for something else than
  // what runs under this name — containerize
  if (!hostApprovalMatches(serverName, serverConfig, settings, agentConfig.id)) return true

  // All conditions met — run on host
  return false
}

/**
 * Why a host-requested server is being containerized anyway.
 * Returns null when host was not requested, or when it was granted. The owner
 * reads it too (server status, logs): text from the file is cleaned.
 */
export function hostDenialReason(
  serverName: string,
  serverConfig: McpServerConfig,
  agentConfig: AgentConfig,
  settings: ComputeSettings
): string | null {
  if (effectiveRunLocation(serverConfig) !== 'host') return null
  if (!shouldContainerize(serverName, serverConfig, agentConfig, settings)) return null
  if (!settings.hostAccessEnabled) {
    return 'host access is disabled app-wide — your principal must turn on "Host access" in ADF Studio → Settings → Compute, then call mcp_restart to reconnect on the host'
  }
  const recorded = settings.hostApprovedSources?.[serverName]
  const source = serverSourceIdentity(serverConfig)
  const actual = source ? shownText(source) : 'unknown source'
  const name = shownText(serverName)
  // A server set up in Settings is allowed by name: the command is for the others.
  const command = settings.registeredServers?.includes(serverName) ? '' : ` or with "${approveCommand(agentConfig.id, serverName)}"`
  const byCommand = Object.keys(settings.hostApprovedCommands?.[serverName] ?? {}).length > 0 && !settings.registeredServers?.includes(serverName)
  if (settings.hostApproved.includes(serverName) && recorded && recorded !== source && !byCommand) {
    return `"${name}" is host-approved for ${recorded}, but this server resolves to ${actual} — the host grant does not transfer across packages. Reinstall under a different name, or have your principal host-approve this package in ADF Studio → Settings${command && `, or this server${command.replace(' or', '')}`}`
  }
  if (settings.hostApproved.includes(serverName)) {
    return `the host approval of "${name}" does not cover what this server runs now in this agent: its command, arguments, package, variables or credential files changed, or it was approved for another agent, or before ADF recorded them — ask your principal to review and allow it in ADF Studio (the agent's Config → Compute → MCP server location)${command}, then call mcp_restart`
  }
  return `agent lacks compute.host_access and "${name}" is not host-approved — ask your principal to review and allow it in ADF Studio (the agent's Config → Compute → MCP server location)${command}, then call mcp_restart`
}

/**
 * Returns true if this agent should get its own isolated container
 * instead of the shared one.
 *
 * A per-server run_location of 'shared' overrides isolation for that server,
 * but this function only checks the agent-level flag. Callers should also
 * check isServerForceShared() for per-server overrides. An agent with a
 * network limit always gets its own.
 */
export function shouldIsolate(agentConfig: AgentConfig, network: NetworkRule | undefined): boolean {
  return !!network || privateWorkspace(agentConfig.compute, activePolicy())
}

/**
 * Returns true if a server explicitly requests the shared container,
 * overriding agent-level isolation.
 */
export function isServerForceShared(serverConfig: McpServerConfig): boolean {
  return effectiveRunLocation(serverConfig) === 'shared'
}

/** Whether a local server, as the runtime starts it, runs on the host. */
export function runsOnHost(cfg: McpServerConfig, agentConfig: Parameters<typeof shouldContainerize>[2], routing: Parameters<typeof shouldContainerize>[3], hasPodman = true): boolean {
  return cfg.transport !== 'http' && !(hasPodman && shouldContainerize(cfg.name, cfg, agentConfig, routing))
}
