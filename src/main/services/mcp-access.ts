import { createHash } from 'node:crypto'
import { readFileIdentity } from '../runtime/identity-provisioner'
import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import type { McpAccessState } from '../../shared/types/mcp-access.types'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { WARNING, type HostBindingDetail } from '../../shared/utils/host-stream-bindings'
import { getMcpRegistrationEnvKeys, isSensitiveMcpHeader, mcpCredentialRef, mcpUrlKeyParts, pinServerConfigToRegistration, registrationAppEnv, registrationSourceIdentity, shownMcpUrl } from '../../shared/utils/mcp-config'
import { REVOKED_BY_OWNER } from '../../shared/utils/approval-text'
import { hostSafeEnv, isSecretEnv } from '../../shared/utils/mcp-host-env'
import { shownText, writeOut } from '../../shared/utils/review-text'
import type { AgentReviews } from './agent-review'
import { computeRoutingSettings, runsOnHost, shouldIsolate } from './container-routing'
import type { AccessUse, McpAccessAgent, McpAccessGrants } from './mcp-access-grants'
import { credentialFilePurpose } from './mcp-credential-files'
import { hasPrivateArguments } from './mcp-private-arguments'
import { mcpCredentialOwner } from './mcp-server-home'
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
 * registration whose credentials are stored per agent. For a local server they
 * count when it holds values of the owner too: they can say where it sends
 * those. A remote server's address comes from the registration alone.
 */
export function agentVariables(registration: McpServerRegistration, file: Record<string, string>, stored: Record<string, string>): AgentVariable[] {
  const settings = registrationAppEnv(registration)
  const names = Object.keys(settings)
  // Windows does not tell GITHUB_TOKEN from github_token.
  const sets = (name: string): boolean => names.some(key => key.toLowerCase() === name.toLowerCase())
  const perAgent = new Set(registration.credentialStorage === 'agent' && (names.length === 0 || isRemote(registration)) ? getMcpRegistrationEnvKeys(registration) : [])
  const all = new Map<string, AgentVariable>()
  for (const [name, value] of Object.entries(file)) {
    if (!Object.hasOwn(settings, name)) all.set(name, { name, value: String(value), ...(sets(name) ? { replaces: true as const } : {}) })
  }
  for (const [name, value] of Object.entries(stored)) all.set(name, { name, value, stored: true, ...(sets(name) ? { replaces: true as const } : {}) })
  return [...all.values()].filter(v => !perAgent.has(v.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** A credential file of the server that is stored in the agent. */
export interface AgentCredentialFile {
  path: string
  hash: string
}

/** The credential files a server gets from the agent, and the paths of those that cannot be read now. */
function agentFiles(used: McpServerConfig, registration: McpServerRegistration, identity: AgentIdentity): { files: AgentCredentialFile[]; locked: string[] } {
  const files: AgentCredentialFile[] = []
  const locked: string[] = []
  if (mcpCredentialOwner(registration, '').kind === 'app') return { files, locked }
  for (const { path } of used.credential_files ?? []) {
    const purpose = credentialFilePurpose(used, path)
    if (!identity.has(purpose)) continue
    const stored = identity.read(purpose)
    if (stored === null) locked.push(path)
    else files.push({ path, hash: createHash('sha256').update(fileContent(stored)).digest('hex') })
  }
  return { files, locked }
}

/** Without the time of the capture: the same file stored again is no change. */
function fileContent(stored: string): string {
  try {
    const { data, mode } = JSON.parse(stored) as { data?: unknown; mode?: unknown }
    return JSON.stringify([data, mode])
  } catch {
    return stored
  }
}

/** What the agent supplies, comparable. */
export function accessContent(variables: readonly AgentVariable[], files: readonly AgentCredentialFile[] = []): string {
  return JSON.stringify([...variables.map(({ name, value, replaces }) => [name, value, replaces === true]), ...files.map(({ path, hash }) => ['file', path, hash])])
}

const isRemote = (registration: McpServerRegistration): boolean => registration.type === 'http' || !!registration.url

/** The headers set in the registration itself, as they are sent (buildMcpServerConfigFromRegistration). */
const ownHeaders = (registration: McpServerRegistration): string[] =>
  (registration.headers ?? []).filter(({ key, value }) => key && value && !isSensitiveMcpHeader(key)).map(({ key }) => key)

/** What the owner has in this server besides the host, in words. */
function ownerValues(registration: McpServerRegistration): string[] {
  const token = isRemote(registration) && !registration.oauth ? registration.bearerTokenEnvVar : undefined
  const all = Object.keys(registrationAppEnv(registration))
  const values = all.filter(key => key !== token)
  if (isRemote(registration)) {
    const headers = ownHeaders(registration)
    return [
      ...(mcpUrlKeyParts(registration.url).length ? ['your address, which can contain a key'] : []),
      ...(token && all.includes(token) ? ['your token'] : []),
      ...(registration.oauth ? ['your sign-in, if you have signed in'] : []),
      ...(values.length ? [`your values for ${values.join(', ')}`] : []),
      ...(headers.length ? [`your headers ${headers.join(', ')}`] : []),
    ]
  }
  return [
    ...(values.length ? [`your values for ${values.join(', ')}`] : []),
    ...(hasPrivateArguments(registration) ? ['your arguments, which can contain a key, an address or a path'] : []),
    ...(registration.credentialFiles?.length ? [mcpCredentialOwner(registration, '').kind === 'app' ? 'your credential files' : 'credential files kept in the agent'] : []),
    ...(registration.auth ? ['your sign-in'] : []),
  ]
}

/** Whether an agent may use this server only after the owner allowed it. */
export function needsAccess(registration: McpServerRegistration, onHost: boolean): boolean {
  return onHost || ownerValues(registration).length > 0
}

/** Which server this is, and each thing of the owner in it, without values: a new value for the same key is no new thing. */
export function accessCovers(registration: McpServerRegistration, onHost: boolean): string[] {
  return [
    `server ${JSON.stringify([registration.id || [registration.command, registration.args], isRemote(registration) ? shownMcpUrl(registration.url) : registrationSourceIdentity(registration)])}`,
    ...(onHost ? ['host'] : []),
    ...Object.keys(registrationAppEnv(registration)).map(key => `value ${key}`),
    ...(isRemote(registration) ? [...mcpUrlKeyParts(registration.url).map(part => `address ${part}`), ...ownHeaders(registration).map(key => `header ${key}`), ...(registration.oauth ? ['sign-in'] : [])] : localCovers(registration)),
  ]
}

function localCovers(registration: McpServerRegistration): string[] {
  return [
    ...(hasPrivateArguments(registration) ? ['arguments'] : []),
    ...(registration.credentialFiles ?? []).map(file => `file ${file.path}`),
    ...(registration.auth ? ['sign-in'] : []),
  ]
}

/** `used` is the entry the runtime starts (pinServerConfigToRegistration). */
export function describeAccess(used: McpServerConfig, registration: McpServerRegistration, onHost: boolean, variables: readonly AgentVariable[], unreadable: readonly string[] = [], files: readonly AgentCredentialFile[] = []): HostBindingDetail[] {
  const STORED = 'The agent sets (stored in its identity)'
  return [
    { label: 'Server', value: `${writeOut(used.name)}, from your settings` },
    ...(isRemote(registration) ? [{ label: 'Connects to', value: `${writeOut(shownMcpUrl(registration.url))}, from your settings` }] : []),
    ...(onHost ? [{ label: 'Runs', value: 'on this computer, with your permissions' }] : []),
    ...ownerValues(registration).map(value => ({ label: 'Uses', value: writeOut(value) })),
    // A stored value leaves the daemon only through the reveal routes.
    ...variables.map(v => (v.stored
      ? { label: STORED, value: `${writeOut(v.name)} (value hidden)` }
      : { label: 'The agent sets', value: isSecretEnv(v.name) ? `${writeOut(v.name)} (value hidden)` : `${writeOut(v.name)}=${writeOut(v.value)}` })),
    ...files.map(({ path }) => ({ label: 'The agent supplies the file', value: `${writeOut(path)} (content hidden)` })),
    ...unreadable.map(name => ({ label: STORED, value: `${writeOut(name)} (value not readable now)` })),
    ...variables.filter(v => v.replaces).map(v => ({ label: WARNING, value: `The agent's ${writeOut(v.name)} is used instead of yours` })),
    ...(variables.length + unreadable.length + files.length > 0
      ? [{ label: WARNING, value: 'This comes from the agent. It can change where the server connects or what it may do. Check all of it.' }]
      : []),
  ]
}

/** The agent's stored values, as far as they can be read now. */
export interface AgentIdentity {
  has(purpose: string): boolean
  read(purpose: string): string | null
}

/** One server of the settings that an agent lists. */
export interface AgentServerUse extends AccessUse {
  needed: boolean
  variables: AgentVariable[]
  files: AgentCredentialFile[]
  /** Stored variables and files that are there and cannot be read now. */
  unreadable: string[]
  details: HostBindingDetail[]
}

/** `identity` as it is read first: what was compared is what is used, whatever is stored meanwhile. */
export function readOnce(identity: AgentIdentity): AgentIdentity {
  const present = new Map<string, boolean>()
  const values = new Map<string, string | null>()
  const has = (purpose: string): boolean => {
    if (!present.has(purpose)) present.set(purpose, identity.has(purpose))
    return present.get(purpose)!
  }
  return {
    has,
    read: (purpose) => {
      if (!values.has(purpose)) values.set(purpose, has(purpose) ? identity.read(purpose) : null)
      return values.get(purpose)!
    },
  }
}

export const NO_VARIABLES = accessContent([])

/** Whether the agent supplies anything of its own: a variable or a file. */
export function hasVariables(use: Pick<AgentServerUse, 'variables' | 'files' | 'unreadable'>): boolean {
  return use.variables.length + use.files.length + use.unreadable.length > 0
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
  const { files, locked: lockedFiles } = agentFiles(used, registration, identity)
  const unreadable = [...agentVariables(registration, {}, Object.fromEntries(locked.map(key => [key, '']))).map(v => v.name), ...lockedFiles.map(path => `the file ${path}`)]
  const variables = agentVariables(registration, file, stored)
  return {
    server: used.name,
    needed: needsAccess(registration, onHost),
    variables,
    files,
    unreadable,
    content: accessContent(variables, files),
    covers: accessCovers(registration, onHost),
    details: describeAccess(used, registration, onHost, variables, unreadable, files),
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

/** Every server of the settings that `config` lists. */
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
    if (!registration) continue
    const used = pinServerConfigToRegistration(entry, registration, shouldIsolate(config, network))
    const onHost = !isRemote(registration) && runsOnHost(used, config, { ...routing, registeredServers: [used.name] }, hasPodman)
    const passed = (env: Record<string, string>): Record<string, string> => (onHost ? hostSafeEnv(env).env : env)
    uses.push(serverUse(used, registration, onHost, passed(used.env ?? {}), passed(resolveMcpEnvVars(used, identity.read)), identity))
  }
  return uses
}

/**
 * The state of one use. What cannot be read cannot be compared: then the
 * owner's last answer stands. A revoke holds also where no approval is needed.
 */
export function accessState(use: AgentServerUse, grants: McpAccessGrants | null, agent: McpAccessAgent): McpAccessState {
  const answer = grants?.state(agent, use, { variables: use.unreadable.length === 0 }) ?? 'off'
  return use.needed || answer === 'revoked' ? answer : 'not_needed'
}

/**
 * Of the agents the owner accepted before approvals existed (`ids`), the files
 * that are those agents. A record that names an identity fits the files with
 * exactly that one. A record that names only an id fits any file with that id:
 * with several, none counts.
 *
 * `undecided`: the ids whose record names an identity that cannot be compared
 * now, because the one of a file with that id is not readable, or the file is
 * not (`unchecked`: some could not be read), and no file is that agent. An identity proves the file
 * whenever it is read; an id does not.
 */
export function existingAgents<T extends { config: AgentConfig; filePath: string }>(agents: readonly T[], ids: readonly string[], reviews: AgentReviews, unchecked = false): { existing: T[]; undecided: string[] } {
  const covers = ({ config, filePath }: T): boolean => {
    try { return reviews.covers(config, filePath) } catch { return false }
  }
  // The first look can settle a record on one identity; the second one counts.
  const accepted = agents.filter(a => ids.includes(a.config.id) && covers(a)).filter(covers)
  const didOf = ({ filePath }: T): string | null => {
    try { return readFileIdentity(filePath)?.did ?? null } catch { return null }
  }
  const existing = accepted.filter((a) => {
    const record = reviews.recordOf(a.config.id)
    return record?.startsWith('did:') ? didOf(a) === record : accepted.filter(b => b.config.id === a.config.id).length === 1
  })
  const undecided = ids.filter((id) => {
    if (!reviews.recordOf(id)?.startsWith('did:') || existing.some(a => a.config.id === id)) return false
    const files = agents.filter(a => a.config.id === id)
    return files.length ? files.some(a => didOf(a) === null) : unchecked
  })
  return { existing, undecided }
}

/** Why what the agent has stored cannot be compared now, or null. `open`: the agent runs or its document is open. */
export function lockedReason(use: Pick<AgentServerUse, 'unreadable'>, open: boolean): string | null {
  if (!use.unreadable.length) return null
  const what = `What the agent has stored (${use.unreadable.map(shownText).join(', ')}) cannot be read while`
  return open ? `${what} its credentials are locked. Unlock the agent, then restart the server.` : `${what} the agent is closed. Open or start the agent to check it.`
}

/** Why the server may not start for this agent now, or null. */
export function accessProblem(use: AgentServerUse, grants: McpAccessGrants | null, agent: McpAccessAgent): string | null {
  const state = accessState(use, grants, agent)
  if (state === 'not_needed') return null
  const name = shownText(use.server)
  const locked = lockedReason(use, true)
  if (state === 'allowed') return locked && `"${name}" is off. ${locked}`
  const where = 'They can allow it in ADF Studio (the agent\'s Config → MCP Servers, or Settings → MCP servers), with "adf mcp-access", or with /mcp-access in the terminal app.'
  if (state === 'changed') return `"${name}" is off for this agent: what it supplies, or what your principal has in the server, is not what they allowed. ${where}`
  if (state === 'revoked') return `"${name}" is off for this agent: ${REVOKED_BY_OWNER}. ${where}`
  return `"${name}" is off for this agent: it is your principal's own server, and they have not allowed this agent to use it. ${where}`
}
