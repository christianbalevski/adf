import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import type { McpAccessState } from '../../shared/types/mcp-access.types'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { WARNING, type HostBindingDetail } from '../../shared/utils/host-stream-bindings'
import { getMcpRegistrationEnvKeys, mcpCredentialRef, pinServerConfigToRegistration, registrationAppEnv, registrationSourceIdentity } from '../../shared/utils/mcp-config'
import { hostSafeEnv, isSecretEnv } from '../../shared/utils/mcp-host-env'
import { shownText, writeOut } from '../../shared/utils/review-text'
import type { AgentReviews } from './agent-review'
import { computeRoutingSettings, runsOnHost, shouldIsolate } from './container-routing'
import type { AccessUse, McpAccessAgent, McpAccessGrants } from './mcp-access-grants'
import { agentScopedEnvKeys, resolveMcpEnvVars } from './mcp-spawn-utils'

/**
 * What an agent gets when it uses an MCP server of the runtime's settings, and
 * what it sets there itself. The owner allows both together, per agent
 * (mcp-access-grants.ts). The connect, the owner's list and the count before
 * an update (scripts/mcp-access-count.ts) use this one rule.
 */

/** The server does not start: the owner has not allowed this agent to use it so. */
export class McpAccessError extends Error {}

/** A variable the agent supplies: from its file, or stored in its identity. */
export interface AgentVariable {
  name: string
  value: string
  stored?: true
  /** The registration sets this name too, and the server gets the agent's value. */
  replaces?: true
}

/**
 * The variables a server gets from the agent, as the connect merges them: the
 * file's `env`, then the registration's, then the stored ones. Left out: a file
 * value the registration's replaces, and the keys the owner declared on a
 * registration whose credentials are stored per agent.
 */
export function agentVariables(registration: McpServerRegistration, file: Record<string, string>, stored: Record<string, string>): AgentVariable[] {
  const settings = registrationAppEnv(registration)
  const names = Object.keys(settings)
  // Windows does not tell GITHUB_TOKEN from github_token.
  const sets = (name: string): boolean => names.some(key => key.toLowerCase() === name.toLowerCase())
  const perAgent = new Set(registration.credentialStorage === 'agent' ? getMcpRegistrationEnvKeys(registration) : [])
  const all = new Map<string, AgentVariable>()
  for (const [name, value] of Object.entries(file)) {
    if (!Object.hasOwn(settings, name)) all.set(name, { name, value: String(value), ...(sets(name) ? { replaces: true as const } : {}) })
  }
  for (const [name, value] of Object.entries(stored)) all.set(name, { name, value, stored: true, ...(sets(name) ? { replaces: true as const } : {}) })
  return [...all.values()].filter(v => !perAgent.has(v.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** The variables, comparable. */
export function accessContent(variables: readonly AgentVariable[]): string {
  return JSON.stringify(variables.map(({ name, value, replaces }) => [name, value, replaces === true]))
}

/** What the owner has in this server besides the host, in words. */
function ownerValues(registration: McpServerRegistration): string[] {
  const values = Object.keys(registrationAppEnv(registration))
  return [
    ...(values.length ? [`your values for ${values.join(', ')}`] : []),
    ...(registration.args?.some(Boolean) ? ['your arguments'] : []),
    ...(registration.credentialFiles?.length ? ['your credential files'] : []),
    ...(registration.auth ? ['your sign-in'] : []),
  ]
}

/** Whether an agent may use this server only after the owner allowed it. */
export function needsAccess(registration: McpServerRegistration, onHost: boolean): boolean {
  return registration.type !== 'http' && !registration.url && (onHost || ownerValues(registration).length > 0)
}

/** Which server this is, and each thing of the owner in it, without values: a new value for the same key is no new thing. */
export function accessCovers(registration: McpServerRegistration, onHost: boolean): string[] {
  return [
    `server ${JSON.stringify([registration.id, registrationSourceIdentity(registration)])}`,
    ...(onHost ? ['host'] : []),
    ...Object.keys(registrationAppEnv(registration)).map(key => `value ${key}`),
    ...(registration.args?.some(Boolean) ? ['arguments'] : []),
    ...(registration.credentialFiles ?? []).map(file => `file ${file.path}`),
    ...(registration.auth ? ['sign-in'] : []),
  ]
}

/** `used` is the entry the runtime starts (pinServerConfigToRegistration). */
export function describeAccess(used: McpServerConfig, registration: McpServerRegistration, onHost: boolean, variables: readonly AgentVariable[], unreadable: readonly string[] = []): HostBindingDetail[] {
  const STORED = 'The agent sets (stored in its identity)'
  return [
    { label: 'Server', value: `${writeOut(used.name)}, from your settings` },
    ...(onHost ? [{ label: 'Runs', value: 'on this computer, with your permissions' }] : []),
    ...ownerValues(registration).map(value => ({ label: 'Uses', value: writeOut(value) })),
    // A stored value leaves the daemon only through the reveal routes.
    ...variables.map(v => (v.stored
      ? { label: STORED, value: `${writeOut(v.name)} (value hidden)` }
      : { label: 'The agent sets', value: isSecretEnv(v.name) ? `${writeOut(v.name)} (value hidden)` : `${writeOut(v.name)}=${writeOut(v.value)}` })),
    ...unreadable.map(name => ({ label: STORED, value: `${writeOut(name)} (value not readable now)` })),
    ...variables.filter(v => v.replaces).map(v => ({ label: WARNING, value: `The agent's ${writeOut(v.name)} is used instead of yours` })),
    ...(variables.length + unreadable.length > 0
      ? [{ label: WARNING, value: 'These values come from the agent. They can change where the server connects or what it may do. Check each one.' }]
      : []),
  ]
}

/** The agent's stored values, as far as they can be read now. */
export interface AgentIdentity {
  has(purpose: string): boolean
  read(purpose: string): string | null
}

/** One local server of the settings that an agent lists. */
export interface AgentServerUse extends AccessUse {
  needed: boolean
  variables: AgentVariable[]
  /** Stored variables that are there and cannot be read: a locked identity. */
  unreadable: string[]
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
    covers: accessCovers(registration, onHost),
    details: describeAccess(used, registration, onHost, variables, unreadable),
  }
}

/** The runtime as it is now, for where an agent's servers run. */
export interface AccessSettings {
  registrations: unknown
  compute: unknown
  /** The agent's network limit. */
  network: NetworkRule | undefined
  hasPodman?: boolean
}

/** Every local server of the settings that `config` lists. */
export function agentServerUses(config: AgentConfig, { registrations, compute, network, hasPodman }: AccessSettings, identity: AgentIdentity): AgentServerUse[] {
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
    const onHost = runsOnHost(used, config, { ...routing, registeredServers: [used.name] }, hasPodman)
    const passed = (env: Record<string, string>): Record<string, string> => (onHost ? hostSafeEnv(env).env : env)
    uses.push(serverUse(used, registration, onHost, passed(used.env ?? {}), passed(resolveMcpEnvVars(used, identity.read)), identity))
  }
  return uses
}

/** The state of one use. What cannot be read cannot be compared: then the owner's last answer stands. */
export function accessState(use: AgentServerUse, grants: McpAccessGrants | null, agent: McpAccessAgent): McpAccessState {
  if (!use.needed) return 'not_needed'
  return grants?.state(agent, use, { variables: use.unreadable.length === 0 }) ?? 'off'
}

/**
 * Of the agents the owner accepted before approvals existed (`ids`), the files
 * that are those agents. A record that names only an id fits any file with that
 * id: with several, none counts.
 */
export function existingAgents<T extends { config: AgentConfig; filePath: string }>(agents: readonly T[], ids: readonly string[], reviews: AgentReviews): T[] {
  const covers = ({ config, filePath }: T): boolean => {
    try { return reviews.covers(config, filePath) } catch { return false }
  }
  // The first look can settle a record on one identity; the second one counts.
  const accepted = agents.filter(a => ids.includes(a.config.id) && covers(a)).filter(covers)
  return accepted.filter(a => reviews.recordOf(a.config.id)?.startsWith('did:') || accepted.filter(b => b.config.id === a.config.id).length === 1)
}

const UNLOCK = 'Unlock the agent, then restart the server.'

/** Why the server's variables cannot be compared now, or null. */
export function lockedReason(use: Pick<AgentServerUse, 'unreadable'>): string | null {
  return use.unreadable.length ? `Its stored variables ${use.unreadable.map(shownText).join(', ')} cannot be read while the agent's credentials are locked. ${UNLOCK}` : null
}

/** Why the server may not start for this agent now, or null. */
export function accessProblem(use: AgentServerUse, grants: McpAccessGrants | null, agent: McpAccessAgent): string | null {
  const state = accessState(use, grants, agent)
  if (state === 'not_needed') return null
  const name = shownText(use.server)
  const locked = lockedReason(use)
  if (state === 'allowed') return locked && `"${name}" is off. ${locked}`
  const where = 'They can allow it in ADF Studio (the agent\'s Config → MCP Servers, or Settings → MCP servers), with "adf mcp-access", or with /mcp-access in the terminal app.'
  if (state === 'changed') return `"${name}" is off for this agent: the variables it sets, or what your principal has in the server, are not what they allowed. ${where}`
  if (state === 'revoked') return `"${name}" is off for this agent: your principal revoked it. ${where}`
  return `"${name}" is off for this agent: it is your principal's own server, and they have not allowed this agent to use it. ${where}`
}
