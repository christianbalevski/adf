import { computeAgent, includeTrackedAgents, readComputeAgent } from '../services/compute-inventory'
import { activePolicy } from '../services/compute-policy'
// Imported, not read from disk: bundles (the npm package) carry it inline.
import { CHAT_BODY_LIMIT_BYTES } from '../../shared/constants/chat-limits'
import { InvalidSettingError } from '../../shared/utils/settings-migrations'
import { usableParams } from '../../shared/utils/agent-config-problem'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  AGENT_NOT_RUNNING_CODE,
  DOCUMENT_HOLDER_FORMAT,
  RuntimeLoopError,
  RuntimeReviewRequiredError,
  type AdfDisplayState,
  type RuntimeLoopCreateInput,
  type RuntimeLoopPatch,
  type RuntimeService,
  type RuntimeAuthRecovery,
} from '../runtime/runtime-service'
import { AdapterInstanceConfigSchema } from '../adf/adf-schema'
import {
  ADF_EVENT_TYPES,
  type AdfBatchDispatch,
  type AdfEvent,
  type AdfEventDispatch,
} from '../../shared/types/adf-event.types'
import { getChatGptAuthManager } from '../providers/chatgpt-subscription/auth-manager'
import { getGrokAuthManager } from '../providers/grok-subscription/auth-manager'
import { getClaudeAuthManager } from '../providers/claude-subscription/auth-manager'
import { releaseClaudeSessions } from '../providers/claude-subscription/provider'
import type { ClaudeAuthStatus } from '../providers/claude-subscription/types'
import { MIN_CLAUDE_CODE_VERSION } from '../providers/claude-subscription/claude-code'
import { listProviderModelCatalog } from '../providers/model-catalog'
import { getTokenCounterService } from '../services/token-counter.service'
import { getTokenUsageService } from '../services/token-usage.service'
import type { ComputeEnvInfo } from '../services/podman.service'
import type { DaemonEventBus } from './event-bus'
import { streamDaemonEvents } from './event-stream'
import type { AgentConfig, AdfProviderConfig, CodeExecutionPackage, FileProtectionLevel, McpInstalledPackage, McpServerConfig, MetaProtectionLevel, TaskStatus, WsConnectionInfo } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration, ProviderConfig, ProviderKeyStatus } from '../../shared/types/ipc.types'
import type { ContentBlock, ProviderModelCatalog } from '../../shared/types/provider.types'
import type { AdapterInstanceConfig, AdapterRegistration } from '../../shared/types/channel-adapter.types'
import { withBuiltInAdapterRegistrations } from '../../shared/constants/adapter-registry'
import { getLanAddresses } from '../utils/network'
import { registerIdentityRoutes, requireLocalCaller, type IdentityRouteDeps } from './identity-routes'
import { gzipJsonAnswer } from './gzip-json'
import { behindProxyFromEnv, type LocalAccessOptions } from './local-access'
import { requireLocalProof } from './routes/identity-import-routes'
import { DaemonRequestGuard, type DaemonRequestGuardOptions } from './request-guard'
import { isWebStudioRoute, registerWebStudio, type WebStudioOptions } from './web/routes'
import fastifyWebsocket from '@fastify/websocket'
import { remoteListenerOf } from './remote-access/listeners'
import { basename } from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { setRequestAuth } from './remote-access/request-auth'
import { registerTemplateRoutes } from './template-routes'
import { registerProviderRoutes } from './provider-routes'
import { registerContextRoutes } from './context-routes'
import { createDaemonVitalsDeps, registerVitalsRoutes, type DaemonVitalsMesh } from './vitals-routes'
import { AgentVitalsService } from '../services/agent-vitals'
import type { ProviderKeyVault } from './provider-key-vault'
import { listFolderAgents, listTrackedAgents, listTrackedDirs, noteAutostartReport, trackDir, TrackedDirError, untrackDir } from './tracked-dirs'
import { registerDaemonRoutes, type DaemonRouteDeps } from './routes'
import { RuntimeGate } from '../runtime/runtime-gate'
import { AGENT_LEASED_CODE } from '../runtime/agent-lease'
import { FileOpError, leaseHolderElsewhere, requireAdfPath } from './file-ops'
import { convertOwnLegacyPassword } from '../services/envelope-actions'
import { readFileProviderConfig } from './path-agent-ops'
import { parseBaseRevision } from '../runtime/resource-revisions'
import { FILE_BATCH_BODY_LIMIT } from '../runtime/file-batch'
import { agentFileLister, pickAgentFiles } from './routes/agent-files'
import { acceptAgentReview, checkAgentReview, claimAgent, limitAgentAccess, ReviewError } from './review-ops'
import { ProviderKeyVaultLockedError, SECRET_STORE_KEY_STORAGE } from './provider-key-vault'
import { HOST_BINDING_GRANTS_KEY } from '../services/host-binding-grants'
import { MCP_ACCESS_KEY } from '../services/mcp-access-grants'
import { withOwnerChange, type OwnerChange } from './mcp-access-owner'
import { withMcpServer, withoutMcpServer } from '../../shared/utils/mcp-config'
import { SECRET_STORAGE_POLICY_KEY, SETTINGS_SECRET_KEYS, isSecretSettingsKey } from '../services/secret-storage-policy'
import { decodeArchiveCursor } from '../adf/archived-loop-page'
import { isUnusableFile, serverError } from './routes/route-helpers'

export interface DaemonHttpApiOptions {
  /** The shared Studio renderer served at /studio/. Disable with enabled: false. */
  web?: WebStudioOptions
  logger?: boolean
  /** Reported by GET /runtime and GET /version (default: ADF_VERSION, else npm_package_version). */
  version?: string
  /** Dependencies of the route modules in routes/index.ts. */
  routes?: DaemonRouteDeps
  computeService?: DaemonComputeService
  settingsStore?: DaemonSettingsStore
  eventBus?: DaemonEventBus
  wsService?: DaemonWsService
  networkService?: DaemonNetworkService
  /** The daemon's mesh, for GET /agents/:id/vitals (absent: mesh reads as not running). */
  mesh?: DaemonVitalsMesh
  mcpPackageService?: DaemonPackageService
  mcpPythonPackageService?: DaemonPythonPackageService
  adapterPackageService?: DaemonPackageService
  sandboxPackageService?: DaemonSandboxPackageService
  /** Owner identity (GET/POST /identity*). */
  identity?: IdentityRouteDeps['identity']
  /**
   * Daemon secret store for API keys of providers added with POST
   * /runtime/providers (never written to the settings file).
   */
  providerKeys?: ProviderKeyVault | null
  /** Template-based agent creation (GET /templates, POST /agents/create). */
  agentFactory?: IdentityRouteDeps['agentFactory']
  /**
   * POST /daemon/shutdown (loopback only): run the daemon's graceful,
   * bounded shutdown, the same path as Ctrl+C / SIGTERM (agents unloaded,
   * compute containers stopped). `adf daemon stop` uses it; on Windows it is
   * the only graceful way to stop a detached daemon.
   */
  requestShutdown?: () => void
  /**
   * Called after POST/DELETE /tracked-dirs persisted a new
   * settings.trackedDirectories list, so the live daemon (mesh tracked roots)
   * treats it as tracked now — Studio's meshManager.setTrackedDirectories.
   */
  onTrackedDirectoriesChanged?: (dirs: string[]) => void
  /**
   * Request guard (request-guard.ts): the bearer token every route but GET
   * /health requires, and the Host allow-list. DaemonHost always sets it.
   */
  security?: Pick<DaemonRequestGuardOptions, 'token' | 'allowedHosts' | 'ipLiteralPort'> & {
    /**
     * Local-only routes (identity secrets, shutdown) behind a same-host
     * reverse proxy: see local-access.ts. Default: ADF_DAEMON_BEHIND_PROXY.
     */
    behindProxy?: boolean
    /** The X-ADF-Local-Proof secret proxy mode requires (daemon-local-proof file). */
    localProof?: string | null
  }
}

export interface DaemonComputeService {
  getStatus(): ComputeEnvInfo
  listContainers(): Promise<Array<{ name: string; status: string; running: boolean }>>
  ensureRunning(): Promise<void>
  stop(): Promise<void>
  stopAll?(): Promise<void>
  /** Latch shutdown: new ensureRunning calls reject fast (see PodmanService). */
  beginShutdown?(): void
  /** Resolves once no container/machine starts are in flight (see PodmanService). */
  pendingStarts?(): Promise<void>
  destroy?(): Promise<void>
  startContainer?(name: string): Promise<boolean>
  stopContainer?(name: string): Promise<boolean>
  destroyContainer?(name: string): Promise<boolean>
  getContainerDetail?(name: string, tab?: string): Promise<Record<string, unknown>>
  getExecLog?(name?: string): unknown[]
  setup?(step: 'install' | 'machine_init' | 'machine_start' | 'check', installCommand?: string): Promise<import('../../shared/types/compute.types').ComputeSetupResult>
}

export interface DaemonSettingsStore {
  filePath?: string
  get(key: string): unknown
  set?(key: string, value: unknown): void
  getAll?(): Record<string, unknown>
  update?(values: Record<string, unknown>): void
  /** Why a provider's stored API key is not there; undefined when it is, or none is stored. */
  providerKeyStatus?(provider: ProviderConfig): ProviderKeyStatus | undefined
}

export interface DaemonWsService {
  getConnections(agentFilePath?: string, filter?: { direction?: 'inbound' | 'outbound' }): WsConnectionInfo[]
}

export interface DaemonNetworkService {
  getStatus(): Record<string, unknown>
  enableMesh?(opts?: { persist?: boolean }): Promise<Record<string, unknown>> | Record<string, unknown>
  disableMesh?(opts?: { persist?: boolean }): Promise<Record<string, unknown>> | Record<string, unknown>
  getRecentTools?(limit?: number): Record<string, unknown>
  getServerStatus?(): Record<string, unknown>
  /** `persist: false` (Studio's MESH_SERVER_START/STOP) leaves meshServerEnabled as it is. */
  startServer?(opts?: { persist?: boolean }): Promise<Record<string, unknown>> | Record<string, unknown>
  stopServer?(opts?: { persist?: boolean }): Promise<Record<string, unknown>> | Record<string, unknown>
  restartServer?(): Promise<Record<string, unknown>> | Record<string, unknown>
  getLanAddresses?(): unknown
  /** `force` (the refresh button) waits for a full scan. */
  getDiscoveredRuntimes?(args?: { force?: boolean }): Promise<unknown[]> | unknown[]
  /** Fleet-map observations available immediately, with enrichment refreshed in the background. */
  getFleetPeers?(): unknown[]
  /** The discovery feed (remote-access.md §5.1): every ADF computer found, with its mesh and remote access. */
  getPeers?(args: { waitMs?: number }): Promise<unknown[]>
}

export interface DaemonPackageService {
  install(packageName: string, onProgress?: (message: string) => void): Promise<McpInstalledPackage>
  uninstall(packageName: string): Promise<void>
  listInstalled(): McpInstalledPackage[]
}

export interface DaemonPythonPackageService {
  install(packageName: string, version?: string, onProgress?: (message: string) => void): Promise<McpInstalledPackage>
  uninstall(packageName: string): Promise<void>
  listInstalled(): McpInstalledPackage[]
}

export interface DaemonSandboxPackageEntry {
  name: string
  version: string
  installedAt: number
  size_mb: number
  installedBy?: string
}

export interface DaemonSandboxPackageService {
  install(name: string, version?: string, onProgress?: (message: string) => void, agentName?: string): Promise<{ name: string; version: string; size_mb: number; already_installed: boolean }>
  uninstall(name: string): boolean
  checkMissing(packages: CodeExecutionPackage[]): Promise<CodeExecutionPackage[]>
  getInstalledModules(): string[]
  getInstalledPackages(): DaemonSandboxPackageEntry[]
  getBasePath(): string
}

interface AgentIdParams {
  id: string
}

interface SettingsKeyParams {
  key: string
}

interface ChatGptAuthStartBody {
  /**
   * 'loopback' (default) runs the OAuth callback server in the daemon — only
   * works when the browser is on the daemon's host. 'relay' keeps the PKCE
   * verifier here while the caller serves the callback itself, which is what a
   * remote daemon needs.
   */
  mode?: 'loopback' | 'relay'
  /** Relay mode only: the caller's own loopback callback URL. */
  redirectUri?: string
}

interface ChatGptAuthCompleteBody {
  flowId?: string
  code?: string
  state?: string
}

interface SettingsPutBody {
  value?: unknown
}

interface PackageNameQuery {
  package?: string
}

interface ContainerNameParams {
  name: string
}

interface ComputeExecLogQuery {
  name?: string
}

interface ComputeSetupBody {
  step?: 'install' | 'machine_init' | 'machine_start' | 'check'
  installCommand?: string
}

interface NetworkRecentToolsQuery {
  limit?: string
}

interface LoopQuery {
  limit?: string
  offset?: string
  /** Cognition loop to read; absent = main. */
  loop?: string
}

interface ChatClearQuery {
  loop?: string
}

interface LoopNameParams extends AgentIdParams {
  name: string
}

interface LogsQuery {
  limit?: string
  origin?: string
  event?: string
}

interface MailboxParams {
  status?: string
  countOnly?: string
  limit?: string
  offset?: string
  search?: string
  preview?: string
}

function parseMailboxQuery(query: MailboxParams) {
  const limit = parseOptionalInteger(query.limit)
  const offset = parseOptionalInteger(query.offset)
  if (query.limit !== undefined && (limit === undefined || !Number.isSafeInteger(limit) || limit < 1)) return 'limit must be a positive integer'
  if (query.offset !== undefined && (typeof query.offset !== 'string' || !query.offset.trim() || offset === undefined || !Number.isSafeInteger(offset) || offset < 0)) return 'offset must be a non-negative integer'
  if (query.search !== undefined && typeof query.search !== 'string') return 'search must be a string'
  for (const key of ['countOnly', 'preview'] as const) {
    const value = query[key]
    if (value !== undefined && !['1', '0', 'true', 'false'].includes(value)) return `${key} must be 1, 0, true or false`
  }
  const preview = query.preview === '1' || query.preview === 'true'
  if (preview && !limit) return 'preview requires a limit'
  const countOnly = query.countOnly === '1' || query.countOnly === 'true'
  return { limit, offset, search: query.search, preview, countOnly }
}

interface TasksQuery {
  status?: string
  limit?: string
}

interface TaskIdParams extends AgentIdParams {
  taskId: string
}

interface TimerIdParams extends AgentIdParams {
  timerId: string
}

interface AskIdParams extends AgentIdParams {
  requestId: string
}

interface MetaKeyParams extends AgentIdParams {
  key: string
}

interface IdentityPurposeParams extends AgentIdParams {
  purpose: string
}

interface ProviderParams extends AgentIdParams {
  providerId: string
}

interface McpServerParams extends AgentIdParams {
  serverName: string
}

interface AdapterParams extends AgentIdParams {
  adapterType: string
}

interface TableParams extends AgentIdParams {
  table: string
}

interface TaskResolveBody {
  action?: 'approve' | 'deny' | 'pending_approval'
  reason?: string
  modifiedArgs?: Record<string, unknown>
  modified_args?: Record<string, unknown>
}

interface TaskApproveAllBody {
  /** Only this loop's pending approvals; absent = every loop. */
  loop?: string
}

interface AskRespondBody {
  /** One per question, in order: a string, an array of picks, or null (skipped). */
  answers?: unknown
  /** The loop that asked (GET /asks lists it); absent = the first loop holding the id. */
  loop?: string
}

interface SuspendRespondBody {
  resume?: boolean
}

interface FileContentQuery {
  path?: string
}

interface TableQuery {
  limit?: string
  offset?: string
}

interface UmbilicalEventsQuery {
  since_seq?: string
  limit?: string
}

interface EventsQuery {
  agentId?: string
  since?: string
  /** The epoch (stream.hello) the `since` cursor came from. */
  epoch?: string
}

interface ModelsQuery {
  provider?: string
  agentId?: string
  /** An agent file (open, running or closed) whose own provider entry to use (Studio's MODELS_LIST filePath). */
  filePath?: string
  /** 'true': skip the runtime's cached list (Claude Code's) and ask the provider again. */
  refresh?: string
}

interface IdentityListQuery {
  prefix?: string
}

interface McpCredentialQuery {
  serverName?: string
}

interface LoadAgentBody {
  filePath?: string
  /** Direct local loads bypass review by default; set true for stricter clients. */
  requireReview?: boolean
}

interface AutostartBody {
  trackedDirs?: string[]
  maxDepth?: number
}

interface ChatBody {
  text?: string
  /**
   * The message as content blocks (Studio's AGENT_INVOKE `content`): text,
   * `file_ref` (a file in the agent's Files), or inline images (`image_url`
   * data URIs), audio and video, which the runtime saves to Files and
   * replaces with references. Used instead of `text`.
   */
  content?: ContentBlock[]
  /** Cognition loop to talk to. Absent = main (docs/design/agent-loops-mvp.md §6.2). */
  loop?: string
  /** The sending client session (X-ADF-Client-Session) already shows the message (Studio's AGENT_INVOKE): only that session skips the turn's trigger_message. */
  echoed?: boolean
}

/** POST /agents/:id/chat body limit: content blocks carry images and audio as data URIs (shared with Studio, which names it). */
const CHAT_BODY_LIMIT = CHAT_BODY_LIMIT_BYTES

/** Block types a user message may carry (the rest are model output). */
const USER_CONTENT_TYPES = new Set(['text', 'file_ref', 'image_url', 'input_audio', 'video_url'])

/** Why `content` is not a list of user content blocks, or null. */
function invalidChatContent(content: unknown): string | null {
  if (!Array.isArray(content)) return 'content must be an array of content blocks'
  for (const [i, block] of content.entries()) {
    if (!isRecord(block) || typeof block.type !== 'string') return `content[${i}] must be an object with a type`
    if (!USER_CONTENT_TYPES.has(block.type)) return `content[${i}].type must be one of: ${[...USER_CONTENT_TYPES].join(', ')}`
    if (block.type === 'text' && typeof block.text !== 'string') return `content[${i}].text must be a string`
    if (block.type === 'file_ref' && (!isRecord(block.file_ref) || typeof block.file_ref.path !== 'string' || !block.file_ref.path)) return `content[${i}].file_ref.path must be a file path`
    if (block.type === 'image_url' && (!isRecord(block.image_url) || typeof block.image_url.url !== 'string')) return `content[${i}].image_url.url must be a string`
    if (block.type === 'video_url' && (!isRecord(block.video_url) || typeof block.video_url.url !== 'string')) return `content[${i}].video_url.url must be a string`
    if (block.type === 'input_audio' && (!isRecord(block.input_audio) || typeof block.input_audio.data !== 'string' || typeof block.input_audio.format !== 'string')) {
      return `content[${i}].input_audio needs data and format strings`
    }
  }
  return null
}

interface AgentStateBody {
  state?: string
}

interface TriggerBody {
  dispatch?: unknown
}

interface ContentBody {
  content?: string
  /** W3-F: write only over this revision (else 409 stale_revision). */
  baseRevision?: number
}

interface FileWriteBody {
  content?: string
  content_base64?: string
  contentBase64?: string
  mimeType?: string
  mime_type?: string
  protection?: FileProtectionLevel
  baseRevision?: number
  /** W3-F: create only: refused (409 stale_revision) when the file exists. As `If-None-Match: *`. */
  mustNotExist?: boolean
}

/** W3-F: a write's base revision query parameter (the config body is the config itself). */
interface BaseRevisionQuery {
  baseRevision?: string
}

/**
 * The base revision of a write (W3-F): `If-Match`, else the `baseRevision`
 * query parameter, else the body's `baseRevision`. `undefined`: none sent
 * (last write wins); `null`: one was sent and is not a revision.
 */
function requestBaseRevision(request: { headers: Record<string, string | string[] | undefined>; query?: unknown; body?: unknown }): number | undefined | null {
  const header = request.headers['if-match']
  const fromHeader = parseBaseRevision(Array.isArray(header) ? header[0] : header)
  if (fromHeader !== undefined) return fromHeader
  const fromQuery = parseBaseRevision((request.query as BaseRevisionQuery | undefined)?.baseRevision)
  if (fromQuery !== undefined) return fromQuery
  const body = request.body
  return body && typeof body === 'object' && !Array.isArray(body) ? parseBaseRevision((body as { baseRevision?: unknown }).baseRevision) : undefined
}

const BASE_REVISION_INVALID = 'baseRevision (or If-Match) must be a revision number from a read of this resource'

interface FileRenameBody {
  oldPath?: string
  newPath?: string
}

interface FolderRenameBody {
  oldPrefix?: string
  newPrefix?: string
}

interface FileProtectionBody {
  path?: string
  protection?: FileProtectionLevel
}

interface FileAuthorizedBody {
  path?: string
  authorized?: boolean
}

interface MetaSetBody {
  value?: string
  protection?: MetaProtectionLevel
}

interface MetaProtectionBody {
  protection?: MetaProtectionLevel
}

interface IdentityValueBody {
  value?: string
  /** Owner override: discard a locked sealed value / store while locked (see RuntimeService.setIdentityValue). */
  replace?: boolean
}

interface IdentityCodeAccessBody {
  codeAccess?: boolean
  code_access?: boolean
}

interface IdentityPasswordBody {
  password?: string
}

interface IdentityChangePasswordBody {
  newPassword?: string
  new_password?: string
}

interface ProviderAttachBody {
  provider?: AdfProviderConfig
}

interface McpCredentialBody {
  serverName?: string
  envKey?: string
  value?: string
  /** Owner override: discard a locked sealed value / store while locked (see RuntimeService.setIdentityValue). */
  replace?: boolean
}

interface McpAttachBody {
  server?: McpServerConfig
  serverConfig?: McpServerConfig
}

interface AdapterCredentialBody {
  adapterType?: string
  envKey?: string
  value?: string
  /** Owner override: discard a locked sealed value / store while locked (see RuntimeService.setIdentityValue). */
  replace?: boolean
}

interface AdapterAttachBody {
  adapterType?: string
  config?: AdapterInstanceConfig
}

// The HTTP route enforces the shape of Studio's ADAPTER_ATTACH instead of
// trusting the client's cast. Reuses AdapterInstanceConfigSchema (src/main/adf/adf-schema.ts), the
// same schema AgentConfigSchema uses for `adapters`, rather than
// re-declaring the shape a third time.
const AdapterAttachRequestSchema = z.object({
  adapterType: z.string(),
  config: AdapterInstanceConfigSchema
})

interface TokenCountBody {
  text?: string
  texts?: string[]
  provider?: string
  model?: string
  agentId?: string
}

interface PackageInstallBody {
  package?: string
  name?: string
  version?: string
  agentName?: string
}

interface SandboxCheckBody {
  packages?: CodeExecutionPackage[]
}

interface TimerMutationBody {
  id?: number
  mode?: 'once_at' | 'once_delay' | 'interval' | 'cron'
  at?: number
  delay_ms?: number
  every_ms?: number
  start_at?: number
  end_at?: number
  max_runs?: number
  cron?: string
  scope?: string[]
  lambda?: string
  warm?: boolean
  payload?: string
  locked?: boolean
  /** Create only: cognition loop the agent-scope wake targets; absent = main. */
  loop?: string
}

interface ReviewQuery {
  filePath?: string
  /** Instead of the path: an id or a name. */
  agent?: string
}

interface ReviewAcceptBody {
  filePath?: string
  /** `summary.digest` of the review the owner was shown. */
  digest?: string
  /** Claim & Open: a fresh identity under this owner (Studio's FILE_REVIEW_ACCEPT claim). */
  claim?: boolean
  /** Accept it with limited access; absent or false accepts it as it is. */
  limitAccess?: boolean
  /** The model chosen in the review dialog: { provider, model_id }. */
  model?: { provider?: unknown; model_id?: unknown }
}

// Key material must never leave the process over HTTP: SETTINGS_SECRET_KEYS and
// every `ownerMnemonicSuperseded:<did>` (isSecretSettingsKey).

// Trust/identity-critical keys that must never be WRITTEN over HTTP either:
// an unauthenticated loopback caller writing trustedDaemonEncKeys would enroll
// its own key into the list an older Studio (0.8.x) wraps the credentials DEK
// to — violating "the daemon can never grant itself access" (docs/design/
// mcp-credential-identity.md) — and the owner's key material must not be
// overwritable. The owner changes these through /identity; internal daemon
// code calls the settings store directly and is unaffected.
const SETTINGS_WRITE_DENY_KEYS = [
  ...SETTINGS_SECRET_KEYS,
  // Changed only through /host-bindings, which checks and pins the binding.
  HOST_BINDING_GRANTS_KEY,
  // Changed only through /mcp-access, and by the owner's changes of an agent's servers.
  MCP_ACCESS_KEY,
  // How Studio stores those secrets: the user's own choice in Studio, never set over HTTP.
  SECRET_STORAGE_POLICY_KEY,
  'trustedDaemonEncKeys',
  // Owner/runtime identity: changed only through /identity (daemon) or Studio.
  'ownerDid',
  'ownerEncPublicKey',
  'runtimeDid',
  'runtimeEncPublicKey',
  'runtimeDelegation',
  'legacyOwnerDids',
  'legacyRuntimeDids',
  'daemonRuntimeDid',
  'daemonRuntimeDelegation',
  // A forged "seed-derived" flag would stop Studio's legacy migration.
  'ownerDidSeedDerived',
  // Set by the owner's confirmation (/identity/confirm-backup); a switch of owner relies on it.
  'ownerSeedBackupConfirmed',
  'daemonLegacyRuntimeDids',
]

// Placeholder returned in place of providers[].apiKey on GET; writes that echo
// it back keep the stored key instead of clobbering it with the placeholder.
const REDACTED_API_KEY = '__redacted__'

/**
 * Replace each providers[].apiKey with the redaction placeholder, and say why
 * a stored key is not there (`apiKeyStatus`: read-only, dropped on writes).
 */
function redactProviders(providers: unknown, store: DaemonSettingsStore | undefined): unknown {
  if (!Array.isArray(providers)) return providers
  return providers.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const { apiKeyStatus: _stale, ...provider } = entry as Record<string, unknown>
    if (typeof provider.apiKey === 'string' && provider.apiKey.length > 0) {
      return { ...provider, apiKey: REDACTED_API_KEY }
    }
    const apiKeyStatus = store?.providerKeyStatus?.(provider as unknown as ProviderConfig)
    return apiKeyStatus ? { ...provider, apiKeyStatus } : provider
  })
}

/**
 * Restore stored apiKeys for incoming provider entries that echo the
 * redaction placeholder back (clients round-tripping a GET response must not
 * clobber real keys). Entries with a placeholder but no stored match drop the
 * apiKey field entirely rather than persisting the placeholder.
 *
 * The stored key is restored only to the endpoint it was entered for: same
 * id, same `type` and same `baseUrl` (W5-D1). A placeholder on an entry whose
 * address or type changed is refused (`refused` names the provider): a client
 * that only holds the placeholder must not redirect the key to a server of
 * its choosing. The key has to be entered again.
 */
function restoreRedactedProviderKeys(incoming: unknown, existing: unknown): { value: unknown; refused: string | null } {
  if (!Array.isArray(incoming)) return { value: incoming, refused: null }
  const existingProviders = Array.isArray(existing) ? existing : []
  let refused: string | null = null
  const value = incoming.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const provider = entry as Record<string, unknown>
    const match = existingProviders.find(
      (candidate) => !!candidate && typeof candidate === 'object' && (candidate as Record<string, unknown>).id === provider.id
    ) as Record<string, unknown> | undefined
    const sameEndpoint = !!match && (match.baseUrl ?? '') === (provider.baseUrl ?? '') && (match.type ?? '') === (provider.type ?? '')
    const name = typeof provider.name === 'string' && provider.name ? provider.name : String(provider.id)
    const changedEndpoint = `The address or type of provider "${name}" changed, so its stored API key is not sent to the new endpoint. Enter the API key again.`
    if (provider.apiKey !== REDACTED_API_KEY) {
      // A secret-store entry with no key is filled from the vault by id
      // (FileSettingsStore.withVaultKey): the same rule applies to it.
      const vaultFilled = provider.apiKeyStorage === SECRET_STORE_KEY_STORAGE && !provider.apiKey
      if (vaultFilled && match && typeof match.apiKey === 'string' && match.apiKey && !sameEndpoint) refused ??= changedEndpoint
      return provider
    }
    if (match && typeof match.apiKey === 'string') {
      if (sameEndpoint) return { ...provider, apiKey: match.apiKey }
      refused ??= changedEndpoint
      return provider
    }
    const { apiKey: _apiKey, ...rest } = provider
    return rest
  })
  return { value, refused }
}

function redactSettings(all: Record<string, unknown> | null, store: DaemonSettingsStore | undefined): Record<string, unknown> | null {
  if (!all) return all
  const redacted = { ...all }
  for (const key of Object.keys(redacted)) if (isSecretSettingsKey(key) || key === HOST_BINDING_GRANTS_KEY || key === MCP_ACCESS_KEY) delete redacted[key]
  if ('providers' in redacted) redacted.providers = redactProviders(redacted.providers, store)
  return redacted
}

/**
 * A subscription sign-in completed: loops bricked on an auth error from that
 * provider type leave `error` (logged + `agent.recovered` per loop). Never
 * throws — the sign-in itself already succeeded.
 */
function recoverAfterSignIn(runtime: RuntimeService, providerType: string, label: string): RuntimeAuthRecovery[] {
  try {
    const recovered = runtime.recoverAuthErroredAgents(providerType, label)
    if (recovered.length > 0) console.log(`[ADF Daemon] ${label} sign-in recovered ${recovered.length} loop(s) from auth errors`)
    return recovered
  } catch (err) {
    console.error(`[ADF Daemon] Auth-error recovery after ${label} sign-in failed:`, err)
    return []
  }
}

const GZIP_MIN_BYTES = 8 * 1024
/**
 * GET routes whose large answers are gzipped for other computers: reads of
 * agent, fleet and catalog content. Any other route is sent uncompressed;
 * credentials, identity, sign-in, settings, pairing and MCP server
 * administration stay that way (see gzipJsonAnswer).
 */
const GZIP_ROUTES = new Set([
  '/openapi.json',
  '/agents',
  ...['batch', 'header', 'config', 'document', 'mind', 'chat', 'chat/archived', 'loop', 'context', 'tools', 'timers', 'tasks',
    'files', 'files/content', 'logs', 'logs/after', 'tables', 'tables/:table', 'umbilical/events',
    'inbox', 'inbox/:messageId', 'outbox', 'vitals', 'activity'].map(path => `/agents/:id/${path}`),
  '/files/agent/config', '/files/agent/tables', '/fs/browse',
  '/tracked-dirs/agents', '/tracked-dirs/agents/all', '/tracked-dirs/tree',
  '/approvals', '/approvals/history', '/approvals/input',
  '/fleet/mesh', '/fleet/status', '/fleet/burn', '/fleet/map', '/fleet/recent-tools', '/fleet/vitals', '/fleet/activity',
  '/dashboard/quick-stats', '/dashboard/agent-stats', '/runtime/usage', '/runtime/models', '/runtime/tools/descriptions',
  '/templates', '/templates/:id', '/catalog/skills', '/catalog/skills/package', '/registry/agents', '/registry/mcp',
])

export function createDaemonHttpApi(
  runtime: RuntimeService,
  opts: DaemonHttpApiOptions = {},
): FastifyInstance {
  // forceCloseConnections: without it, server.close() waits forever for
  // keep-alive/SSE clients and a SIGTERM with an /events subscriber hangs.
  // maxParamLength: `/agents/:id` takes an agent's file path, URL-encoded;
  // Fastify's default (100) answered 414 for an ordinary macOS temp or
  // Windows profile path. Node's header limit (16 KB) still bounds the URL.
  const server = Fastify({ logger: opts.logger ?? false, forceCloseConnections: true, routerOptions: { maxParamLength: 16 * 1024 } })

  // Routes without a catch of their own.
  server.setErrorHandler((err, _request, reply) => isUnusableFile(err) ? serverError(reply, err) : reply.send(err))

  // Hijacked SSE responses are invisible to Fastify's connection tracking —
  // destroy them explicitly when the server closes.
  const sseClients = new Set<{ destroy(): void }>()
  server.addHook('onClose', (_instance, done) => {
    for (const raw of sseClients) {
      try { raw.destroy() } catch { /* already gone */ }
    }
    sseClients.clear()
    done()
  })

  // A WebSocket upgrade refused by a hook below: Node hands an upgraded socket
  // over for good (no error listener, no close after the answer), and
  // @fastify/websocket sees only the requests that pass the hooks.
  const upgradedSocket = (raw: IncomingMessage): Socket | null => (raw as { upgrade?: boolean }).upgrade ? raw.socket : null
  server.addHook('onRequest', (request, _reply, done) => {
    upgradedSocket(request.raw)?.on('error', () => { /* the client went away; 'close' follows */ })
    done()
  })
  server.addHook('onResponse', (request, _reply, done) => {
    upgradedSocket(request.raw)?.destroySoon()
    done()
  })

  // Cross-site protection + bearer token (request-guard.ts). DaemonHost
  // always passes `security` (Host allow-list + the install's token); a
  // bare createDaemonHttpApi (tests) still refuses browser origins and
  // honours ADF_DAEMON_TOKEN.
  const remoteAccess = opts.routes?.remoteAccess
  const guard = new DaemonRequestGuard({
    token: opts.security?.token ?? process.env.ADF_DAEMON_TOKEN ?? null,
    allowedHosts: opts.security?.allowedHosts ?? null,
    ipLiteralPort: opts.security?.ipLiteralPort ?? null,
    deviceTokens: remoteAccess?.deviceAuthority() ?? null,
  })
  server.addHook('onRequest', (request, reply, done) => {
    if (opts.web?.enabled !== false && isWebStudioRoute(request.routeOptions?.url ?? normalizedRequestPath(request.url))) { done(); return }
    // A socket of a remote listener (remote-access.md §3.2) never takes the install's own token.
    const conn = { remoteListener: remoteListenerOf(request.raw.socket) !== null }
    // The route Fastify matched (its pattern), not the raw URL: `/client/session%73` routes to
    // /client/sessions and must be judged as it (security review item 5).
    const { rejection, auth } = guard.authenticate(request.method, request.routeOptions?.url ?? normalizedRequestPath(request.url), request.headers, conn)
    if (rejection) {
      void reply.code(rejection.status).header('Cache-Control', 'no-store').send(rejection.body)
      return
    }
    setRequestAuth(request.raw, auth)
    remoteAccess?.noteRequest(request.raw, auth)
    done()
  })

  // Once, at the root: each registration listens for upgrades and would route them again.
  // Desktop streams: compute-desktop-routes.ts, and browser Studio's in web/routes.ts.
  void server.register(fastifyWebsocket)
  if (opts.web?.enabled !== false) registerWebStudio(server, guard, { ...opts.web, version: opts.web?.version ?? opts.version, localProof: opts.security?.localProof ?? null, remoteAccess })

  // Every 4xx/5xx JSON error body carries a machine-readable `code`: routes
  // set specific ones; anything without one (Fastify's own 404, a route
  // error without a code) gets the status default.
  server.addHook('onSend', (request, reply, payload, done) => {
    if (reply.statusCode === 200 && request.method === 'GET' && GZIP_ROUTES.has(request.routeOptions.url ?? '')) {
      gzipJsonAnswer(request, reply, payload, GZIP_MIN_BYTES).then(body => done(null, body), done)
    } else done(null, withDefaultErrorCode(reply.statusCode, reply.getHeader('content-type'), payload))
  })

  registerOpenDocumentGuards(server, runtime, opts)

  /** An owner's change of an agent's MCP servers or their stored values (mcp-access-owner.ts). */
  const changeMcp = <T>(id: string, next: (config: AgentConfig) => OwnerChange, change: () => T | Promise<T>): Promise<T> =>
    withOwnerChange({ runtime, settings: opts.settingsStore }, () => ({ config: runtime.getAgentConfig(id).config, filePath: runtime.getAgentWorkspace(id)?.filePath }), next, change)

  // Keep the API reference out of the startup bundle until someone requests it.
  server.get('/openapi.json', async () => (await import('../../../docs/daemon/openapi.json')).default)

  // `pid` lets a local client check, before it sends the token, that the
  // process answering is the one its pid file names (daemon-process.ts).
  server.get('/health', async () => ({ ok: true, pid: process.pid }))

  const localAccess: LocalAccessOptions = {
    behindProxy: opts.security?.behindProxy ?? behindProxyFromEnv(),
    localProof: opts.security?.localProof ?? null,
  }

  server.post('/daemon/shutdown', async (request, reply) => {
    if (!requireLocalCaller(request, reply, localAccess, 'The daemon can be stopped')) return reply
    if (!opts.requestShutdown) return methodNotAllowed(reply, 'Shutdown is not available on this daemon.')
    // Answer first; the shutdown closes this server.
    setTimeout(() => opts.requestShutdown?.(), 50)
    return reply.code(202).send({ accepted: true, pid: process.pid })
  })

  registerIdentityRoutes(server, { identity: opts.identity, agentFactory: opts.agentFactory, localAccess })
  registerTemplateRoutes(server, { agentFactory: opts.agentFactory })
  registerProviderRoutes(server, { settingsStore: opts.settingsStore, providerKeys: opts.providerKeys })
  registerContextRoutes(server, runtime)
  // One vitals service for every route that reads vitals: one set of caches and one fleet scan.
  const vitalsDeps = createDaemonVitalsDeps({ runtime, settings: opts.settingsStore, mesh: opts.mesh, ws: opts.wsService })
  const vitals = new AgentVitalsService(vitalsDeps)
  registerDaemonRoutes(server, { runtime, options: opts, localAccess, vitals, vitalsDeps })
  registerVitalsRoutes(server, { runtime, settings: opts.settingsStore, vitals })

  server.get<{ Querystring: EventsQuery }>('/events', async (request, reply) => {
    if (!opts.eventBus) return unavailable(reply, 'Event bus is not configured.')
    const bus = opts.eventBus
    // Resume point: ?since= wins over the standard SSE Last-Event-ID header.
    const lastEventId = single(request.headers['last-event-id'])?.trim()
    const sinceText = request.query.since ?? (lastEventId ? lastEventId : undefined)
    const since = parseOptionalInteger(sinceText)
    if (sinceText !== undefined && since === undefined) {
      return badRequest(reply, request.query.since !== undefined ? 'since must be an integer' : 'Last-Event-ID must be an integer event cursor')
    }

    reply.hijack()
    sseClients.add(reply.raw)
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const stopStream = streamDaemonEvents(bus, reply.raw, { since, epoch: request.query.epoch, agentId: request.query.agentId })
    const cleanup = () => {
      stopStream()
      sseClients.delete(reply.raw)
    }
    request.raw.once('close', cleanup)
    reply.raw.once('close', cleanup)
  })

  server.get('/settings', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    return {
      filePath: opts.settingsStore.filePath ?? null,
      settings: redactSettings(opts.settingsStore.getAll?.() ?? null, opts.settingsStore),
    }
  })

  server.patch<{ Body: Record<string, unknown> }>('/settings', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    if (!opts.settingsStore.update) return methodNotAllowed(reply, 'Settings store is read-only.')
    const patch = request.body
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return badRequest(reply, 'Request body must be a JSON object.')
    }
    const deniedKey = SETTINGS_WRITE_DENY_KEYS.find(key => Object.prototype.hasOwnProperty.call(patch, key))
      ?? Object.keys(patch).find(isSecretSettingsKey)
    if (deniedKey) {
      return forbidden(reply, `Settings key "${deniedKey}" cannot be written through the daemon API.`, 'setting_not_writable')
    }
    if ('providers' in patch) {
      const restored = restoreRedactedProviderKeys(patch.providers, opts.settingsStore.get('providers'))
      if (restored.refused) return badRequest(reply, restored.refused, 'api_key_required')
      patch.providers = restored.value
    }
    try {
      opts.settingsStore.update(patch)
    } catch (err) {
      // A provider endpoint change while the secret store is locked (W5-D1).
      if (err instanceof InvalidSettingError) return badRequest(reply, err.message, err.code)
      if (err instanceof ProviderKeyVaultLockedError) return conflict(reply, err.message, err.code)
      throw err
    }
    if ('compute' in patch) await runtime.stopRevokedMcpServers()
    return {
      filePath: opts.settingsStore.filePath ?? null,
      settings: redactSettings(opts.settingsStore.getAll?.() ?? null, opts.settingsStore),
    }
  })

  server.get<{ Params: SettingsKeyParams }>('/settings/:key', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    if (isSecretSettingsKey(request.params.key) || request.params.key === HOST_BINDING_GRANTS_KEY || request.params.key === MCP_ACCESS_KEY) {
      return { key: request.params.key, value: null }
    }
    const value = opts.settingsStore.get(request.params.key) ?? null
    return {
      key: request.params.key,
      value: request.params.key === 'providers' ? redactProviders(value, opts.settingsStore) : value,
    }
  })

  server.put<{ Params: SettingsKeyParams; Body: SettingsPutBody }>('/settings/:key', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    if (!opts.settingsStore.set) return methodNotAllowed(reply, 'Settings store is read-only.')
    if (SETTINGS_WRITE_DENY_KEYS.includes(request.params.key) || isSecretSettingsKey(request.params.key)) {
      return forbidden(reply, `Settings key "${request.params.key}" cannot be written through the daemon API.`, 'setting_not_writable')
    }
    if (!request.body || !Object.prototype.hasOwnProperty.call(request.body, 'value')) {
      return badRequest(reply, 'Request body must contain a value field.')
    }
    let incoming = request.body.value
    if (request.params.key === 'providers') {
      const restored = restoreRedactedProviderKeys(request.body.value, opts.settingsStore.get('providers'))
      if (restored.refused) return badRequest(reply, restored.refused, 'api_key_required')
      incoming = restored.value
    }
    try {
      opts.settingsStore.set(request.params.key, incoming)
    } catch (err) {
      if (err instanceof InvalidSettingError) return badRequest(reply, err.message, err.code)
      if (err instanceof ProviderKeyVaultLockedError) return conflict(reply, err.message, err.code)
      throw err
    }
    if (request.params.key === 'compute') await runtime.stopRevokedMcpServers()
    const stored = isSecretSettingsKey(request.params.key)
      ? null
      : opts.settingsStore.get(request.params.key) ?? null
    return {
      key: request.params.key,
      value: request.params.key === 'providers' ? redactProviders(stored, opts.settingsStore) : stored,
    }
  })

  server.get('/compute/status', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    return opts.computeService.getStatus()
  })

  server.get<{ Querystring: { inventory?: string } }>('/compute/containers', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    const containers = await opts.computeService.listContainers()
    if (request.query.inventory !== '1') return { containers }
    const loaded = runtime.listLiveAgents()
    const listed = (id: string, name: string, config: () => AgentConfig, filePath: string | null) => readComputeAgent({ name, filePath }, config, c =>
      computeAgent(c, filePath, runtime.networks.peek(id, null),
        runtime.getAgentIdentityPurposes(id, 'provider:').purposes.length > 0, opts.settingsStore?.get('providers')))
    const agents = new Map(loaded.map(a => [a.agentId, listed(a.agentId, basename(a.filePath, '.adf'), () => a.getConfig?.() ?? a.workspace.getAgentConfig(), a.filePath)]))
    for (const a of [...runtime.listAgents(), ...runtime.listOpenDocuments().filter(d => !d.needsPassword).map(d => ({ id: d.agentId, name: d.name, filePath: d.filePath }))]) {
      if (!agents.has(a.id)) agents.set(a.id, listed(a.id, a.name, () => runtime.getAgentConfig(a.id).config, a.filePath))
    }
    const locked = runtime.listOpenDocuments().filter(d => d.needsPassword && !agents.has(d.agentId)).map(d => d.filePath)
    const read = [...agents.values()]
    const tracked = await includeTrackedAgents(read.flatMap(a => a.agent ?? []), locked, opts.settingsStore, runtime.networks, read.flatMap(a => a.unreadable ?? []))
    // What applies after a restart.
    for (const agent of tracked.agents) agent.savedNetwork = runtime.networks.saved(agent.id)
    return { containers, ...tracked, policy: activePolicy() }
  })

  server.post('/compute/start', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    try {
      await opts.computeService.ensureRunning()
      return opts.computeService.getStatus()
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post('/compute/stop', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    try {
      if (opts.computeService.stopAll) await opts.computeService.stopAll()
      else await opts.computeService.stop()
      return opts.computeService.getStatus()
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post('/compute/destroy', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.destroy) return methodNotAllowed(reply, 'Compute destroy is not configured.')
    try {
      await opts.computeService.destroy()
      return { success: true, status: opts.computeService.getStatus() }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Body: ComputeSetupBody }>('/compute/setup', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.setup) return methodNotAllowed(reply, 'Compute setup is not configured.')
    const step = request.body?.step
    if (!step || !['install', 'machine_init', 'machine_start', 'check'].includes(step)) {
      return badRequest(reply, 'step must be one of: install, machine_init, machine_start, check')
    }
    try {
      return await opts.computeService.setup(step, request.body?.installCommand)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Querystring: ComputeExecLogQuery }>('/compute/exec-log', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.getExecLog) return methodNotAllowed(reply, 'Compute exec log is not configured.')
    return { entries: opts.computeService.getExecLog(request.query.name) }
  })

  server.get<{ Params: ContainerNameParams; Querystring: { tab?: string } }>('/compute/containers/:name', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.getContainerDetail) return methodNotAllowed(reply, 'Compute container detail is not configured.')
    try {
      return { success: true, ...(await opts.computeService.getContainerDetail(request.params.name, request.query.tab)) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: ContainerNameParams }>('/compute/containers/:name/start', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.startContainer) return methodNotAllowed(reply, 'Compute container start is not configured.')
    try {
      return { success: await opts.computeService.startContainer(request.params.name) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: ContainerNameParams }>('/compute/containers/:name/stop', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.stopContainer) return methodNotAllowed(reply, 'Compute container stop is not configured.')
    try {
      return { success: await opts.computeService.stopContainer(request.params.name) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: ContainerNameParams }>('/compute/containers/:name/destroy', async (request, reply) => {
    if (!opts.computeService) return unavailable(reply, 'Compute service is not configured.')
    if (!opts.computeService.destroyContainer) return methodNotAllowed(reply, 'Compute container destroy is not configured.')
    try {
      return { success: await opts.computeService.destroyContainer(request.params.name) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get('/admin/mcp/packages', async (request, reply) => {
    if (!opts.mcpPackageService && !opts.mcpPythonPackageService) return unavailable(reply, 'MCP package services are not configured.')
    return {
      packages: [
        ...(opts.mcpPackageService?.listInstalled() ?? []),
        ...(opts.mcpPythonPackageService?.listInstalled() ?? []),
      ],
    }
  })

  server.post<{ Body: PackageInstallBody }>('/admin/mcp/packages/npm', async (request, reply) => {
    if (!opts.mcpPackageService) return unavailable(reply, 'MCP npm package service is not configured.')
    const packageName = request.body?.package ?? request.body?.name
    if (!packageName) return badRequest(reply, 'package is required')
    try {
      return { success: true, installed: await opts.mcpPackageService.install(packageName) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Querystring: PackageNameQuery }>('/admin/mcp/packages/npm', async (request, reply) => {
    if (!opts.mcpPackageService) return unavailable(reply, 'MCP npm package service is not configured.')
    if (!request.query.package) return badRequest(reply, 'package is required')
    try {
      await opts.mcpPackageService.uninstall(request.query.package)
      return { success: true }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Body: PackageInstallBody }>('/admin/mcp/packages/python', async (request, reply) => {
    if (!opts.mcpPythonPackageService) return unavailable(reply, 'MCP Python package service is not configured.')
    const packageName = request.body?.package ?? request.body?.name
    if (!packageName) return badRequest(reply, 'package is required')
    try {
      return { success: true, installed: await opts.mcpPythonPackageService.install(packageName, request.body?.version) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Querystring: PackageNameQuery }>('/admin/mcp/packages/python', async (request, reply) => {
    if (!opts.mcpPythonPackageService) return unavailable(reply, 'MCP Python package service is not configured.')
    if (!request.query.package) return badRequest(reply, 'package is required')
    try {
      await opts.mcpPythonPackageService.uninstall(request.query.package)
      return { success: true }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get('/admin/adapters/packages', async (request, reply) => {
    if (!opts.adapterPackageService) return unavailable(reply, 'Adapter package service is not configured.')
    return { packages: opts.adapterPackageService.listInstalled() }
  })

  server.post<{ Body: PackageInstallBody }>('/admin/adapters/packages', async (request, reply) => {
    if (!opts.adapterPackageService) return unavailable(reply, 'Adapter package service is not configured.')
    const packageName = request.body?.package ?? request.body?.name
    if (!packageName) return badRequest(reply, 'package is required')
    try {
      return { success: true, installed: await opts.adapterPackageService.install(packageName) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Querystring: PackageNameQuery }>('/admin/adapters/packages', async (request, reply) => {
    if (!opts.adapterPackageService) return unavailable(reply, 'Adapter package service is not configured.')
    if (!request.query.package) return badRequest(reply, 'package is required')
    try {
      await opts.adapterPackageService.uninstall(request.query.package)
      return { success: true }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get('/admin/sandbox/packages', async (request, reply) => {
    if (!opts.sandboxPackageService) return unavailable(reply, 'Sandbox package service is not configured.')
    return {
      basePath: opts.sandboxPackageService.getBasePath(),
      modules: opts.sandboxPackageService.getInstalledModules(),
      packages: opts.sandboxPackageService.getInstalledPackages(),
    }
  })

  server.post<{ Body: PackageInstallBody }>('/admin/sandbox/packages', async (request, reply) => {
    if (!opts.sandboxPackageService) return unavailable(reply, 'Sandbox package service is not configured.')
    const packageName = request.body?.package ?? request.body?.name
    if (!packageName) return badRequest(reply, 'package is required')
    try {
      return {
        success: true,
        installed: await opts.sandboxPackageService.install(packageName, request.body?.version, undefined, request.body?.agentName),
      }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Querystring: { name?: string; package?: string } }>('/admin/sandbox/packages', async (request, reply) => {
    if (!opts.sandboxPackageService) return unavailable(reply, 'Sandbox package service is not configured.')
    const packageName = request.query.name ?? request.query.package
    if (!packageName) return badRequest(reply, 'name is required')
    return { success: opts.sandboxPackageService.uninstall(packageName) }
  })

  server.post<{ Body: SandboxCheckBody }>('/admin/sandbox/packages/check', async (request, reply) => {
    if (!opts.sandboxPackageService) return unavailable(reply, 'Sandbox package service is not configured.')
    const packages = request.body?.packages
    if (!Array.isArray(packages)) return badRequest(reply, 'packages array is required')
    if (!packages.every(packageEntry => isRecord(packageEntry) && typeof packageEntry.name === 'string' && typeof packageEntry.version === 'string')) {
      return badRequest(reply, 'packages entries must include name and version strings')
    }
    return { success: true, missing: await opts.sandboxPackageService.checkMissing(packages) }
  })

  server.get('/diagnostics', async () => {
    const agents = runtime.listAgents()
    return {
      daemon: {
        uptime: process.uptime(),
        pid: process.pid,
      },
      agents: agents.map(agent => ({
        ...agent,
        status: runtime.getAgentStatus(agent.id),
        adapters: runtime.getAgentAdaptersDiagnostics(agent.id).states.map(state => ({
          type: state.type,
          status: state.status,
          error: state.error,
        })),
        mcp: runtime.getAgentMcpDiagnostics(agent.id).states.map(state => ({
          name: state.name,
          status: state.status,
          error: state.error,
          toolCount: state.toolCount,
        })),
        ws: {
          configured: runtime.getAgent(agent.id)?.config.ws_connections?.length ?? 0,
          active: agent.filePath && opts.wsService
            ? opts.wsService.getConnections(agent.filePath).length
            : 0,
        },
      })),
    }
  })

  server.get('/runtime', async () => {
    const agents = runtime.listAgents()
    return {
      daemon: {
        uptime: process.uptime(),
        pid: process.pid,
        version: opts.version ?? process.env.ADF_VERSION ?? process.env.npm_package_version ?? null,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
      },
      settings: buildRuntimeSettingsDiagnostics(opts.settingsStore),
      providers: buildProviderDiagnostics(runtime, opts.settingsStore),
      auth: await buildAuthDiagnostics(opts.settingsStore),
      mcp: buildMcpSettingsDiagnostics(opts.settingsStore),
      adapters: buildAdapterSettingsDiagnostics(opts.settingsStore),
      network: buildNetworkDiagnostics(runtime, opts),
      compute: opts.computeService?.getStatus() ?? null,
      agents: agents.map(agent => ({
        id: agent.id,
        handle: agent.handle,
        name: agent.name,
        filePath: agent.filePath,
        status: runtime.getAgentStatus(agent.id),
      })),
    }
  })

  server.get('/runtime/providers', async () => buildProviderDiagnostics(runtime, opts.settingsStore))

  server.get('/runtime/auth', async () => buildAuthDiagnostics(opts.settingsStore))

  server.get('/runtime/settings', async () => buildRuntimeSettingsDiagnostics(opts.settingsStore))

  server.get('/runtime/mcp', async () => buildMcpSettingsDiagnostics(opts.settingsStore))

  server.get('/runtime/adapters', async () => buildAdapterSettingsDiagnostics(opts.settingsStore))

  server.get('/runtime/network', async () => buildNetworkDiagnostics(runtime, opts))

  server.get('/network', async () => buildNetworkDiagnostics(runtime, opts))

  server.get('/network/mesh', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    return opts.networkService.getStatus()
  })

  server.post<{ Querystring: { persist?: string } }>('/network/mesh/enable', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.enableMesh) return methodNotAllowed(reply, 'Mesh enable is not configured.')
    const persist = request.query.persist
    if (persist !== undefined && !['1', '0', 'true', 'false'].includes(persist)) return badRequest(reply, 'persist must be 1, 0, true or false')
    try {
      return await opts.networkService.enableMesh({ persist: persist !== '0' && persist !== 'false' })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Querystring: { persist?: string } }>('/network/mesh/disable', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.disableMesh) return methodNotAllowed(reply, 'Mesh disable is not configured.')
    const persist = request.query.persist
    if (persist !== undefined && !['1', '0', 'true', 'false'].includes(persist)) return badRequest(reply, 'persist must be 1, 0, true or false')
    try {
      return await opts.networkService.disableMesh({ persist: persist !== '0' && persist !== 'false' })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Querystring: NetworkRecentToolsQuery }>('/network/mesh/recent-tools', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.getRecentTools) return methodNotAllowed(reply, 'Recent mesh tools are not configured.')
    const limit = parseOptionalInteger(request.query.limit)
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    return { tools: opts.networkService.getRecentTools(limit) }
  })

  server.get('/network/mesh/lan-addresses', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    return { addresses: opts.networkService.getLanAddresses?.() ?? getLanAddresses() }
  })

  server.get<{ Querystring: { force?: string } }>('/network/mesh/discovered-runtimes', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    const force = request.query.force
    if (force !== undefined && !['1', '0', 'true', 'false'].includes(force)) return badRequest(reply, 'force must be 1, 0, true or false')
    return { runtimes: await opts.networkService.getDiscoveredRuntimes?.({ force: force === '1' || force === 'true' }) ?? [] }
  })

  // One discovery feed (remote-access.md §5.1): Studio's Discovered list and adf pair read it; the mesh list is its mesh half.
  server.get<{ Querystring: { wait?: string } }>('/network/peers', async (request, reply) => {
    // The owner's only (isLocalOnlyRoute): this machine, its local proof, never a device token.
    if (!requireLocalCaller(request, reply, localAccess, 'The discovery feed can be read')) return reply
    if (!requireLocalProof(request, reply, localAccess.localProof ?? null, 'Only ADF Studio and adf on this computer can read the discovery feed (local proof missing).')) return reply
    if (!opts.networkService?.getPeers) return unavailable(reply, 'Peer discovery is not configured.')
    const wait = request.query.wait
    const waitMs = wait === undefined ? 0 : Number(wait)
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 5_000) return badRequest(reply, 'wait must be an integer from 0 to 5000 (milliseconds)')
    void reply.header('Cache-Control', 'no-store')
    return { peers: await opts.networkService.getPeers({ waitMs }) }
  })

  server.get('/network/server', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.getServerStatus) return methodNotAllowed(reply, 'Mesh server status is not configured.')
    return opts.networkService.getServerStatus()
  })

  server.post<{ Querystring: { persist?: string } }>('/network/server/start', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.startServer) return methodNotAllowed(reply, 'Mesh server start is not configured.')
    const persist = request.query.persist
    if (persist !== undefined && !['1', '0', 'true', 'false'].includes(persist)) return badRequest(reply, 'persist must be 1, 0, true or false')
    try {
      return await opts.networkService.startServer({ persist: persist !== '0' && persist !== 'false' })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Querystring: { persist?: string } }>('/network/server/stop', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.stopServer) return methodNotAllowed(reply, 'Mesh server stop is not configured.')
    const persist = request.query.persist
    if (persist !== undefined && !['1', '0', 'true', 'false'].includes(persist)) return badRequest(reply, 'persist must be 1, 0, true or false')
    try {
      return await opts.networkService.stopServer({ persist: persist !== '0' && persist !== 'false' })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post('/network/server/restart', async (request, reply) => {
    if (!opts.networkService) return unavailable(reply, 'Network service is not configured.')
    if (!opts.networkService.restartServer) return methodNotAllowed(reply, 'Mesh server restart is not configured.')
    try {
      return await opts.networkService.restartServer()
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get('/runtime/usage', async () => buildRuntimeUsageDiagnostics())

  server.get<{ Querystring: ModelsQuery }>('/runtime/models', async (request, reply) => {
    if (!request.query.provider) return badRequest(reply, 'provider is required')
    let filePath: string | undefined
    if (request.query.filePath !== undefined) {
      // The path rules of W1-E's path-addressed routes: an absolute .adf, no link.
      try {
        filePath = await requireAdfPath(request.query.filePath, { field: 'filePath' })
      } catch (err) {
        if (err instanceof FileOpError) return reply.code(err.statusCode).send({ error: err.message, code: err.code })
        throw err
      }
    }
    return listProviderModels(runtime, opts.settingsStore, request.query.provider, request.query.agentId, filePath, request.query.refresh === 'true')
  })

  server.post<{ Body: TokenCountBody }>('/runtime/token-count', async (request, reply) => {
    const text = request.body?.text
    if (typeof text !== 'string') return badRequest(reply, 'text is required')
    const defaults = resolveTokenCountDefaults(runtime, request.body)
    const tokenCounter = getTokenCounterService()
    return {
      count: tokenCounter.countTokens(text, defaults.provider, defaults.model),
      provider: defaults.provider,
      model: defaults.model,
    }
  })

  server.post<{ Body: TokenCountBody }>('/runtime/token-count/batch', async (request, reply) => {
    const texts = request.body?.texts
    if (!Array.isArray(texts) || !texts.every(text => typeof text === 'string')) {
      return badRequest(reply, 'texts array is required')
    }
    const defaults = resolveTokenCountDefaults(runtime, request.body)
    const tokenCounter = getTokenCounterService()
    const counts: number[] = []
    for (let i = 0; i < texts.length; i += 10) {
      const batch = texts.slice(i, i + 10)
      for (const text of batch) counts.push(tokenCounter.countTokens(text, defaults.provider, defaults.model))
      if (i + 10 < texts.length) await new Promise<void>(resolve => setImmediate(resolve))
    }
    return {
      counts,
      provider: defaults.provider,
      model: defaults.model,
    }
  })

  server.get('/auth/chatgpt/status', async () => getChatGptAuthManager().getAuthStatus())

  server.post<{ Body: ChatGptAuthStartBody | undefined }>('/auth/chatgpt/start', async (request, reply) => {
    const body = request.body ?? {}

    // Relay mode: the browser and the callback server live on the caller's
    // machine, not this one. Required whenever the daemon is remote, since a
    // loopback redirect would resolve to the caller's host anyway.
    if (body.mode === 'relay') {
      if (typeof body.redirectUri !== 'string' || !body.redirectUri) {
        return badRequest(reply, 'relay mode requires redirectUri')
      }
      try {
        const flow = getChatGptAuthManager().startRelayAuthFlow(body.redirectUri)
        return {
          started: true,
          mode: 'relay',
          flowId: flow.flowId,
          authUrl: flow.authUrl,
          state: flow.state,
          expiresAt: flow.expiresAt,
        }
      } catch (err) {
        return badRequest(reply, err instanceof Error ? err.message : String(err))
      }
    }

    const flow = await getChatGptAuthManager().startAuthFlowDetached()
    flow.completion
      .then(() => {
        console.log('[ADF Daemon] ChatGPT auth completed.')
        recoverAfterSignIn(runtime, 'chatgpt-subscription', 'ChatGPT')
      })
      .catch(err => console.error('[ADF Daemon] ChatGPT auth failed:', err))
    return {
      started: true,
      mode: 'loopback',
      authUrl: flow.authUrl,
      callbackPort: flow.callbackPort,
    }
  })

  server.post<{ Body: ChatGptAuthCompleteBody | undefined }>('/auth/chatgpt/complete', async (request, reply) => {
    const body = request.body ?? {}
    if (typeof body.flowId !== 'string' || !body.flowId) return badRequest(reply, 'flowId is required')
    if (typeof body.code !== 'string' || !body.code) return badRequest(reply, 'code is required')
    if (typeof body.state !== 'string' || !body.state) return badRequest(reply, 'state is required')

    try {
      await getChatGptAuthManager().completeRelayAuthFlow(body.flowId, body.code, body.state)
    } catch (err) {
      return badRequest(reply, err instanceof Error ? err.message : String(err))
    }
    console.log('[ADF Daemon] ChatGPT auth completed (relay).')
    const recovered = recoverAfterSignIn(runtime, 'chatgpt-subscription', 'ChatGPT')
    return { success: true, status: getChatGptAuthManager().getAuthStatus(), recovered }
  })

  server.post('/auth/chatgpt/logout', async () => {
    getChatGptAuthManager().logout()
    return { success: true }
  })

  server.get('/auth/grok/status', async () => getGrokAuthManager().getAuthStatus())

  server.post('/auth/grok/start', async () => {
    // Device-code flow: the caller opens verificationUri (or the pre-filled
    // verificationUriComplete) in any browser and enters userCode; the daemon
    // polls xAI in the background until approval.
    const flow = await getGrokAuthManager().startAuthFlowDetached()
    flow.completion
      .then(() => {
        console.log('[ADF Daemon] Grok auth completed.')
        recoverAfterSignIn(runtime, 'grok-subscription', 'Grok')
      })
      .catch(err => console.error('[ADF Daemon] Grok auth failed:', err))
    return {
      started: true,
      userCode: flow.userCode,
      verificationUri: flow.verificationUri,
      verificationUriComplete: flow.verificationUriComplete,
      expiresIn: flow.expiresIn,
    }
  })

  server.post('/auth/grok/logout', async () => {
    getGrokAuthManager().logout()
    return { success: true }
  })

  // Claude: ADF holds no Claude credentials. Sign-in runs the user's own
  // Claude Code (`claude auth login`) on the daemon host; Claude Code opens the
  // browser there itself, `url` is the fallback for a remote/headless daemon.
  server.get<{ Querystring: { recheck?: string } }>('/auth/claude/status', async (request) =>
    getClaudeAuthManager().getAuthStatus({ fresh: request.query.recheck === '1' || request.query.recheck === 'true' }))

  server.post('/auth/claude/start', async (_request, reply) => {
    const manager = getClaudeAuthManager()
    const status = await manager.getAuthStatus()
    if (!status.installed) {
      return reply.code(409).send({
        error: `Claude Code is not installed on the daemon host. Install it (${status.installUrl}), then sign in again.`,
        code: 'claude_code_not_installed',
        installUrl: status.installUrl,
      })
    }
    let flow: Awaited<ReturnType<typeof manager.startAuthFlowDetached>>
    try {
      flow = await manager.startAuthFlowDetached()
    } catch (err) {
      return badRequest(reply, err instanceof Error ? err.message : String(err))
    }
    flow.completion
      .then(() => {
        console.log('[ADF Daemon] Claude auth completed.')
        // A kept process stays on the account it was started with.
        releaseClaudeSessions('account changed')
        recoverAfterSignIn(runtime, 'claude-subscription', 'Claude')
      })
      .catch(err => console.error('[ADF Daemon] Claude auth failed:', err))
    return { started: true, ...(flow.url ? { url: flow.url } : {}) }
  })

  server.post<{ Body: { code?: unknown } | undefined }>('/auth/claude/code', async (request, reply) => {
    const code = request.body?.code
    if (typeof code !== 'string' || !code.trim()) return badRequest(reply, 'code is required')
    try {
      getClaudeAuthManager().submitCode(code)
    } catch (err) {
      return badRequest(reply, err instanceof Error ? err.message : String(err))
    }
    return { success: true }
  })

  server.post('/auth/claude/cancel', async () => {
    getClaudeAuthManager().cancelAuthFlow()
    return { success: true }
  })

  server.post('/auth/claude/logout', async (_request, reply) => {
    try {
      await getClaudeAuthManager().logout()
      releaseClaudeSessions('account changed')
    } catch (err) {
      return badRequest(reply, err instanceof Error ? err.message : String(err))
    }
    return { success: true }
  })

  // Runs Anthropic's installer (or `claude update`) on the daemon host. The
  // command is fixed in claude-code.ts; the request carries no body.
  server.post('/auth/claude/install', async (_request, reply) => {
    try {
      return await getClaudeAuthManager().install()
    } catch (err) {
      return badRequest(reply, err instanceof Error ? err.message : String(err))
    }
  })

  // `include=status`: every agent as GET /agents/:id/status answers it, in one request.
  server.get<{ Querystring: { include?: string } }>('/agents', async (request, reply) => {
    const { include } = request.query
    if (include === undefined) return runtime.listAgents()
    if (include !== 'status') return badRequest(reply, 'include must be "status"')
    return runtime.listAgents().flatMap((agent) => runtime.getAgentOrDocumentStatus(agent.id) ?? [])
  })

  // The /agents/:id resource routes reach running agents and open documents
  // (design D4): an .adf a client session holds open without running it.
  // Runtime actions on a document that is not running (a turn, an approval,
  // a loop change) answer 409 agent_not_running. A write through a document
  // is refused while another runtime runs its file (the lease hook below).

  server.get<{ Params: AgentIdParams }>('/agents/:id', async (request, reply) => {
    const agent = runtime.getAgentOrDocument(request.params.id)
    if (!agent) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return agent
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/status', async (request, reply) => {
    const status = runtime.getAgentOrDocumentStatus(request.params.id)
    if (!status) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return status
  })

  server.get<{ Params: AgentIdParams; Querystring: LoopQuery }>('/agents/:id/loop', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const limit = parseOptionalInteger(request.query.limit)
    const offset = parseOptionalInteger(request.query.offset)
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    if (request.query.offset !== undefined && offset === undefined) return badRequest(reply, 'offset must be an integer')
    try {
      return runtime.getAgentLoop(request.params.id, { limit, offset, loop: request.query.loop })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Cognition loops: `main` plus the agent's inner loops (AgentConfig.loops).
  // Mutations go through the agent's LoopPool — validation, attenuation,
  // persistence and archive-on-delete are the pool's contract, not this route's.
  server.get<{ Params: AgentIdParams }>('/agents/:id/loops', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.listAgentLoops(request.params.id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Body: RuntimeLoopCreateInput }>('/agents/:id/loops', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!isRecord(request.body)) return badRequest(reply, 'Request body must be a loop object.')
    try {
      return reply.code(201).send(await runtime.createAgentLoop(request.params.id, request.body as RuntimeLoopCreateInput))
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: LoopNameParams }>('/agents/:id/loops/:name', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return { agentId: request.params.id, loop: runtime.getAgentLoopInfo(request.params.id, request.params.name) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.patch<{ Params: LoopNameParams; Body: RuntimeLoopPatch }>('/agents/:id/loops/:name', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!isRecord(request.body)) return badRequest(reply, 'Request body must be a loop patch object.')
    try {
      return await runtime.updateAgentLoop(request.params.id, request.params.name, request.body as RuntimeLoopPatch)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: LoopNameParams }>('/agents/:id/loops/:name', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return await runtime.deleteAgentLoop(request.params.id, request.params.name)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: LogsQuery }>('/agents/:id/logs', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const limit = parseOptionalInteger(request.query.limit)
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    return {
      agentId: request.params.id,
      logs: runtime.getAgentLogs(request.params.id, {
        limit,
        origin: request.query.origin,
        event: request.query.event,
      }),
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: { afterId?: string } }>('/agents/:id/logs/after', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const afterId = parseOptionalInteger(request.query.afterId)
    if (afterId === undefined) return badRequest(reply, 'afterId must be an integer')
    return runtime.getAgentLogsAfterId(request.params.id, afterId)
  })

  server.delete<{ Params: AgentIdParams }>('/agents/:id/logs', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.clearAgentLogs(request.params.id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/tables', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.listAgentLocalTables(request.params.id)
  })

  server.get<{ Params: TableParams; Querystring: TableQuery }>('/agents/:id/tables/:table', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const limit = parseOptionalInteger(request.query.limit)
    const offset = parseOptionalInteger(request.query.offset)
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    if (request.query.offset !== undefined && offset === undefined) return badRequest(reply, 'offset must be an integer')
    try {
      return runtime.queryAgentLocalTable(request.params.id, request.params.table, { limit, offset })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: TableParams }>('/agents/:id/tables/:table', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.dropAgentLocalTable(request.params.id, request.params.table)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Snapshot-then-tail over the agent's in-memory replay window: fetch state
  // through the read endpoints, then poll here from the last seq you saw.
  // Opt-in (`umbilical.log.enabled`); when it is off this answers 200 with
  // `log_enabled: false` so clients can probe cheaply.
  //
  // The window is bounded and NOT durable. `oldest_seq` is how a client detects
  // it fell off the back: `since_seq < oldest_seq - 1` means the tail is
  // incomplete and the client must re-snapshot instead of assuming continuity.
  server.get<{ Params: AgentIdParams; Querystring: UmbilicalEventsQuery }>('/agents/:id/umbilical/events', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const sinceSeq = parseOptionalInteger(request.query.since_seq)
    const limit = parseOptionalInteger(request.query.limit)
    if (request.query.since_seq !== undefined && sinceSeq === undefined) return badRequest(reply, 'since_seq must be an integer')
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    try {
      return runtime.getAgentUmbilicalEvents(request.params.id, { sinceSeq, limit })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/config', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentConfig(request.params.id)
  })

  server.put<{ Params: AgentIdParams; Body: AgentConfig; Querystring: BaseRevisionQuery }>('/agents/:id/config', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!isRecord(request.body)) return badRequest(reply, 'Request body must be an agent config object.')
    // The body is the config: its base revision comes as If-Match or ?baseRevision only.
    const header = request.headers['if-match']
    const baseRevision = parseBaseRevision(Array.isArray(header) ? header[0] : header) ?? parseBaseRevision(request.query.baseRevision)
    if (baseRevision === null) return badRequest(reply, BASE_REVISION_INVALID)
    try {
      const config = request.body as AgentConfig
      return await changeMcp(request.params.id, () => ({ config }), () => runtime.setAgentConfig(request.params.id, config, { baseRevision, replaceUnreadable: true }))
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // The tool catalog (built-in + MCP + declared) with each tool's declared
  // state and description. Read-only: tools change through PUT /config.
  server.get<{ Params: AgentIdParams }>('/agents/:id/tools', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.getAgentTools(request.params.id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Live display state (fleet-map semantics). Config edits do not move the
  // running agent's state; this is the dedicated surface for that.
  server.post<{ Params: AgentIdParams; Body: AgentStateBody }>('/agents/:id/state', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const state = request.body?.state
    if (typeof state !== 'string' || !isAdfDisplayState(state)) {
      return badRequest(reply, 'state must be one of: active, idle, hibernate, suspended, off')
    }
    try {
      return runtime.setAgentDisplayState(request.params.id, state)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/document', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentDocument(request.params.id)
  })

  server.put<{ Params: AgentIdParams; Body: ContentBody; Querystring: BaseRevisionQuery }>('/agents/:id/document', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.content !== 'string') return badRequest(reply, 'content is required')
    const baseRevision = requestBaseRevision(request)
    if (baseRevision === null) return badRequest(reply, BASE_REVISION_INVALID)
    try {
      return runtime.setAgentDocument(request.params.id, request.body.content, { baseRevision })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/mind', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentMind(request.params.id)
  })

  server.put<{ Params: AgentIdParams; Body: ContentBody; Querystring: BaseRevisionQuery }>('/agents/:id/mind', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.content !== 'string') return badRequest(reply, 'content is required')
    const baseRevision = requestBaseRevision(request)
    if (baseRevision === null) return badRequest(reply, BASE_REVISION_INVALID)
    try {
      return runtime.setAgentMind(request.params.id, request.body.content, { baseRevision })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: LoopQuery & { before?: string } }>('/agents/:id/chat', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const limit = parseOptionalInteger(request.query.limit)
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    const before = parseOptionalInteger(request.query.before)
    if (request.query.before !== undefined && before === undefined) return badRequest(reply, 'before must be an integer seq')
    try {
      // Keyset scroll-back (Studio's DOC_GET_CHAT_OLDER): the page before a seq.
      if (before !== undefined) return runtime.getAgentChatBefore(request.params.id, before, { limit, loop: request.query.loop })
      return runtime.getAgentChat(request.params.id, limit, request.query.loop)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Archived scroll-back (Studio's DOC_GET_CHAT_ARCHIVED): a page of the
  // loop's rows in adf_audit older than `cursor` (absent: the live head).
  server.get<{ Params: AgentIdParams; Querystring: { loop?: string; cursor?: string; peek?: string } }>('/agents/:id/chat/archived', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const cursor = request.query.cursor ?? null
    if (cursor !== null && !decodeArchiveCursor(cursor)) return badRequest(reply, 'cursor must be a cursor returned by this route')
    const peekParam = request.query.peek
    if (peekParam !== undefined && !['1', '0', 'true', 'false'].includes(peekParam)) return badRequest(reply, 'peek must be 1, 0, true or false')
    const peek = peekParam === '1' || peekParam === 'true'
    try {
      return await runtime.getAgentChatArchived(request.params.id, cursor, { loop: request.query.loop, peek })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: AgentIdParams; Querystring: ChatClearQuery }>('/agents/:id/chat', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return await runtime.clearAgentChat(request.params.id, request.query.loop)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/files', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentFiles(request.params.id)
  })

  server.get<{ Params: AgentIdParams; Querystring: FileContentQuery }>('/agents/:id/files/content', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const path = request.query.path
    if (!path) return badRequest(reply, 'path is required')
    const file = runtime.getAgentFile(request.params.id, path)
    if (!file) return notFound(reply, `Unknown file "${path}"`)
    return file
  })

  server.put<{ Params: AgentIdParams; Querystring: FileContentQuery & BaseRevisionQuery; Body: FileWriteBody }>('/agents/:id/files/content', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const path = request.query.path
    if (!path) return badRequest(reply, 'path is required')
    const contentBase64 = request.body?.content_base64 ?? request.body?.contentBase64
    if (typeof request.body?.content !== 'string' && typeof contentBase64 !== 'string') {
      return badRequest(reply, 'content or content_base64 is required')
    }
    const baseRevision = requestBaseRevision(request)
    if (baseRevision === null) return badRequest(reply, BASE_REVISION_INVALID)
    const noneMatch = request.headers['if-none-match']
    const mustNotExist = request.body.mustNotExist === true || (Array.isArray(noneMatch) ? noneMatch[0] : noneMatch)?.trim() === '*'
    try {
      return runtime.writeAgentFile(request.params.id, path, {
        mustNotExist,
        content: request.body.content,
        contentBase64,
        mimeType: request.body.mimeType ?? request.body.mime_type,
        protection: request.body.protection,
        baseRevision,
      })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Several files in one transaction: each carries mustNotExist or the
  // baseRevision it was read at; any refusal writes nothing (AdfWorkspace.writeFilesAtomic).
  server.post<{ Params: AgentIdParams; Body: { files?: unknown } }>('/agents/:id/files/batch', { bodyLimit: FILE_BATCH_BODY_LIMIT }, async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.writeAgentFiles(request.params.id, request.body?.files)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: AgentIdParams; Querystring: FileContentQuery }>('/agents/:id/files/content', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const path = request.query.path
    if (!path) return badRequest(reply, 'path is required')
    try {
      return runtime.deleteAgentFile(request.params.id, path)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Body: FileRenameBody }>('/agents/:id/files/rename', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.body?.oldPath || !request.body?.newPath) return badRequest(reply, 'oldPath and newPath are required')
    try {
      return runtime.renameAgentFile(request.params.id, request.body.oldPath, request.body.newPath)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Body: FolderRenameBody }>('/agents/:id/files/rename-folder', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.body?.oldPrefix || !request.body?.newPrefix) return badRequest(reply, 'oldPrefix and newPrefix are required')
    try {
      return runtime.renameAgentFolder(request.params.id, request.body.oldPrefix, request.body.newPrefix)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.patch<{ Params: AgentIdParams; Body: FileProtectionBody }>('/agents/:id/files/protection', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.body?.path || !isFileProtection(request.body.protection)) return badRequest(reply, 'path and valid protection are required')
    try {
      return runtime.setAgentFileProtection(request.params.id, request.body.path, request.body.protection)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.patch<{ Params: AgentIdParams; Body: FileAuthorizedBody }>('/agents/:id/files/authorized', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.body?.path || typeof request.body.authorized !== 'boolean') return badRequest(reply, 'path and authorized are required')
    try {
      return runtime.setAgentFileAuthorized(request.params.id, request.body.path, request.body.authorized)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: MailboxParams & { includeOriginal?: string } }>('/agents/:id/inbox', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const status = request.query.status
    if (status !== undefined && !isInboxStatus(status)) {
      return badRequest(reply, 'status must be one of: unread, read, archived')
    }
    const query = parseMailboxQuery(request.query)
    if (typeof query === 'string') return badRequest(reply, query)
    if (query.countOnly) return runtime.getAgentInboxCount(request.params.id, status)
    const includeOriginal = request.query.includeOriginal
    if (includeOriginal !== undefined && !['1', '0', 'true', 'false'].includes(includeOriginal)) {
      return badRequest(reply, 'includeOriginal must be 1, 0, true or false')
    }
    return runtime.getAgentInbox(request.params.id, status, { ...query, includeOriginal: includeOriginal !== '0' && includeOriginal !== 'false' })
  })

  server.get<{ Params: AgentIdParams & { messageId: string } }>('/agents/:id/inbox/:messageId', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentInboxMessage(request.params.id, request.params.messageId)
      ?? notFound(reply, `Unknown inbox message "${request.params.messageId}"`)
  })

  server.delete<{ Params: AgentIdParams }>('/agents/:id/inbox', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.clearAgentInbox(request.params.id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: MailboxParams & { messageId?: string } }>('/agents/:id/outbox', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const status = request.query.status
    if (status !== undefined && !isOutboxStatus(status)) {
      return badRequest(reply, 'status must be one of: pending, sent, delivered, failed')
    }
    const query = parseMailboxQuery(request.query)
    if (typeof query === 'string') return badRequest(reply, query)
    const { messageId } = request.query
    if (messageId !== undefined && typeof messageId !== 'string') return badRequest(reply, 'messageId must be a string')
    return runtime.getAgentOutbox(request.params.id, status, { ...query, messageId })
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/timers', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentTimers(request.params.id)
  })

  server.post<{ Params: AgentIdParams; Body: TimerMutationBody }>('/agents/:id/timers', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.body?.mode) return badRequest(reply, 'mode is required')
    try {
      return await runtime.addAgentTimer(request.params.id, request.body as TimerMutationBody & { mode: NonNullable<TimerMutationBody['mode']> })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.put<{ Params: TimerIdParams; Body: TimerMutationBody }>('/agents/:id/timers/:timerId', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const id = parseOptionalInteger(request.params.timerId)
    if (id === undefined) return badRequest(reply, 'timerId must be an integer')
    if (!request.body?.mode) return badRequest(reply, 'mode is required')
    try {
      return await runtime.updateAgentTimer(request.params.id, { ...request.body, id } as TimerMutationBody & { id: number; mode: NonNullable<TimerMutationBody['mode']> })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: TimerIdParams }>('/agents/:id/timers/:timerId', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const id = parseOptionalInteger(request.params.timerId)
    if (id === undefined) return badRequest(reply, 'timerId must be an integer')
    try {
      return runtime.deleteAgentTimer(request.params.id, id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/meta', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentMeta(request.params.id)
  })

  server.put<{ Params: MetaKeyParams; Body: MetaSetBody }>('/agents/:id/meta/:key', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.value !== 'string') return badRequest(reply, 'value is required')
    if (request.body.protection !== undefined && !isMetaProtection(request.body.protection)) return badRequest(reply, 'Invalid protection')
    try {
      return runtime.setAgentMeta(request.params.id, request.params.key, request.body.value, request.body.protection)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: MetaKeyParams }>('/agents/:id/meta/:key', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.deleteAgentMeta(request.params.id, request.params.key)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.patch<{ Params: MetaKeyParams; Body: MetaProtectionBody }>('/agents/:id/meta/:key/protection', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!isMetaProtection(request.body?.protection)) return badRequest(reply, 'Valid protection is required')
    try {
      return runtime.setAgentMetaProtection(request.params.id, request.params.key, request.body.protection)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/usage', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentUsage(request.params.id)
  })

  server.get<{ Params: AgentIdParams; Querystring: TasksQuery }>('/agents/:id/tasks', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const status = request.query.status
    if (status !== undefined && !isTaskStatus(status)) {
      return badRequest(reply, 'status must be one of: pending, pending_approval, running, completed, failed, denied, cancelled')
    }
    const limit = parseOptionalInteger(request.query.limit)
    if (request.query.limit !== undefined && limit === undefined) return badRequest(reply, 'limit must be an integer')
    return runtime.getAgentTasks(request.params.id, { status, limit })
  })

  server.get<{ Params: TaskIdParams }>('/agents/:id/tasks/:taskId', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const task = runtime.getAgentTask(request.params.id, request.params.taskId)
    if (!task) return notFound(reply, `Unknown task "${request.params.taskId}"`)
    return task
  })

  server.post<{ Params: TaskIdParams; Body: TaskResolveBody }>('/agents/:id/tasks/:taskId/resolve', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const action = request.body?.action
    if (!action || !isTaskResolveAction(action)) {
      return badRequest(reply, 'action must be one of: approve, deny, pending_approval')
    }
    // A task that reached a terminal status — completed/failed/denied/cancelled,
    // including one swept by load-time orphan reconciliation — is not
    // resolvable. Both downstream paths reject it; surfacing 404/409 here keeps
    // that from arriving as an opaque 500.
    const existing = runtime.getAgentTask(request.params.id, request.params.taskId)
    if (!existing) return notFound(reply, `Unknown task "${request.params.taskId}"`)
    if (existing.task.status !== 'pending' && existing.task.status !== 'pending_approval') {
      return conflict(reply, `Task "${request.params.taskId}" is in status "${existing.task.status}" - can only resolve pending or pending_approval tasks`)
    }
    try {
      return await runtime.resolveAgentTask(request.params.id, request.params.taskId, {
        action,
        reason: request.body?.reason,
        modifiedArgs: request.body?.modifiedArgs ?? request.body?.modified_args,
      })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Studio's Approve ▸ Always approve. The tool comes from the pending request,
  // never the body; protection overrides, one-shot approvals and locked
  // declarations are refused with 409 + the blocked reason.
  server.post<{ Params: TaskIdParams }>('/agents/:id/tasks/:taskId/always-approve', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return await runtime.alwaysApproveAgentTask(request.params.id, request.params.taskId)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Studio's "Approve all": gated approvals only — protection overrides are
  // skipped by the executor and counted in skippedProtection.
  server.post<{ Params: AgentIdParams; Body: TaskApproveAllBody; Querystring: { loop?: string } }>('/agents/:id/tasks/approve-all', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const loop = request.body?.loop ?? request.query?.loop
    if (loop !== undefined && (typeof loop !== 'string' || !loop)) return badRequest(reply, 'loop must be a non-empty string')
    try {
      return runtime.approveAllAgentTasks(request.params.id, loop)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/asks', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentAsks(request.params.id)
  })

  server.post<{ Params: AskIdParams; Body: AskRespondBody }>('/agents/:id/asks/:requestId/respond', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const answers = request.body?.answers
    const loop = request.body?.loop
    if (loop !== undefined && (typeof loop !== 'string' || !loop)) return badRequest(reply, 'loop must be a non-empty string')
    try {
      return runtime.answerAgentAsk(request.params.id, request.params.requestId, answers, loop)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Body: SuspendRespondBody }>('/agents/:id/suspend/respond', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.resume !== 'boolean') return badRequest(reply, 'resume boolean is required')
    try {
      return runtime.resolveAgentSuspend(request.params.id, request.body.resume)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/identities', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentIdentities(request.params.id)
  })

  server.get<{ Params: AgentIdParams; Querystring: IdentityListQuery }>('/agents/:id/identity', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentIdentityPurposes(request.params.id, request.query.prefix)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/identity/entries', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentIdentities(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/identity/password', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentIdentityPassword(request.params.id)
  })

  server.post<{ Params: AgentIdParams; Body: IdentityPasswordBody }>('/agents/:id/identity/password/unlock', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.password !== 'string') return badRequest(reply, 'password is required')
    try {
      const unlocked = runtime.unlockAgentIdentityPassword(request.params.id, request.body.password, clientSessionOf(request))
      return { ...unlocked, converted: await convertOwnLegacyFile(runtime, opts, request.params.id, request.body.password) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.put<{ Params: AgentIdParams; Body: IdentityPasswordBody }>('/agents/:id/identity/password', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.password !== 'string') return badRequest(reply, 'password is required')
    try {
      return runtime.setAgentIdentityPassword(request.params.id, request.body.password)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: AgentIdParams }>('/agents/:id/identity/password', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.removeAgentIdentityPassword(request.params.id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Body: IdentityChangePasswordBody }>('/agents/:id/identity/password/change', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const newPassword = request.body?.newPassword ?? request.body?.new_password
    if (typeof newPassword !== 'string') return badRequest(reply, 'newPassword is required')
    try {
      return runtime.changeAgentIdentityPassword(request.params.id, newPassword)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams }>('/agents/:id/identity/wipe', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.wipeAgentIdentity(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/identity/did', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentDid(request.params.id)
  })

  server.post<{ Params: AgentIdParams }>('/agents/:id/identity/generate-keys', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return runtime.generateAgentIdentityKeys(request.params.id)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: AgentIdParams; Querystring: IdentityListQuery }>('/agents/:id/identity-prefix', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.query.prefix) return badRequest(reply, 'prefix is required')
    const { params: { id }, query: { prefix } } = request
    return changeMcp(id, () => ({ stored: p => (p.startsWith(prefix) ? null : undefined) }), () => runtime.deleteAgentIdentityByPrefix(id, prefix))
  })

  server.get<{ Params: IdentityPurposeParams }>('/agents/:id/identity/:purpose', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentIdentity(request.params.id, request.params.purpose)
  })

  server.put<{ Params: IdentityPurposeParams; Body: IdentityValueBody }>('/agents/:id/identity/:purpose', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.value !== 'string') return badRequest(reply, 'value is required')
    try {
      const { params: { id, purpose }, body: { value, replace } } = request
      return await changeMcp(id, () => ({ stored: p => (p === purpose ? value : undefined) }), () => runtime.setAgentIdentity(id, purpose, value!, { replace: replace === true }))
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: IdentityPurposeParams }>('/agents/:id/identity/:purpose', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const { id, purpose } = request.params
    return changeMcp(id, () => ({ stored: p => (p === purpose ? null : undefined) }), () => runtime.deleteAgentIdentity(id, purpose))
  })

  server.patch<{ Params: IdentityPurposeParams; Body: IdentityCodeAccessBody }>('/agents/:id/identity/:purpose/code-access', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const codeAccess = request.body?.codeAccess ?? request.body?.code_access
    if (typeof codeAccess !== 'boolean') return badRequest(reply, 'codeAccess boolean is required')
    return runtime.setAgentIdentityCodeAccess(request.params.id, request.params.purpose, codeAccess)
  })

  server.put<{ Params: ProviderParams; Body: IdentityValueBody }>('/agents/:id/providers/:providerId/credential', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (typeof request.body?.value !== 'string') return badRequest(reply, 'value is required')
    try {
      return runtime.setAgentProviderCredential(request.params.id, request.params.providerId, request.body.value, { replace: request.body.replace === true })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: ProviderParams }>('/agents/:id/providers/:providerId/credentials', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentProviderCredentials(request.params.id, request.params.providerId)
  })

  server.post<{ Params: AgentIdParams; Body: ProviderAttachBody }>('/agents/:id/providers', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!isRecord(request.body?.provider) || typeof request.body.provider.id !== 'string') {
      return badRequest(reply, 'provider with id is required')
    }
    try {
      return await runtime.attachAgentProvider(request.params.id, request.body.provider as unknown as AdfProviderConfig)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: ProviderParams }>('/agents/:id/providers/:providerId', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return await runtime.detachAgentProvider(request.params.id, request.params.providerId)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.put<{ Params: AgentIdParams; Body: McpCredentialBody }>('/agents/:id/mcp/credentials', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const { serverName, envKey, value, replace } = request.body ?? {}
    if (typeof serverName !== 'string' || !serverName) return badRequest(reply, 'serverName is required')
    if (typeof envKey !== 'string') return badRequest(reply, 'envKey is required')
    if (typeof value !== 'string') return badRequest(reply, 'value is required')
    try {
      const { id } = request.params
      return await changeMcp(id, () => ({ stored: p => (p === `mcp:${serverName}:${envKey}` ? value : undefined) }), () => runtime.setAgentMcpCredential(id, serverName, envKey, value, { replace: replace === true }))
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: McpCredentialQuery }>('/agents/:id/mcp/credentials', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.query.serverName) return badRequest(reply, 'serverName is required')
    return runtime.getAgentMcpCredentials(request.params.id, request.query.serverName)
  })

  server.post<{ Params: AgentIdParams; Body: McpAttachBody }>('/agents/:id/mcp/servers', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const serverConfig = request.body?.server ?? request.body?.serverConfig
    if (!isRecord(serverConfig) || typeof serverConfig.name !== 'string' || (serverConfig.transport !== 'stdio' && serverConfig.transport !== 'http')) {
      return badRequest(reply, 'server with name and transport is required')
    }
    try {
      const entry = serverConfig as unknown as McpServerConfig
      return await changeMcp(request.params.id, config => ({ config: withMcpServer(config, entry) }), () => runtime.attachAgentMcpServer(request.params.id, entry))
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: McpServerParams }>('/agents/:id/mcp/servers/:serverName', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      const { id, serverName } = request.params
      return await changeMcp(id, config => ({ config: withoutMcpServer(config, serverName) }), () => runtime.detachAgentMcpServer(id, serverName))
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: McpServerParams }>('/agents/:id/mcp/servers/:serverName/restart', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return await runtime.restartAgentMcpServer(request.params.id, request.params.serverName)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.put<{ Params: AgentIdParams; Body: AdapterCredentialBody }>('/agents/:id/adapters/credentials', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const { adapterType, envKey, value, replace } = request.body ?? {}
    if (typeof adapterType !== 'string') return badRequest(reply, 'adapterType is required')
    if (typeof envKey !== 'string') return badRequest(reply, 'envKey is required')
    if (typeof value !== 'string') return badRequest(reply, 'value is required')
    try {
      return runtime.setAgentAdapterCredential(request.params.id, adapterType, envKey, value, { replace: replace === true })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams; Querystring: { adapterType?: string } }>('/agents/:id/adapters/credentials', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!request.query.adapterType) return badRequest(reply, 'adapterType is required')
    return runtime.getAgentAdapterCredentials(request.params.id, request.query.adapterType)
  })

  server.post<{ Params: AgentIdParams; Body: AdapterAttachBody }>('/agents/:id/adapters', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const parsed = AdapterAttachRequestSchema.safeParse(request.body)
    if (!parsed.success) return badRequest(reply, parsed.error.issues.map((issue) => issue.message).join(', '))
    try {
      return await runtime.attachAgentAdapter(request.params.id, parsed.data.adapterType, parsed.data.config)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.delete<{ Params: AdapterParams }>('/agents/:id/adapters/:adapterType', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      return await runtime.detachAgentAdapter(request.params.id, request.params.adapterType)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/runtime', async (request, reply) => {
    const agent = runtime.getAgentOrDocument(request.params.id)
    if (!agent) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return {
      agentId: agent.id,
      status: runtime.getAgentOrDocumentStatus(request.params.id),
      adapters: runtime.getAgentAdaptersDiagnostics(request.params.id),
      mcp: runtime.getAgentMcpDiagnostics(request.params.id),
      triggers: runtime.getAgentTriggersDiagnostics(request.params.id),
      ws: {
        configured: agent.config.ws_connections ?? [],
        active: agent.filePath && opts.wsService
          ? opts.wsService.getConnections(agent.filePath)
          : [],
      },
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/runtime/adapters', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentAdaptersDiagnostics(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/runtime/mcp', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentMcpDiagnostics(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/runtime/triggers', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentTriggersDiagnostics(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/runtime/ws', async (request, reply) => {
    const agent = runtime.getAgentOrDocument(request.params.id)
    if (!agent) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const active = agent.filePath && opts.wsService
      ? opts.wsService.getConnections(agent.filePath)
      : []
    return {
      agentId: agent.id,
      configured: agent.config.ws_connections ?? [],
      active,
      recentLogs: runtime.getAgentLogs(request.params.id, { origin: 'websocket', limit: 50 }),
    }
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/adapters', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentAdaptersDiagnostics(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/mcp', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentMcpDiagnostics(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/triggers', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    return runtime.getAgentTriggersDiagnostics(request.params.id)
  })

  server.get<{ Params: AgentIdParams }>('/agents/:id/ws', async (request, reply) => {
    const agent = runtime.getAgentOrDocument(request.params.id)
    if (!agent) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const active = agent.filePath && opts.wsService
      ? opts.wsService.getConnections(agent.filePath)
      : []
    return {
      agentId: request.params.id,
      configured: agent.config.ws_connections ?? [],
      active,
      recentLogs: runtime.getAgentLogs(request.params.id, { origin: 'websocket', limit: 50 }),
    }
  })

  server.post<{ Body: LoadAgentBody }>('/agents/load', async (request, reply) => {
    const filePath = request.body?.filePath
    if (!filePath) return badRequest(reply, 'filePath is required')
    try {
      // A load is a deliberate start: reopen the runtime gate an emergency
      // stop closed, as POST /agents/:id/start does (RuntimeService.startAgent).
      RuntimeGate.resume()
      return await runtime.loadAgent(filePath, { enforceReviewGate: request.body?.requireReview !== false })
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Studio's FILE_CHECK_REVIEW / FILE_REVIEW_ACCEPT (review-ops.ts): the
  // summary with identity scenario, provider usability and willRelocate;
  // accept with claim, model override, auto-locked fields and provisioning.
  const reviewDeps = { networks: runtime.networks, settings: opts.settingsStore ?? runtime.getSettingsStore(), identity: opts.identity }

  const reviewFiles = agentFileLister({ runtime, options: { ...opts, settingsStore: reviewDeps.settings } })
  server.get<{ Querystring: ReviewQuery }>('/agents/review', async (request, reply) => {
    let { filePath } = request.query
    const { agent } = request.query
    if (!filePath && typeof agent === 'string' && agent) {
      const picked = pickAgentFiles(await reviewFiles(), agent)
      if ('error' in picked) return reply.code(picked.status).send({ error: picked.error, ...(picked.code ? { code: picked.code } : {}) })
      filePath = (picked.agents[0] ?? picked.unchecked[0]).filePath
    }
    if (!filePath) return badRequest(reply, 'filePath or agent is required')
    try {
      return await checkAgentReview(runtime, filePath, reviewDeps)
    } catch (err) {
      return reviewError(reply, err)
    }
  })

  server.post<{ Body: ReviewAcceptBody }>('/agents/review/accept', async (request, reply) => {
    const filePath = request.body?.filePath
    if (!filePath) return badRequest(reply, 'filePath is required')
    if (request.body.claim !== undefined && typeof request.body.claim !== 'boolean') return badRequest(reply, 'claim must be a boolean')
    if (request.body.limitAccess !== undefined && typeof request.body.limitAccess !== 'boolean') return badRequest(reply, 'limitAccess must be a boolean')
    if (request.body.digest !== undefined && typeof request.body.digest !== 'string') return badRequest(reply, 'digest must be a string')
    const model = request.body.model
    if (model !== undefined && (!isRecord(model) || typeof model.provider !== 'string' || typeof model.model_id !== 'string')) {
      return badRequest(reply, 'model needs provider and model_id strings')
    }
    try {
      const accepted = await acceptAgentReview(runtime, filePath, {
        digest: request.body.digest,
        claim: request.body.claim === true,
        limitAccess: request.body.limitAccess === true,
        ...(model ? { model: { provider: model.provider as string, model_id: model.model_id as string } } : {}),
      }, reviewDeps)
      return { ...accepted, summary: (await checkAgentReview(runtime, accepted.filePath, reviewDeps)).summary }
    } catch (err) {
      return reviewError(reply, err)
    }
  })

  const changeAcceptedAgent = (change: typeof limitAgentAccess | typeof claimAgent) =>
    async (request: FastifyRequest<{ Body: { filePath?: string } }>, reply: FastifyReply) => {
      const filePath = request.body?.filePath
      if (typeof filePath !== 'string' || !filePath) return badRequest(reply, 'filePath is required')
      try {
        return await change(runtime, filePath, reviewDeps)
      } catch (err) {
        return reviewError(reply, err)
      }
    }
  server.post('/agents/limit-access', changeAcceptedAgent(limitAgentAccess))
  server.post('/agents/claim', changeAcceptedAgent(claimAgent))

  // --- Tracked agent folders (Studio's TRACKED_DIRS_*) ----------------------
  // settings.trackedDirectories is written through the internal store (it is
  // not a secret/identity key), then the live daemon is told via
  // onTrackedDirectoriesChanged so the mesh sees the new roots immediately.
  const trackedDirsError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof TrackedDirError) return reply.code(err.statusCode).send({ error: err.message, ...(err.details ?? {}) })
    return handleRuntimeError(reply, err)
  }

  server.get('/tracked-dirs', async (_request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    return listTrackedDirs(runtime, opts.settingsStore)
  })

  // The agents in one tracked folder and where each stands (loaded, needs
  // review, not autostart, stopped with its load error, …).
  server.get<{ Querystring: { path?: string } }>('/tracked-dirs/agents', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    try {
      return await listFolderAgents(runtime, opts.settingsStore, request.query.path)
    } catch (err) {
      return trackedDirsError(reply, err)
    }
  })

  // Every tracked folder's agents in one read (the TUI fleet lists stopped
  // agents next to loaded ones). Peeks are cached by file mtime, so a poll
  // opens only files that changed.
  server.get('/tracked-dirs/agents/all', async (_request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    try {
      return await listTrackedAgents(runtime, opts.settingsStore)
    } catch (err) {
      return trackedDirsError(reply, err)
    }
  })

  server.post<{ Body: { path?: unknown; autostart?: unknown } }>('/tracked-dirs', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    const autostart = request.body?.autostart
    if (autostart !== undefined && typeof autostart !== 'boolean') return badRequest(reply, 'autostart must be a boolean')
    try {
      const result = await trackDir(runtime, opts.settingsStore, request.body?.path, opts.onTrackedDirectoriesChanged, { autostart })
      return reply.code(201).send(result)
    } catch (err) {
      return trackedDirsError(reply, err)
    }
  })

  server.delete<{ Querystring: { path?: string; unload?: string } }>('/tracked-dirs', async (request, reply) => {
    if (!opts.settingsStore) return unavailable(reply, 'Settings store is not configured.')
    const unload = request.query.unload
    if (unload !== undefined && unload !== 'true' && unload !== 'false') return badRequest(reply, 'unload must be true or false')
    try {
      return await untrackDir(runtime, opts.settingsStore, request.query.path, { unload: unload === 'true' }, opts.onTrackedDirectoriesChanged)
    } catch (err) {
      return trackedDirsError(reply, err)
    }
  })

  server.post<{ Body: AutostartBody }>('/agents/autostart', async (request, reply) => {
    const trackedDirs = request.body?.trackedDirs
    if (!Array.isArray(trackedDirs)) return badRequest(reply, 'trackedDirs must be an array')
    try {
      const report = await runtime.autostartFromDirectories(trackedDirs, { maxDepth: request.body?.maxDepth })
      noteAutostartReport(report)
      return report
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Querystring: { preflight?: string; hasUserMessage?: string } }>('/agents/:id/start', async (request, reply) => {
    try {
      // Taken before the provider check's await: a Kill during it refuses the start.
      const killEpoch = RuntimeGate.killEpoch
      // Client-initiated starts ask for Studio's AGENT_START provider gate;
      // autostart never does (Studio's background starts skip it too).
      const preflight = request.query?.preflight === '1' || request.query?.preflight === 'true'
      // A chat is queued behind this start: the startup turn skips its greeting (Studio's AGENT_START hasUserMessage).
      const hasUserMessage = request.query?.hasUserMessage === '1' || request.query?.hasUserMessage === 'true'
      const result = await runtime.startOrLoadAgent(request.params.id, { hasUserMessage, killEpoch, preflight })
      return {
        success: true,
        loaded: result.loaded,
        startupTriggered: result.startupTriggered,
        agent: runtime.getAgentStatus(result.ref.id),
        sessionId: runtime.getAgentSessionId(result.ref.id),
        // The provider key is stored but locked: the start went on, unchecked.
        ...(result.credentialsLocked ? { preflight: { code: 'credentials_locked', message: result.credentialsLocked } } : {}),
      }
    } catch (err) {
      if (err instanceof Error && !(err instanceof RuntimeLoopError) && err.message.includes('unknown agent')) {
        return notFound(reply, `Unknown agent "${request.params.id}"`)
      }
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams }>('/agents/:id/stop', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      await runtime.stopAgent(request.params.id)
      return { success: true }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams }>('/agents/:id/unload', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      await runtime.stopAgent(request.params.id)
      return { success: true }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Querystring: ChatClearQuery; Body: { loop?: string } | undefined }>('/agents/:id/abort', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      const loop = request.query.loop ?? (isRecord(request.body) && typeof request.body.loop === 'string' ? request.body.loop : undefined)
      await runtime.abortAgent(request.params.id, loop)
      return { success: true, ...(loop ? { loop } : {}) }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // End one loop's running turn and leave it idle (the executor keeps running).
  server.post<{ Params: AgentIdParams; Querystring: ChatClearQuery; Body: { loop?: string } | undefined }>('/agents/:id/interrupt', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      const loop = request.query.loop ?? (isRecord(request.body) && typeof request.body.loop === 'string' ? request.body.loop : undefined)
      const result = runtime.interruptAgent(request.params.id, loop)
      return { success: true, ...result }
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams & { name: string }; Body: { args?: string; loop?: string; authorize?: boolean; requestId?: string } | undefined }>('/agents/:id/commands/:name/run', async (request, reply) => {
    const { id, name } = request.params
    if (!runtime.getAgentOrDocument(id)) return notFound(reply, `Unknown agent "${id}"`)
    if (!runtime.getAgent(id)) return notRunning(reply, id)
    const body = request.body
    if (body !== undefined && (!isRecord(body)
      || (body.args !== undefined && typeof body.args !== 'string')
      || (body.loop !== undefined && typeof body.loop !== 'string')
      || (body.authorize !== undefined && typeof body.authorize !== 'boolean')
      || (body.requestId !== undefined && typeof body.requestId !== 'string'))) {
      return reply.code(400).send({ error: 'Command body must contain string args, loop and requestId, and a boolean authorize.', code: 'invalid_request' })
    }
    try {
      return await runtime.runAgentCommand(id, name, body ?? {})
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  // Compact one loop's history now (Studio's /compact). 409 while that loop is mid-turn.
  server.post<{ Params: AgentIdParams; Querystring: ChatClearQuery; Body: { loop?: string } | undefined }>('/agents/:id/compact', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    try {
      const loop = request.query.loop ?? (isRecord(request.body) && typeof request.body.loop === 'string' ? request.body.loop : undefined)
      return await runtime.compactAgentLoop(request.params.id, loop)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }
  })

  server.post<{ Params: AgentIdParams; Body: ChatBody }>('/agents/:id/chat', { bodyLimit: CHAT_BODY_LIMIT }, async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    // The turn runs after the 202: an open document that is not running is refused now.
    if (!runtime.getAgent(request.params.id)) return notRunning(reply, request.params.id)
    const content = request.body?.content
    if (content !== undefined) {
      const invalid = invalidChatContent(content)
      if (invalid) return badRequest(reply, invalid)
    }
    const text = request.body?.text ?? ''
    if (typeof text !== 'string') return badRequest(reply, 'text must be a string')
    if (!text && !(content && content.length > 0)) return badRequest(reply, 'text or content is required')
    const echoed = request.body?.echoed
    if (echoed !== undefined && typeof echoed !== 'boolean') return badRequest(reply, 'echoed must be a boolean')
    const loop = request.body?.loop
    if (loop !== undefined) {
      if (typeof loop !== 'string' || !loop) return badRequest(reply, 'loop must be a non-empty string')
      // The turn runs after the 202, so refuse a loop that is unknown or does
      // not run here rather than accepting a turn that can only fail in the log.
      try {
        runtime.assertLoopRuns(request.params.id, loop)
      } catch (err) {
        return handleRuntimeError(reply, err)
      }
    }
    // Media the loop's model cannot take is refused now (400 media_unsupported), never dropped after the 202.
    try {
      runtime.assertChatMedia(request.params.id, loop, content)
    } catch (err) {
      return handleRuntimeError(reply, err)
    }

    const turnId = `turn_${nanoid(12)}`
    // The echo is the sending session's alone: other clients (a second Studio, the terminal app) still get trigger_message.
    const echoOrigin = echoed ? clientSessionOf(request).holder : undefined
    queueTurn(turnId, () => runtime.sendChat(request.params.id, text, request.body?.loop, { turnId, ...(content?.length ? { content } : {}), ...(echoOrigin ? { echoOrigin } : {}) }))
    return reply.code(202).send({ accepted: true, turnId })
  })

  server.post<{ Params: AgentIdParams; Body: TriggerBody }>('/agents/:id/trigger', async (request, reply) => {
    if (!runtime.getAgentOrDocument(request.params.id)) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!runtime.getAgent(request.params.id)) return notRunning(reply, request.params.id)
    const normalized = normalizeTriggerDispatch(request.body)
    if (!normalized.ok) return badRequest(reply, normalized.error)

    const turnId = `trigger_${nanoid(12)}`
    queueTurn(turnId, () => runtime.trigger(request.params.id, { ...normalized.dispatch, turnId }))
    return reply.code(202).send({ accepted: true, turnId })
  })

  return server
}

/**
 * The client session a request comes from (W2-B's X-ADF-Client-Session):
 * an unlock is remembered for that session only (D4).
 */
function clientSessionOf(request: { headers: Record<string, string | string[] | undefined> }): { holder?: string } {
  const value = request.headers['x-adf-client-session']
  const holder = Array.isArray(value) ? value[0] : value
  return holder && DOCUMENT_HOLDER_FORMAT.test(holder) ? { holder } : {}
}

/**
 * After an unlock: the owner's own legacy whole-file-password file is
 * converted, as Studio's IDENTITY_PASSWORD_UNLOCK does
 * (envelope-actions.ts convertOwnLegacyPassword): password removed (the
 * file's key forgotten everywhere), keys and envelopes minted, the same
 * password kept as the credentials share password. Not while the owner
 * identity is not ready, and not for a file another runtime runs (it is
 * open here for reading only). True when converted.
 */
async function convertOwnLegacyFile(runtime: RuntimeService, opts: DaemonHttpApiOptions, agentId: string, password: string): Promise<boolean> {
  const identity = opts.identity
  const target = runtime.getAgentWorkspace(agentId)
  if (!identity?.isReady() || !target?.derivedKey || !target.filePath) return false
  const filePath = target.filePath
  if (!target.running && await leaseHolderElsewhere(runtime.agentLeaseRegistry, filePath)) return false
  const converted = convertOwnLegacyPassword(target.workspace, target.derivedKey, password, {
    svc: identity.service,
    onPasswordRemoved: () => runtime.forgetFileDerivedKey(filePath),
    label: '[ADF Daemon] Unlock:',
  })
  if (converted) console.log(`[ADF Daemon] Converted the legacy file password of ${filePath} to envelopes; the password is kept as its share password`)
  return converted
}

/** Routes a document write never blocks: start takes the lease itself; stop and unlock write nothing of the file's; reveal is a read. */
const LEASE_CHECK_EXEMPT = new Set(['/agents/:id/start', '/agents/:id/stop', '/agents/:id/unload', '/agents/:id/identity/password/unlock', '/agents/:id/identity/reveal'])

/**
 * Open documents (design D4) in the HTTP layer:
 *
 * - Studio's FILE_OPEN identity steps run for each newly opened document:
 *   the lazy legacy-DID restamp (a reviewed file, or one that is provably the
 *   owner's) and ensureWorkspaceIdentity, keys minted only for a reviewed file
 *   (unlock-only while the owner identity is not ready).
 * - A write through an open document that is not running is refused (409
 *   agent_leased, naming the holder) while another live runtime holds the
 *   file's agent lease: an open document takes no lease (opening is not
 *   running), so this keeps one runtime from editing a file another one
 *   runs, as W1-E's writes to closed files do.
 */
function registerOpenDocumentGuards(server: FastifyInstance, runtime: RuntimeService, opts: DaemonHttpApiOptions): void {
  const identity = opts.identity
  runtime.setDocumentOpenHooks({
    ...(identity ? {
      onOpen: (workspace, { filePath, reviewed }) => {
        if (!identity.isReady()) return // the open already ran the envelope unlock
        const restamped = (reviewed || identity.service.vouchesFor(filePath)) && identity.service.restampAndAttest(workspace).restamped
        if (restamped) console.log(`[ADF Daemon] Restamped the legacy owner DID of ${filePath} on open`)
        identity.service.ensureWorkspaceIdentity(workspace, { mintKeys: reviewed })
      },
    } : {}),
    // A file another runtime runs opens read-only (no open step writes it).
    leasedElsewhere: (filePath) => leaseHolderElsewhere(runtime.agentLeaseRegistry, filePath),
  })
  server.addHook('preHandler', async (request, reply) => {
    const url = request.routeOptions.url ?? ''
    if (url !== '/agents/:id' && !url.startsWith('/agents/:id/')) return
    const id = (request.params as { id?: unknown } | undefined)?.id
    if (typeof id !== 'string') return
    // A document whose file is being moved has no open workspace until it reopens.
    // A session using its document keeps the hold alive (the holder sweep's idle clock).
    const session = clientSessionOf(request).holder
    if (session) runtime.touchDocumentHolder(session, id)
    if (runtime.isFileMoving(id)) {
      const body = request.body as { resume?: () => void } | undefined
      if (typeof body?.resume === 'function') body.resume()
      return reply.code(409).send({ error: `${id}'s file is being moved; try again in a moment.`, code: 'file_moving' })
    }
    if (request.method === 'GET' || request.method === 'HEAD' || LEASE_CHECK_EXEMPT.has(url)) return
    const target = runtime.getAgentWorkspace(id)
    if (!target || target.running || !target.filePath) return
    const holder = await leaseHolderElsewhere(runtime.agentLeaseRegistry, target.filePath)
    if (!holder) return
    // A streamed upload (PUT …/files/raw) is drained so the connection does not stall.
    const body = request.body as { resume?: () => void } | undefined
    if (typeof body?.resume === 'function') body.resume()
    return reply.code(409).send({ error: `${holder} Its file is open here for reading only.`, code: AGENT_LEASED_CODE })
  })
}

function reviewError(reply: FastifyReply, err: unknown) {
  if (err instanceof ReviewError) return reply.code(err.statusCode).send({ error: err.message, code: err.code })
  return handleRuntimeError(reply, err)
}

function queueTurn(turnId: string, run: () => Promise<void>): void {
  process.nextTick(() => {
    run().catch(err => {
      console.error(`[DaemonHttpApi] Turn ${turnId} failed:`, err)
    })
  })
}

function normalizeTriggerDispatch(body: unknown): {
  ok: true
  dispatch: AdfEventDispatch | AdfBatchDispatch
} | {
  ok: false
  error: string
} {
  if (!isRecord(body)) return { ok: false, error: 'Request body must be a JSON object.' }
  const candidate = isRecord(body.dispatch) ? body.dispatch : body
  if (Array.isArray(candidate.events)) return normalizeBatchDispatch(candidate)
  return normalizeSingleDispatch(candidate)
}

function normalizeSingleDispatch(input: Record<string, unknown>): {
  ok: true
  dispatch: AdfEventDispatch
} | {
  ok: false
  error: string
} {
  const rawEvent = isRecord(input.event) ? input.event : input
  const event = normalizeEvent(rawEvent)
  if (!event.ok) return event

  const target = isRecord(input.target) ? input.target : input
  const scope = target.scope ?? 'agent'
  if (!isTriggerScope(scope)) return { ok: false, error: 'scope must be one of: agent, system' }

  return {
    ok: true,
    dispatch: {
      event: event.event,
      scope,
      ...(typeof target.lambda === 'string' ? { lambda: target.lambda } : {}),
      ...(typeof target.command === 'string' ? { command: target.command } : {}),
      ...(typeof target.warm === 'boolean' ? { warm: target.warm } : {}),
      ...(typeof target.loop === 'string' ? { loop: target.loop } : {}),
    },
  }
}

function normalizeBatchDispatch(input: Record<string, unknown>): {
  ok: true
  dispatch: AdfBatchDispatch
} | {
  ok: false
  error: string
} {
  if (!Array.isArray(input.events) || input.events.length === 0) {
    return { ok: false, error: 'events must be a non-empty array.' }
  }

  const events: AdfEvent[] = []
  for (const rawEvent of input.events) {
    if (!isRecord(rawEvent)) return { ok: false, error: 'Each batch event must be a JSON object.' }
    const event = normalizeEvent(rawEvent)
    if (!event.ok) return event
    events.push(event.event)
  }

  const target = isRecord(input.target) ? input.target : input
  const scope = target.scope ?? 'agent'
  if (!isTriggerScope(scope)) return { ok: false, error: 'scope must be one of: agent, system' }

  return {
    ok: true,
    dispatch: {
      events,
      count: typeof input.count === 'number' ? input.count : events.length,
      scope,
      ...(typeof target.lambda === 'string' ? { lambda: target.lambda } : {}),
      ...(typeof target.command === 'string' ? { command: target.command } : {}),
      ...(typeof target.warm === 'boolean' ? { warm: target.warm } : {}),
      ...(typeof target.loop === 'string' ? { loop: target.loop } : {}),
    },
  }
}

/**
 * Message sources the runtime treats as the owner's own voice: an inbox event
 * with `data.message.source === 'user'` is inlined verbatim into the loop,
 * skips the loop-echo, and is immune to trigger dedup (see
 * `isOwnerInboxDispatch` in agent-executor.ts).
 *
 * `/agents/:id/trigger` is reachable by any local process, so an injected
 * event may never claim one. Rejecting is deliberate over silently rewriting:
 * trigger filters can match on `source`, so a rewrite would change which
 * triggers fire while hiding the caller's mistake (or the attempt).
 */
const PRIVILEGED_MESSAGE_SOURCES = new Set(['user'])

function normalizeEvent(rawEvent: Record<string, unknown>): {
  ok: true
  event: AdfEvent
} | {
  ok: false
  error: string
} {
  const type = rawEvent.type
  if (!isAdfEventType(type)) {
    return { ok: false, error: `event.type must be one of: ${ADF_EVENT_TYPES.join(', ')}` }
  }
  if (type !== 'startup' && !Object.prototype.hasOwnProperty.call(rawEvent, 'data')) {
    return { ok: false, error: 'event.data is required. Use null for events with no payload.' }
  }

  const data = rawEvent.data
  if (isRecord(data) && isRecord(data.message)) {
    const messageSource = data.message.source
    if (typeof messageSource === 'string' && PRIVILEGED_MESSAGE_SOURCES.has(messageSource)) {
      return {
        ok: false,
        error: `event.data.message.source "${messageSource}" is reserved for the owner and cannot be set over the API. Use "api" or "mesh".`,
      }
    }
  }
  // `skip_loop_append` tells the executor its content is ALREADY a row in the
  // target stream (the RT-F6 inter-loop delivery contract). An API caller
  // cannot have written that row, so honouring the flag would let an injected
  // trigger enter the model's context leaving nothing in the loop — the same
  // class of forgery as claiming `source: "user"`.
  // `pre_appended_loop` is the owner-inbox half of the same contract: it names
  // the stream a deliverer already wrote the row into, and forging it makes the
  // named loop skip its own write.
  for (const flag of ['skip_loop_append', 'pre_appended_loop'] as const) {
    if (isRecord(data) && data[flag] !== undefined) {
      return {
        ok: false,
        error: `event.data.${flag} is an internal delivery flag and cannot be set over the API.`,
      }
    }
  }

  return {
    ok: true,
    event: {
      id: typeof rawEvent.id === 'string' ? rawEvent.id : `event_${nanoid(12)}`,
      type,
      source: typeof rawEvent.source === 'string' ? rawEvent.source : 'daemon:http',
      time: typeof rawEvent.time === 'string' ? rawEvent.time : new Date().toISOString(),
      data: (Object.prototype.hasOwnProperty.call(rawEvent, 'data') ? rawEvent.data : undefined) as AdfEvent['data'],
      ...(typeof rawEvent.correlationId === 'string' ? { correlationId: rawEvent.correlationId } : {}),
    },
  }
}

function badRequest(reply: FastifyReply, error: string, code = 'bad_request') {
  return reply.code(400).send({ error, code })
}

function notFound(reply: FastifyReply, error: string, code = 'not_found') {
  return reply.code(404).send({ error, code })
}

function conflict(reply: FastifyReply, error: string, code = 'conflict') {
  return reply.code(409).send({ error, code })
}

/** 409 agent_not_running: a runtime action on an open document that is not running (D4). */
function notRunning(reply: FastifyReply, id: string) {
  return reply.code(409).send({ error: `${id} is open but not running. Start it first (POST /agents/${id}/start).`, code: AGENT_NOT_RUNNING_CODE })
}

function unavailable(reply: FastifyReply, error: string) {
  return reply.code(503).send({ error, code: 'unavailable' })
}

function methodNotAllowed(reply: FastifyReply, error: string) {
  return reply.code(405).send({ error, code: 'not_supported' })
}

function forbidden(reply: FastifyReply, error: string, code = 'forbidden') {
  return reply.code(403).send({ error, code })
}

function buildRuntimeUsageDiagnostics() {
  const usage = getTokenUsageService().getUsageData()
  const totals = createUsageTotals()
  const byProvider = new Map<string, ReturnType<typeof createProviderUsageBucket>>()
  const byModel = new Map<string, ReturnType<typeof createModelUsageBucket>>()

  for (const [date, providers] of Object.entries(usage)) {
    for (const [provider, models] of Object.entries(providers)) {
      let providerBucket = byProvider.get(provider)
      if (!providerBucket) {
        providerBucket = createProviderUsageBucket(provider)
        byProvider.set(provider, providerBucket)
      }

      for (const [model, modelUsage] of Object.entries(models)) {
        addUsage(totals, modelUsage.input, modelUsage.output)
        addUsage(providerBucket, modelUsage.input, modelUsage.output)

        const modelKey = `${provider}\u0000${model}`
        let modelBucket = byModel.get(modelKey)
        if (!modelBucket) {
          modelBucket = createModelUsageBucket(provider, model)
          byModel.set(modelKey, modelBucket)
        }
        modelBucket.days.add(date)
        addUsage(modelBucket, modelUsage.input, modelUsage.output)
      }
    }
  }

  return {
    source: 'token-usage-service',
    note: 'Aggregated provider/model totals recorded by the runtime. These totals are not attributed per agent.',
    totals,
    byProvider: Array.from(byProvider.values()).sort((a, b) => b.total - a.total),
    byModel: Array.from(byModel.values())
      .map(bucket => ({ ...bucket, days: bucket.days.size }))
      .sort((a, b) => b.total - a.total),
    usage,
  }
}

function resolveTokenCountDefaults(runtime: RuntimeService, body?: TokenCountBody): { provider: string; model: string } {
  if (body?.provider || body?.model) {
    return { provider: body.provider ?? 'anthropic', model: body.model ?? '' }
  }
  if (body?.agentId) {
    const agent = runtime.getAgent(body.agentId)
    if (agent) {
      return {
        provider: agent.config.model.provider || 'anthropic',
        model: agent.config.model.model_id || '',
      }
    }
  }
  return { provider: 'anthropic', model: '' }
}

async function listProviderModels(
  runtime: RuntimeService,
  settingsStore: DaemonSettingsStore | undefined,
  providerId: string,
  agentId?: string,
  filePath?: string,
  refresh = false,
): Promise<{ provider: string } & ProviderModelCatalog> {
  const cfg = resolveModelListProviderConfig(runtime, settingsStore, providerId, agentId, filePath)
  if (!cfg) return { provider: providerId, models: [], error: `Provider "${providerId}" not found.` }
  return { provider: providerId, ...await listProviderModelCatalog(cfg, { refresh }) }
}

function resolveModelListProviderConfig(
  runtime: RuntimeService,
  settingsStore: DaemonSettingsStore | undefined,
  providerId: string,
  agentId?: string,
  filePath?: string,
): { type: string; baseUrl: string; apiKey?: string } | null {
  const appProvider = getProviderRegistrations(settingsStore).find(provider => provider.id === providerId)
  if (appProvider) return appProvider

  // An agent file's own provider (Studio's MODELS_LIST filePath): through the
  // open document or running agent when it is open here (its unlocked key),
  // else read from the closed file (W1-E readFileProviderConfig).
  if (!agentId && filePath) {
    const open = runtime.getAgentWorkspaceByPath(filePath)
    if (!open) {
      try { return readFileProviderConfig(filePath, providerId) ?? null } catch { return null }
    }
    agentId = open.agentId
  }
  if (!agentId) return null
  try {
    const agentProvider = runtime.getAgentOrDocument(agentId)?.config.providers?.find(provider => provider.id === providerId)
    if (!agentProvider) return null
    return {
      ...agentProvider,
      apiKey: runtime.readAgentProviderApiKey(agentId, providerId) ?? '',
    }
  } catch {
    return null
  }
}

function createUsageTotals() {
  return { input: 0, output: 0, total: 0 }
}

function createProviderUsageBucket(provider: string) {
  return { provider, ...createUsageTotals() }
}

function createModelUsageBucket(provider: string, model: string) {
  return { provider, model, days: new Set<string>(), ...createUsageTotals() }
}

function addUsage(target: ReturnType<typeof createUsageTotals>, input: number, output: number): void {
  target.input += input
  target.output += output
  target.total = target.input + target.output
}

function buildRuntimeSettingsDiagnostics(settingsStore?: DaemonSettingsStore) {
  if (!settingsStore) {
    return {
      configured: false,
      filePath: null,
      trackedDirectories: [],
      maxDirectoryScanDepth: null,
      autoCompactThreshold: null,
      promptOverrides: {
        globalSystemPrompt: false,
        compactionPrompt: false,
        toolPrompts: 0,
      },
      packageCounts: {
        sandboxPackages: 0,
        mcpServers: 0,
        adapters: 0,
        providers: 0,
      },
    }
  }

  const all = settingsStore.getAll?.() ?? {}
  const toolPrompts = all.toolPrompts && typeof all.toolPrompts === 'object' && !Array.isArray(all.toolPrompts)
    ? Object.keys(all.toolPrompts).length
    : 0
  return {
    configured: true,
    filePath: settingsStore.filePath ?? null,
    trackedDirectories: asStringArray(all.trackedDirectories),
    maxDirectoryScanDepth: typeof all.maxDirectoryScanDepth === 'number' ? all.maxDirectoryScanDepth : null,
    autoCompactThreshold: typeof all.autoCompactThreshold === 'number' ? all.autoCompactThreshold : null,
    promptOverrides: {
      globalSystemPrompt: typeof all.globalSystemPrompt === 'string' && all.globalSystemPrompt.length > 0,
      compactionPrompt: typeof all.compactionPrompt === 'string' && all.compactionPrompt.length > 0,
      toolPrompts,
    },
    packageCounts: {
      sandboxPackages: Array.isArray(all.sandboxPackages) ? all.sandboxPackages.length : 0,
      mcpServers: getMcpRegistrations(settingsStore).length,
      adapters: getAdapterRegistrations(settingsStore).length,
      providers: getProviderRegistrations(settingsStore).length,
    },
  }
}

function buildProviderDiagnostics(runtime: RuntimeService, settingsStore?: DaemonSettingsStore) {
  const appProviders = getProviderRegistrations(settingsStore)
  const appProviderIds = new Set(appProviders.map(provider => provider.id))
  return {
    providers: appProviders.map(provider => sanitizeProvider(provider, settingsStore?.providerKeyStatus?.(provider))),
    agentUsage: runtime.listAgents().map(agent => {
      const ref = runtime.getAgent(agent.id)
      const config = ref?.config
      const providerId = config?.model.provider ?? ''
      const agentProvider = config?.providers?.find(provider => provider.id === providerId)
      return {
        agentId: agent.id,
        handle: agent.handle,
        name: agent.name,
        providerId,
        modelId: config?.model.model_id ?? '',
        source: agentProvider ? 'agent' : appProviderIds.has(providerId) ? 'app' : 'missing',
        credentialStorage: agentProvider
          ? 'agent'
          : appProviders.find(provider => provider.id === providerId)?.credentialStorage ?? null,
      }
    }),
  }
}

/** Claude sign-in status for diagnostics; a failed Claude Code probe never fails the whole report. */
async function claudeAuthStatusSafe(): Promise<ClaudeAuthStatus> {
  try {
    return await getClaudeAuthManager().getAuthStatus()
  } catch (err) {
    return { authenticated: false, installed: true, version: '', minVersion: MIN_CLAUDE_CODE_VERSION, flowError: err instanceof Error ? err.message : String(err) }
  }
}

async function buildAuthDiagnostics(settingsStore?: DaemonSettingsStore) {
  const providers = getProviderRegistrations(settingsStore)
  return {
    chatgpt: await getChatGptAuthManager().getAuthStatus(),
    grok: getGrokAuthManager().getAuthStatus(),
    claude: await claudeAuthStatusSafe(),
    providers: providers.map(provider => {
      const apiKeyStatus = settingsStore?.providerKeyStatus?.(provider)
      return {
        id: provider.id,
        type: provider.type,
        name: provider.name,
        credentialStorage: provider.credentialStorage ?? 'app',
        hasApiKey: typeof provider.apiKey === 'string' && provider.apiKey.length > 0,
        ...(apiKeyStatus ? { apiKeyStatus } : {}),
      }
    }),
  }
}

function buildMcpSettingsDiagnostics(settingsStore?: DaemonSettingsStore) {
  const servers = getMcpRegistrations(settingsStore)
  return {
    servers: servers.map(server => ({
      id: server.id,
      name: server.name,
      type: server.type ?? 'npm',
      npmPackage: server.npmPackage,
      pypiPackage: server.pypiPackage,
      command: server.command,
      args: server.args,
      url: server.url,
      managed: server.managed ?? false,
      version: server.version,
      credentialStorage: server.credentialStorage ?? 'app',
      env: sanitizeEnv(server.env),
      headers: sanitizeEnv(server.headers),
      headerEnv: server.headerEnv?.map(entry => ({ header: entry.key, env: entry.value })) ?? [],
      bearerTokenEnvVar: server.bearerTokenEnvVar ?? null,
      toolCallTimeout: server.toolCallTimeout ?? null,
    })),
  }
}

function buildAdapterSettingsDiagnostics(settingsStore?: DaemonSettingsStore) {
  const adapters = getAdapterRegistrations(settingsStore)
  return {
    adapters: adapters.map(adapter => ({
      id: adapter.id,
      type: adapter.type,
      npmPackage: adapter.npmPackage,
      managed: adapter.managed ?? false,
      version: adapter.version,
      // No app-level credentials: adapters run per agent and read their tokens
      // from that agent's identity (purpose `adapter:<type>:<KEY>`).
    })),
  }
}

function buildNetworkDiagnostics(runtime: RuntimeService, opts: DaemonHttpApiOptions) {
  const settings = opts.settingsStore?.getAll?.() ?? {}
  const connections = opts.wsService?.getConnections() ?? []
  return {
    host: getLanAddresses(),
    mesh: {
      enabledSetting: settings.meshEnabled !== false,
      lan: !!settings.meshLan,
      port: typeof settings.meshPort === 'number' ? settings.meshPort : 7295,
      status: opts.networkService?.getStatus() ?? null,
    },
    websocket: {
      activeConnections: connections.length,
      inboundConnections: connections.filter(conn => conn.direction === 'inbound').length,
      outboundConnections: connections.filter(conn => conn.direction === 'outbound').length,
    },
    agents: runtime.listAgents().map(agent => {
      const ref = runtime.getAgent(agent.id)
      return {
        agentId: agent.id,
        handle: agent.handle,
        name: agent.name,
        filePath: agent.filePath,
        receive: ref?.config.messaging?.receive ?? false,
        sendMode: ref?.config.messaging?.mode ?? null,
        network: ref?.config.messaging?.network ?? null,
        wsConnectionsConfigured: ref?.config.ws_connections?.length ?? 0,
        servingRoutes: ref?.config.serving?.api?.length ?? 0,
        publicServingEnabled: ref?.config.serving?.public?.enabled ?? false,
      }
    }),
  }
}

function getProviderRegistrations(settingsStore?: DaemonSettingsStore): ProviderConfig[] {
  const providers = settingsStore?.get('providers')
  return Array.isArray(providers) ? providers.filter(isRecord) as unknown as ProviderConfig[] : []
}

function getMcpRegistrations(settingsStore?: DaemonSettingsStore): McpServerRegistration[] {
  const servers = settingsStore?.get('mcpServers')
  return Array.isArray(servers) ? servers.filter(isRecord) as unknown as McpServerRegistration[] : []
}

function getAdapterRegistrations(settingsStore?: DaemonSettingsStore): AdapterRegistration[] {
  const adapters = settingsStore?.get('adapters')
  const registrations = Array.isArray(adapters) ? adapters.filter(isRecord) as unknown as AdapterRegistration[] : []
  return withBuiltInAdapterRegistrations(registrations)
}

function sanitizeProvider(provider: ProviderConfig, apiKeyStatus: ProviderKeyStatus | undefined) {
  return {
    id: provider.id,
    type: provider.type,
    name: provider.name,
    baseUrl: provider.baseUrl,
    defaultModel: provider.defaultModel,
    preset: provider.preset,
    requestDelayMs: provider.requestDelayMs ?? 0,
    credentialStorage: provider.credentialStorage ?? 'app',
    ...(provider.apiKeyStorage ? { apiKeyStorage: provider.apiKeyStorage } : {}),
    hasApiKey: typeof provider.apiKey === 'string' && provider.apiKey.length > 0,
    ...(apiKeyStatus ? { apiKeyStatus } : {}),
    params: usableParams(provider.params).map(param => ({ key: param.key, hasValue: param.value.length > 0 })),
  }
}

function sanitizeEnv(env?: Array<{ key: string; value: string }>) {
  return (env ?? []).map(entry => ({ key: entry.key, hasValue: entry.value.length > 0 }))
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseOptionalInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) return undefined
  return parsed
}

function isInboxStatus(value: string): value is 'unread' | 'read' | 'archived' {
  return value === 'unread' || value === 'read' || value === 'archived'
}

function isOutboxStatus(value: string): value is 'pending' | 'sent' | 'delivered' | 'failed' {
  return value === 'pending' || value === 'sent' || value === 'delivered' || value === 'failed'
}

function isFileProtection(value: unknown): value is FileProtectionLevel {
  return value === 'read_only' || value === 'no_delete' || value === 'none'
}

function isMetaProtection(value: unknown): value is MetaProtectionLevel {
  return value === 'none' || value === 'readonly' || value === 'increment'
}

function isTriggerScope(value: unknown): value is 'agent' | 'system' {
  return value === 'agent' || value === 'system'
}

function isAdfEventType(value: unknown): value is AdfEvent['type'] {
  return typeof value === 'string' && (ADF_EVENT_TYPES as readonly string[]).includes(value)
}

function isTaskStatus(value: string): value is TaskStatus {
  return value === 'pending'
    || value === 'pending_approval'
    || value === 'running'
    || value === 'completed'
    || value === 'failed'
    || value === 'denied'
    || value === 'cancelled'
}

function isAdfDisplayState(value: string): value is AdfDisplayState {
  return value === 'active'
    || value === 'idle'
    || value === 'hibernate'
    || value === 'suspended'
    || value === 'off'
}

function isTaskResolveAction(value: string): value is 'approve' | 'deny' | 'pending_approval' {
  return value === 'approve' || value === 'deny' || value === 'pending_approval'
}

/** Default `code` per error status (withDefaultErrorCode, RuntimeLoopError without one). */
export const DEFAULT_ERROR_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'not_supported',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  500: 'internal_error',
  502: 'upstream_error',
  503: 'unavailable',
}

/**
 * A request path as the guard judges it when no route matched: the query
 * dropped, percent-decoding applied, repeated slashes collapsed, a trailing
 * slash and `;` parameters removed.
 */
export function normalizedRequestPath(url: string): string {
  let path = url.split('?')[0]
  try { path = decodeURIComponent(path) } catch { /* malformed escape: judge it as sent */ }
  path = path.split(';')[0].replace(/\/{2,}/g, '/')
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

function withDefaultErrorCode(status: number, contentType: unknown, payload: unknown): unknown {
  if (status < 400 || typeof payload !== 'string' || !String(contentType ?? '').includes('application/json')) return payload
  const code = DEFAULT_ERROR_CODES[status] ?? (status >= 500 ? 'internal_error' : 'error')
  let body: unknown
  try { body = JSON.parse(payload) } catch { return payload }
  if (!isRecord(body) || typeof body.code === 'string') return payload
  return JSON.stringify({ ...body, code })
}

function handleRuntimeError(reply: FastifyReply, err: unknown) {
  if (err instanceof RuntimeLoopError) {
    return reply.code(err.statusCode).send({ ...(err.details ?? {}), error: err.message, code: err.code ?? DEFAULT_ERROR_CODES[err.statusCode] })
  }
  if (err instanceof RuntimeReviewRequiredError) {
    return reply.code(403).send({
      error: err.message,
      code: err.code,
      agentId: err.agentId,
      filePath: err.filePath,
    })
  }

  return serverError(reply, err)
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

// Response shapes of the diagnostics builders, for typed clients (the TUI).
export type DaemonProviderDiagnostics = ReturnType<typeof buildProviderDiagnostics>
export type DaemonAuthDiagnostics = Awaited<ReturnType<typeof buildAuthDiagnostics>>
export type DaemonRuntimeSettingsDiagnostics = ReturnType<typeof buildRuntimeSettingsDiagnostics>
export type DaemonMcpDiagnostics = ReturnType<typeof buildMcpSettingsDiagnostics>
export type DaemonAdapterDiagnostics = ReturnType<typeof buildAdapterSettingsDiagnostics>
export type DaemonNetworkDiagnostics = ReturnType<typeof buildNetworkDiagnostics>
export type DaemonUsageDiagnostics = ReturnType<typeof buildRuntimeUsageDiagnostics>
