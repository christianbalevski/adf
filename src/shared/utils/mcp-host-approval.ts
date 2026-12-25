/**
 * What an owner's host approval of an MCP server covers. The server's entry
 * is in the agent file, which is untrusted: its name and `source` say nothing
 * about its `command`. So the approval records a digest of everything that
 * decides what runs (settings.compute.hostApprovedCommands), and an entry that
 * differs is a new server to approve. It is one agent's approval: another
 * agent with a server of the same name needs its own. A salted digest, because
 * arguments and env values may hold secrets.
 *
 * A server registered in Settings is the owner's own configuration (its entry
 * is pinned to the registration, pinServerConfigToRegistration), so its name
 * and package are enough. Shared by the runtime (container-routing.ts), Studio
 * (mcp-host-placement.ts) and the CLI.
 */
import type { AgentConfig, McpServerConfig } from '../types/adf-v02.types'
import { isCodeLoadingEnv, isSecretEnv } from './mcp-host-env'
import { cleanText } from './review-text'
import { sha256Hex } from './sha256'

/** The approvals in settings.compute. */
export interface HostApprovals {
  hostApproved: string[]
  /** name → source/package recorded at approval. */
  hostApprovedSources?: Record<string, string>
  /** name → agent ID → digest (hostApprovalDigest) of the command approved for that agent; ANY_AGENT → source of an older approval. */
  hostApprovedCommands?: Record<string, Record<string, string>>
  /** Names whose entry comes from a Settings registration, not from the agent file. */
  registeredServers?: readonly string[]
}

/**
 * An approval from before commands were recorded was for every agent. When one
 * agent's command is approved, the other agents keep it under this key.
 */
const ANY_AGENT = '*'

/** The comparable source identity of an agent's server config (mirrors registrationSourceIdentity). */
export function serverSourceIdentity(server: McpServerConfig): string | null {
  if (server.source) return server.source
  if (server.npm_package) return `npm:${server.npm_package}`
  if (server.pypi_package) return `uvx:${server.pypi_package}`
  return null
}

interface HostVariable {
  name: string
  /** The literal value in the agent file. */
  value?: string
  /** A value in the agent's keystore wins over the file's; the owner may rotate it. One that decides which code runs is never taken from there. */
  stored: boolean
}

/** The variables a host process gets from the agent, and from where: what the runtime passes (agentEnv in agent-runtime-builder.ts). */
function hostVariables(server: McpServerConfig): HostVariable[] {
  const env = server.env ?? {}
  const declared = new Set([
    ...(server.env_keys ?? []),
    ...(server.env_schema ?? []).filter((e) => e.scope === 'agent').map((e) => e.key),
  ])
  // In the order in which Node takes names that differ only in case, on Windows: the first counts.
  return [...new Set([...Object.keys(env), ...declared])].filter(Boolean).sort().map((name) => ({
    name,
    ...(Object.hasOwn(env, name) ? { value: String(env[name]) } : {}),
    stored: declared.has(name) && !isCodeLoadingEnv(name),
  }))
}

const credentialPaths = (server: McpServerConfig): string[] => (server.credential_files ?? []).map((f) => f.path).sort()

const newSalt = (): string => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/** Salted digest of what an entry runs on the host: `sha256:<salt>:<hash>`. The working folder is the runtime's own, never the file's. */
export function hostApprovalDigest(server: McpServerConfig, salt = newSalt()): string {
  return `sha256:${salt}:${sha256Hex(JSON.stringify([
    3,
    salt,
    serverSourceIdentity(server),
    server.npm_package ?? null,
    server.pypi_package ?? null,
    server.command ?? null,
    server.args ?? [],
    hostVariables(server).map(({ name, value, stored }) => [name, value ?? null, stored]),
    credentialPaths(server),
  ]))}`
}

/** Is `digest` one of this very entry? */
export function digestCovers(digest: unknown, server: McpServerConfig): boolean {
  const salt = typeof digest === 'string' ? digest.split(':')[1] : undefined
  return !!salt && digest === hostApprovalDigest(server, salt)
}

/**
 * The same, for the owner to read before approving: one line for each piece of
 * file text, so that none can pass for another or for our words, and all of
 * it: a cut could hide what matters. Shown, never stored or logged: arguments
 * may hold secrets.
 */
export function describeHostCommand(server: McpServerConfig): string[] {
  const line = (label: string, value: string): string => {
    const length = [...value].length
    return `${label}${length > 80 ? ` (${length} characters)` : length ? '' : ' (empty)'}: ${cleanText(value)}`
  }
  const variables = hostVariables(server)
  return [
    ...(server.npm_package ? [line('npm package', server.npm_package)] : []),
    ...(server.pypi_package ? [line('Python package', server.pypi_package)] : []),
    ...(server.command ? [line('Command', server.command)] : []),
    ...(server.args ?? []).map((arg, i) => line(`Argument ${i + 1}`, arg)),
    ...variables.flatMap(({ name, value, stored }, i) => {
      const label = `Variable ${i + 1}`
      const loads = isCodeLoadingEnv(name)
      const first = variables.findIndex((v) => v.name.toLowerCase() === name.toLowerCase())
      const valueLabel = stored ? `${label} value while none is stored` : `${label} value`
      return [
        line(`${label}${loads ? ', can decide which code runs' : ''}`, name),
        ...(first < i ? [`${label} differs from Variable ${first + 1} only in upper and lower case: on Windows only Variable ${first + 1} counts`] : []),
        ...(stored ? [`${label} value is stored in the agent and can change`] : []),
        ...(value === undefined
          ? stored ? [] : [`${label} is stored in the agent and is not passed`]
          : [isSecretEnv(name) && !loads ? `${valueLabel} is hidden (${value.length} characters): the name looks like a secret` : line(valueLabel, value)]),
      ]
    }),
    ...credentialPaths(server).map((path, i) => line(`Credential file ${i + 1}`, path)),
  ]
}

/** A name from the file as a word of a terminal command; one that a shell could read is left out. */
const plain = (value: string, placeholder: string): string => (/^\w[\w.@-]*$/.test(value) ? value : placeholder)

/** The terminal command that shows and approves a server. */
export function approveCommand(agentId: string, serverName: string): string {
  return `adf compute approve ${plain(agentId, 'AGENT_ID')} ${plain(serverName, 'SERVER')}`
}

/** The terminal command that restarts a server. */
export function restartCommand(agentId: string, serverName: string): string {
  return `adf mcp ${plain(agentId, 'AGENT_ID')} restart ${plain(serverName, 'SERVER')}`
}

/**
 * How a server is started again, for a message: "If not, …". ADF Studio has no
 * restart for a server of an agent: the start of the agent starts it, if it is
 * registered in the runtime or the agent installed it (its entry has a `source`).
 */
export function restartWays({ id, tools, mcp }: Pick<AgentConfig, 'id' | 'tools' | 'mcp'>, serverName: string): string {
  const add = mcp?.servers?.find(s => s.name === serverName)?.source ? '' : 'chooses "Add to runtime" in the server\'s menu, if it is there, and then '
  return `the owner can start it with /mcp in the terminal app or with "${restartCommand(id, serverName)}". In ADF Studio, the owner ${add}stops and starts the agent.${
    tools.some(t => t.name === 'mcp_restart' && t.enabled) ? ' The agent can also start it with its tool mcp_restart.' : ''}`
}

/** `name` or `name@version` of a registry package. npm and uv also read paths, archives, URLs and git here. */
const NPM_SPEC = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@(?:\d+\.\d+\.\d+(?:[-+][\w.+-]+)?|[a-z][a-z0-9-]*))?$/i
const PYPI_SPEC = /^[a-z0-9](?:[\w.-]*[a-z0-9])?(?:@(?:\d[a-z0-9.]*|latest))?$/i
const ARCHIVE = /\.(?:tgz|tar|tar\.\w+|whl|zip|pyz?)$/i

/** Names whose value cannot matter for what runs. Short on purpose: no list of the others is complete. */
const HARMLESS_ENV = /^(?:DEBUG|FORCE_COLOR|LANG|LC_ALL|LOG_LEVEL|NO_COLOR|PYTHONUNBUFFERED|TZ)$/i

/**
 * Whether an entry can only start `source`'s package as published: nothing
 * but the package, in the forms Studio and mcp_install write, and no value of
 * the file's in its env. For approvals made before commands were recorded.
 */
function startsOnlyPackage(server: McpServerConfig, source: string): boolean {
  const [, kind, spec] = /^(npm|uvx):(.+)$/.exec(source) ?? []
  if (!spec || ARCHIVE.test(spec) || server.transport !== 'stdio' || server.credential_files?.length) return false
  if (!Object.keys(server.env ?? {}).every((name) => HARMLESS_ENV.test(name))) return false
  const { command, npm_package: npm, pypi_package: pypi } = server
  const args = server.args ?? []
  const bare = args.length === 0
  const only = args.length === 1 && args[0] === spec
  if (kind === 'npm') {
    if (!NPM_SPEC.test(spec) || pypi || (npm && npm !== spec)) return false
    const yes = args.length === 2 && (args[0] === '-y' || args[0] === '--yes') && args[1] === spec
    return command ? command === 'npx' && (only || yes) : !!npm && (bare || yes)
  }
  if (!PYPI_SPEC.test(spec) || npm || (pypi && pypi !== spec) || (command && command !== 'uvx')) return false
  return pypi ? bare || only : !!command && only
}

/** The owner approved this very entry of this agent, its variables included. */
export function approvedExactly(name: string, server: McpServerConfig, approvals: HostApprovals, agentId: string): boolean {
  return approvals.hostApproved.includes(name) && digestCovers(approvals.hostApprovedCommands?.[name]?.[agentId], server)
}

/** Does the owner's approval of `name` cover this agent's entry? */
export function hostApprovalMatches(name: string, server: McpServerConfig, approvals: HostApprovals, agentId: string): boolean {
  if (!approvals.hostApproved.includes(name)) return false
  const recorded = approvals.hostApprovedSources?.[name]
  if (approvals.registeredServers?.includes(name)) return !recorded || recorded === serverSourceIdentity(server)
  const commands = approvals.hostApprovedCommands?.[name] ?? {}
  if (Object.hasOwn(commands, agentId)) return approvedExactly(name, server, approvals, agentId)
  const older = Object.keys(commands).length ? commands[ANY_AGENT] : recorded
  return !!older && older === serverSourceIdentity(server) && startsOnlyPackage(server, older)
}

/** One name in a compute write's `hostApprovals`: null revokes it, anything else approves it. */
export type HostApprovalChange = null | {
  source?: string
  /** Agent ID → digest. It replaces that agent's earlier one. */
  commands?: Record<string, string>
  /** An update of an approval the writer saw: nothing when it was revoked meanwhile. */
  ifApproved?: true
}

/**
 * The compute write for an approval change: what differs between the lists the
 * writer read and the ones it wants. Never the lists themselves: written back,
 * a list read before a revoke would approve the name again.
 */
export function hostApprovalWrite<T extends Partial<HostApprovals>>(
  before: HostApprovals,
  after: T,
): Omit<T, keyof HostApprovals> & { hostApprovals?: Record<string, HostApprovalChange> } {
  const { hostApproved, hostApprovedSources: sources, hostApprovedCommands: commands, registeredServers: _, ...rest } = after
  if (!hostApproved) return rest
  const changes: Array<[string, HostApprovalChange]> = before.hostApproved.filter((name) => !hostApproved.includes(name)).map((name) => [name, null])
  for (const name of hostApproved) {
    const source = sources?.[name]
    const added = Object.entries(commands?.[name] ?? {}).filter(([agentId, digest]) => before.hostApprovedCommands?.[name]?.[agentId] !== digest)
    const known = before.hostApproved.includes(name)
    if (known && !added.length && source === before.hostApprovedSources?.[name]) continue
    changes.push([name, { ...(source ? { source } : {}), ...(added.length ? { commands: Object.fromEntries(added) } : known ? { ifApproved: true as const } : {}) }])
  }
  return { ...rest, ...(changes.length ? { hostApprovals: Object.fromEntries(changes) } : {}) }
}

/**
 * The approvals after a compute write. Only `hostApprovals` approves. A list
 * in the write, from an older client, can revoke; the names it would add are
 * `ignored`, and so are its sources and commands.
 */
export function mergeHostApprovals(stored: Record<string, unknown>, write: Record<string, unknown>): Partial<HostApprovals> & { ignored: string[] } {
  const listed = Array.isArray(write.hostApproved) ? write.hostApproved as string[] : null
  const names = new Set((Array.isArray(stored.hostApproved) ? stored.hostApproved as string[] : []).filter((name) => !listed || listed.includes(name)))
  const ignored = (listed ?? []).filter((name) => !names.has(name))
  const entries = <V>(value: unknown): Map<string, V> => new Map(Object.entries((value ?? {}) as Record<string, V>))
  const sources = entries<string>(stored.hostApprovedSources)
  const commands = entries<Record<string, string>>(stored.hostApprovedCommands)
  for (const [name, change] of entries<HostApprovalChange>(write.hostApprovals)) {
    if (!change) { names.delete(name); continue }
    if (change.ifApproved && !names.has(name)) { ignored.push(name); continue }
    const older = sources.get(name)
    if (!names.has(name)) commands.delete(name)
    else if (change.commands && older && !Object.keys(commands.get(name) ?? {}).length) commands.set(name, { [ANY_AGENT]: older })
    names.add(name)
    if (change.source) sources.set(name, change.source)
    else sources.delete(name)
    if (change.commands) commands.set(name, { ...commands.get(name), ...change.commands })
  }
  const kept = <V>(map: Map<string, V>): Record<string, V> => Object.fromEntries([...map].filter(([name]) => names.has(name)))
  return {
    ...('hostApproved' in stored || listed || names.size ? { hostApproved: [...names] } : {}),
    ...(sources.size ? { hostApprovedSources: kept(sources) } : {}),
    ...(commands.size ? { hostApprovedCommands: kept(commands) } : {}),
    ignored,
  }
}

/**
 * Why a compute write's approvals are not in the settings the runtime answered
 * with, or null. A runtime from before `hostApprovals` stores the field and
 * ignores it: a revoke must not look done there.
 */
export function hostApprovalsNotSaved(write: unknown, saved: unknown): string | null {
  const changes = Object.entries((write as { hostApprovals?: Record<string, HostApprovalChange> } | null)?.hostApprovals ?? {})
  const now = (saved ?? {}) as Partial<HostApprovals>
  const failed = (revoke: boolean): string => changes.filter(([name, change]) => {
    const approved = now.hostApproved?.includes(name) === true
    if (!change) return revoke && approved
    if (revoke || (change.ifApproved && !approved)) return false
    return !approved || Object.entries(change.commands ?? {}).some(([agentId, digest]) => now.hostApprovedCommands?.[name]?.[agentId] !== digest)
  }).map(([name]) => cleanText(name)).join(', ')
  const older = 'This runtime is an older version that does not know this kind of approval. Update it'
  const kept = failed(true)
  if (kept) return `Still approved for the host: ${kept}. ${older}, or turn off Host access.`
  const missing = failed(false)
  return missing ? `Not approved for the host: ${missing}. ${older}, then allow it again.` : null
}
