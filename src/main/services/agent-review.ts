import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'
import type {
  AgentConfigSummary,
  McpServerRegistration,
  ReviewComputeTarget,
  ReviewEnvelopeState,
  ReviewIdentitySummary,
  HostProgramVariable,
  ProviderConfig,
} from '../../shared/types/ipc.types'
import { activeTargetIds, configuredTargetIds, registeredEndpoint } from '../../shared/utils/compute-targets'
import { pinServerConfigToRegistration } from '../../shared/utils/mcp-config'
import { HOST_BINDING_OFF, processVariables, serverCommand, serverVariables } from '../../shared/utils/review-mcp'
import { isHostProcess, listHostBindings } from '../../shared/utils/host-stream-bindings'
import { quotedShort } from '../../shared/utils/compute-target'
import { fileText, shownPath } from '../../shared/utils/review-text'
import { buildComputeCapabilities } from '../tools/built-in/compute-capabilities'
import { availableTargets } from '../tools/built-in/compute-target'
import { computeRoutingSettings, needsHostApproval, shouldContainerize, type ComputeSettings } from './container-routing'
import type { PodmanService } from './podman.service'
import { readFileIdentity } from '../runtime/identity-provisioner'
import type { NetworkRule } from '../../shared/utils/agent-network'

/**
 * How a review was accepted, kept as the map's value: the DID of the agent.
 * An id is no secret, so it then counts only in a file that holds that DID's
 * private key, or whose identity is sealed to this install.
 * Any other value (a hash from an old build, the array form) reads as
 * 'accepted': the agent had no such identity yet. Its id alone counts until a
 * file with that id opens with this machine's key, which settles the record.
 */
const namesAgent = (record: string): boolean => record.startsWith('did:')

/** 'owner_locked': reviewed, but only the owner key, which is not readable now, can tell whether this file is that agent. */
export type ReviewState = 'reviewed' | 'unreviewed' | 'owner_locked'

/** Configs whose file was already checked against a record: folder listings reuse a peek while its file is unchanged. */
const checked = new WeakMap<object, string>()

/**
 * The reviews the owner accepted, in the `reviewedAgents` setting (a map, or
 * the older list of ids). Accepting an agent once is enough: later config
 * changes ask for no new review.
 */
export class AgentReviews {
  constructor(private readonly settings: { get(key: string): unknown; set?(key: string, value: unknown): void } | undefined) {}

  /** How the agent with this id was accepted, or null. It says nothing about a file: ask `covers`. */
  recordOf(id: string): string | null {
    const raw = this.settings?.get('reviewedAgents')
    if (Array.isArray(raw)) return raw.includes(id) ? 'accepted' : null
    // Inherited and non-enumerable properties never grant review.
    if (!raw || typeof raw !== 'object' || typeof id !== 'string' || !Object.prototype.propertyIsEnumerable.call(raw, id)) return null
    return String((raw as Record<string, unknown>)[id])
  }

  /** Whether the file at `filePath`, whose config was just read, is a reviewed agent. */
  covers(config: Pick<AgentConfig, 'id'>, filePath: string): boolean {
    return this.stateOf(config, filePath) === 'reviewed'
  }

  /** Where the file at `filePath`, whose config was just read, stands. */
  stateOf(config: Pick<AgentConfig, 'id'>, filePath: string): ReviewState {
    const record = this.recordOf(config.id)
    if (record === null) return 'unreviewed'
    if (checked.get(config) === record) return 'reviewed'
    const identity = readFileIdentity(filePath)
    if (namesAgent(record)) {
      const isAgent = !!identity && (identity.opensWith !== null || identity.did === record)
      if (!isAgent) return identity?.ownerKeyMissing ? 'owner_locked' : 'unreviewed'
    } else if (identity?.opensWith === 'machine' && identity.did) {
      // Only then can a later start without the owner key check it too.
      this.record(config.id, identity.did)
    }
    checked.set(config, this.recordOf(config.id) ?? record)
    return 'reviewed'
  }

  /** Record the owner's review of this agent, held by the file at `filePath`. */
  accept(config: Pick<AgentConfig, 'id'>, filePath: string): void {
    const identity = readFileIdentity(filePath)
    this.record(config.id, (identity?.opensWith !== 'owner' && identity?.did) || 'accepted')
  }

  /** Nothing is kept in a read-only store. */
  private record(id: string, how: string): void {
    const raw = this.settings?.get('reviewedAgents')
    const existing = Array.isArray(raw) ? Object.fromEntries(raw.map((id) => [String(id), 'accepted'])) : raw
    this.settings?.set?.('reviewedAgents', { ...(existing as object | undefined), [id]: how })
  }
}

/** The file's own providers that app settings do not list, as app settings would hold them: no key, it stays in the agent. */
export function unlistedFileProviders(config: AgentConfig, appProviders: ProviderConfig[]): ProviderConfig[] {
  const known = new Set(appProviders.map((p) => p.id))
  return (config.providers ?? []).filter((p) => !known.has(p.id))
    .map((entry) => ({ ...(entry as unknown as ProviderConfig), apiKey: '', credentialStorage: 'agent' }))
}

export interface ReviewIdentityInput {
  agentDid: string | null
  fileOwnerDid: string | null
  fileRuntimeDid: string | null
  localOwnerDid: string
  localRuntimeDid: string
  identityEnvelope: ReviewEnvelopeState
  credentialsEnvelope: ReviewEnvelopeState
  sharePasswordSet: boolean
  filePasswordProtected: boolean
  /** Owner encryption key is derivable (seed phrase present on this install). */
  ownerKeyAvailable: boolean
}

/**
 * Classify how a file's identity relates to the local owner (spec D10/D11).
 *
 * A file without identity keys is 'unclaimed' even when its adf_owner_did
 * meta matches the local owner: meta alone is forgeable, and the owner
 * attestation that would prove it cannot exist without an agent DID to be
 * its subject. Stripping identity must never shortcut review.
 */
export function deriveReviewIdentity(input: ReviewIdentityInput): ReviewIdentitySummary {
  const credentialsLocked =
    input.credentialsEnvelope === 'locked' || input.credentialsEnvelope === 'foreign'

  let scenario: ReviewIdentitySummary['scenario']
  let seedUnavailable = false

  if (!input.agentDid) {
    scenario = 'unclaimed'
  } else if (input.fileOwnerDid && input.fileOwnerDid === input.localOwnerDid) {
    const identityLocked =
      input.identityEnvelope === 'locked' || input.identityEnvelope === 'foreign'
    scenario =
      identityLocked || (input.fileRuntimeDid && input.fileRuntimeDid !== input.localRuntimeDid)
        ? 'recognized'
        : 'mine'
    seedUnavailable = identityLocked && !input.ownerKeyAvailable
  } else {
    scenario = 'foreign'
  }

  return {
    agentDid: input.agentDid,
    fileOwnerDid: input.fileOwnerDid,
    ownerIsYou: !!input.fileOwnerDid && input.fileOwnerDid === input.localOwnerDid,
    scenario,
    needsClaim: scenario === 'foreign' || scenario === 'unclaimed',
    sharePasswordSet: input.sharePasswordSet,
    credentialsLocked,
    filePasswordProtected: input.filePasswordProtected,
    seedUnavailable,
  }
}

/** Tools that warrant amber highlight in the review screen. */
const NOTABLE_TOOLS = new Set([
  'compute_exec', 'sys_code', 'sys_lambda', 'fs_transfer',
  'mcp_install', 'mcp_restart', 'mcp_uninstall', 'sys_fetch', 'db_execute',
  'sys_create_adf', 'adf_shell',
])

/** An assignment that is a working directory: its external target, name and path. */
const FOLDER_ID = /^([^#]+)#([^:]+):(\/[^]*)$/

/** The folder of a target, for the review. The file chose it. */
function folderFields(workdir: string): { folder: string; shortenedFrom?: number; note: string } {
  const { text, shortenedFrom, up } = shownPath(workdir)
  return {
    folder: text,
    ...(shortenedFrom ? { shortenedFrom } : {}),
    note: up === 'above-root' ? '. The file writes this path with ".." and goes above /'
      : up ? '. The file writes this path with ".."' : '',
  }
}

/** A value in the file that is no usable target, as text. */
function unusableValue(value: string, status: 'missing' | 'unassigned' | 'unchecked', detail: string): ReviewComputeTarget {
  const { text, shortenedFrom } = fileText(value)
  return { name: text, nameFromFile: true, kind: 'external', status, detail, ...(shortenedFrom ? { shortenedFrom } : {}) }
}

/** An ID in the file that resolved to nothing. */
function unresolved(id: string, status: 'missing' | 'unassigned' | 'unchecked', detail: string): ReviewComputeTarget {
  const [, base, alias, workdir] = FOLDER_ID.exec(id) ?? []
  if (workdir !== undefined) {
    const { note, ...folder } = folderFields(workdir)
    return { name: fileText(`${base}#${alias}`).text, nameFromFile: true, kind: 'external', status, detail: `${detail}${note}`, ...folder }
  }
  return unusableValue(id, status, detail)
}

/** What the review shows from the runtime's settings. Undefined only when there are no settings at all. */
export interface ReviewRuntimeSettings {
  /** The `compute` setting. */
  compute: unknown
  /** The `mcpServers` setting: the servers the owner registered. */
  mcpServers: unknown
  /** The agent's network limit. */
  network?: NetworkRule
}

interface ReviewedServer { server: McpServerConfig; registered: boolean }

/** The file's servers as the runtime connects them: a registration with the same name replaces the file's entry (AgentRuntimeBuilder). */
function effectiveServers(config: AgentConfig, registrations: unknown): ReviewedServer[] {
  const registered = Array.isArray(registrations) ? registrations as McpServerRegistration[] : []
  return (config.mcp?.servers ?? []).map((server) => {
    const registration = registered.find((r) => r?.name === server.name)
    return registration
      ? { server: pinServerConfigToRegistration(server, registration), registered: true }
      : { server, registered: false }
  })
}

const variables = (env: HostProgramVariable[]): { env?: HostProgramVariable[] } => env.length > 0 ? { env } : {}

/** The declared stream bindings that ask to start a program on this computer. */
function hostBindings(config: AgentConfig): NonNullable<AgentConfigSummary['hostBindings']> {
  if (!config.stream_bind?.host_process_bind) return []
  return listHostBindings(config).flatMap(({ id, request: { a, b } }) => [a, b].filter(isHostProcess).map((end) => ({
    id, command: end.command, ...(end.cwd ? { cwd: end.cwd } : {}), ...variables(processVariables(end.env)),
  })))
}

/** Where the runtime would run this server. */
function serverRunsOn({ server, registered }: ReviewedServer, config: AgentConfig, settings: ComputeSettings): 'host' | 'container' | 'remote' {
  if (server.transport === 'http') return 'remote'
  return shouldContainerize(server.name, server, config, registered ? { ...settings, registeredServers: [server.name] } : settings) ? 'container' : 'host'
}

/**
 * The targets compute_exec and fs_transfer would accept from this agent, from
 * the runtime's own resolver, plus the assigned ones it would refuse, plus the
 * other ways to run something on this computer (MCP servers, stream_bind).
 * Podman is assumed to run: whether it does is not a property of the file.
 */
function reviewCompute(config: AgentConfig, computeSettings: unknown, servers: ReviewedServer[], network: NetworkRule | undefined, unusable: Array<[string, unknown]>): Pick<AgentConfigSummary, 'computeTier' | 'computeTargets'> {
  const checked = computeSettings !== undefined
  const routing = computeRoutingSettings(computeSettings, network)
  const capabilities = (runtimeHostAllowed: boolean) => buildComputeCapabilities(config, {
    podmanService: {} as PodmanService, computeSettings, runtimeHostAllowed, network,
  })
  const caps = capabilities(true)
  const granted = new Set(availableTargets(caps))
  const usable = routing.hostAccessEnabled ? granted : new Set(availableTargets(capabilities(false)))
  const targets: ReviewComputeTarget[] = []

  if (granted.has('isolated')) targets.push({ name: 'isolated', kind: 'isolated', status: 'available', detail: 'Its own container' })
  if (granted.has('shared')) targets.push({ name: 'shared', kind: 'shared', status: 'available', detail: 'Container shared with other agents' })
  if (caps.hasHost) {
    const what = granted.has('host') ? 'This computer, with your user account, also for MCP servers' : 'This computer, for MCP servers only'
    targets.push({
      name: 'host',
      kind: 'host',
      ...(!checked ? { status: 'unchecked', detail: `${what}. Not checked whether host access is on` }
        : routing.hostAccessEnabled ? { status: 'available', detail: what }
          : { status: 'needs_host_access', detail: `${what}. Blocked while host access is off in Settings > Compute` }),
    })
  } else {
    // The owner's settings can put MCP servers here without the agent's own
    // host access. The plain server stands for one the agent installs later.
    const plain: ReviewedServer = { server: { name: '', transport: 'stdio' }, registered: false }
    if ([...servers, plain].some((server) => serverRunsOn(server, config, routing) === 'host')) {
      targets.push({ name: 'host', kind: 'host', status: 'available', detail: 'This computer, for MCP servers only, because of your compute settings' })
    }
  }
  if (config.stream_bind?.host_process_bind) {
    targets.push({ name: 'host', kind: 'host', status: 'available', detail: `Programs through stream_bind. The file only asks for them: each one is ${HOST_BINDING_OFF}, also when host access is on` })
  }

  if (config.stream_bind?.container_shared_bind) {
    targets.push({ name: 'shared', kind: 'shared', status: 'available', detail: 'Programs in the container shared with other agents, through stream_bind. This file turns it on, and the list of allowed targets does not block it' })
  }
  if (config.stream_bind?.container_isolated_bind) {
    targets.push({ name: 'isolated', kind: 'isolated', status: 'available', detail: 'Programs in new containers from an image the agent chooses, through stream_bind. This file turns it on, and the list of allowed targets does not block it' })
  }

  for (const [name, value] of unusable) targets.push(unusableValue(`compute.${name}: ${JSON.stringify(value)}`, 'missing', 'Not usable: not true or false, so it counts as not set'))

  const external = caps.externalTargets ?? {}
  const aliasOf = new Map(Object.entries(external).map(([alias, target]) => [target.id, alias]))
  const { allowed_targets, target: single } = config.compute ?? {}
  const listed: unknown = allowed_targets ?? (single ? [single] : [])
  const odd = Array.isArray(listed) ? listed.filter(id => typeof id !== 'string') : [listed]
  for (const value of odd) targets.push(unusableValue(JSON.stringify(value), 'missing', 'Not usable: not the ID of a target'))
  const ids = configuredTargetIds(config.compute) ?? []
  const active = new Set(activeTargetIds(ids))
  for (const id of new Set(ids)) {
    if (id === 'isolated' || id === 'shared' || id === 'host') continue
    const alias = aliasOf.get(id)
    if (!active.has(id)) {
      targets.push(unresolved(id, 'unassigned', 'Not usable: the target it belongs to is not assigned'))
    } else if (!checked) {
      targets.push(unresolved(id, 'unchecked', 'External target. Not checked whether it exists on this computer'))
    } else if (alias === undefined) {
      targets.push(unresolved(id, 'missing', 'Not usable: no target with this ID on this computer'))
    } else {
      const endpoint = registeredEndpoint(id)
      const base = endpoint === id ? undefined : aliasOf.get(endpoint)
      const { note, ...folder } = base === undefined ? { note: '' } : folderFields(external[alias].workdir)
      const what = base !== undefined
        ? `A folder on external target ${quotedShort(external[base].name, 80)} (${base}). The file chose the folder and the part of the name after --${note}`
        : `External target ${quotedShort(external[alias].name, 80)}, set up on this computer`
      targets.push({
        name: alias,
        kind: 'external',
        ...(base === undefined ? {} : { nameFromFile: true, ...folder }),
        ...(usable.has(alias) ? { status: 'available', detail: what }
          : { status: 'needs_host_access', detail: `${what}. Blocked without host access for both the agent and this runtime` }),
      })
    }
  }

  const host = targets.some((target) => target.kind === 'host')
  return { computeTier: host ? 'host' : caps.hasIsolated ? 'isolated' : 'shared', computeTargets: targets }
}

/**
 * Build a flattened, presentation-oriented summary of an agent config
 * for the review dialog. The `provider` section is attached by the
 * FILE_CHECK_REVIEW handler — probing provider credentials is async and
 * needs app settings, which this pure builder deliberately has no access to.
 *
 * Pass undefined `settings` only when there are no runtime settings at all:
 * targets are then "not checked".
 * `unusable` are the compute switches that reading left out of `config`.
 */
export function buildConfigSummary(
  config: AgentConfig,
  identity: ReviewIdentitySummary,
  settings: ReviewRuntimeSettings | undefined,
  unusable: Array<[string, unknown]> = [],
): Omit<AgentConfigSummary, 'provider'> {
  // Tools
  const tools = (config.tools ?? []).map((t) => ({
    name: t.name,
    enabled: t.enabled,
    notable: NOTABLE_TOOLS.has(t.name),
  }))

  // MCP servers
  const computeSettings = settings && (settings.compute ?? {})
  const network = settings?.network
  const routing = settings && computeRoutingSettings(computeSettings, network)
  const servers = effectiveServers(config, settings?.mcpServers)
  const mcpServers = servers.map((server) => {
    const { server: s, registered } = server
    const runLocation = s.run_location ?? (s.host_requested ? 'host' as const : undefined)
    const runsOn = routing && serverRunsOn(server, config, routing)
    const unapproved = !registered && s.transport !== 'http' && runLocation === 'host' && runsOn !== 'host' && needsHostApproval(s, config, routing ?? computeRoutingSettings(undefined, network))
    const command = !registered && !unapproved && s.transport !== 'http' && (runsOn ?? runLocation) === 'host' ? serverCommand(s) : undefined
    return {
      name: s.name,
      // Of a registered server only its name and place are shown, not what it runs.
      ...(registered ? { registered: true as const } : { npmPackage: s.npm_package, pypiPackage: s.pypi_package }),
      transport: s.transport,
      runLocation,
      ...(runsOn ? { runsOn } : {}),
      ...(unapproved ? { needsHostApproval: true as const } : {}),
      ...(command ? { command, ...variables(serverVariables(s)) } : {}),
    }
  })
  const bindings = hostBindings(config)

  // Triggers
  const triggers = Object.entries(config.triggers ?? {}).map(([type, cfg]) => ({
    type,
    enabled: !!cfg?.enabled,
    targetCount: cfg?.targets?.length ?? 0,
  }))

  // Code execution
  const enabledTools = new Set((config.tools ?? []).filter((t) => t.enabled).map((t) => t.name))
  const codeExecution = enabledTools.has('sys_code') || enabledTools.has('sys_lambda')

  // Messaging
  const messaging = {
    mode: config.messaging?.mode ?? 'proactive',
  }

  // Network
  const wsConnections = (config.ws_connections ?? []).map((ws) => ({
    url: ws.url,
    did: ws.did,
    id: ws.id,
  }))

  const serving = config.serving?.api?.length
    ? { routeCount: config.serving.api.length }
    : null

  const adapters = config.adapters
    ? Object.keys(config.adapters)
    : []

  const tableProtections = Object.entries(config.security?.table_protections ?? {})
    .flatMap(([table, protection]) => protection && protection !== 'none'
      ? [{ table, protection }]
      : []
    )
    .sort((a, b) => a.table.localeCompare(b.table))

  return {
    name: config.name,
    description: config.description,
    icon: config.icon,
    identity,
    ...reviewCompute(config, computeSettings, servers, network, unusable),
    autostart: config.autostart ?? false,
    tools,
    mcpServers,
    ...(bindings.length > 0 ? { hostBindings: bindings } : {}),
    triggers,
    codeExecution,
    messaging,
    network: {
      wsConnections,
      serving,
      adapters,
      ...(network && { limit: network }),
    },
    security: {
      tableProtections,
    },
  }
}

/**
 * Determine which fields to auto-lock when the user accepts a review.
 * Always locks compute; conditionally locks ws_connections and adapters.
 */
export function autoLockFields(config: AgentConfig): string[] {
  const fields = ['compute']

  if (config.ws_connections?.length) {
    fields.push('ws_connections')
  }

  if (config.adapters && Object.keys(config.adapters).length > 0) {
    fields.push('adapters')
  }

  if (Object.keys(config.security?.table_protections ?? {}).length > 0) {
    fields.push('security.table_protections')
  }

  return fields
}
