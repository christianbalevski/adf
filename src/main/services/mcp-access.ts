import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import type { HostBindingDetail } from '../../shared/utils/host-stream-bindings'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { accessContent, agentVariables, describeAccess, needsAccess, type AgentVariable } from '../../shared/utils/mcp-access'
import { mcpCredentialRef, pinServerConfigToRegistration } from '../../shared/utils/mcp-config'
import { hostSafeEnv } from '../../shared/utils/mcp-host-env'
import { shownText } from '../../shared/utils/review-text'
import { computeRoutingSettings, shouldContainerize, shouldIsolate } from './container-routing'
import type { McpAccessAgent, McpAccessGrants } from './mcp-access-grants'
import { agentScopedEnvKeys, resolveMcpEnvVars } from './mcp-spawn-utils'

/** The agent's stored values, as far as they can be read now. */
export interface AgentIdentity {
  has(purpose: string): boolean
  read(purpose: string): string | null
}

/** One local server of the settings that an agent lists. */
export interface AgentServerUse {
  server: string
  needed: boolean
  variables: AgentVariable[]
  /** Stored variables that are there and cannot be read: a locked identity. */
  unreadable: string[]
  content: string
  details: HostBindingDetail[]
}

export const NO_VARIABLES = accessContent([])

export function hasVariables(use: Pick<AgentServerUse, 'variables' | 'unreadable'>): boolean {
  return use.variables.length + use.unreadable.length > 0
}

/**
 * What the agent supplies for the entry the runtime starts (`used`), from the
 * very values the connect passes on: `file` and `stored`.
 */
export function serverUse(
  used: McpServerConfig, registration: McpServerRegistration, onHost: boolean,
  file: Record<string, string>, stored: Record<string, string>, identity: AgentIdentity,
): AgentServerUse {
  const locked = agentScopedEnvKeys(used).filter(key => {
    const purpose = mcpCredentialRef(used, key)
    return identity.has(purpose) && identity.read(purpose) === null
  })
  // The same rule decides which of them count.
  const unreadable = agentVariables(registration, {}, Object.fromEntries(locked.map(key => [key, '']))).map(v => v.name)
  const variables = agentVariables(registration, file, stored)
  return {
    server: used.name,
    needed: needsAccess(registration, onHost),
    variables,
    unreadable,
    content: accessContent(variables),
    details: describeAccess(used, registration, onHost, variables, unreadable),
  }
}

/** Every local server of the settings that `config` lists. `network`: the agent's limit, which decides where it runs. */
export function agentServerUses(config: AgentConfig, registrations: unknown, compute: unknown, identity: AgentIdentity, network: NetworkRule | undefined): AgentServerUse[] {
  const registered = Array.isArray(registrations) ? registrations as McpServerRegistration[] : []
  const routing = computeRoutingSettings(compute, network)
  const seen = new Set<string>()
  const uses: AgentServerUse[] = []
  for (const entry of config.mcp?.servers ?? []) {
    // The connect uses the first entry of a name.
    if (!entry || seen.has(entry.name)) continue
    seen.add(entry.name)
    const registration = registered.find(r => r?.name === entry.name)
    if (!registration || registration.type === 'http' || registration.url) continue
    const used = pinServerConfigToRegistration(entry, registration, shouldIsolate(config, network))
    const onHost = !shouldContainerize(used.name, used, config, { ...routing, registeredServers: [used.name] })
    const passed = (env: Record<string, string>): Record<string, string> => (onHost ? hostSafeEnv(env).env : env)
    uses.push(serverUse(used, registration, onHost, passed(used.env ?? {}), passed(resolveMcpEnvVars(used, identity.read)), identity))
  }
  return uses
}

/**
 * An agent accepted before approvals existed keeps the servers it uses without
 * variables of its own. `reviewed`: whether this file is that agent (AgentReviews).
 */
export function adoptExisting(grants: McpAccessGrants, agent: McpAccessAgent, reviewed: () => boolean, uses: () => AgentServerUse[]): void {
  if (!grants.isPending(agent.agentId)) return
  try {
    if (!reviewed()) return
    grants.adopt(agent, uses().filter(use => !hasVariables(use)).map(use => use.server), NO_VARIABLES)
  } catch (err) {
    console.error(`[McpAccess] Agent ${agent.agentId}:`, err instanceof Error ? err.message : err)
  }
}

/** Why the server may not start for this agent now, or null. */
export function accessProblem(use: AgentServerUse, grants: McpAccessGrants | null, agent: McpAccessAgent): string | null {
  if (!use.needed) return null
  const name = shownText(use.server)
  const where = `ADF Studio (the agent's Config → MCP Servers, or Settings → MCP servers) or with "adf mcp-access"`
  const state = grants?.state(agent, use.server, use.content) ?? 'off'
  if (state !== 'off' && use.unreadable.length) {
    return `"${name}" is off: its stored variables ${use.unreadable.map(shownText).join(', ')} cannot be read while this agent's credentials are locked. Unlock the agent, then restart the server.`
  }
  if (state === 'allowed') return null
  if (state === 'changed') return `"${name}" is off for this agent: the variables it sets are not the ones your principal allowed. Your principal can allow them in ${where}.`
  return `"${name}" is off for this agent: it is your principal's own server, and they have not allowed this agent to use it. They can do that in ${where}.`
}
