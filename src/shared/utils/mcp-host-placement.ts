/**
 * Where an MCP server runs, as Studio shows it ("Runs on"): the agent's (or
 * the registration's) choice AND the runtime's approval. The rule is
 * container-routing.ts's shouldContainerize/shouldIsolate, restated here for
 * the renderer; tests/unit/utils/mcp-host-placement.test.ts holds the two
 * together. Showing it never changes it: an agent's choice is its own config,
 * and the runtime's approval (compute.hostAccessEnabled, compute.hostApproved)
 * changes only through an explicit, confirmed Allow.
 */
import type { McpServerConfig } from '../types/adf-v02.types'
import type { McpServerRegistration } from '../types/ipc.types'
import { pinServerConfigToRegistration, registrationSourceIdentity } from './mcp-config'
import { hostApprovalDigest, hostApprovalMatches, serverSourceIdentity, type HostApprovals } from './mcp-host-approval'

/** The runtime's host settings (settings.compute). */
export interface RuntimeHostApproval extends HostApprovals {
  isolatedWorkspace?: boolean
  hostAccessEnabled: boolean
  /** The owner accepted running MCP servers on this computer (settings.compute.mcpOnHost). */
  mcpOnHost?: boolean
}

export type McpLocation = 'Isolated' | 'Shared' | 'Host'

/** What is missing before a host choice runs on the host. */
export type HostApprovalGap = 'host-access' | 'server' | 'command' | null

function registrationApproved(name: string, source: string, runtime: RuntimeHostApproval): boolean {
  if (!runtime.hostApproved.includes(name)) return false
  const recorded = runtime.hostApprovedSources?.[name]
  return !recorded || recorded === source
}

/**
 * An agent's server: the location the agent chose, where it runs, and what a
 * host choice still needs (`host-access`: the runtime switch is off;
 * `server`: the agent has no compute.host_access and the server is not
 * approved; `command`: it was approved, but not as it is now in this agent).
 */
export function agentServerPlacement(
  server: McpServerConfig,
  agent: { id: string; compute?: { enabled?: boolean; host_access?: boolean } },
  runtime: RuntimeHostApproval,
): { choice: McpLocation; runsOn: McpLocation; gap: HostApprovalGap } {
  const isolated = runtime.isolatedWorkspace ?? (agent.compute?.enabled === true)
  const location = server.run_location ?? (server.host_requested ? 'host' : undefined)
  const container: McpLocation = location === 'shared' || !isolated ? 'Shared' : 'Isolated'
  if (runtime.mcpOnHost === true && runtime.hostAccessEnabled && !isolated && location !== 'shared') {
    return { choice: location === 'host' ? 'Host' : container, runsOn: 'Host', gap: null }
  }
  if (location !== 'host') return { choice: container, runsOn: container, gap: null }
  if (!runtime.hostAccessEnabled) return { choice: 'Host', runsOn: container, gap: 'host-access' }
  if (agent.compute?.host_access) return { choice: 'Host', runsOn: 'Host', gap: null }
  if (!hostApprovalMatches(server.name, server, runtime, agent.id)) return { choice: 'Host', runsOn: container, gap: runtime.hostApproved.includes(server.name) ? 'command' : 'server' }
  return { choice: 'Host', runsOn: 'Host', gap: null }
}

/**
 * As agentServerPlacement, for the server the runtime starts: a registration
 * in Settings with the same name replaces the agent's entry (`used`), and
 * decides the location.
 */
export function usedServerPlacement(
  server: McpServerConfig,
  agent: { id: string; compute?: { enabled?: boolean; host_access?: boolean } },
  registrations: McpServerRegistration[],
  runtime: RuntimeHostApproval,
): ReturnType<typeof agentServerPlacement> & { used: McpServerConfig; label: McpLocation | 'Remote'; setBy: 'agent' | 'settings' | 'none' } {
  const reg = registrations.find((r) => r.name === server.name)
  const used = reg ? pinServerConfigToRegistration(server, reg, runtime.isolatedWorkspace ?? (agent.compute?.enabled === true)) : server
  // Remote: the runtime connects to its URL, and starts nothing.
  if (used.transport === 'http') return { used, choice: 'Shared', runsOn: 'Shared', label: 'Remote', gap: null, setBy: 'none' }
  const placement = agentServerPlacement(used, agent, { ...runtime, registeredServers: reg ? [server.name] : [] })
  return { ...placement, used, label: placement.runsOn, setBy: reg ? 'settings' : 'agent' }
}

/** A Settings → MCP registration: host only when chosen, switched on, and approved for its package. */
export function registrationPlacement(reg: McpServerRegistration, runtime: RuntimeHostApproval): { runsOnHost: boolean; gap: HostApprovalGap } {
  if (reg.type === 'http') return { runsOnHost: false, gap: null }
  if (runtime.mcpOnHost === true && runtime.hostAccessEnabled && reg.runLocation !== 'shared') return { runsOnHost: true, gap: null }
  if (reg.runLocation !== 'host') return { runsOnHost: false, gap: null }
  if (!runtime.hostAccessEnabled) return { runsOnHost: false, gap: 'host-access' }
  if (!registrationApproved(reg.name, registrationSourceIdentity(reg), runtime)) return { runsOnHost: false, gap: 'server' }
  return { runsOnHost: true, gap: null }
}

/**
 * The settings write behind Allow: the runtime switch on, and the server
 * approved when the agent has no host access of its own: a Settings
 * registration for its package (`server` is its source), an agent's own
 * server for exactly what its entry runs, in that agent.
 */
export function allowHostPatch(
  name: string,
  server: string | { agentId: string; entry: McpServerConfig },
  needsServerApproval: boolean,
  runtime: RuntimeHostApproval,
  /** The digest the owner confirmed, when it was made before. */
  digest?: string,
): { hostAccessEnabled: true } & Partial<HostApprovals> {
  if (!needsServerApproval) return { hostAccessEnabled: true }
  const hostApproved = runtime.hostApproved.includes(name) ? runtime.hostApproved : [...runtime.hostApproved, name]
  const hostApprovedSources = { ...(runtime.hostApprovedSources ?? {}) }
  const source = typeof server === 'string' ? server : serverSourceIdentity(server.entry)
  if (source) hostApprovedSources[name] = source
  else delete hostApprovedSources[name]
  if (typeof server === 'string') return { hostAccessEnabled: true, hostApproved, hostApprovedSources }
  const commands = { ...runtime.hostApprovedCommands?.[name], [server.agentId]: digest ?? hostApprovalDigest(server.entry) }
  return { hostAccessEnabled: true, hostApproved, hostApprovedSources, hostApprovedCommands: { ...runtime.hostApprovedCommands, [name]: commands } }
}

/** The tooltip on Allow: what is off, and where it is. */
export function allowHostTip(gap: HostApprovalGap): string {
  return gap === 'host-access'
    ? 'Host access is off in Settings → Compute. Allow turns it on, after you confirm.'
    : gap === 'command'
    ? 'The host approval of this server does not cover what it runs now in this agent. Allow shows the command and approves it, after you confirm.'
    : 'This server is not approved for the host in Settings → Compute, and the agent has no host access. Allow approves it, after you confirm.'
}
