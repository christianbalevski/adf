/**
 * Agent review in the daemon, at Studio's parity (tracker W2-A):
 *
 * - The summary is Studio's buildReviewSummaryFor: identity scenario
 *   (deriveReviewIdentity), provider usability through the automatic
 *   provider check (honours providerChecksEnabled), and willRelocate /
 *   relocateTo for a file outside every tracked folder. GET /agents/review,
 *   GET /templates/:id/review.
 * - Accept is Studio's FILE_REVIEW_ACCEPT: an optional model override
 *   (provider checked first), claim (a legacy whole-file password is removed
 *   first, which needs the unlocked key) or the full identity provisioning
 *   deferred at open, the auto-locked security fields, then the reviewed
 *   mark. POST /agents/review/accept. The move of an untracked file into the
 *   agents folder is POST /files/relocate (W1-E), which the client calls after.
 *
 * Files open here (running or an open document, D4) are read and written
 * through their own workspace; a closed file is opened for the call.
 */

import { homedir } from 'node:os'
import { dirname, sep } from 'node:path'
import { agentFileBusy } from '../services/owner-identity.service'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { readAdfAttestations, verifyAttestation } from '../services/attestation.service'
import { autoLockFields, buildConfigSummary, claimedReview, deriveReviewIdentity, isFileReviewed, markConfigReviewed, UNCLAIMED, unlistedFileProviders } from '../services/agent-review'
import { didFromPublicKeyRow } from '../adf/clone-fixup'
import { ProviderChecks } from '../services/provider-checks'
import type { RuntimeService } from '../runtime/runtime-service'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { AgentConfigSummary, ProviderConfig, ProviderKeyStatus, ReviewIdentitySummary } from '../../shared/types/ipc.types'
import { canonicalizePath, isSameOrSubPath } from '../utils/tracked-paths'
import type { DaemonIdentity } from './daemon-identity'
import type { AgentNetworks } from '../services/agent-network'
import { NETWORK_FILE } from '../../shared/utils/agent-network'
import { leaseHolderElsewhere, resolveAgentsFolderSync } from './file-ops'
import { AGENT_LEASED_CODE } from '../runtime/agent-lease'

export interface ReviewSettings {
  get(key: string): unknown
  set?(key: string, value: unknown): void
  providerKeyStatus?(provider: ProviderConfig): ProviderKeyStatus | undefined
}

export interface ReviewDeps {
  networks: AgentNetworks
  settings?: ReviewSettings
  identity?: Pick<DaemonIdentity, 'isReady' | 'service'>
}

/** 4xx refusals of the review routes, `{ error, code }` with this status. */
export class ReviewError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409, readonly code: string) {
    super(message)
    this.name = 'ReviewError'
  }
}

const checksBySettings = new WeakMap<object, ProviderChecks>()
const NO_SETTINGS = {}

/**
 * The daemon's provider checks for review summaries: one per settings store,
 * so its session cache is shared by every review (Studio keeps one instance).
 */
export function reviewProviderChecks(settings: ReviewSettings | undefined): ProviderChecks {
  const key = settings ?? NO_SETTINGS
  let checks = checksBySettings.get(key)
  if (!checks) {
    checks = new ProviderChecks({ isEnabled: () => settings?.get('providerChecksEnabled') !== false, keyStatus: (p) => settings?.providerKeyStatus?.(p) })
    checksBySettings.set(key, checks)
  }
  return checks
}

/** Everything of the summary that reads the workspace; the provider status comes after (it may do network I/O). */
interface SummaryParts {
  base: Omit<AgentConfigSummary, 'provider'>
  provider: Omit<NonNullable<AgentConfigSummary['provider']>, 'status'>
  localProvider: ProviderConfig | undefined
  willRelocate: boolean
}

function safe<T>(read: () => T, fallback: T): T {
  try { return read() } catch { return fallback }
}

/**
 * Owner shown in review: verified attestation first (proof), meta fallback
 * (fact). None when the file's keys contradict it: a public key that is not
 * the DID's, or an identity sealed to keys this owner's do not open.
 */
function statedOwnerDid(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps): string | null {
  const agentDid = workspace.getDid()
  const keyDid = agentDid ? didFromPublicKeyRow(workspace) : null
  if (keyDid && keyDid !== agentDid) return null
  const ownerAtt = readAdfAttestations(workspace)
    .filter((a) => a.role === 'owner')
    .find((a) => verifyAttestation(a, agentDid ? { expectedSubject: agentDid } : undefined))
  if (ownerAtt) return ownerAtt.issuer
  const stamped = workspace.getMeta('adf_owner_did') ?? null
  const svc = deps.identity?.service
  const contradicted = stamped !== null && svc && workspace.getEnvelopeState('identity') !== 'absent' &&
    safe(() => stamped === svc.getOwnerDid() && svc.ownershipOf(filePath) === 'none', false)
  return contradicted ? null : stamped
}

function reviewIdentity(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps): ReviewIdentitySummary {
  const svc = deps.identity?.service
  const credentialSlots = workspace.readEnvelopeSlots('credentials') ?? []
  const settingsString = (key: string) => (typeof deps.settings?.get(key) === 'string' ? deps.settings!.get(key) as string : '')
  return deriveReviewIdentity({
    agentDid: workspace.getDid(),
    fileOwnerDid: statedOwnerDid(workspace, filePath, deps),
    fileRuntimeDid: workspace.getMeta('adf_runtime_did') ?? null,
    localOwnerDid: svc ? safe(() => svc.getOwnerDid(), settingsString('ownerDid')) : settingsString('ownerDid'),
    localRuntimeDid: svc ? safe(() => svc.getRuntimeDid(), settingsString('runtimeDid')) : settingsString('runtimeDid'),
    identityEnvelope: workspace.getEnvelopeState('identity'),
    credentialsEnvelope: workspace.getEnvelopeState('credentials'),
    sharePasswordSet: credentialSlots.some((s) => s.type === 'password'),
    filePasswordProtected: workspace.isPasswordProtected(),
    ownerKeyAvailable: svc ? safe(() => svc.hasOwnerKey(), false) : false,
  })
}

/** `open`: the file is an open document, whose own providers the dialog offers as if settings listed them. */
function summaryParts(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps, opts: { relocatable: boolean; open: boolean }): SummaryParts {
  const config = workspace.getAgentConfig()
  const identity = reviewIdentity(workspace, filePath, deps)
  // Can this install run the agent's model? The configured provider id, else
  // a local provider of the embedded entry's type.
  const listed = (deps.settings?.get('providers') as ProviderConfig[] | undefined) ?? []
  const fromFile = opts.open ? unlistedFileProviders(config, listed) : []
  const appProviders = [...listed, ...fromFile]
  const embedded = config.providers?.find((p) => p.id === config.model.provider)
  const localProvider =
    appProviders.find((p) => p.id === config.model.provider) ??
    (embedded ? appProviders.find((p) => p.type === embedded.type) : undefined)
  return {
    base: buildConfigSummary(config, identity, deps.settings && { compute: deps.settings.get('compute'), mcpServers: deps.settings.get('mcpServers'),
      network: deps.networks.peek(config.id, workspace.readFile(NETWORK_FILE)).active }),
    provider: {
      configuredId: config.model.provider,
      configuredType: embedded?.type,
      modelId: config.model.model_id,
      ...(localProvider ? { resolvedLocalId: localProvider.id } : {}),
      ...(fromFile.length > 0 ? { fromFile: fromFile.map(({ id, name, baseUrl, defaultModel }) => ({ id, name, baseUrl, defaultModel })) } : {}),
    },
    localProvider,
    willRelocate: opts.relocatable && willRelocateOnAccept(filePath, deps.settings),
  }
}

/** Studio's willRelocateOnAccept: accept moves a file whose folder no tracked folder covers. */
function willRelocateOnAccept(filePath: string, settings: ReviewSettings | undefined): boolean {
  const dir = dirname(safe(() => canonicalizePath(filePath), filePath))
  const tracked = (settings?.get('trackedDirectories') as string[] | undefined) ?? []
  return !tracked.some((d) => safe(() => isSameOrSubPath(d, dir), false))
}

/** Studio's displayPath: the home folder shortened to `~`. */
function displayPath(p: string): string {
  const home = homedir()
  return p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p
}

async function finishSummary(parts: SummaryParts, deps: ReviewDeps): Promise<AgentConfigSummary> {
  const status = parts.localProvider ? await reviewProviderChecks(deps.settings).autoCheck(parts.localProvider) : 'missing'
  return {
    ...parts.base,
    provider: { ...parts.provider, status },
    willRelocate: parts.willRelocate,
    ...(parts.willRelocate ? { relocateTo: displayPath(resolveAgentsFolderSync(deps.settings).path) } : {}),
  }
}

/** Studio's buildReviewSummaryFor for a workspace the caller holds open (a template: relocatable false). */
export async function reviewSummaryFor(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps, opts: { relocatable: boolean }): Promise<AgentConfigSummary> {
  return finishSummary(summaryParts(workspace, filePath, deps, { ...opts, open: false }), deps)
}

export interface AgentReviewCheck {
  agentId: string
  filePath: string
  reviewed: boolean
  /** Studio's FILE_CHECK_REVIEW `needsReview`. */
  needsReview: boolean
  summary: AgentConfigSummary
}

/** GET /agents/review: Studio's FILE_CHECK_REVIEW payload for an agent file. */
export async function checkAgentReview(runtime: RuntimeService, filePath: string, deps: ReviewDeps): Promise<AgentReviewCheck> {
  const read = runtime.withAgentFile(filePath, (workspace, canonicalPath) => {
    const config = workspace.getAgentConfig()
    return {
      agentId: config.id,
      filePath: canonicalPath,
      reviewed: isFileReviewed(deps.settings?.get('reviewedAgents'), config, canonicalPath),
      parts: summaryParts(workspace, canonicalPath, deps, { relocatable: true, open: !!runtime.getAgentWorkspaceByPath(canonicalPath) }),
    }
  })
  return { agentId: read.agentId, filePath: read.filePath, reviewed: read.reviewed, needsReview: !read.reviewed, summary: await finishSummary(read.parts, deps) }
}

export interface AgentReviewAcceptInput {
  claim?: boolean
  model?: { provider: string; model_id: string }
}

export interface AgentReviewAccepted {
  agentId: string
  filePath: string
  reviewed: true
  claimed: boolean
  /** The agent DID after the accept (a claim mints a new one). */
  did: string | null
  config: AgentConfig
  /** Security-sensitive fields this accept locked against the agent's own edits (Studio's autoLockFields); the client says which. */
  lockedFields: string[]
}

/** POST /agents/review/accept: Studio's FILE_REVIEW_ACCEPT, without the relocate (POST /files/relocate). */
/**
 * Another program writing the file (the identity mint's short wait, or an
 * open's own writes past busy_timeout): a 409 naming the file. Nothing was
 * accepted; accepting again retries.
 */
function withBusyAsReviewError<T>(filePath: string, fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    const busy = agentFileBusy(err, filePath)
    if (busy) throw new ReviewError(busy.message, 409, busy.code)
    throw err
  }
}

export async function acceptAgentReview(runtime: RuntimeService, filePath: string, input: AgentReviewAcceptInput, deps: ReviewDeps): Promise<AgentReviewAccepted> {
  const settings = deps.settings
  if (!settings?.set) throw new ReviewError('The settings store is read-only; the review cannot be recorded.', 409, 'read_only')
  // An unknown provider fails before the claim changes the file.
  const open = runtime.getAgentWorkspaceByPath(filePath)
  let chosenProvider: ProviderConfig | undefined
  if (input.model) {
    const listed = (settings.get('providers') as ProviderConfig[] | undefined) ?? []
    const offered = open ? [...listed, ...unlistedFileProviders(open.workspace.getAgentConfig(), listed)] : listed
    chosenProvider = offered.find((p) => p.id === input.model!.provider)
    if (!chosenProvider) throw new ReviewError(`Provider "${input.model.provider}" is not configured in Settings`, 400, 'provider_unknown')
  }
  if (input.claim && open?.running) throw new ReviewError('Stop the agent before claiming it: a claim gives it a new identity.', 409, 'agent_running')
  // Accept writes the file (identity, model, locked fields; a claim re-keys
  // it): never while another runtime runs it.
  if (!open?.running) {
    const holder = await leaseHolderElsewhere(runtime.agentLeaseRegistry, filePath)
    if (holder) throw new ReviewError(`${holder} Accept its review there, or stop it there first.`, 409, AGENT_LEASED_CODE)
  }
  const identity = deps.identity

  const result = withBusyAsReviewError(filePath, () => runtime.withAgentFile(filePath, (workspace, canonicalPath, keyCell) => {
    let how: string | undefined
    let claimed = false
    // The file is somebody else's or nobody's: its sender may hold its keys.
    const needsClaim = !input.claim && reviewIdentity(workspace, canonicalPath, deps).needsClaim
    if (input.claim) {
      // Claim & Open: a fresh identity under the local owner. A legacy whole-
      // file password goes first; without its key the claim would wipe the
      // signing keys and then fail at provisioning.
      const derivedKey = keyCell?.current ?? null
      if (workspace.isPasswordProtected() && !derivedKey) {
        throw new ReviewError('File is password-protected — enter the password before claiming', 409, 'password_required')
      }
      if (!identity?.isReady() || !identity.service.getEnvelopeRecipients()) {
        throw new ReviewError('Owner and runtime encryption keys are unavailable (keystore locked?), so the agent cannot be claimed securely.', 409, 'identity_not_ready')
      }
      if (workspace.isPasswordProtected() && derivedKey) {
        workspace.removePassword(derivedKey)
        runtime.forgetFileDerivedKey(canonicalPath)
      }
      identity.service.claimWorkspace(workspace)
      claimed = true
      const ownerEncPublicKey = identity.service.getOwnerEncPublicKey()
      if (ownerEncPublicKey && workspace.getEnvelopeState('identity') === 'unlocked') how = claimedReview(ownerEncPublicKey)
    } else if (needsClaim) {
      const locked = workspace.isPasswordProtected() && !keyCell?.current
      if (identity?.isReady() && identity.service.getEnvelopeRecipients() && !locked) {
        throw new ReviewError('This agent is not yours: accepting its review must claim it (claim: true), which gives it a new identity.', 409, 'claim_required')
      }
      // No claim is possible now. It is accepted as it is, and never attested as the owner's.
      how = UNCLAIMED
      console.warn(`[ADF Daemon] Review of ${canonicalPath} accepted without a claim: ${locked ? 'its file password is not unlocked' : 'the owner identity is not ready'}`)
    } else if (identity?.isReady()) {
      // The trust decision that unblocks the provisioning deferred at open.
      identity.service.ensureWorkspaceIdentity(workspace)
    } else {
      console.warn(`[ADF Daemon] Review of ${canonicalPath} accepted without identity provisioning: the owner identity is not ready`)
    }
    const config = workspace.getAgentConfig()
    if (input.model && chosenProvider) {
      config.model.provider = input.model.provider
      config.model.model_id = input.model.model_id
      config.model.params = chosenProvider.params?.length ? chosenProvider.params.map((p) => ({ ...p })) : undefined
    }
    const locked = new Set(config.locked_fields ?? [])
    const newlyLocked = autoLockFields(config).filter((field) => !locked.has(field))
    for (const field of newlyLocked) locked.add(field)
    config.locked_fields = [...locked]
    // A closed file is written here; an open one through the runtime below (fan-out).
    if (!open) workspace.setAgentConfig(config)
    return { canonicalPath, config, claimed, did: workspace.getDid(), newlyLocked, how }
  }))
  let config = result.config
  if (open) config = (await runtime.setAgentConfig(open.agentId, config)).config
  settings.set('reviewedAgents', markConfigReviewed(settings.get('reviewedAgents'), config, result.how))
  if (open) runtime.surfaceFileProviders(config)
  console.log(`[ADF Daemon] Review accepted for ${result.canonicalPath}${result.claimed ? ' (claimed)' : ''}${result.newlyLocked.length ? `; locked against agent edits: ${result.newlyLocked.join(', ')}` : ''}`)
  return { agentId: config.id, filePath: result.canonicalPath, reviewed: true, claimed: result.claimed, did: result.did, config, lockedFields: result.newlyLocked }
}
