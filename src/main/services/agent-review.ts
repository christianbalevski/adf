import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'
import type {
  AgentConfigSummary,
  McpServerRegistration,
  ReviewComputeTarget,
  ReviewEnvelopeState,
  ReviewIdentitySummary,
  HostProgramVariable,
} from '../../shared/types/ipc.types'
import { activeTargetIds, registeredEndpoint } from '../../shared/utils/compute-targets'
import { pinServerConfigToRegistration } from '../../shared/utils/mcp-config'
import { processVariables, serverCommand, serverVariables } from '../../shared/utils/review-mcp'
import { quotedShort } from '../../shared/utils/compute-target'
import { fileText, shownPath } from '../../shared/utils/review-text'
import { buildComputeCapabilities } from '../tools/built-in/compute-capabilities'
import { availableTargets } from '../tools/built-in/compute-target'
import { shouldContainerize, type ComputeSettings } from './container-routing'
import type { PodmanService } from './podman.service'

type ReviewedAgentMap = Record<string, string>

/**
 * Read reviewedAgents from settings, handling both the array form and the
 * legacy Record<string, string> form (values were previously config hashes).
 */
export function getReviewedIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw as string[]
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return Object.keys(raw as ReviewedAgentMap)
  }
  return []
}

/**
 * An agent is reviewed if the user has ever accepted its review. Subsequent
 * config changes do not re-trigger review — accepting a foreign ADF once is
 * enough.
 */
export function isConfigReviewed(raw: unknown, config: AgentConfig): boolean {
  if (Array.isArray(raw)) return raw.includes(config.id)
  // Preserve Object.keys membership without allocating the whole roster
  // for each file. Inherited and non-enumerable properties never grant review.
  return raw !== null && typeof raw === 'object' && typeof config.id === 'string' &&
    Object.prototype.propertyIsEnumerable.call(raw, config.id)
}

export function markConfigReviewed(raw: unknown, config: AgentConfig): ReviewedAgentMap {
  const existing = Array.isArray(raw)
    ? Object.fromEntries(raw.map((id) => [String(id), 'accepted']))
    : raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as ReviewedAgentMap
      : {}
  return {
    ...existing,
    [config.id]: 'accepted',
  }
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

/** An ID in the file that resolved to nothing. */
function unresolved(id: string, status: 'missing' | 'unassigned' | 'unchecked', detail: string): ReviewComputeTarget {
  const [, base, alias, workdir] = FOLDER_ID.exec(id) ?? []
  if (workdir !== undefined) {
    const { note, ...folder } = folderFields(workdir)
    return { name: fileText(`${base}#${alias}`).text, nameFromFile: true, kind: 'external', status, detail: `${detail}${note}`, ...folder }
  }
  const { text, shortenedFrom } = fileText(id)
  return { name: text, nameFromFile: true, kind: 'external', status, detail, ...(shortenedFrom ? { shortenedFrom } : {}) }
}

/** settings.compute as shouldContainerize takes it. Reads each value as the runtime does (AgentRuntimeBuilder). */
function routingSettings(value: unknown): ComputeSettings {
  const raw = (value ?? {}) as Partial<Record<keyof ComputeSettings, unknown>>
  const sources = raw.hostApprovedSources
  return {
    hostAccessEnabled: raw.hostAccessEnabled === true,
    hostApproved: Array.isArray(raw.hostApproved) ? raw.hostApproved.filter((name) => typeof name === 'string') : [],
    hostApprovedSources: sources && typeof sources === 'object' && !Array.isArray(sources)
      ? Object.fromEntries(Object.entries(sources).filter(([, source]) => typeof source === 'string'))
      : undefined,
    mcpOnHost: raw.mcpOnHost === true,
  }
}

/** What the review shows from the runtime's settings. Undefined only when there are no settings at all. */
export interface ReviewRuntimeSettings {
  /** The `compute` setting. */
  compute: unknown
  /** The `mcpServers` setting: the servers the owner registered. */
  mcpServers: unknown
}

/** The file's servers as the runtime connects them: a registration with the same name replaces the file's entry (AgentRuntimeBuilder). */
function effectiveServers(config: AgentConfig, registrations: unknown): Array<{ server: McpServerConfig; registered: boolean }> {
  const registered = Array.isArray(registrations) ? registrations as McpServerRegistration[] : []
  return (config.mcp?.servers ?? []).map((server) => {
    const registration = registered.find((r) => r?.name === server.name)
    return registration
      ? { server: pinServerConfigToRegistration(server, registration), registered: true }
      : { server, registered: false }
  })
}

const variables = (env: HostProgramVariable[]): { env?: HostProgramVariable[] } => env.length > 0 ? { env } : {}

/** The declared stream bindings that start a program on this computer. Of repeated IDs the first one runs. */
function hostBindings(config: AgentConfig): NonNullable<AgentConfigSummary['hostBindings']> {
  if (!config.stream_bind?.host_process_bind) return []
  return (config.stream_bindings ?? [])
    .filter((binding, i, all) => all.findIndex((other) => other.id === binding.id) === i)
    .flatMap(({ id, a, b }) => [a, b].flatMap((end) => end?.kind === 'process' && end.isolation === 'host' && Array.isArray(end.command) ? [{
      id, command: end.command, ...(end.cwd ? { cwd: String(end.cwd) } : {}), ...variables(processVariables(end.env)),
    }] : []))
}

/** Where the runtime would run this server. */
function serverRunsOn(server: McpServerConfig, config: AgentConfig, settings: ComputeSettings): 'host' | 'container' | 'remote' {
  if (server.transport === 'http') return 'remote'
  return shouldContainerize(server.name, server, config, settings) ? 'container' : 'host'
}

/**
 * The targets compute_exec and fs_transfer would accept from this agent, from
 * the runtime's own resolver, plus the assigned ones it would refuse, plus the
 * other ways to run something on this computer (MCP servers, stream_bind).
 * Podman is assumed to run: whether it does is not a property of the file.
 */
function reviewCompute(config: AgentConfig, computeSettings: unknown, servers: McpServerConfig[]): Pick<AgentConfigSummary, 'computeTier' | 'computeTargets'> {
  const checked = computeSettings !== undefined
  const routing = routingSettings(computeSettings)
  const capabilities = (runtimeHostAllowed: boolean) => buildComputeCapabilities(config, {
    podmanService: {} as PodmanService, computeSettings, runtimeHostAllowed,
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
    const plain: McpServerConfig = { name: '', transport: 'stdio' }
    if ([...servers, plain].some((server) => serverRunsOn(server, config, routing) === 'host')) {
      targets.push({ name: 'host', kind: 'host', status: 'available', detail: 'This computer, for MCP servers only, because of your compute settings' })
    }
  }
  if (config.stream_bind?.host_process_bind) {
    targets.push({ name: 'host', kind: 'host', status: 'available', detail: 'Programs on this computer through stream_bind. This file turns it on, and the host access settings do not block it' })
  }

  if (config.stream_bind?.container_shared_bind) {
    targets.push({ name: 'shared', kind: 'shared', status: 'available', detail: 'Programs in the container shared with other agents, through stream_bind. This file turns it on, and the list of allowed targets does not block it' })
  }
  if (config.stream_bind?.container_isolated_bind) {
    targets.push({ name: 'isolated', kind: 'isolated', status: 'available', detail: 'Programs in new containers from an image the agent chooses, through stream_bind. This file turns it on, and the list of allowed targets does not block it' })
  }

  const external = caps.externalTargets ?? {}
  const aliasOf = new Map(Object.entries(external).map(([alias, target]) => [target.id, alias]))
  const ids = config.compute?.allowed_targets ?? (config.compute?.target ? [config.compute.target] : [])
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
 */
export function buildConfigSummary(
  config: AgentConfig,
  identity: ReviewIdentitySummary,
  settings: ReviewRuntimeSettings | undefined,
): Omit<AgentConfigSummary, 'provider'> {
  // Tools
  const tools = (config.tools ?? []).map((t) => ({
    name: t.name,
    enabled: t.enabled,
    notable: NOTABLE_TOOLS.has(t.name),
  }))

  // MCP servers
  const computeSettings = settings && (settings.compute ?? {})
  const routing = settings && routingSettings(computeSettings)
  const servers = effectiveServers(config, settings?.mcpServers)
  const mcpServers = servers.map(({ server: s, registered }) => {
    const runLocation = s.run_location ?? (s.host_requested ? 'host' as const : undefined)
    const runsOn = routing && serverRunsOn(s, config, routing)
    const command = !registered && s.transport !== 'http' && (runsOn ?? runLocation) === 'host' ? serverCommand(s) : undefined
    return {
      name: s.name,
      // Of a registered server only its name and place are shown, not what it runs.
      ...(registered ? { registered: true as const } : { npmPackage: s.npm_package, pypiPackage: s.pypi_package }),
      transport: s.transport,
      runLocation,
      ...(runsOn ? { runsOn } : {}),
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
    ...reviewCompute(config, computeSettings, servers.map(({ server }) => server)),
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
