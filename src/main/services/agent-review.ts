import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type {
  AgentConfigSummary,
  ReviewComputeTarget,
  ReviewEnvelopeState,
  ReviewIdentitySummary,
} from '../../shared/types/ipc.types'
import { activeTargetIds, targetRegistration } from '../../shared/utils/compute-targets'
import { UNSAFE_DISPLAY_CHARS } from '../daemon/remote-access/config'
import { buildComputeCapabilities } from '../tools/built-in/compute-capabilities'
import { availableTargets } from '../tools/built-in/compute-target'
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

const UNSAFE_TEXT = new RegExp(UNSAFE_DISPLAY_CHARS.source, 'gu')
const MAX_ID_CHARS = 200

/** Text from the file, without characters that could disguise it or move the cursor of a terminal. */
function fileText(value: string): string {
  return value.replace(UNSAFE_TEXT, '\uFFFD')
}

/** An ID that resolved to nothing. */
function unresolvedName(id: string): string {
  return id.length > MAX_ID_CHARS ? `${fileText(id.slice(0, MAX_ID_CHARS))}… (${id.length} characters)` : fileText(id)
}

/**
 * The targets compute_exec and fs_transfer would accept from this agent, from
 * the runtime's own resolver, plus the assigned ones it would refuse.
 * Podman is assumed to run: whether it does is not a property of the file.
 */
function reviewCompute(config: AgentConfig, computeSettings: unknown): Pick<AgentConfigSummary, 'computeTier' | 'computeTargets'> {
  const checked = computeSettings !== undefined
  const capabilities = (runtimeHostAllowed: boolean) => buildComputeCapabilities(config, {
    podmanService: {} as PodmanService, computeSettings, runtimeHostAllowed,
  })
  const caps = capabilities(true)
  const granted = new Set(availableTargets(caps))
  const runtimeHost = (computeSettings as { hostAccessEnabled?: unknown } | null | undefined)?.hostAccessEnabled === true
  const usable = runtimeHost ? granted : new Set(availableTargets(capabilities(false)))
  const targets: ReviewComputeTarget[] = []

  if (granted.has('isolated')) targets.push({ name: 'isolated', kind: 'isolated', status: 'available', detail: 'Its own container' })
  if (granted.has('shared')) targets.push({ name: 'shared', kind: 'shared', status: 'available', detail: 'Container shared with other agents' })
  if (caps.hasHost) {
    const what = granted.has('host') ? 'This computer, with your user account' : 'This computer, for MCP servers only'
    targets.push({
      name: 'host',
      kind: 'host',
      ...(!checked ? { status: 'unchecked', detail: `${what}. Not checked whether host access is on` }
        : runtimeHost ? { status: 'available', detail: what }
          : { status: 'needs_host_access', detail: `${what}. Blocked while host access is off in Settings > Compute` }),
    })
  }

  const external = caps.externalTargets ?? {}
  const aliasOf = new Map(Object.entries(external).map(([alias, target]) => [target.id, alias]))
  const ids = config.compute?.allowed_targets ?? (config.compute?.target ? [config.compute.target] : [])
  const active = new Set(activeTargetIds(ids))
  for (const id of new Set(ids)) {
    if (id === 'isolated' || id === 'shared' || id === 'host') continue
    const registration = targetRegistration(id)
    const alias = aliasOf.get(id)
    if (!active.has(id)) {
      targets.push({ name: unresolvedName(id), kind: 'external', status: 'unassigned', detail: 'Not usable: the target it belongs to is not assigned' })
    } else if (!checked) {
      targets.push({ name: unresolvedName(id), kind: 'external', status: 'unchecked', detail: 'External target. Not checked whether it exists on this computer' })
    } else if (alias === undefined) {
      targets.push({ name: unresolvedName(id), kind: 'external', status: 'missing', detail: 'Not usable: no target with this ID on this computer' })
    } else {
      const what = registration
        ? `Folder ${fileText(registration.workdir)} on external target ${aliasOf.get(registration.base)}`
        : 'External target set up on this computer'
      targets.push({
        name: alias,
        kind: 'external',
        ...(usable.has(alias) ? { status: 'available', detail: what }
          : { status: 'needs_host_access', detail: `${what}. Blocked without host access for both the agent and this runtime` }),
      })
    }
  }

  return { computeTier: caps.hasHost ? 'host' : caps.hasIsolated ? 'isolated' : 'shared', computeTargets: targets }
}

/**
 * Build a flattened, presentation-oriented summary of an agent config
 * for the review dialog. The `provider` section is attached by the
 * FILE_CHECK_REVIEW handler — probing provider credentials is async and
 * needs app settings, which this pure builder deliberately has no access to.
 *
 * `computeSettings` is the runtime's `compute` settings. Pass undefined only
 * when there are no runtime settings at all: targets are then "not checked".
 */
export function buildConfigSummary(
  config: AgentConfig,
  identity: ReviewIdentitySummary,
  computeSettings: unknown,
): Omit<AgentConfigSummary, 'provider'> {
  // Tools
  const tools = (config.tools ?? []).map((t) => ({
    name: t.name,
    enabled: t.enabled,
    notable: NOTABLE_TOOLS.has(t.name),
  }))

  // MCP servers
  const mcpServers = (config.mcp?.servers ?? []).map((s) => ({
    name: s.name,
    npmPackage: s.npm_package,
    pypiPackage: s.pypi_package,
    transport: s.transport,
    runLocation: s.run_location ?? (s.host_requested ? 'host' : undefined),
  }))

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
    ...reviewCompute(config, computeSettings),
    autostart: config.autostart ?? false,
    tools,
    mcpServers,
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
