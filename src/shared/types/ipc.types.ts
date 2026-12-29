import type { AgentTemplate, LoopTokenUsage, McpServerState, McpInstalledPackage, McpInstallProgress, McpToolInfo } from './adf-v02.types'
import type { LoopMedia } from './media.types'
import type { AgentRegistryEntry } from '../schemas/agent-registry.schema'
import type { AdapterRegistration, AdapterState, AdapterInstallProgress, AdapterStatusEvent, AdapterCredentialFileInfo } from './channel-adapter.types'
import type { ProviderType } from '../constants/adf-defaults'
import type { ComputeAppSettings } from './compute.types'
import type { ProtectionDenial } from './tool.types'
import type { NetworkRule } from '../utils/agent-network'
import type { AskQuestion } from '../utils/ask-form'

export interface AgentExecutionEvent {
  type:
    | 'state_changed'
    | 'text_delta'
    | 'text_delta_batch'
    | 'thinking_delta'
    | 'thinking_delta_batch'
    /** The model began to write a tool call; payload `{ name }`. `tool_call_start` follows once its input is complete. */
    | 'tool_call_writing'
    | 'tool_call_start'
    | 'tool_call_result'
    | 'turn_complete'
    | 'error'
    | 'autosaved'
    | 'document_updated'
    | 'chat_updated'
    | 'inter_agent_message'
    | 'tool_approval_request'
    | 'tool_approval_resolved'
    | 'ask_request'
    | 'ask_response'
    | 'suspend_request'
    | 'trigger_message'
    | 'file_updated'
    | 'context_injected'
    | 'response_metadata'
    | 'loop_seq'
    /** sys_create_adf made a file; payload `AdfFileCreatedPayload` (empty when the path was not reported). */
    | 'adf_file_created'
  payload: unknown
  timestamp: number
  /**
   * Which loop produced this event. Absent means the implicit host loop
   * (`'main'`) — every pre-loops emitter keeps working unchanged.
   *
   * The renderer routes every event by `loop ?? 'main'` into that loop's store
   * slice, so a side loop's `chat_updated` (post-compaction replacement) can
   * never truncate main's view (IMPL-5 / RT-F17).
   */
  loop?: string
}

/** `adf_file_created` on AGENT_EVENT: the file sys_create_adf wrote, when its result names it. */
export interface AdfFileCreatedPayload {
  filePath?: string
}

/**
 * Late `adf_loop` seq assignment for entries the renderer ALREADY appended.
 *
 * Most entries can be stamped on the event that finalizes them, because the row
 * is written through to SQLite before the event is emitted (see
 * `AgentSession.addMessage`). Tool results are the exception: they are shown one
 * by one as each tool returns, but the whole batch lands in ONE user row that is
 * only written after the last tool in the batch. This event closes that gap —
 * it carries no content and changes nothing on screen.
 */
export interface LoopSeqPayload {
  /** `adf_loop.seq` of the row that now holds those entries. */
  seq: number
  /** The `tool_use_id`s whose `tool_result` entries belong to that row. */
  toolUseIds: string[]
}

/**
 * The normalized write targets of a tool call, carried on `tool_call_result` so
 * the renderer can tell whether the write touched the document it is showing
 * instead of re-reading the document after every single write.
 *
 * ABSENT means "not determinable" (unknown tool shape, shell redirection,
 * sys_code / sys_lambda writes) — the renderer must then refresh as before.
 * Paths ONLY: the write's `content` must never cross IPC again.
 */
export interface ToolCallResultTargets {
  targetPaths?: string[]
  /** Normalized path of the agent's document, for the comparison. */
  documentPath?: string
}

export interface FileOperationResult {
  success: boolean
  filePath?: string
  error?: string
  agentWasRunning?: boolean
  needsPassword?: boolean
  /** Rename accepted but the file is in use by a running agent — the physical
   *  rename happens when the agent stops. */
  renameDeferred?: boolean
  /** Clone succeeded but some fixup steps were skipped (no owner key, locked keys). */
  warnings?: string[]
}

export interface AgentStatusResult {
  running: boolean
  state: string
  /** Asked for with `mediaFor`: that loop's effective media (absent while not running). */
  media?: LoopMedia
}

export interface ProviderConfig {
  id: string                              // 'anthropic' or 'custom:xxxxx'
  type: ProviderType                       // which AI SDK factory to use
  name: string                            // "Anthropic", "LM Studio", etc.
  baseUrl: string                         // '' for Anthropic, URL for custom
  apiKey: string                          // required for Anthropic, optional for others
  defaultModel?: string
  params?: { key: string; value: string }[]
  requestDelayMs?: number                 // delay (ms) before each LLM request
  /** Provider catalog entry this row was created from (logo + label). Absent = keyed by type. */
  preset?: string
  /** Where credentials are stored: 'app' (app-wide settings) or 'agent' (per-ADF identity) */
  credentialStorage?: 'app' | 'agent'
  /**
   * 'secret-store': the daemon keeps this provider's key in its secret store
   * (OS keychain or the owner's passphrase file), never in this file; `apiKey`
   * stays empty here and the daemon fills it in when it reads the provider.
   */
  apiKeyStorage?: 'secret-store'
  /**
   * Set by the daemon on reads, never persisted: why a 'secret-store' key is
   * not there. 'missing' = the secret store has no entry for this provider;
   * 'unavailable' = the secret store is locked or could not be read. Absent
   * when the key is there, when none is stored, and from older daemons.
   */
  apiKeyStatus?: ProviderKeyStatus
}

/** Why a provider's stored API key is not there (ProviderConfig.apiKeyStatus). */
export type ProviderKeyStatus = 'missing' | 'unavailable'

export interface McpServerRegistration {
  id: string
  name: string
  type?: 'npm' | 'uvx' | 'pip' | 'custom' | 'http'  // missing = 'npm' for backward compat
  npmPackage?: string            // required for npm, unused for custom
  pypiPackage?: string           // required for uvx/pip, unused for npm/custom
  command?: string               // for custom servers (e.g. "node", "python")
  args?: string[]
  url?: string                    // for Streamable HTTP servers
  /** Remote HTTP endpoint uses interactive OAuth (browser sign-in) instead of a static bearer/header token. */
  oauth?: boolean
  /** Pre-registered OAuth client id (skips dynamic registration). */
  oauthClientId?: string
  /** OAuth scopes to request at sign-in; absent = the SDK's default. */
  oauthScopes?: string[]
  headers?: { key: string; value: string }[]
  headerEnv?: { key: string; value: string }[] // header name -> env var name
  bearerTokenEnvVar?: string
  env?: { key: string; value: string }[]
  repo?: string                  // optional docs/repo URL
  /** Whether the npm package is managed (installed by us in ~/.adf-studio/mcp-servers/) */
  managed?: boolean
  /** Resolved version after install */
  version?: string
  /** Where credentials are stored: 'app' (app-wide settings) or 'agent' (per-ADF identity) */
  credentialStorage?: 'app' | 'agent'
  /** Per-server tool call timeout in seconds (default: 60) */
  toolCallTimeout?: number
  /**
   * Where the server runs when agents attach it. Settings-added stdio servers
   * default to 'host' (user-initiated install = the trust decision; no Podman
   * required). 'shared' = shared compute container (requires Podman).
   * Absent = legacy registration: containerized default at routing time.
   * Meaningless for type 'http' (remote).
   */
  runLocation?: 'host' | 'shared'
  /**
   * With runLocation 'shared': an agent that has its own container runs the
   * server there instead. Set on a server copied from an agent ("Add to
   * runtime"), which must leave no agent less isolated than it was.
   */
  keepsOwnContainer?: boolean
  /**
   * Whether agents may attach (via mcp_install) this server themselves.
   * Absent = suggested default: true for container/http,
   * false for host (a host server attachable by any autonomous agent is the
   * bigger grant, so turning it on is a conscious act).
   */
  agentVisible?: boolean
  /** Human-readable description (pre-filled from the curated registry). */
  description?: string
  /** Interactive auth preflight (OAuth etc.) declared for this server. */
  auth?: boolean
  /** Extra args for the auth preflight (e.g. ["auth"]). */
  authArgs?: string[]
  /** Fixed OAuth callback port to forward during containerized auth. */
  authPort?: number
  /** File-shaped credentials the server reads/writes (declaration only — content never lives in settings). */
  credentialFiles?: { path: string; required?: boolean; writeBack?: boolean }[]
  /** Epoch ms of the last successful Settings connect test; absent = "Not verified". */
  lastVerifiedAt?: number
}

/**
 * Result of the Settings "Connect" test (MCP_REGISTRATION_TEST) — the shared
 * pipeline behind the Add-Server modal's Connect button and the status
 * dashboard's Reconnect.
 */
export interface McpRegistrationTestResult {
  success: boolean
  error?: string
  tools: McpToolInfo[]
  /** Where the test actually ran (see deriveRegistrationTestPlan). */
  location: 'host' | 'shared container' | 'remote http'
  /** Whether the interactive auth preflight ran as part of the test. */
  authRan: boolean
  /** Whether an interactive OAuth sign-in ran during this test. */
  oauthRan?: boolean
  notes: string[]
  /** Last stderr lines from the launch attempt (failures only). */
  stderrTail?: string[]
  /** Version the server reported in the MCP initialize handshake (serverInfo.version). */
  serverVersion?: string
  /** The shared container could not start because Podman is not set up (ComputeUnavailableError). */
  computeUnavailable?: boolean
}

export interface AppSettings {
  providers?: ProviderConfig[]
  /** Provider id (matches ProviderConfig.id) applied to new agents whose model.provider is unspecified. */
  defaultProviderId?: string
  /**
   * "Agent template": overrides merged over the code defaults when the
   * user creates an agent from Studio. Absent/empty = code defaults.
   */
  agentTemplate?: AgentTemplate
  /**
   * @deprecated Replaced by `childTemplateId` (migrated once: true became the
   * default template's id, false or absent became none). Kept so old settings
   * files still parse.
   */
  agentTemplateForChildren?: boolean
  /**
   * Template agents start from when another agent creates them with
   * sys_create_adf and does not name a template .adf of its own. Absent or
   * '' = none (code defaults). A parent naming its own template always wins.
   */
  childTemplateId?: string
  /**
   * Template (id = file basename in <userData>/templates) new agents start
   * from when the composer's chip shows the default. Absent = 'standard'.
   */
  defaultTemplateId?: string
  /** Epoch ms when the legacy `agentTemplate` snapshot was written out as a template file. */
  templatesMigratedAt?: number
  /** The shipped templates' stored 0.7 (the old default temperature) was removed, once. */
  shippedTemplatesTemperatureCleared?: boolean
  /** The shipped templates whose stored old default `restricted_methods` was replaced, once each. */
  shippedTemplatesRestrictedMethodsUpdated?: string[]
  /** The settings tab showed the one-time migration notice. */
  templatesMigrationSeen?: boolean
  theme?: 'light' | 'dark' | 'system'
  /** Interface typeface preset (UiFont in the renderer's app.store); 'custom' reads uiFontCustom. */
  uiFont?: 'inter-tight' | 'system' | 'segoe' | 'inter' | 'roboto' | 'sf' | 'calibri' | 'verdana' | 'georgia' | 'custom'
  uiFontCustom?: string
  /** Electron zoom factor for the whole window (1 = 100%). */
  uiScale?: number
  /** Small agent avatars (sidebar, title bar, fleet map...): 'orbital' or the agent's emoji. Absent = 'orbital'. */
  agentAvatars?: 'orbital' | 'emoji'
  globalSystemPrompt?: string
  /** Override for the loop-compaction prompt. Absent = DEFAULT_COMPACTION_PROMPT. */
  compactionPrompt?: string
  /** Per-tool and dynamic prompt overrides, keyed by prompt id. Absent = code defaults. */
  toolPrompts?: Record<string, string>
  /** Overwrite all three prompts above when a release ships new defaults. Absent = off. */
  autoApplyPromptUpdates?: boolean
  /** Fingerprint of the shipped prompts last applied by autoApplyPromptUpdates. */
  promptDefaultsApplied?: string
  /** OS notifications for agent events. Absent = enabled. */
  nativeNotificationsEnabled?: boolean
  /** 'finished' notices: an agent no client had open ended a main loop turn with a reply. Absent = enabled. */
  finishedNotificationsEnabled?: boolean
  /** In-app notices under the bell. While on, a focused window gets no OS notification. Absent = enabled. */
  inAppNotificationsEnabled?: boolean
  /** OS notification bodies carry the question or reply text. Absent = enabled. */
  notificationPreviewsEnabled?: boolean
  /** macOS menu bar icon with running agents and pending approvals. Absent = enabled. */
  menuBarEnabled?: boolean
  /** Background update check against GitHub Releases (packaged builds). Absent = enabled. */
  updateChecksEnabled?: boolean
  /** Fetch the live MCP / agent registries from GitHub. Off = bundled + cached only. Absent = enabled. */
  remoteCatalogsEnabled?: boolean
  /** Automatic provider connection checks (GET /models). Off = only the explicit Test button probes. Absent = enabled. */
  providerChecksEnabled?: boolean
  /** Linux: let Electron fetch Hunspell dictionaries from Google. Set by the Privacy Download button. Absent = off. */
  spellcheckDownloadsEnabled?: boolean
  /** npm packages installed into the code-execution sandbox at runtime level. */
  sandboxPackages?: Array<{ name: string; version: string }>
  trackedDirectories?: string[]
  /** Destination folder for accepted/claimed agents. Empty = built-in default (Documents/adf-agents). */
  agentsFolder?: string
  meshEnabled?: boolean
  meshLan?: boolean
  meshPort?: number
  tailnetDiscovery?: boolean
  meshManualPeers?: string[]
  maxDirectoryScanDepth?: number
  autoCompactThreshold?: number
  /** Global ceiling on concurrent sandbox workers (code execution). Decides how
   *  much of the machine the app claims; unset means CPU-derived default. */
  sandboxMaxWorkers?: number
  mcpServers?: McpServerRegistration[]
  /**
   * Extra skill-catalog URLs the Studio skill browser fetches, beyond the
   * first-party ADF registry (which is implicit, always first, and never
   * stored). A user preference, not agent state: which registries a human
   * browses is unrelated to whichever agent they have open.
   */
  skillCatalogSources?: string[]
  adapters?: AdapterRegistration[]
  compute?: ComputeAppSettings
  /**
   * Epoch ms of the first time the user dragged an agent out of the app
   * (sidebar row or the Share dialog). Drives the "Send it somewhere" step on
   * the home screen. The drop target is unknowable, so the gesture counts.
   */
  onboardingSharedAt?: number
  /** Fleet map named groups: group name → member agent file paths. Written by the renderer. */
  fleetGroups?: Record<string, string[]>
  /** Fleet map stewards: folder path → the steward agent's DID. Written by the renderer. */
  fleetStewards?: Record<string, string>
  /** Fleet map world, saved by the renderer every 60 s and on close. */
  fleetMapState?: FleetMapState
  /**
   * The fleet map of each runtime other than This computer, by runtime id
   * (docs/design/multi-runtime.md §7.4): the same three keys, with that
   * runtime's paths. Written by the renderer.
   */
  runtimeFleet?: Record<string, { fleetGroups?: Record<string, string[]>; fleetStewards?: Record<string, string>; fleetMapState?: FleetMapState }>
}

/**
 * The fleet map's saved world (`fleetMapState`). Studio main reads only
 * `burnTotals` (lifetime token burn per agent file, to hydrate the burn
 * service); the rest is the renderer's own.
 */
export interface FleetMapState {
  heat?: Record<string, { lastAt: number; count: number }>
  routes?: Record<string, { from: string; to: string }>
  streets?: Record<string, { lastAt: number; count: number }>
  burnTotals?: Record<string, number>
  placement?: {
    regionOrigins?: Record<string, { q: number; r: number }>
    cellPins?: Record<string, { q: number; r: number; solo?: boolean }>
    districtAnchors?: Record<string, { q: number; r: number }>
    stationPins?: Record<string, { q: number; r: number }>
  }
  savedAt?: number
}

export interface TrackedDirEntry {
  filePath: string
  fileName: string
  /** The agent's name: always the file's name on disk without `.adf`, never
   *  read from the config inside it. */
  agentName?: string
  /** Set while a rename waits for a running agent to stop: the name the file
   *  will take. Until then the file, and so `agentName`, keep the old one. */
  pendingName?: string
  canReceive?: boolean
  sendMode?: 'proactive' | 'respond_only' | 'listen_only'
  autonomous?: boolean
  /** config.id */
  agentId?: string
  /** Emoji icon from config. Studio draws it when Settings > Agent avatars is Emoji. */
  icon?: string
  /** adf_meta 'adf_did': seeds the orbital avatar. */
  did?: string
  /** The owner accepted this agent's review (config.id in reviewedAgents); unset when the file has no readable config. */
  reviewed?: boolean
  /** Why the file cannot be used, when it cannot. */
  problem?: string
  isDirectory?: boolean
  children?: TrackedDirEntry[]
}

// --- Agent state (shared between background agents and mesh) ---

export type AgentState = import('./adf-v02.types').AgentState | 'error' | 'not_participating'

// --- Mesh types ---

export interface MeshAgentStatus {
  filePath: string
  handle: string
  did?: string
  /** Local runtime handle (config.id) — lineage fallback for pre-DID files, never an identity */
  agentId?: string
  /** Raw parent reference from adf_parent_did (a DID, or config.id for legacy files) */
  parentDid?: string
  /** Prior DIDs from adf_did_history, oldest first */
  didHistory?: string[]
  icon?: string
  state: AgentState
  status?: string
  /** Model id from config (vitals display) */
  model?: string
  /** Tracked directory this agent belongs to — fleet map terrain grouping */
  trackedDirRoot?: string
  /** ISO creation time (adf_created_at) — append-order placement key */
  createdAt?: string
  /** Public page URL when serving.public is enabled — the tile's antenna badge */
  servedUrl?: string
  /** Next enabled timer fire (ms epoch) — the timer-horizon hover line */
  nextWakeAt?: number
  /** Short label for that timer (payload excerpt) */
  nextWakeLabel?: string
  /** Schedule of that timer — lets the UI say once/interval/cron */
  nextWakeSchedule?: import('./adf-v02.types').TimerSchedule
  /** 'agent' wakes the LLM loop; 'system' runs a lambda */
  nextWakeScope?: 'agent' | 'system'
  /** Active WebSocket connections — standing boundary links on the map */
  wsConnections?: number
  /** Count of inner loops mid-turn. Main is excluded — `state` is main's. */
  activeLoops?: number
  participating: boolean
  canReceive?: boolean
  sendMode?: 'proactive' | 'respond_only' | 'listen_only'
  visibility?: 'directory' | 'localhost' | 'lan' | 'public' | 'off'
  apiRouteCount?: number
  publicEnabled?: boolean
  sharedCount?: number
}

export interface MeshStatusResult {
  running: boolean
  agents: MeshAgentStatus[]
}

/**
 * One agent on the fleet map — a live mesh-registered agent, or an on-disk
 * .adf in a tracked directory that isn't running ("ghost"/building node).
 */
export interface FleetAgentStatus extends MeshAgentStatus {
  /** False for on-disk agents with no running executor */
  online: boolean
  /** When the current status line was first observed by the fleet poll
   *  (main-process memory — resets on app restart) */
  statusSince?: number
  /** Last API-reported context size in tokens — the tile gauge numerator */
  contextTokens?: number
  /** Auto-compact threshold in tokens — the tile gauge denominator */
  contextThreshold?: number
}

/**
 * Remote agent card as served by a peer runtime's /agents —
 * renderer-side subset of AlfAgentCard plus the trust decoration the main
 * process computes (card_verified / owner_attested). Signature and raw
 * attestations stay main-side; everything displayable flows through.
 */
export interface RemotePeerAgent {
  handle: string
  did?: string
  description?: string
  icon?: string
  visibility?: string
  /** Live status line, when the peer serves it alongside the card */
  status?: string
  /** Named endpoint map exactly as the card serves it */
  endpoints?: { inbox?: string; card?: string; health?: string; ws?: string }
  /** HTTP routes the agent serves over the mesh (e.g. /api/... pages) */
  api_routes?: { method: string; path: string }[]
  public?: boolean
  /** Workspace files the agent shares with peers */
  shared?: string[]
  policies?: { type: string; standard?: string; send?: string; receive?: string }[]
  /** ISO 8601 — when the card was signed */
  signed_at?: string
  card_verified?: boolean
  owner_attested?: boolean
  /** Issuer DID of the verified owner attestation */
  attested_owner_did?: string
}

export interface FleetStateResult {
  updated: string[]
  failed: { filePath: string; error: string }[]
}

/** Display states the owner can batch-set from the fleet map. */
export type FleetSettableState = 'hibernate' | 'idle'

export interface FleetStatusResult {
  running: boolean
  agents: FleetAgentStatus[]
}

/** Rolling token-burn sample for the resource bar. */
export interface FleetBurnEntry {
  /** Tokens consumed in the rolling window, normalized per minute (in + out) */
  tokensPerMin: number
  /** Input (↑ sent to the provider) share of tokensPerMin */
  inPerMin: number
  /** Output (↓ generated) share of tokensPerMin — the cost-heavy direction */
  outPerMin: number
  /** Total tokens attributed, all time (hydrated from persisted per-agent totals on startup) */
  totalTokens: number
}

export interface FleetBurnResult {
  perAgent: Record<string, FleetBurnEntry>
  fleet: FleetBurnEntry
}

/** One {{path}}-injected file's share of the system prompt. */
export interface ContextBreakdownFileEntry { path: string; tokens: number }

/** Tool schema token cost for one source of tools. */
export interface ContextBreakdownToolGroup {
  /** 'built-in' or the MCP server name */
  source: string
  tokens: number
  tools: Array<{ name: string; tokens: number }>
}

/**
 * Per-request context token breakdown for a running executor. Prompt and
 * tool totals are measured on cache rebuild. Layer and file figures are
 * cached on the first diagnostic read. Message and dynamic figures are
 * estimated at read time.
 */
/**
 * Price of each system prompt layer, measured in rendered form ({{path}}
 * placeholders resolved) whether or not the agent's composition mode
 * currently includes it. Lets the config panel show what every mode costs.
 * Layer sums differ from `system_prompt_tokens` by the `---` separators.
 */
export interface SystemPromptParts {
  /** ADF base prompt + the capability sections its enabled tools call for */
  base_and_sections: number
  /** Identity block, inner-loop roster, multimodal guidance, autonomous suffix */
  runtime_blocks: number
  /** Agent instructions (with the "Agent-Specific Instructions" heading unless bare) */
  instructions: number
}

export interface ContextBreakdown {
  /** Assembled system prompt total (incl. injected files + autonomous section) */
  system_prompt_tokens: number
  /** Per-layer prices behind system_prompt_tokens, including layers the current mode omits */
  system_prompt_parts: SystemPromptParts
  /** Portion of system_prompt_tokens attributable to each {{path}} injected file (rendered form) */
  injected_files: ContextBreakdownFileEntry[]
  /** Tool schema payload as serialized JSON, grouped by source */
  tool_groups: ContextBreakdownToolGroup[]
  tools_total_tokens: number
  /** Last built dynamic instructions (0 if none) */
  dynamic_instructions_tokens: number
  /** Current conversation messages; includes calibration.since_last_call_tokens */
  messages_tokens: number
  /** system_prompt + tools — the fixed per-request overhead */
  overhead_tokens: number
  /** epoch ms when computed */
  computed_at: number
  /**
   * Present when the parts are calibrated to the loop's last call: they then
   * sum to that call's real prompt size plus the content added since it.
   * Absent: every figure is an uncalibrated estimate (no call recorded yet).
   */
  calibration?: ContextCalibration
}

export interface ContextCalibration {
  /** API-reported prompt size of the last call (cache reads and writes included) */
  last_call_tokens: number
  /** Real ÷ estimated, applied to every estimated part */
  ratio: number
  /** Part of messages_tokens added since that call: the reply (reply_tokens) plus later content, estimated at ratio */
  since_last_call_tokens: number
  /** API-reported output of that call, counted exactly in since_last_call_tokens (0 when not reported) */
  reply_tokens: number
}

/**
 * Payload of the executor's 'response_metadata' agent event. Post-call it
 * carries the real usage of the completed LLM call; with `estimated: true`
 * it is the pre-flight size estimate of the request about to go out
 * (usage.input only — overhead + messages, no output yet).
 */
export interface ResponseMetadataPayload {
  model: string
  usage: LoopTokenUsage
  estimated?: boolean
  /** Wall-clock timing of the completed call. Display only, never stored. */
  timing?: GenerationTiming
}

/** Timing of one LLM call, measured in the executor around the provider call. */
export interface GenerationTiming {
  /** Request start to the first streamed text or thinking delta; absent when nothing streamed. */
  ttft_ms?: number
  /** Request start to the call's return. */
  total_ms: number
  /** Output tokens per second over the streaming span (first delta to end); absent without both. */
  output_tps?: number
}

/**
 * Payload of the 'chat_updated' agent event: the loop's display entries were
 * rebuilt wholesale (compaction, clear, or resync). When the
 * rebuild changed the context size, `contextBaseline` carries the new
 * post-rebuild estimate (see ContextBaseline) so the renderer resets its
 * gauge to it instead of keeping the pre-compaction figure until the next
 * call. Absent when the rebuild did not re-measure (plain repaint).
 */
export interface ChatUpdatedPayload {
  uiLog: unknown[]
  contextBaseline?: number
}

/**
 * What Kill answers. `success: false` when the stop is not complete: a part a
 * daemon could not stop (`skipped`) or failed to stop (`failed`), or tool
 * calls the stop aborted that had not returned yet (`stillRunning`, each as
 * `tool (agent.adf)`); those are done once emergencyStopStatus lists none.
 */
export interface EmergencyStopResult {
  success: boolean
  error?: string
  /** How many agents the stop ended (the Kill button reports it). */
  stoppedAgents?: number
  skipped?: string[]
  failed?: string[]
  stillRunning?: string[]
}

/** The tool calls the last Kill stopped that have still not returned. */
export interface EmergencyStopStatus {
  stillRunning: string[]
}

/**
 * Every agent and every part stopped; only tool calls the stop aborted had
 * not returned yet. The stop is complete once they have.
 */
export function onlyToolCallsLeft(result: EmergencyStopResult): boolean {
  return !!result.stillRunning?.length && !result.skipped?.length && !result.failed?.length
}

/** Result of messaging a set of fleet agents from the command bar. */
export interface FleetMessageResult {
  delivered: string[]
  failed: { filePath: string; error: string }[]
}

/** Why a tool call is awaiting approval, and whether "Always approve" is available. */
export type ApprovalReason = 'restricted' | 'protection'

export interface ApprovalMeta {
  reason: ApprovalReason
  /** Present when reason === 'protection'. */
  protection?: ProtectionDenial
  /** Where a restricted call would run, in the owner's words (Tool.approvalSubject). */
  description?: string
  /** False when the tool declaration is locked or the approval is protection-triggered. */
  canAlwaysApprove: boolean
  /** Human-readable reason shown as tooltip when canAlwaysApprove is false. */
  alwaysApproveBlockedReason?: string
}

/**
 * Why a pending approval ended with no decision: a chat message ended the
 * wait, an owner state change ended the turn, the owner interrupted the
 * turn, or the agent stopped.
 */
export type ApprovalEndedBy = 'chat' | 'state' | 'interrupt' | 'stop'

/** Payload of the 'tool_approval_resolved' agent event. */
export interface ToolApprovalResolvedPayload {
  requestId: string
  approved: boolean
  /** The runtime ended it (no human decision) — not a denial. */
  settled?: boolean
  /** Present when the wait was drained with no decision. */
  endedBy?: ApprovalEndedBy
}

/** Payload of the 'tool_approval_request' agent event. */
export interface ToolApprovalRequestPayload extends ApprovalMeta {
  requestId: string
  taskId?: string
  name: string
  input: unknown
}

/**
 * What a global-notification row is about. 'approval' and 'ask' block their
 * executor until answered; they differ only in how they are answered — an
 * approval is a yes/no (resolvable inline), an ask needs typed prose (so the UI
 * jumps you to the agent's chat instead). 'finished' blocks nothing: a main
 * loop turn of an agent no client had open ended with a reply. It is never
 * pending; it goes straight to history (ApprovalHub.announce).
 */
export type PendingNotificationKind = 'approval' | 'ask' | 'finished'

/**
 * One row of the global HIL notifications menu (title bar), and the single
 * source of truth for the fleet map's per-agent pending badge. Registered by
 * the executor that raised the request and pushed to every window as a full
 * snapshot — see src/main/runtime/approval-hub.ts.
 */
export interface PendingNotification {
  /**
   * Hub key: `${filePath}|${loop}|${requestId}`. NOT the executor's request id
   * — ask ids are a per-executor counter (`ask_1`), so they collide across
   * agents and across an agent's own inner loops.
   */
  id: string
  kind: PendingNotificationKind
  /** The executor-side id to resolve with (HIL task id, or `ask_N`). */
  requestId: string
  /** The .adf this request belongs to — the jump-to target. */
  filePath: string
  /**
   * The runtime that asks (docs/design/multi-runtime.md §6.1), set by Studio
   * main's merge; omitted for the primary runtime (This computer).
   */
  runtimeId?: string
  agentName: string
  /** 'main' for the host loop, otherwise the inner loop's name. */
  loop: string
  /** Approvals only. */
  toolName?: string
  /** One line, truncated: the tool's redacted args summary, the question, or the reply ('finished'). */
  preview: string
  /** Asks only — every question's text, one per line. */
  question?: string
  /** Asks only — the form. */
  questions?: AskQuestion[]
  /** Approvals only — raw tool input, for the fleet map's full-context modal. */
  input?: unknown
  /** Approvals only: 'restricted' tool gate vs 'protection' override. */
  reason?: ApprovalReason
  protection?: ProtectionDenial
  /** See ApprovalMeta.description. */
  description?: string
  /** False when the tool declaration or the target is locked. */
  canAlwaysApprove?: boolean
  alwaysApproveBlockedReason?: string
  requestedAt: number
}

/**
 * How a notification stopped being pending.
 *
 * 'approved' / 'rejected' are human verdicts on a tool approval, 'answered' is
 * an ask that got its prose. 'expired' covers everything that ended WITHOUT a
 * decision — the auto-deny timeout, a chat interrupt drain, agent teardown —
 * because "you never answered this" and "you said no" are different facts and
 * the history greys them differently.
 */
/** `completed`: the runtime settled the request itself (no human decision; AgentExecutor.settleHilTask). */
export type NotificationOutcome = 'approved' | 'rejected' | 'answered' | 'expired' | 'completed'

/**
 * A notification that has left the pending list, kept for the menu's recent
 * history. The raw tool `input` is dropped: it exists for the fleet map's
 * full-context modal on a LIVE request, and holding every past payload in
 * memory (and shipping it over IPC on every change) buys nothing.
 */
export interface ResolvedNotification extends Omit<PendingNotification, 'input'> {
  outcome: NotificationOutcome
  resolvedAt: number
}

/** A bounded page, with a cursor counted from the oldest end of history. */
export interface NotificationHistoryPage {
  history: ResolvedNotification[]
  nextBefore: number | null
}

/**
 * Queued messages of one agent loop, handed from a closing agent window to
 * the main window, which sends them when the loop's turn ends
 * (docs/design/agent-windows.md). Image previews (blob URLs) stay behind.
 */
export interface QueueHandoverEntry {
  filePath: string
  /** The agent's runtime (multi-runtime.md §4.5); omitted for the primary runtime. */
  runtimeId?: string
  loop: string
  messages: Array<{ id: string; text: string; content?: unknown[]; error?: string; failures?: number }>
}

/** Live requests and the newest history page, pushed together to every client. */
export interface NotificationsSnapshot {
  /** Oldest first — the thing blocking longest reads first. */
  pending: PendingNotification[]
  /** Most recent resolved rows, newest first. Older history is fetched in pages. */
  history: ResolvedNotification[]
  /**
   * Daemon mode with agent windows open (docs/design/agent-windows.md): the
   * ids whose notice this window shows. Absent: the window decides alone.
   */
  notify?: string[]
}

/** A pending HIL ask/approval, aggregated across all live executors for the fleet alert layer. */
export interface FleetPendingInteraction extends Partial<ApprovalMeta> {
  filePath: string
  handle: string
  type: 'ask' | 'approval'
  requestId: string
  /** Asks only: one-line summary (first question, plus how many more). */
  question?: string
  /** Asks only: the form, to restore it after navigation. */
  questions?: AskQuestion[]
  toolName?: string
  input?: unknown
  /** The loop that raised it (main or an inner loop). */
  loop?: string
}

export type MeshEvent =
  | {
      type: 'agent_state_changed' | 'agent_joined' | 'agent_left' | 'message_routed'
      payload: { filePath: string; state?: AgentState; [key: string]: unknown }
      timestamp: number
    }
  | {
      type: 'lan_peer_discovered' | 'lan_peer_expired'
      payload: {
        runtime_id: string
        runtime_did?: string
        host: string
        port: number
        url: string
        directory_path: string
        [key: string]: unknown
      }
      timestamp: number
    }

export interface MessageBusLogEntry {
  /** Monotonic append sequence, stamped by the bus. The mesh poll's cursor. */
  seq?: number
  timestamp: number
  messageId: string
  from: string
  to: string[]
  channel: string
  type: string
  content: string
  delivered: boolean
  deliveredTo: string[]
  error?: string
}

// --- Background agent types ---

export interface BackgroundAgentStatus {
  filePath: string
  handle: string
  state: AgentState
  /** Count of inner loops mid-turn. Main is excluded — `state` is main's. */
  activeLoops?: number
}

export type BackgroundAgentEvent = BackgroundAgentStatusEvent | BackgroundAdfFileCreatedEvent

/** Every background event but `adf_file_created`: `filePath` is the agent's file. */
export interface BackgroundAgentStatusEvent {
  type: 'agent_started' | 'agent_stopped' | 'agent_state_changed'
    | 'agent_loops_changed' | 'agent_loop_state_changed'
    | 'agent_starting' | 'agent_start_failed' | 'agent_stopping'
    | 'tool_call_start' | 'tool_call_result'
    | 'ask_request' | 'tool_approval_request'
    | 'response_metadata' | 'turn_complete' | 'error'
  payload: { filePath: string; state?: AgentState; activeLoops?: number; [key: string]: unknown }
  timestamp: number
}

/**
 * sys_create_adf made a file (background-event-mapping.ts). `filePath` is the
 * CREATED file, absent when the tool result did not name it; `agentFilePath`
 * is the creating agent.
 */
export interface BackgroundAdfFileCreatedEvent {
  type: 'adf_file_created'
  payload: { agentFilePath: string; filePath: string | undefined }
  timestamp: number
}

/**
 * `tool_call_result` payload as it reaches the renderer. The main process strips
 * the tool output before broadcasting (see `stripForRenderer`), so `result`
 * carries the error flag only — the content is gone, and this type says so.
 * Daemon/umbilical consumers keep the full `BackgroundAgentEvent`.
 */
export interface StrippedToolCallResultPayload {
  filePath: string
  name?: string
  id?: string
  result: { isError: boolean }
  /** Length of the discarded `result.content` string, 0 when non-string. */
  resultSize: number
}

/**
 * A `BackgroundAgentEvent` after renderer stripping — the batch channel's
 * element type. `adf_file_created` also rides the batch channel, but no
 * renderer consumer reads it, so it is left out here: its `filePath` (the
 * created file) may be absent, unlike every other event's.
 */
export type RendererBackgroundAgentEvent =
  | {
      type: Exclude<BackgroundAgentStatusEvent['type'], 'tool_call_result'>
      payload: { filePath: string; state?: AgentState; activeLoops?: number; [key: string]: unknown }
      timestamp: number
    }
  | {
      type: 'tool_call_result'
      payload: StrippedToolCallResultPayload
      timestamp: number
    }

export interface MeshDebugInfo {
  running: boolean
  busRegistrations: { name: string; channels: string[] }[]
  backgroundAgents: {
    filePath: string
    name: string
    state: AgentState
    onMessageReceived: boolean
    hasMessaging: boolean
    toolCount: number
  }[]
  foregroundAgents: {
    filePath: string
    name: string
    onMessageReceived: boolean
    hasMessaging: boolean
  }[]
  messageLog: MessageBusLogEntry[]
  /** Newest sequence the bus holds — the cursor to send back next poll. */
  logSeq?: number
  /** True when `messageLog` holds only the entries after the requested cursor. */
  logIncremental?: boolean
}

// --- MCP Server Manager ---

export { McpServerState, McpInstalledPackage, McpInstallProgress }

export interface McpServerStatusEvent {
  name: string
  status: import('./adf-v02.types').McpServerStatus
  error?: string
  hostDenied?: string
  toolCount?: number
}

/**
 * Result of MCP_REGISTRY_GET: the curated registry as currently known.
 *  - 'remote'  — live document fetched from GitHub raw (or its ETag-validated
 *                cached copy); fetchedAt = when the body was last transferred
 *  - 'cache'   — last successful fetch, served because the remote failed
 *  - 'bundled' — offline copy compiled into the app (no fetchedAt)
 */
export interface McpRegistryGetResult {
  entries: import('../constants/mcp-registry').McpRegistryEntry[]
  source: 'remote' | 'cache' | 'bundled'
  /** The document's own `updatedAt` stamp (date the registry content changed). */
  updatedAt?: string
  /** Epoch ms of the fetch that transferred this document, when remote/cache. */
  fetchedAt?: number
  /**
   * Declared credential files this build fills itself when the user picks
   * none and the host has none (the Google servers' built-in OAuth client).
   * Set by the host from the build, never by a registry document; absent in
   * builds that ship none.
   */
  bundledCredentialFiles?: { npmPackage: string; path: string }[]
  /**
   * npm MCP servers this build ships and runs on its own executable when
   * they run on the host (no system Node.js/npm), at the exact version
   * bundled. Set by the host from what is installed with it, never by a
   * registry document; absent when none is present (dev, npm-distributed
   * daemon).
   */
  bundledServers?: { npmPackage: string; version: string }[]
}

/** One registry agent as the gallery shows it — the index entry plus where it comes from. */
export interface AgentRegistryAgentView extends AgentRegistryEntry {
  /** 'bundled' ships inside this app; 'remote' is only in the live index and downloads on demand. */
  source: 'bundled' | 'remote'
  /** False when min_app_version is newer than this app — shown, not offered. */
  supported: boolean
}

export interface AgentRegistryGetResult {
  agents: AgentRegistryAgentView[]
  /** Where the newest index came from. 'bundled' means no live index has been seen this session. */
  indexSource: 'remote' | 'cache' | 'bundled'
  updatedAt: string
  fetchedAt?: number
  /** Why the live index is unavailable, when it is. The bundled gallery still renders. */
  remoteError?: string
}

export interface AgentRegistryBringHomeResult {
  success: boolean
  /** Path of the new copy inside the user's agents folder. */
  filePath?: string
  error?: string
}

/** An identity minted ahead of an agent (home composer). The private key stays in main. */
export interface IdentityDraft {
  draftId: string
  did: string
}

export interface QuickCreateResult {
  success: boolean
  /** Path of the new file inside the user's agents folder. */
  filePath?: string
  /** The generated name ("steady-fern"), also the file's stem. */
  name?: string
  /** The new agent's DID: the identity draft's when one was adopted. */
  did?: string
  error?: string
  /**
   * `name_taken`: the proposed name is already a file in that folder; nothing was created.
   * `template_unreviewed`: the chosen template came from someone else and has not been
   * reviewed yet; the renderer opens the review dialog for the template, then retries.
   * `template_missing`: the chosen template id is not in the templates folder any more.
   */
  code?: 'name_taken' | 'template_unreviewed' | 'template_missing'
}

// =============================================================================
// Agent templates (Settings > Agent templates, the composer's "Start from" chip)
// =============================================================================

/** The three templates Studio ships. Regenerated from code by "Reset to shipped". */
export type ShippedTemplateId = 'standard' | 'sandboxed' | 'full-access'

/**
 * One .adf in the templates folder (<userData>/templates). `id` is the file's
 * basename without `.adf` and is stable; the display `name` is config.name.
 */
export interface AgentTemplateSummary {
  id: string
  name: string
  description?: string
  icon?: string
  filePath: string
  /** Set when this file is one of the shipped three (adf_meta key `adf_template_shipped`). */
  shipped?: ShippedTemplateId
  /**
   * Template-level notes, separate from the agent's own description: what
   * this template is for (adf_meta `adf_template_description`) and a caution
   * shown in amber wherever the template is offered (adf_meta
   * `adf_template_warning`), e.g. "Runs code and reaches your host without asking."
   * Neither is copied into agents made from the template.
   */
  templateDescription?: string
  warning?: string
  /**
   * false = the file came from someone else (foreign or stripped identity) and
   * the owner has not accepted it yet. Creating from it is refused until then.
   */
  reviewed: boolean
  /** config.model, so the composer can pre-fill its provider and model chip. */
  modelProvider?: string
  modelId?: string
  modifiedAt: number
  /** True when the file has run (loop rows exist). Informational; instantiate drops history anyway. */
  hasHistory: boolean
}

export interface AgentTemplateListResult {
  templates: AgentTemplateSummary[]
  /** Absolute path of the templates folder (for "Reveal in Finder"). */
  folder: string
  /** Effective default template id (settings.defaultTemplateId, else 'standard'). */
  defaultId: string
  /**
   * Present once, after the legacy settings.agentTemplate snapshot was turned
   * into a template file: the id it was saved under. Cleared by
   * `templatesMigrationSeen`.
   */
  migrated?: { id: string }
}

/** Editable contents of a template: its config plus the seed files. */
export interface AgentTemplateContents {
  network?: import('../utils/agent-network').NetworkRule
  config: import('./adf-v02.types').AgentConfig
  files: { readme: string; mind: string; soul: string }
  /** Every other file in the template's VFS (the "extra files" of the old snapshot). */
  extra: { path: string; size: number; mime: string }[]
}

/**
 * What a shared copy of an agent carries: `agent` leaves out its history
 * (conversations, messages, tasks, logs, audit), `full` keeps it. Neither
 * carries the agent's identity.
 */
export type ShareContents = 'agent' | 'full'

export interface FileSharePrepareResult {
  success: boolean
  /** Opaque handle for FILE_SHARE_DRAG_START; the snapshot behind it lives in a temp dir. */
  token?: string
  /** The copy records, signed, the agent it was made from. */
  lineage?: boolean
  error?: string
}

// --- Channel Adapter types (re-export for convenience) ---

export { AdapterRegistration, AdapterState, AdapterInstallProgress, AdapterStatusEvent, AdapterCredentialFileInfo }

// --- MCP Credential types ---

export interface McpCredentialFileInfo {
  filePath: string
  fileName: string
  /** Whether credentials for this MCP server exist in this ADF file */
  hasCredentials: boolean
  /** The keys that have values set */
  populatedKeys: string[]
}

// --- Provider Credential types ---

/**
 * Where the key for one of an agent's provider copies comes from:
 * - `agent`: its own key in adf_identity
 * - `locked`: its own key exists but cannot be opened right now (never borrows)
 * - `app`: no own key; borrows the app key of the same id and endpoint
 * - `not_needed`: no key anywhere, and the type works without one
 * - `none`: no key anywhere, and calls will fail
 * - `app_sign_in`: a subscription provider; it always uses this app's sign-in
 *   and the agent stores no credential for it
 */
export type AgentProviderKeySource = 'agent' | 'locked' | 'app' | 'not_needed' | 'none' | 'app_sign_in'

export interface ProviderCredentialFileInfo {
  filePath: string
  fileName: string
  /** Whether credentials for this provider exist in this ADF file */
  hasCredentials: boolean
  /** The keys that have values set (e.g. ['apiKey']) */
  populatedKeys: string[]
  /** The agent's copy of the provider config (no secrets), when its config carries one */
  providerConfig?: { defaultModel?: string; params?: { key: string; value: string }[]; requestDelayMs?: number }
  /** Why the copy has no `providerConfig`: its values are not ones ADF can use. */
  problem?: string
  /** Where the copy sends requests, when that is not where the app's provider does */
  otherAddress?: string
}

// --- Agent review (file open flow) ---

export type ReviewEnvelopeState = 'absent' | 'unlocked' | 'locked' | 'foreign'

/**
 * How this file's identity relates to the local owner, driving the review
 * dialog's claim step:
 *  - 'mine'       — owned by you, provisioned on this install
 *  - 'recognized' — owned by you, arrived from another install (envelopes
 *                   unlock via the owner-slot cascade)
 *  - 'foreign'    — owned by someone else; claim mints a fresh identity
 *  - 'unclaimed'  — no identity keys at all. NOT trustworthy: anyone can
 *                   strip a file's identity before sharing it, so this gets
 *                   the full review + claim treatment, never silent adoption
 */
export type ReviewIdentityScenario = 'mine' | 'recognized' | 'foreign' | 'unclaimed'

export interface ReviewIdentitySummary {
  agentDid: string | null
  /** Owner asserted by the file: verified owner attestation first, adf_owner_did meta fallback. */
  fileOwnerDid: string | null
  ownerIsYou: boolean
  scenario: ReviewIdentityScenario
  /** True for 'foreign' and 'unclaimed' — accepting must go through the claim step. */
  needsClaim: boolean
  /** Credentials envelope has a password slot (sender set a share password). */
  sharePasswordSet: boolean
  /** Credentials envelope exists but is not readable on this machine. */
  credentialsLocked: boolean
  /** Legacy whole-file password (aes-256-gcm rows) is set — claiming removes it. */
  filePasswordProtected: boolean
  /** Same-owner file whose envelopes can't unlock because the seed phrase is unavailable. */
  seedUnavailable: boolean
}

/**
 * One place the agent can run something or copy files, as the review shows it.
 * `folder`, and `name` with `nameFromFile`, are text from an untrusted file:
 * show them set apart from `detail`, which is ADF's own wording. Nothing about
 * how a target is connected is included.
 */
export interface ReviewComputeTarget {
  /** Built-in name, the name tools use for an external target, or the ID in the file when it did not resolve. */
  name: string
  nameFromFile?: true
  /** Working directory the file registers on an external target, without `.` and `..`. */
  folder?: string
  /** Length of the text from the file, when it was too long to show whole. */
  shortenedFrom?: number
  kind: 'isolated' | 'shared' | 'host' | 'external'
  /**
   * 'missing' = no such target on this computer; 'unassigned' = a working
   * directory whose own target is not assigned; 'needs_host_access' = blocked
   * until host access is granted; 'unchecked' = the runtime had no settings to check against.
   */
  status: 'available' | 'needs_host_access' | 'missing' | 'unassigned' | 'unchecked'
  /** What it is and whether it works here, in plain words. */
  detail: string
}

/** A variable that an agent file sets for a program on this computer. `value` is absent when it is a secret (isSecretEnv) or is stored in the file's identity. */
export interface HostProgramVariable { name: string; value?: string }

export interface AgentConfigSummary {
  /** Names exactly what this review is about. Accepting sends it back, so that nothing else is accepted. Absent when the file is reviewed already. */
  digest?: string
  name: string
  description: string
  /** Agent emoji icon (config.icon) — the renderer shows it instead of the letter monogram. */
  icon?: string
  identity: ReviewIdentitySummary
  computeTier: 'shared' | 'isolated' | 'host'
  /** What the agent can reach. Absent from an older daemon; show computeTier then. */
  computeTargets?: ReviewComputeTarget[]
  autostart: boolean
  tools: { name: string; enabled: boolean; notable: boolean }[]
  mcpServers: { name: string; npmPackage?: string; pypiPackage?: string; transport?: 'stdio' | 'http'; runLocation?: 'host' | 'shared'; /** Where it runs with this runtime's settings; absent when not checked. */ runsOn?: 'host' | 'container' | 'remote'; /** The file asks for the host, and that needs the owner's approval of what the server runs, which it does not have. */ needsHostApproval?: true; /** The owner registered a server with this name: it runs instead of the file's. */ registered?: true; /** The program and arguments the file starts on this computer. Absent when it runs elsewhere or is registered. Raw text from the file: show it with hostCommands (review-mcp.ts). */ command?: string[]; /** The variables the file sets for that program. */ env?: HostProgramVariable[] }[]
  /** Stream bindings of the file that start a program on this computer. Absent when there is none. */
  hostBindings?: { id: string; command: string[]; cwd?: string; env?: HostProgramVariable[] }[]
  triggers: { type: string; enabled: boolean; targetCount: number }[]
  codeExecution: boolean
  /** Files whose code the file marks as authorized: it uses tools without asking. Absent for a template and from an older daemon. */
  authorizedFiles?: string[]
  /** What limited access would change, one sentence each, and what it would leave. Absent for a template and from an older daemon. */
  limitedAccess?: { changes: string[]; remaining: string[] }
  /** What a claim would change on an accepted agent, one sentence each: nothing without keys of a recorded previous owner. `refusal`: why it cannot be claimed now. Absent before the accept and from an older daemon. */
  claim?: { changes: string[]; refusal?: string }
  messaging: { mode: string }
  network: {
    wsConnections: { url: string; did?: string; id: string }[]
    serving: { routeCount: number } | null
    adapters: string[]
    /** The network limit, when the agent has one. */
    limit?: NetworkRule
  }
  security: {
    tableProtections: { table: string; protection: 'append_only' | 'authorized' }[]
  }
  /**
   * Whether this install can run the agent's configured model. Attached by
   * the Studio FILE_CHECK_REVIEW handler (probing needs app settings +
   * async credential tests); absent on daemon-built summaries.
   */
  provider?: {
    /** Provider id the agent's model config names. */
    configuredId: string
    /** Type of the matching embedded config.providers entry, when present. */
    configuredType?: string
    modelId: string
    /** 'missing' = no local provider matches by id or embedded type; 'unchecked' = provider checks are turned off. */
    status: 'ok' | 'failed' | 'offline' | 'unconfigured' | 'missing' | 'unchecked'
    /** Local settings.providers id the probe ran against. */
    resolvedLocalId?: string
    /** Providers the open file brings that settings do not list yet: accepting the review adds them. */
    fromFile?: { id: string; name?: string; baseUrl?: string; defaultModel?: string }[]
  }
  /**
   * True when accept/claim will move the file into the managed agents folder
   * (its directory is not under any tracked directory). Attached by the
   * Studio FILE_CHECK_REVIEW handler; absent on daemon-built summaries.
   */
  willRelocate?: boolean
  /** Display-friendly destination (home shortened to '~'); set only when willRelocate is true. */
  relocateTo?: string
}

// --- Token usage tracking ---

export interface TokenUsageData {
  [date: string]: {
    [provider: string]: {
      [model: string]: {
        input: number
        output: number
        // Additive extras — absent in files written before they existed
        cache_read?: number
        cache_write?: number
        reasoning?: number
        cost_usd?: number
      }
    }
  }
}

/**
 * Home dashboard data is split into independent slices so each tile can
 * render as its slice resolves. The renderer fires all four IPCs in
 * parallel and tracks per-slice loading state.
 */

/**
 * Slice 1 — instant counts derived from settings/services in memory.
 * Cheap to compute; should resolve in well under 50ms.
 */
export interface DashboardQuickStats {
  providers: { total: number }
  mcp: { configured: number }
  adapters: { configured: number; types: string[] }
  packages: { total: number }
  hostAccess: { enabledGlobally: boolean }
  tokens: {
    today: { input: number; output: number }
    allTime: { input: number; output: number }
    topModel: { provider: string; model: string; total: number } | null
  }
}

/**
 * Slice 2 — provider connection tests. May involve network round-trips
 * per provider; session-cached in main.
 */
export interface DashboardProviderTests {
  /** Tested successfully. */
  ok: number
  /** The server answered with an error (4xx / 5xx). */
  failed: number
  /** No response (refused / timeout / DNS): typically a local server that is not running. */
  offline: number
  /** Missing credentials and therefore not tested. */
  unconfigured: number
}

/**
 * Slice 3 — podman container probe. Shells out to podman, so medium-latency.
 */
export interface DashboardContainers {
  total: number
  running: number
  /** True when podman is not installed/unavailable — lets the dashboard back off polling. */
  unavailable?: boolean
}

/**
 * Slice 4 — readonly peek across every tracked .adf file. Latency scales
 * with number of tracked files; the slowest slice at scale.
 */
export interface DashboardAgentStats {
  /** Total tracked .adf files (each file = one agent). */
  total: number
  /** Agents with `autostart === true`. */
  autostart: number
  /** Agents with `autonomous === true`. */
  autonomous: number
  /** Agents with `compute.host_access === true`. */
  hostAccessAgents: number
}

// --- In-app updates ---

/**
 * What the status-bar update badge renders. Main owns the state machine
 * (electron-updater events) and pushes every transition over
 * IPC.APP_UPDATE_STATE; the renderer never infers state on its own.
 * `idle` covers "no update", "not checked yet", and "not a packaged build".
 */
export type AppUpdateState =
  | { status: 'idle' }
  /** `notes`: the release text the update feed carries for that version (GitHub release body, HTML), if any. */
  | { status: 'available'; version: string; notes?: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string }
  | { status: 'installing'; version: string }
  | { status: 'error'; message: string; version?: string }

/**
 * What a check the user asked for found. The background check stays silent on
 * failure; this one answers, because someone is waiting on it.
 * `version` is the running version for `up-to-date`, the new one otherwise.
 */
export type AppUpdateCheckResult =
  | { outcome: 'up-to-date'; version: string }
  | { outcome: 'available'; version: string }
  /** A download or restart is already under way; the status bar shows it. */
  | { outcome: 'in-progress'; version: string }
  /** Not a packaged build (`npm run dev`), which never checks. */
  | { outcome: 'unsupported' }
  | { outcome: 'failed'; message: string }

/** Result of the Settings → Privacy spell-check dictionary download (Linux only). */
export type SpellcheckDownloadResult =
  | { outcome: 'downloaded'; languages: string[] }
  | { outcome: 'failed'; message: string }
  | { outcome: 'unsupported' }

/**
 * Coarse-grained "this data changed" signal, emitted after inbox/outbox rows,
 * SQL tables, workspace files (create, write, delete, rename) or task rows
 * mutate. Owned by the workspace (like WorkspaceFileChange) so every write
 * path — tools, lambdas, mesh delivery, adapters, Studio IPC — funnels through
 * one reliable notification point. Consumers refetch; no payload is carried.
 */
export type WorkspaceDataScope = 'inbox' | 'outbox' | 'tables' | 'files' | 'tasks'
