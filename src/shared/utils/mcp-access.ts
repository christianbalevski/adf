/**
 * What an agent gets when it uses an MCP server of the runtime's settings, and
 * what it sets there itself. The owner allows both together, per agent
 * (services/mcp-access-grants.ts). Pure, so the connect, the owner's list and
 * the count before an update (scripts/mcp-access-count.ts) use one rule.
 */
import type { McpServerConfig } from '../types/adf-v02.types'
import type { McpServerRegistration } from '../types/ipc.types'
import type { McpAccessRow } from '../types/mcp-access.types'
import { WARNING, type HostBindingDetail } from './host-stream-bindings'
import { getMcpRegistrationEnvKeys, registrationAppEnv } from './mcp-config'
import { isSecretEnv } from './mcp-host-env'
import { writeOut } from './review-text'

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

/** What an approval covers besides the agent and the server. */
export function accessContent(variables: readonly AgentVariable[]): string {
  return JSON.stringify(variables.map(({ name, value, replaces }) => [name, value, replaces === true]))
}

/** What the owner has in this server, in words. Empty: nothing. */
export function ownerStake(registration: McpServerRegistration, onHost: boolean): string[] {
  const values = Object.keys(registrationAppEnv(registration))
  return [
    ...(onHost ? ['runs on this computer, with your permissions'] : []),
    ...(values.length ? [`your values for ${values.join(', ')}`] : []),
    ...(registration.args?.some(Boolean) ? ['your arguments'] : []),
    ...(registration.credentialFiles?.length ? ['your credential files'] : []),
    ...(registration.auth ? ['your sign-in'] : []),
  ]
}

/** Whether an agent may use this server only after the owner allowed it. */
export function needsAccess(registration: McpServerRegistration, onHost: boolean): boolean {
  return registration.type !== 'http' && !registration.url && ownerStake(registration, onHost).length > 0
}

/** The server does not start: the owner has not allowed this agent to use it so. */
export class McpAccessError extends Error {}

/** Off until the owner allows it. */
export function accessWaits(row: Pick<McpAccessRow, 'needed' | 'state'>): boolean {
  return row.needed && row.state !== 'allowed'
}

/** `used` is the entry the runtime starts (pinServerConfigToRegistration). */
export function describeAccess(used: McpServerConfig, registration: McpServerRegistration, onHost: boolean, variables: readonly AgentVariable[], unreadable: readonly string[] = []): HostBindingDetail[] {
  return [
    { label: 'Server', value: `${writeOut(used.name)}, from your settings` },
    ...ownerStake(registration, onHost).map(value => ({ label: 'The agent gets', value: writeOut(value) })),
    ...variables.map(v => ({
      label: v.stored ? 'The agent sets (stored in its identity)' : 'The agent sets',
      value: isSecretEnv(v.name) ? `${writeOut(v.name)} (value hidden)` : `${writeOut(v.name)}=${writeOut(v.value)}`,
    })),
    ...unreadable.map(name => ({ label: 'The agent sets (stored in its identity)', value: `${writeOut(name)} (value not readable now)` })),
    ...variables.filter(v => v.replaces).map(v => ({ label: WARNING, value: `${writeOut(v.name)} replaces your value` })),
    ...(variables.length + unreadable.length > 0
      ? [{ label: WARNING, value: 'A variable can change how the server works. Allow only values you know.' }]
      : []),
  ]
}
