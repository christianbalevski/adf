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
 *   mark. POST /agents/review/accept. The client sends back the digest of the
 *   review it showed; accept compares it with the file it is about to change,
 *   in the same transaction. The move of an untracked file into the
 *   agents folder is POST /files/relocate (W1-E), which the client calls after.
 *
 * - Limited access is applied in the accept's transaction, or later to an
 *   accepted agent (POST /agents/limit-access). The review lists its changes.
 * - So is the claim: in the accept, or later (POST /agents/claim) for an
 *   accepted agent that has the keys of a recorded previous owner.
 *
 * Files open here (running or an open document, D4) are read and written
 * through their own workspace; a closed file is opened for the call.
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, sep } from 'node:path'
import { agentFileBusy, PROVISION_BUSY_TIMEOUT_MS } from '../services/owner-identity.service'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { readAdfAttestations, verifyAttestation } from '../services/attestation.service'
import { AgentReviews, autoLockFields, buildConfigSummary, deriveReviewIdentity, unlistedFileProviders } from '../services/agent-review'
import { didFromPublicKeyRow } from '../adf/clone-fixup'
import { ProviderChecks } from '../services/provider-checks'
import { OWNER_LOCKED_CODE, type RuntimeService } from '../runtime/runtime-service'
import { OWNER_LOCKED_TEXT } from '../../shared/utils/review-text'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { AgentConfigSummary, ProviderConfig, ProviderKeyStatus, ReviewIdentitySummary } from '../../shared/types/ipc.types'
import { canonicalizePath, isSameOrSubPath } from '../utils/tracked-paths'
import type { DaemonIdentity } from './daemon-identity'
import type { AgentNetworks } from '../services/agent-network'
import { authorizedFiles, clearAuthorizations, limitedAccessOf, limitWorkspaceAccess, type LimitedAccessContext } from '../services/limited-access'
import { NETWORK_FILE } from '../../shared/utils/agent-network'
import { NOT_REVIEWED_TEXT } from '../../shared/utils/limited-access'
import { claimChanges, CLAIM_NOT_REVIEWED_TEXT } from '../../shared/utils/claim-agent'
import { LOCAL_PROVIDER_ID } from '../../shared/types/local-models.types'
import { leaseHolderElsewhere, resolveAgentsFolderSync } from './file-ops'
import { LOAD_WAIT_MS } from './path-agent-ops'
import { AGENT_LEASED_CODE } from '../runtime/agent-lease'
import { readFileIdentity } from '../runtime/identity-provisioner'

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

/**
 * What the review of this file is about: what it shows, and all the file
 * holds. An agent that runs here changes its own data all the time, so its
 * review is about its config. The owner's own keys and locks are left out:
 * the same file does not become another one when the owner unlocks it. So is
 * what limited access would change in an agent that runs: it counts its calls.
 */
function reviewDigest(workspace: AdfWorkspace, base: SummaryParts['base'], running: boolean): string {
  const hash = createHash('sha256').update(JSON.stringify({ ...base, identity: undefined, ...(running ? { limitedAccess: undefined } : {}) }))
  if (running) return hash.update(JSON.stringify(workspace.getAgentConfig())).digest('base64url')
  if (!workspace.getDatabase().isIntact()) {
    throw new ReviewError('This file is damaged, so it cannot be reviewed. Ask whoever gave it to you for a new copy, or restore a backup.', 409, 'file_damaged')
  }
  workspace.getDatabase().hashContent(hash)
  return hash.digest('base64url')
}

/** Neither shows nor accepts a review of an agent that was reviewed and only waits for the owner key. */
function requireOwnerKey(config: AgentConfig, filePath: string, deps: ReviewDeps): void {
  if (new AgentReviews(deps.settings).stateOf(config, filePath) === 'owner_locked') throw new ReviewError(OWNER_LOCKED_TEXT, 409, OWNER_LOCKED_CODE)
}

/** Refuse to accept a file that is not the one the owner was shown. A reviewed file needs no digest. */
export function requireShownReview(workspace: AdfWorkspace, filePath: string, digest: string | undefined, deps: ReviewDeps, running = false): void {
  const config = workspace.getAgentConfig()
  requireOwnerKey(config, filePath, deps)
  if (digest === undefined && new AgentReviews(deps.settings).covers(config, filePath)) return
  if (digest !== reviewDigest(workspace, summaryBase(workspace, filePath, deps), running)) {
    throw new ReviewError('The file changed after this review was shown, so it was not accepted. Review it again.', 409, 'review_changed')
  }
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

const limitContext = (workspace: AdfWorkspace, config: AgentConfig, deps: ReviewDeps): LimitedAccessContext => ({
  mcpServers: deps.settings?.get('mcpServers'),
  network: deps.networks.peek(config.id, workspace.readFile(NETWORK_FILE)).active,
})

function summaryBase(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps): SummaryParts['base'] {
  const config = workspace.getAgentConfig()
  const context = limitContext(workspace, config, deps)
  const { changes, remaining } = limitedAccessOf(workspace, config, context)
  return {
    ...buildConfigSummary(config, reviewIdentity(workspace, filePath, deps), deps.settings && { compute: deps.settings.get('compute'), ...context }, workspace.getDatabase().getUnusableSwitches()),
    authorizedFiles: authorizedFiles(workspace),
    limitedAccess: { changes, remaining },
  }
}

/** `open`: the file is an open document or runs, and the dialog offers its own providers as if settings listed them. */
function summaryParts(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps, opts: { relocatable: boolean; open?: { running: boolean }; reviewed: boolean }): SummaryParts {
  const config = workspace.getAgentConfig()
  const base = summaryBase(workspace, filePath, deps)
  // Can this install run the agent's model? The configured provider id, else
  // a provider of the embedded entry's type. The built-in one runs only its own models.
  const listed = (deps.settings?.get('providers') as ProviderConfig[] | undefined) ?? []
  const fromFile = opts.open ? unlistedFileProviders(config, listed) : []
  const appProviders = [...listed, ...fromFile]
  const embedded = config.providers?.find((p) => p.id === config.model.provider)
  const localProvider =
    appProviders.find((p) => p.id === config.model.provider) ??
    (embedded ? appProviders.find((p) => p.type === embedded.type && p.id !== LOCAL_PROVIDER_ID) : undefined)
  return {
    base: opts.reviewed ? base : { ...base, digest: reviewDigest(workspace, base, opts.open?.running === true) },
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

/** Studio's buildReviewSummaryFor for a template the caller holds open. Agents made from it get no code authorizations, and limited access is for agents. */
export async function reviewSummaryFor(workspace: AdfWorkspace, filePath: string, deps: ReviewDeps, opts: { relocatable: boolean; reviewed: boolean }): Promise<AgentConfigSummary> {
  const { limitedAccess: _l, authorizedFiles: _a, ...summary } = await finishSummary(workspace.transaction(() => summaryParts(workspace, filePath, deps, opts)), deps)
  return summary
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
  const read = runtime.withAgentFile(filePath, (workspace, canonicalPath, keyCell) => workspace.transaction(() => {
    const config = workspace.getAgentConfig()
    requireOwnerKey(config, canonicalPath, deps)
    const reviewed = new AgentReviews(deps.settings).covers(config, canonicalPath)
    const parts = summaryParts(workspace, canonicalPath, deps, { relocatable: true, open: runtime.getAgentWorkspaceByPath(canonicalPath), reviewed })
    if (reviewed) {
      // The claim needs a stop, and a stop drops the file's key unless a document is open.
      const keptKey = runtime.documentHolders(canonicalPath).length > 0 ? keyCell?.current : null
      parts.base.claim = claimPreview(workspace, keptKey ?? null, parts.base.identity, deps)
    }
    return { agentId: config.id, filePath: canonicalPath, reviewed, parts }
  }))
  return { agentId: read.agentId, filePath: read.filePath, reviewed: read.reviewed, needsReview: !read.reviewed, summary: await finishSummary(read.parts, deps) }
}

export interface AgentReviewAcceptInput {
  /** `summary.digest` of the review the owner was shown. */
  digest?: string
  claim?: boolean
  model?: { provider: string; model_id: string }
  /** Give the agent limited access before anything of it runs. False accepts it as it is. */
  limitAccess?: boolean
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
  /** What limited access changed; absent when it was not asked for. */
  accessLimited?: { changes: string[] }
}

const RUNNING_LIMIT = 'Stop the agent before you limit its access: what already runs keeps its old settings.'
const RUNNING_CLAIM = 'Stop the agent before claiming it: a claim gives it a new identity.'

/**
 * Limited access and a later claim are for an agent that does not run. One
 * that is loading has read its file: wait for it, then it runs. `check` is
 * done with nothing awaited after it, so what follows writes before another
 * load begins.
 */
async function requireLoaded(runtime: RuntimeService, filePath: string, runningText: string): Promise<{ check: () => void }> {
  const starting = () => new ReviewError(`${basename(filePath)} is still starting. Try again once it has started, and stop it first.`, 409, 'agent_starting')
  if (!(await runtime.waitForLoad(filePath, LOAD_WAIT_MS))) throw starting()
  return {
    check: () => {
      if (runtime.isLoading(filePath)) throw starting()
      if (runtime.getAgentWorkspaceByPath(filePath)?.running) throw new ReviewError(runningText, 409, 'agent_running')
    },
  }
}

/**
 * Another program writing the file (the open of a closed file, the identity
 * mint or the accept gave up waiting for it): a 409 naming the file. Nothing was
 * accepted; accepting again retries. A read-only file is a 409 too.
 */
export function withBusyAsReviewError<T>(filePath: string, fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    const busy = agentFileBusy(err, filePath)
    if (busy) throw new ReviewError(busy.message, 409, busy.code)
    if (String((err as { code?: unknown } | null)?.code).startsWith('SQLITE_READONLY')) throw new ReviewError(`${basename(filePath)} is read-only, so it was not changed. Allow writing to it, then try again.`, 409, 'agent_file_read_only')
    throw err
  }
}

/**
 * Run an accept as one write transaction: nothing changes the file between
 * the comparison with the shown review and the accept, and a failed claim
 * changes nothing.
 */
export function acceptAtomically<T>(workspace: AdfWorkspace, accept: () => T): T {
  return workspace.immediateTransaction(accept, PROVISION_BUSY_TIMEOUT_MS)
}

/**
 * Whether an accepted agent has the keys of a recorded previous owner. Not one
 * without keys, without an owner, or with a former DID of this owner: ADF gives
 * it the keys and the owner itself. Opening the file as a document replaces a
 * former DID; a load, the review and the boot sweep do not.
 */
function keysOfPreviousOwner(workspace: AdfWorkspace, identity: ReviewIdentitySummary, deps: ReviewDeps): boolean {
  const recorded = workspace.getMeta('adf_owner_did')
  const former = (deps.settings?.get('legacyOwnerDids') as string[] | undefined) ?? []
  return identity.needsClaim && !!recorded && !former.includes(recorded) && workspace.getIdentityRow('crypto:signing:private_key') !== null
}

function claimPreview(workspace: AdfWorkspace, derivedKey: Buffer | null, identity: ReviewIdentitySummary, deps: ReviewDeps): NonNullable<AgentConfigSummary['claim']> {
  if (!keysOfPreviousOwner(workspace, identity, deps)) return { changes: [] }
  const refusal = claimRefusal(workspace, derivedKey, deps.identity)?.message
  return {
    changes: claimChanges(identity, { authorizedFiles: authorizedFiles(workspace), lostCredentials: workspace.deadCredentials() ?? [] }),
    ...(refusal ? { refusal } : {}),
  }
}

/** Without the key of a legacy whole-file password the claim would wipe the signing keys and then fail at provisioning. */
function claimRefusal(workspace: AdfWorkspace, derivedKey: Buffer | null, identity: ReviewDeps['identity']): ReviewError | null {
  if (workspace.isPasswordProtected() && !derivedKey) {
    return new ReviewError('This file is password-protected, so it cannot be claimed yet. Open it in ADF Studio, enter its password, then try again.', 409, 'password_required')
  }
  if (!identity?.isReady() || !identity.service.getEnvelopeRecipients()) {
    return new ReviewError('Owner and runtime encryption keys are unavailable (keystore locked?), so the agent cannot be claimed securely. Set up or unlock your owner identity, then try again.', 409, 'identity_not_ready')
  }
  return null
}

/** A fresh identity under the local owner, in the caller's transaction. A legacy whole-file password goes first. */
function claimFile(workspace: AdfWorkspace, derivedKey: Buffer | null, identity: ReviewDeps['identity']): void {
  const refusal = claimRefusal(workspace, derivedKey, identity)
  if (refusal) throw refusal
  if (workspace.isPasswordProtected() && derivedKey) workspace.removePassword(derivedKey)
  identity!.service.claimWorkspace(workspace)
}

function requireReviewStore(settings: ReviewSettings | undefined): asserts settings is ReviewSettings {
  if (!settings?.set) throw new ReviewError('The settings store is read-only; the review cannot be recorded.', 409, 'read_only')
}

/** POST /agents/review/accept: Studio's FILE_REVIEW_ACCEPT, without the relocate (POST /files/relocate). */
export async function acceptAgentReview(runtime: RuntimeService, filePath: string, input: AgentReviewAcceptInput, deps: ReviewDeps): Promise<AgentReviewAccepted> {
  const settings = deps.settings
  requireReviewStore(settings)
  const stopped = input.limitAccess ? await requireLoaded(runtime, filePath, RUNNING_LIMIT) : null
  // Accept writes the file (identity, model, locked fields; a claim re-keys
  // it): never while another runtime runs it.
  if (!runtime.getAgentWorkspaceByPath(filePath)?.running) {
    const holder = await leaseHolderElsewhere(runtime.agentLeaseRegistry, filePath)
    if (holder) throw new ReviewError(`${holder} Accept its review there, or stop it there first.`, 409, AGENT_LEASED_CODE)
  }
  // Nothing is awaited from here until the file is written.
  stopped?.check()
  const open = runtime.getAgentWorkspaceByPath(filePath)
  // An unknown provider fails before the claim changes the file.
  let chosenProvider: ProviderConfig | undefined
  if (input.model) {
    const listed = (settings.get('providers') as ProviderConfig[] | undefined) ?? []
    const offered = open ? [...listed, ...unlistedFileProviders(open.workspace.getAgentConfig(), listed)] : listed
    chosenProvider = offered.find((p) => p.id === input.model!.provider)
    if (!chosenProvider) throw new ReviewError(`Provider "${input.model.provider}" is not configured in Settings`, 400, 'provider_unknown')
  }
  if (input.claim && open?.running) throw new ReviewError(RUNNING_CLAIM, 409, 'agent_running')
  const identity = deps.identity

  const result = withBusyAsReviewError(filePath, () => runtime.withAgentFile(filePath, (workspace, canonicalPath, keyCell) => acceptAtomically(workspace, () => {
    requireShownReview(workspace, canonicalPath, input.digest, deps, open?.running)
    let claimed = false
    if (input.claim) {
      claimFile(workspace, keyCell?.current ?? null, identity)
      claimed = true
    } else if (reviewIdentity(workspace, canonicalPath, deps).needsClaim) {
      // The file is somebody else's or nobody's: its sender may hold its keys.
      throw new ReviewError('This agent is not yours: accepting its review must claim it (claim: true), which gives it a new identity.', 409, 'claim_required')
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
    // Limited access is written here for both, with the claim or not at all.
    const limited = input.limitAccess ? limitWorkspaceAccess(workspace, config, limitContext(workspace, config, deps)) : undefined
    if (!open && !limited?.changes.length) workspace.setAgentConfig(config)
    return { canonicalPath, config: limited?.config ?? config, claimed, did: workspace.getDid(), newlyLocked, limited }
  })))
  if (result.claimed) runtime.forgetFileDerivedKey(result.canonicalPath)
  let config = result.config
  if (open) config = (await runtime.setAgentConfig(open.agentId, config)).config
  new AgentReviews(settings).accept(config, result.canonicalPath)
  if (open) runtime.surfaceFileProviders(config)
  console.log(`[ADF Daemon] Review accepted for ${result.canonicalPath}${result.claimed ? ' (claimed)' : ''}${result.newlyLocked.length ? `; locked against agent edits: ${result.newlyLocked.join(', ')}` : ''}`)
  return { agentId: config.id, filePath: result.canonicalPath, reviewed: true, claimed: result.claimed, did: result.did, config, lockedFields: result.newlyLocked, ...(result.limited ? { accessLimited: { changes: result.limited.changes } } : {}) }
}

export interface AgentAccessLimited {
  agentId: string
  filePath: string
  changes: string[]
}

/** Changes the file of an agent the owner accepted before, that does not run anywhere, whole or not at all. */
async function changeAcceptedAgent<T>(
  runtime: RuntimeService, filePath: string, deps: ReviewDeps,
  refusals: { running: string; unreviewed: string },
  change: (workspace: AdfWorkspace, config: AgentConfig, canonicalPath: string, derivedKey: Buffer | null) => T,
): Promise<T & { config: AgentConfig; canonicalPath: string }> {
  const stopped = await requireLoaded(runtime, filePath, refusals.running)
  const holder = runtime.getAgentWorkspaceByPath(filePath)?.running ? null : await leaseHolderElsewhere(runtime.agentLeaseRegistry, filePath)
  if (holder) throw new ReviewError(`${holder} Stop it there first.`, 409, AGENT_LEASED_CODE)
  // Nothing is awaited from here until the file is written.
  stopped.check()
  return withBusyAsReviewError(filePath, () => runtime.withAgentFile(filePath, (workspace, canonicalPath, keyCell) => acceptAtomically(workspace, () => {
    const config = workspace.getAgentConfig()
    requireOwnerKey(config, canonicalPath, deps)
    if (!new AgentReviews(deps.settings).covers(config, canonicalPath)) {
      throw new ReviewError(refusals.unreviewed, 409, 'review_required')
    }
    return { config, canonicalPath, ...change(workspace, config, canonicalPath, keyCell?.current ?? null) }
  })))
}

/** POST /agents/limit-access: limited access for an agent the owner accepted before. */
export async function limitAgentAccess(runtime: RuntimeService, filePath: string, deps: ReviewDeps): Promise<AgentAccessLimited> {
  const { canonicalPath, config, changes } = await changeAcceptedAgent(runtime, filePath, deps, { running: RUNNING_LIMIT, unreviewed: NOT_REVIEWED_TEXT },
    (workspace, config) => limitWorkspaceAccess(workspace, config, limitContext(workspace, config, deps)))
  const open = runtime.getAgentWorkspaceByPath(filePath)
  if (open && changes.length > 0) await runtime.setAgentConfig(open.agentId, config)
  console.log(`[ADF Daemon] Limited the access of ${canonicalPath} (${changes.length} changes)`)
  return { agentId: config.id, filePath: canonicalPath, changes }
}

export interface AgentClaimed {
  agentId: string
  filePath: string
  did: string | null
  changes: string[]
}

/** POST /agents/claim: the claim of the review, for an agent accepted before without one. Its code loses its authorizations: the previous owner gave them. */
export async function claimAgent(runtime: RuntimeService, filePath: string, deps: ReviewDeps): Promise<AgentClaimed> {
  requireReviewStore(deps.settings)
  const reviews = new AgentReviews(deps.settings)
  let undoRecord = () => {}
  const { canonicalPath, config, did, changes } = await changeAcceptedAgent(runtime, filePath, deps, { running: RUNNING_CLAIM, unreviewed: CLAIM_NOT_REVIEWED_TEXT },
    (workspace, config, path, derivedKey) => {
      const { changes } = claimPreview(workspace, derivedKey, reviewIdentity(workspace, path, deps), deps)
      if (changes.length === 0) return { did: workspace.getDid(), changes }
      claimFile(workspace, derivedKey, deps.identity)
      clearAuthorizations(workspace)
      const did = workspace.getDid()!
      // Recorded before the file is committed: if the daemon ends in between,
      // the agent needs its review again. The other way round, a file with the
      // keys of the previous owner would stay accepted.
      const before = reviews.recordOf(config.id)!
      undoRecord = () => {
        // An error after the commit: the file has the new DID, and the new record is its own.
        if (readFileIdentity(path)?.did !== did) reviews.record(config.id, before)
      }
      reviews.record(config.id, did)
      return { did, changes }
    }).catch((err: unknown) => {
    undoRecord()
    throw err
  })
  if (changes.length > 0) {
    runtime.forgetFileDerivedKey(canonicalPath)
    console.log(`[ADF Daemon] Claimed ${canonicalPath} under the local owner: ${did}`)
  }
  return { agentId: config.id, filePath: canonicalPath, did, changes }
}
