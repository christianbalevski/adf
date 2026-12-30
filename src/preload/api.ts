import type { NetworkRule } from '../shared/utils/agent-network'
import type { OwnerCommandResult } from '../shared/types/owner-command.types'
import type { AskAnswer } from '../shared/utils/ask-form'
import type { QueueHandoverEntry, AppUpdateState, AppUpdateCheckResult, SpellcheckDownloadResult, FileOperationResult, AgentStatusResult, AgentExecutionEvent, AppSettings, TrackedDirEntry, MeshStatusResult, MeshEvent, MeshDebugInfo, FleetPendingInteraction, NotificationsSnapshot, FleetStatusResult, FleetMessageResult, FleetStateResult, FleetSettableState, FleetBurnResult, BackgroundAgentStatus, RendererBackgroundAgentEvent, TokenUsageData, ContextBreakdown, McpServerStatusEvent, McpCredentialFileInfo, McpRegistrationTestResult, McpRegistryGetResult, AdapterStatusEvent, AdapterCredentialFileInfo, ProviderCredentialFileInfo, AgentProviderKeySource, AgentConfigSummary, DashboardQuickStats, DashboardProviderTests, DashboardContainers, DashboardAgentStats, AgentRegistryGetResult, AgentRegistryBringHomeResult,
  QuickCreateResult, IdentityDraft, FileSharePrepareResult, ShareContents, NotificationHistoryPage,
  AgentTemplateListResult,
  AgentTemplateContents,
  ShippedTemplateId,
  WorkspaceDataScope,
  EmergencyStopResult,
  EmergencyStopStatus
} from '../shared/types/ipc.types'
import type { SubscriptionUsageHistoryRequest, SubscriptionUsageSample, SubscriptionUsageState } from '../shared/types/subscription-usage.types'
import type { AgentConfig, AdfLogEntry, McpToolInfo, McpServerState, McpInstalledPackage, McpInstallProgress, McpServerLogEntry, LoopTokenUsage, ContextBaseline } from '../shared/types/adf-v02.types'
import type { AdapterState, AdapterAgentStatus, AdapterLogEntry, AdapterInstallProgress, AdapterStatus } from '../shared/types/channel-adapter.types'
import type { ChatHistory, ChatHistoryEntry, Inbox, InboxMessage, InboxQuery, OutboxQuery, RendererOutboxMessage } from '../shared/types/adf.types'
import type { ContentBlock, ProviderModelCatalog } from '../shared/types/provider.types'
import type { ResourceConflict, ResourceWriter } from '../shared/types/resource-revision.types'
import type { ModelNotInEffect } from '../shared/utils/model-not-in-effect'
import type { BrowserSessionEvent, BrowserSessionInfo, ComputeSetupResult, ContainerPhaseEvent, ExecutionTargetProbeResult, ExecutionTarget } from '../shared/types/compute.types'
import type { DiscoveredSkillSource, SkillCatalogEntry } from '../shared/schemas/skills-catalog.schema'
import type { ManifestImport } from '../shared/utils/skill-import'
import type { InternalFileBatchInput, InternalFileBatchResult } from '../shared/types/file-batch.types'
import type { SecretStorageView } from '../shared/types/secret-storage.types'
import type { OrbitalCacheRequest } from '../shared/utils/orbital-cache-key'
import type { AgentActivity, AgentVitals } from '../shared/types/agent-vitals.types'
import type { BackendSettingsPatch, BackendSettingsSaveResult, BackendSettingsView, RemoteBrowseResult, RemotePickAnswer, RemotePickRequest, RemoteMkdirResult } from '../shared/types/backend.types'
import type { NetworkConsentResult, NetworkNotice, NetworkStatusView, RemoteAccessChange, RemoteAccessResult, RemoteAccessView, RemoteDeviceAddResult, RemoteDiscoveryUpdate, RemoteShareResult, RemotePairStartRequest, RemotePairState } from '../shared/types/remote-access-ipc.types'
import type { ConnectionAddRequest, ConnectionResult, ConnectionsView, RuntimesMoved } from '../shared/types/connection.types'

/** Claude sign-in as reported by the user's Claude Code install (mirrors main's ClaudeAuthStatus). */
export interface ClaudeAuthStatusView {
  authenticated: boolean
  installed: boolean
  installUrl?: string
  version?: string
  minVersion?: string
  updateRequired?: boolean
  email?: string
  plan?: string
  flowPending?: boolean
  flowUrl?: string
  flowError?: string
}

/** How `localModels` rejects: `message` is the sentence to show, also as String(failure). */
export interface LocalModelsFailure {
  message: string
  /** A LocalModelsErrorCode, or the daemon's code for a refused request. */
  code?: string
  toString(): string
}

/** The answer of the LOCAL_MODELS_CALL channel; `adfApi.localModels` returns `result` or throws the failure. */
export type LocalModelsAnswer = { ok: true; result: unknown } | { ok: false; error: string; code?: string }

export interface AdfApi {
  // App
  getAppVersion: () => Promise<string>
  /** Put `count` on the Dock icon; 0 clears it. Nothing is shown on Windows. */
  setBadgeCount: (count: number) => Promise<void>

  // File operations
  openFile: (filePath?: string) => Promise<FileOperationResult>
  saveFile: () => Promise<FileOperationResult>
  createFile: (name: string) => Promise<FileOperationResult>
  /** New agent in the agents folder under a generated name; no dialog. Opens it like createFile. `providerId` picks its provider (else the app default). */
  createQuickAgent: (options?: { providerId?: string; modelId?: string; folder?: string; name?: string; templateId?: string; identityDraftId?: string }) => Promise<QuickCreateResult>
  /** Mint an identity ahead of an agent; pass draftId to createQuickAgent to adopt it. */
  mintIdentityDraft: () => Promise<IdentityDraft>
  /** Forget a draft minted with mintIdentityDraft. */
  discardIdentityDraft: (draftId: string) => Promise<boolean>
  /** The default folder for new agents (agentsFolder setting, else Documents/adf-agents). */
  getDefaultAgentsFolder: () => Promise<{ path: string }>
  closeFile: () => Promise<FileOperationResult>
  /** The open file's agent view is shown; false while Studio shows Home. */
  setFileVisible: (visible: boolean) => Promise<void>
  deleteFile: (filePath: string) => Promise<FileOperationResult>
  listTables: (filePath: string) => Promise<{ tables: Array<{ name: string; row_count: number }>; error?: string }>
  cloneFile: (filePath: string, selectedTables: string[]) => Promise<FileOperationResult>
  renameFile: (filePath: string, newName: string) => Promise<FileOperationResult>
  /** Fired when an .adf file was renamed on disk (including deferred renames applied after an agent stops). */
  onFileRenamed: (callback: (event: { oldPath: string; newPath: string }) => void) => () => void
  /** Main's current session — what file (if any) is open in the main process and whether its foreground agent is running. Used by a fresh renderer to resync after a reload. */
  /** `runtimeId`: the runtime of the main window's open file when it is not This computer (multi-runtime.md §4.3). */
  getCurrentFile: () => Promise<{ filePath: string | null; agentRunning: boolean; runtimeId?: string }>
  /** Open the OS file manager with `filePath` selected (Explorer / Finder / xdg default). */
  revealInFolder: (filePath: string) => Promise<void>

  // Document content
  /** `revision` (W3-F): what a save of this content passes as `baseRevision`. */
  getDocument: () => Promise<{ content: string; revision?: number }>
  /**
   * W3-F: with `baseRevision`, the save is refused when the document changed
   * since that revision (`success: false` with `conflict`: who changed it and
   * its text now); without, it replaces whatever is there.
   */
  setDocument: (content: string, opts?: { baseRevision?: number }) => Promise<{ success: boolean; revision?: number; error?: string; conflict?: ResourceConflict }>
  getAgentConfig: () => Promise<AgentConfig | null>
  /** W3-F: the config, the revision a save over it passes as `baseRevision`, and the loops that do not run their saved model (null config: no file open). */
  getAgentConfigWithRevision: () => Promise<{ config: AgentConfig | null; revision?: number; modelNotInEffect?: ModelNotInEffect[] }>
  /** W3-F: `baseRevision` as setDocument; a refusal's `conflict.config` is the config now. */
  setAgentConfig: (config: unknown, opts?: { baseRevision?: number }) => Promise<{ success: boolean; revision?: number; modelNotInEffect?: ModelNotInEffect[]; error?: string; conflict?: ResourceConflict }>
  /**
   * The runtime changed the open agent's config on its own — `sys_update_config`,
   * `loop_manage` (inner loops added/removed), or any other write that goes
   * through the assembled agent's config choke point. Never fires for this
   * window's own `setAgentConfig` save, so subscribers can apply the payload
   * directly. `filePath` identifies the agent the config belongs to.
   */
  onAgentConfigChanged: (callback: (data: { filePath: string; config: AgentConfig; revision?: number; writer?: ResourceWriter | null; modelNotInEffect?: ModelNotInEffect[] }) => void) => () => void
  /** `loop` selects which loop's stream to read; omitted/'main' = the host loop. */
  getChat: (loop?: string) => Promise<{ chatHistory: ChatHistory | null }>
  getChatOlder: (beforeSeq: number, limit?: number, loop?: string) => Promise<{ uiLog: ChatHistoryEntry[]; earlierCount: number }>
  /**
   * Archived history of one loop (rows compactions and clears moved into
   * adf_audit): a page older than `cursor`, or with a null cursor older than
   * the live head. Pass the returned `cursor` back for the next page. `peek`
   * only answers `hasMore`. `error` is set when the read failed.
   */
  getChatArchived: (cursor: string | null, loop?: string, peek?: boolean) => Promise<{ uiLog: ChatHistoryEntry[]; cursor: string | null; hasMore: boolean; unreadable: number; error?: string }>
  setChat: (chatHistory: ChatHistory) => Promise<{ success: boolean }>
  clearChat: (loop?: string) => Promise<{ success: boolean }>
  getInbox: (query?: InboxQuery) => Promise<{ inbox: Inbox | null }>
  /** One message with its `original_message`; null when it is gone. */
  getInboxMessage: (id: string) => Promise<{ message: InboxMessage | null }>
  clearInbox: () => Promise<{ success: boolean }>
  getOutbox: (query?: OutboxQuery) => Promise<{ outbox: { messages: RendererOutboxMessage[]; count?: number; hasMore?: boolean } | null }>
  getBatch: () => Promise<{
    document: string
    agentConfig: AgentConfig | null
    /** W3-F: the revisions the config panel and the document tab save over. */
    configRevision?: number
    documentRevision?: number
    modelNotInEffect?: ModelNotInEffect[]
    chat: ChatHistory | null
    statusText?: string
    /** Newest assistant row's billing breakdown (breakdown modal). */
    lastTokens?: LoopTokenUsage
    /** Persisted context-size baseline (status-bar gauge); null on files that predate it. */
    contextBaseline?: ContextBaseline | null
  }>
  /**
   * The batch minus the loop — document, config and status text only. For
   * callers that refresh the header after a turn or a meta write and would
   * otherwise pay for 200 parsed loop rows they discard.
   */
  getHeader: () => Promise<{
    document: string
    agentConfig: AgentConfig | null
    statusText: string
  }>

  // Agent runtime
  /** `code` names a failure the renderer can resolve in place: 'provider_missing' (the model's provider is not on this install) or 'provider_unconfigured' (it is, but has no key); 'kill_in_progress': a Kill is still stopping agents. */
  /** `loopStates`: side-loop display states, on a re-attach of a running agent. */
  startAgent: (filePath?: string, hasUserMessage?: boolean) => Promise<{ success: boolean; sessionId?: string; error?: string; agentState?: string; recoveryAt?: number; loopStates?: Record<string, string>; loopRecoveryAt?: Record<string, number>; code?: 'provider_missing' | 'provider_unconfigured' | 'kill_in_progress' }>
  /**
   * Re-attach the open file's agent that ran when it was opened: never a
   * start. `code: 'not_running'` when it no longer runs (a Kill stopped it).
   */
  reattachAgent: (filePath?: string) => Promise<{ success: boolean; sessionId?: string; error?: string; agentState?: string; recoveryAt?: number; loopStates?: Record<string, string>; loopRecoveryAt?: Record<string, number>; code?: 'not_running' | 'kill_in_progress' }>
  stopAgent: () => Promise<{ success: boolean }>
  /** `loop` routes the turn to that loop's executor; omitted/'main' = the host loop. */
  /**
   * `accepted` (daemon mode): the daemon took the message, but its turn's end
   * never reached Studio (connection lost, daemon exited, wait timed out). The
   * message is delivered; `error` says what is unknown. Never resend it.
   * `code: 'daemon_exited'`: the daemon's process exited before the turn
   * ended, so the turn never finished.
   */
  invokeAgent: (userMessage?: string, filePath?: string, content?: ContentBlock[], loop?: string) => Promise<{ success: boolean; error?: string; accepted?: boolean; code?: 'daemon_exited' }>
  /** Compact the loop now (Studio's `/compact`). Refused while a turn is running. */
  runAgentCommand: (args: { filePath?: string; loop?: string; name: string; args: string; authorize: boolean; requestId?: string }) => Promise<({ success: true } & OwnerCommandResult) | { success: false; error: string; code?: string }>
  compactLoop: () => Promise<{ success: boolean; error?: string }>
  /**
   * End the running turn of one loop (default main) of the agent at
   * `filePath` (default the open one); the agent stays on. `interrupted`
   * false: no turn was running. The loop shows "Turn interrupted".
   */
  interruptTurn: (filePath?: string, loop?: string) => Promise<{ success: boolean; interrupted?: boolean; error?: string }>
  /** `mediaFor`: also answer that loop's effective media (the composer's attachment gate). */
  getAgentStatus: (opts?: { mediaFor?: string }) => Promise<AgentStatusResult>
  respondToolApproval: (requestId: string, approved: boolean, feedback?: string) => Promise<{ success: boolean; error?: string }>
  alwaysApproveTool: (requestId: string, toolName: string) => Promise<{ success: boolean; error?: string }>
  /** Approve all pending gated (restricted) tool approvals at once; protection overrides are excluded server-side. */
  approveAllGatedTools: () => Promise<{ success: boolean; approved?: number; skippedProtection?: number; error?: string }>
  /** One answer per question, `null` = skipped. */
  respondAsk: (requestId: string, answers: AskAnswer[]) => Promise<{ success: boolean; error?: string }>
  respondSuspend: (resume: boolean) => Promise<{ success: boolean }>

  // Global HIL notifications menu — pending approvals AND asks across every
  // agent and inner loop, foreground and background, plus the recently
  // resolved tail the menu greys out under them.
  listPendingNotifications: () => Promise<NotificationsSnapshot>
  clearNotificationHistory: () => Promise<{ success: boolean; error?: string }>
  getNotificationHistory: (before?: number) => Promise<NotificationHistoryPage>
  /** Approvals only; routes into the emitting executor's own resolveApproval (the in-chat card's path). Asks are refused — they need a typed answer. */
  resolvePendingApproval: (filePath: string, approvalId: string, approved: boolean, feedback?: string) => Promise<{ success: boolean; error?: string }>
  /** Full snapshot on every change — replace local state, do not merge. */
  onPendingNotificationsChanged: (callback: (snapshot: NotificationsSnapshot) => void) => () => void
  /** B8: fetch one pending approval's raw tool input on demand (the broadcast snapshot omits it to stay lean). Returns undefined once the entry has resolved/timed out. */
  getApprovalInput: (filePath: string, approvalId: string) => Promise<unknown>
  /** B19: a clicked OS notification — open that agent (filePath present) or the bell panel (absent). Returns an unsubscribe. */
  onApprovalReveal: (callback: (payload: { filePath?: string; notificationId?: string }) => void) => () => void
  getPendingApprovalReveal: () => Promise<{ filePath?: string; notificationId?: string } | null>

  // Models
  listModels: (provider: string, filePath?: string, opts?: { refresh?: boolean }) => Promise<ProviderModelCatalog>

  // Events
  onAgentEvent: (callback: (event: AgentExecutionEvent) => void) => () => void

  // Settings
  getSettings: () => Promise<AppSettings>
  setSettings: (settings: Record<string, unknown>) => Promise<{ success: boolean }>
  // Agent templates (.adf files in <userData>/templates)
  /** Every template, the folder path and the effective default. Seeds the shipped three on first call. */
  listTemplates: () => Promise<AgentTemplateListResult>
  /** Fires after the folder changes on disk (drop-in, delete, edit); re-list on it. */
  onTemplatesChanged: (callback: () => void) => () => void
  templatesMigrationSeen: () => Promise<void>
  /** New template: blank from the code defaults, or a duplicate of `fromId`. `name` becomes the file stem. */
  createTemplate: (args: { name: string; fromId?: string }) => Promise<{ success: boolean; id?: string; error?: string }>
  /** Moves the file to the trash. A shipped template comes back with `resetShippedTemplate`. */
  deleteTemplate: (id: string) => Promise<{ success: boolean; error?: string }>
  resetShippedTemplate: (id: ShippedTemplateId) => Promise<{ success: boolean; error?: string }>
  revealTemplate: (id: string) => Promise<void>
  setDefaultTemplate: (id: string) => Promise<{ success: boolean; error?: string }>
  /**
   * Renames the file stem AND the agent name inside it; returns the new id.
   * Settings that pointed at the old id (default, child template) follow it.
   */
  renameTemplate: (args: { id: string; name: string }) => Promise<{ success: boolean; id?: string; error?: string }>
  /** Template-level notes (not the agent's description); an empty string clears a field. */
  setTemplateMeta: (args: { id: string; description?: string; warning?: string }) => Promise<{ success: boolean; error?: string }>
  getTemplateContents: (id: string) => Promise<{ success: boolean; contents?: AgentTemplateContents; error?: string }>
  setTemplateConfig: (args: { id: string; config: AgentConfig }) => Promise<{ success: boolean; error?: string }>
  /** Writes one seed file (README.md, mind.md, soul.md) or any other VFS text file. */
  setTemplateFile: (args: { id: string; path: string; content: string }) => Promise<{ success: boolean; error?: string }>
  /** Native picker; copies the chosen host files into the template's VFS at their basenames. */
  addTemplateFiles: (id: string) => Promise<{ success: boolean; added?: string[]; error?: string }>
  removeTemplateFile: (args: { id: string; path: string }) => Promise<{ success: boolean; error?: string }>
  /** Same summary shape as `checkAgentReview`, computed for the template file without opening it as the current agent. */
  checkTemplateReview: (id: string) => Promise<{ needsReview: boolean; configSummary?: AgentConfigSummary }>
  /** Claims the template file for the owner (fresh identity, credentials adopted or dropped). Instances need no claim. */
  acceptTemplateReview: (args: { id: string; digest: string | undefined; password?: string }) => Promise<{ success: boolean; error?: string }>
  /** Whole-window zoom (1 = 100%). Menu zoomIn/zoomOut layer on top of it. */
  setZoomFactor: (factor: number) => void

  // Stream bindings that run a program on the runtime's computer
  listHostBindings: (args?: { agent?: string; environment?: boolean }) => Promise<import('../shared/types/host-bindings.types').HostBindingList>
  setHostBinding: (change: import('../shared/types/host-bindings.types').HostBindingChange) => Promise<{ success: boolean; error?: string }>

  // Local models
  /** One operation of the runtime's local models. A refusal rejects with a LocalModelsFailure: `message` is the sentence to show, `code` the reason. */
  localModels: import('../shared/types/local-models.types').LocalModelsCall

  // Agents that use an MCP server of the runtime's settings
  listMcpAccess: (args?: { agent?: string }) => Promise<import('../shared/types/mcp-access.types').McpAccessList>
  setMcpAccess: (change: import('../shared/types/mcp-access.types').McpAccessChange) => Promise<{ success: boolean; error?: string }>

  // Compute environment
  computeStatus: () => Promise<{ privateByDefault?: boolean; status: string; activeAgents: string[]; error?: string }>
  computeInit: () => Promise<{ success: boolean; error?: string }>
  computeStop: () => Promise<{ success: boolean; error?: string }>
  computeDestroy: () => Promise<{ success: boolean; error?: string }>
  computeListContainers: (inventory?: boolean) => Promise<import('../shared/types/compute.types').ComputeInventory>
  computeStopContainer: (args: { name: string }) => Promise<{ success: boolean; error?: string }>
  computeStartContainer: (args: { name: string }) => Promise<{ success: boolean; error?: string }>
  computeDestroyContainer: (args: { name: string }) => Promise<{ success: boolean; error?: string }>
  computeRebuildContainer: (args: { name: string }) => Promise<{ success: boolean; recreated?: boolean; error?: string }>
  computeSetup: (args: { step: 'install' | 'machine_init' | 'machine_start' | 'check'; installCommand?: string }) => Promise<ComputeSetupResult>
  computeContainerDetail: (args: { name: string; tab?: import('../shared/types/compute.types').ComputeTabName }) => Promise<Record<string, unknown>>
  computeExecLog: (args: { name?: string }) => Promise<{ entries: unknown[] }>
  /** Rejects with the reason when the owner may not enter this limit. */
  computeCheckNetwork: (rule: NetworkRule) => Promise<unknown>
  computeTestExecutionTarget: (target: ExecutionTarget) => Promise<ExecutionTargetProbeResult>
  onBrowserSession: (callback: (event: BrowserSessionEvent) => void) => () => void
  getBrowserSessionInfo: (args: { agentName: string; agentId: string }) => Promise<BrowserSessionInfo>
  onContainerPhase: (callback: (event: ContainerPhaseEvent) => void) => () => void

  // Tracked directories
  getTrackedDirectories: () => Promise<{ directories: string[] }>
  addTrackedDirectory: () => Promise<{ directories: string[] }>
  removeTrackedDirectory: (dirPath: string) => Promise<{ directories: string[] }>
  scanTrackedDirectory: (dirPath: string) => Promise<{ files: TrackedDirEntry[] }>
  onTrackedDirsChanged: (callback: (event: { dirPath: string }) => void) => () => void

  // Mesh (inter-agent messaging)
  enableMesh: () => Promise<{ success: boolean; error?: string }>
  disableMesh: () => Promise<{ success: boolean; error?: string }>
  getMeshStatus: () => Promise<MeshStatusResult>
  getMeshFleetStatus: () => Promise<FleetStatusResult>
  /** Overview card vitals for one agent. `force` skips the main-process cache (use after turn_complete). */
  getAgentVitals: (filePath: string, opts?: { force?: boolean }) => Promise<AgentVitals>
  /** Overview's lower sections: next wakes, 14-day activity, contents. */
  getAgentActivity: (filePath: string, opts?: { force?: boolean }) => Promise<AgentActivity>
  getMeshTokenBurn: () => Promise<FleetBurnResult>
  onMeshEvent: (callback: (event: MeshEvent) => void) => () => void
  getMeshDebug: () => Promise<MeshDebugInfo>
  /**
   * The fleet map's whole 5s poll in one round-trip: mesh debug, fleet status,
   * token burn, adapter status and discovered peers. Each slice is produced by
   * the same handler body the individual channels use.
   *
   * `sinceSeq` is the mesh message-log cursor — pass back the previous
   * response's `debug.logSeq` and only newer bus entries come down (the
   * response then carries `logIncremental: true`). Omit it (or pass 0) for the
   * full log.
   */
  getMeshMapPoll: (sinceSeq?: number) => Promise<{
    debug: MeshDebugInfo | null
    fleet: FleetStatusResult
    burn: FleetBurnResult | null
    adapters: { adapters: AdapterState[]; perAgent?: AdapterAgentStatus[] }
    peers: unknown[]
  }>
  getMeshServerStatus: () => Promise<{ running: boolean; port: number; host: string; lanAddresses?: string[]; warning?: string }>
  restartMeshServer: () => Promise<{ success: boolean; running?: boolean; port?: number; host?: string; error?: string }>
  startMeshServer: () => Promise<{ success: boolean; running?: boolean; port?: number; host?: string; error?: string }>
  stopMeshServer: () => Promise<{ success: boolean; running?: boolean; port?: number; host?: string; error?: string }>
  getMeshServerLanIps: () => Promise<{ hostname: string; addresses: Array<{ iface: string; address: string; family: 'IPv4' | 'IPv6'; mac: string }> }>
  getDiscoveredRuntimes: (force?: boolean) => Promise<Array<{
    runtime_id: string
    runtime_did?: string
    proto: string
    directory_path: string
    host: string
    port: number
    url: string
    first_seen: number
    last_seen: number
    agent_count?: number
    source?: 'mdns' | 'tailnet' | 'manual'
    /** Full trust-decorated cards from the peer's /agents (undefined = unreachable) */
    agents?: import('../shared/types/ipc.types').RemotePeerAgent[]
  }>>
  /** Fetch a remote agent's shared file from <baseUrl>/<path> (main-side; mesh server sends no CORS) */
  getPeerSharedFile: (baseUrl: string, filePath: string) => Promise<
    | { ok: true; mime: string; size: number; binary: boolean; content: string }
    | { ok: false; error: string }
  >
  /** Probe a remote agent's health endpoint (main-side; mesh server sends no CORS) */
  getPeerAgentHealth: (healthUrl: string) => Promise<
    | { ok: true; status?: string; state?: string }
    | { ok: false; error: string }
  >
  /** Inspect LAN-reachability preconditions: server binding + inbound firewall rule (read-only; never adds a rule). */
  checkLanFirewall: () => Promise<{
    platform: string
    supported: boolean
    ruleConfigured: boolean | null
    reachable: boolean | null
    lanIp: string | null
    detail: string
    /** The exact commands that add the rules, for the user to run in an elevated shell; Studio never runs them. */
    commands: string[]
    port: number
    serverLanBound: boolean
    verified: boolean
  }>
  getMeshRecentTools: () => Promise<Record<string, { name: string; args?: string; isError?: boolean; timestamp: number }[]>>
  getMeshPendingInteractions: () => Promise<FleetPendingInteraction[]>
  messageFleetAgents: (filePaths: string[], content: string) => Promise<FleetMessageResult>
  setFleetAgentState: (filePaths: string[], state: FleetSettableState) => Promise<FleetStateResult>
  foundFleetAgent: (dir: string, name: string, newRoot?: boolean) => Promise<{ success: boolean; filePath?: string; error?: string }>

  // Background agents
  /** `code` is set when the failure is fixable from the UI: 'provider_missing' | 'provider_unconfigured'. */
  startBackgroundAgent: (filePath: string) => Promise<{ success: boolean; error?: string; code?: string }>
  getBackgroundAgentStatus: () => Promise<{ agents: BackgroundAgentStatus[]; starting?: string[] }>
  stopBackgroundAgent: (filePath: string) => Promise<{ success: boolean }>
  /** Batched — the main process coalesces ~50ms of background agent events per send. */
  onBackgroundAgentEvents: (callback: (events: RendererBackgroundAgentEvent[]) => void) => () => void
  respondBackgroundAgentAsk: (filePath: string, requestId: string, answers: AskAnswer[]) => Promise<{ success: boolean; error?: string }>
  respondBackgroundAgentToolApproval: (filePath: string, requestId: string, approved: boolean, feedback?: string) => Promise<{ success: boolean; error?: string }>
  alwaysApproveBackgroundAgentTool: (filePath: string, requestId: string, toolName: string) => Promise<{ success: boolean; error?: string }>

  // Directory bulk operations
  startAllInDirectory: (dirPath: string) => Promise<{ success: boolean; error?: string }>
  stopAllInDirectory: (dirPath: string) => Promise<{ success: boolean; error?: string }>

  // Tools
  getToolDescriptions: () => Promise<Record<string, unknown>>

  // Token usage tracking
  getTokenUsage: () => Promise<TokenUsageData>
  clearTokenUsage: () => Promise<{ success: boolean }>
  /** Save the raw token-usage JSON to a user-picked file via the OS save dialog. */
  saveTokenUsageExport: (json: string) => Promise<{ success: boolean; path?: string }>

  // Subscription usage: quota left on signed-in subscriptions (Claude, ChatGPT, Grok)
  getSubscriptionUsage: () => Promise<SubscriptionUsageState>
  /**
   * Re-reads sign-ins and runs the probes that exist (ChatGPT, Grok), subject to throttle/backoff; resolves with the
   * current state either way. `auto`: not a click, so the runtime's providerChecksEnabled opt-out applies.
   */
  refreshSubscriptionUsage: (opts?: { auto?: boolean }) => Promise<SubscriptionUsageState>
  getSubscriptionUsageHistory: (req?: SubscriptionUsageHistoryRequest) => Promise<SubscriptionUsageSample[]>
  /** Full state after every snapshot change. */
  onSubscriptionUsageChanged: (callback: (state: SubscriptionUsageState) => void) => () => void
  countTokens: (text: string, provider?: string, model?: string) => Promise<{ count: number }>
  countTokensBatch: (texts: string[], provider?: string, model?: string) => Promise<{ counts: number[] }>
  /** Per-request context token breakdown for one loop's running executor (foreground or background). `loop` defaults to `main`; null when that loop isn't running. */
  getContextBreakdown: (filePath: string, loop?: string) => Promise<ContextBreakdown | null>

  // Home dashboard — independent slices loaded in parallel
  getDashboardQuickStats: () => Promise<DashboardQuickStats>
  getDashboardProviderTests: () => Promise<DashboardProviderTests>
  /** Test a single provider's connection; `force` busts the session cache. */
  testProvider: (providerId: string, force?: boolean) => Promise<{ status: 'ok' | 'failed' | 'offline' | 'unconfigured' | 'unknown' }>
  getDashboardContainers: () => Promise<DashboardContainers>
  getDashboardAgentStats: () => Promise<DashboardAgentStats>

  // Timers
  getTimers: () => Promise<{ timers: Array<{
    id: number
    schedule: import('../shared/types/adf-v02.types').TimerSchedule
    next_wake_at: number
    payload?: string
    scope: string[]
    lambda?: string
    warm?: boolean
    run_count: number
    created_at: number
    last_fired_at?: number
  }> }>
  addTimer: (args: {
    mode: 'once_at' | 'once_delay' | 'interval' | 'cron'
    at?: number
    delay_ms?: number
    every_ms?: number
    start_at?: number
    end_at?: number
    max_runs?: number
    cron?: string
    scope: string[]
    lambda?: string
    warm?: boolean
    payload?: string
    /** Cognition stream the wake dispatches to. Absent = main. Create-only. */
    loop?: string
  }) => Promise<{ success: boolean; id?: number; error?: string }>
  updateTimer: (args: {
    id: number
    mode: 'once_at' | 'once_delay' | 'interval' | 'cron'
    at?: number
    delay_ms?: number
    every_ms?: number
    start_at?: number
    end_at?: number
    max_runs?: number
    cron?: string
    scope: string[]
    lambda?: string
    warm?: boolean
    payload?: string
    locked?: boolean
  }) => Promise<{ success: boolean; error?: string }>
  deleteTimer: (id: number) => Promise<{ success: boolean }>

  // Internal files
  getInternalFiles: () => Promise<{ files: Array<{ path: string; size: number; mime_type?: string; protection: 'read_only' | 'no_delete' | 'none'; authorized: boolean; created_at: string; updated_at: string }> }>
  uploadFile: (path: string, data: Uint8Array, mimeType?: string, options?: { unique?: boolean }) => Promise<{ success: boolean; path?: string }>
  importPaths: (hostPaths: string[]) => Promise<{ success: boolean; count: number }>
  pickAndImport: () => Promise<{ success: boolean; count: number }>
  deleteInternalFile: (path: string) => Promise<{ success: boolean }>
  renameInternalFile: (oldPath: string, newPath: string) => Promise<{ success: boolean; error?: string }>
  renameFolder: (oldPrefix: string, newPrefix: string) => Promise<{ success: boolean; count: number }>
  setFileProtection: (path: string, protection: 'read_only' | 'no_delete' | 'none') => Promise<{ success: boolean }>
  setFileAuthorized: (path: string, authorized: boolean) => Promise<{ success: boolean }>
  /**
   * Text files come back as `content`. A binary file comes back with
   * `binary: true` and empty content unless `binaryContent` is set, in which
   * case `content` is base64 — or stays empty with `tooLarge` when the file is
   * over the inline cap. `size` is the stored byte length. `revisionOnly`
   * sends no content (empty) for any file, only its metadata and `revision`
   * (a daemon that predates it answers without `revision`).
   */
  readInternalFile: (path: string, opts?: { binaryContent?: boolean; revisionOnly?: boolean }) => Promise<{
    content: string | null
    binary: boolean
    mimeType?: string
    size?: number
    tooLarge?: boolean
    /** W3-F: the file's revision, what a write passes as `baseRevision`. */
    revision?: number
  }>
  /** W3-F: `baseRevision` as setDocument; a refusal's `conflict.content` is the file's text now. */
  writeInternalFile: (path: string, content: string, opts?: { baseRevision?: number }) => Promise<{ success: boolean; revision?: number; error?: string; conflict?: ResourceConflict }>
  /**
   * Write several files of the open agent in ONE transaction: all of them or
   * none. `expectFilePath` is the agent the caller means; when another one is
   * open by the time main handles it, nothing is written. Every file carries
   * `mustNotExist` or the `baseRevision` it was read at.
   */
  writeInternalFiles: (expectFilePath: string, files: InternalFileBatchInput[]) => Promise<InternalFileBatchResult>
  downloadInternalFile: (path: string) => Promise<{ success: boolean; error?: string }>

  // Meta
  getAllMeta: () => Promise<{ entries: Array<{ key: string; value: string; protection: 'none' | 'readonly' | 'increment' }> }>
  setMeta: (key: string, value: string, protection?: string) => Promise<{ success: boolean }>
  deleteMeta: (key: string) => Promise<{ success: boolean }>
  setMetaProtection: (key: string, protection: string) => Promise<{ success: boolean }>

  // Local tables
  listLocalTables: () => Promise<{ tables: Array<{ name: string; row_count: number }> }>
  queryLocalTable: (table: string, limit?: number, offset?: number) => Promise<{ columns: string[]; rows: Record<string, unknown>[]; error?: string }>
  dropLocalTable: (table: string) => Promise<{ success: boolean; error?: string }>

  // Logs
  getLogs: (limit?: number) => Promise<{ logs: AdfLogEntry[]; count: number }>
  getLogsAfterId: (afterId: number) => Promise<{ logs: AdfLogEntry[] }>
  clearLogs: () => Promise<{ success: boolean }>

  // Tasks
  getTasks: (limit?: number) => Promise<{ tasks: import('../shared/types/adf-v02.types').TaskEntry[] }>

  // Workspace data-change push (main -> renderer): see WorkspaceDataScope
  onWorkspaceDataChanged: (callback: (data: { scope: WorkspaceDataScope }) => void) => () => void

  // MCP
  probeMcpServer: (args: {
    transport?: 'stdio' | 'http'
    command?: string
    args?: string[]
    url?: string
    name: string
    env?: Record<string, string>
    headers?: Record<string, string>
    headerEnv?: { key: string; value: string }[]
    bearerTokenEnvVar?: string
  }) =>
    Promise<{ success: boolean; error?: string; tools: McpToolInfo[] }>
  testMcpRegistration: (args: {
    registration: import('../shared/types/ipc.types').McpServerRegistration
    credentialFiles?: { path: string; contentB64: string }[]
  }) =>
    Promise<McpRegistrationTestResult>
  installMcpPackage: (args: { package: string; name: string }) =>
    Promise<{ success: boolean; error?: string; installed?: McpInstalledPackage }>
  uninstallMcpPackage: (args: { package: string }) =>
    Promise<{ success: boolean; error?: string }>
  listMcpInstalled: () =>
    Promise<{ packages: McpInstalledPackage[] }>
  getMcpServerStatus: () =>
    Promise<{ servers: McpServerState[] }>
  restartMcpServer: (args: { name: string }) =>
    Promise<{ success: boolean; error?: string }>
  getMcpServerLogs: (args: { name: string }) =>
    Promise<{ logs: McpServerLogEntry[] }>
  getMcpRegistry: () =>
    Promise<McpRegistryGetResult>
  /** Phase 4 HTTP OAuth: clear the app-level sign-in of a remote server (by registration name). */
  mcpOAuthSignOut: (args: { name: string }) =>
    Promise<{ success: boolean; error?: string }>
  /** Phase 4 HTTP OAuth: whether a valid token is stored for a remote server (by registration name, bound to its URL), and whether its client is (hasClient); without a URL, whether a Settings auth server has signed in (undefined: cannot tell; byName marks that answer). */
  mcpOAuthStatus: (args: { name: string; url?: string }) =>
    Promise<{ signedIn?: boolean; hasClient?: boolean; byName?: true }>
  onMcpInstallProgress: (callback: (event: McpInstallProgress) => void) => () => void
  onMcpServerStatusChanged: (callback: (event: McpServerStatusEvent) => void) => () => void

  // Skill catalogs (fetched main-side; the renderer's CSP blocks remote origins)
  /** Fetch and validate a skill catalog document. Never throws — failures come back as { ok: false }. */
  getSkillsCatalog: (url: string) => Promise<
    | { ok: true; entries: SkillCatalogEntry[]; publisher?: string; dropped: number; discovered?: DiscoveredSkillSource }
    | { ok: false; error: string }
  >
  /** Fetch one SKILL.md as text, with how it imports (name, `adf` label, any previewed adjustment). */
  getSkillPackage: (url: string) => Promise<
    | { ok: true; content: string; import: ManifestImport }
    | { ok: false; error: string }
  >
  /** Fetch one package resource as exact bytes (base64), capped at the batch's 8 MiB. */
  getSkillPackageBytes: (url: string) => Promise<
    | { ok: true; contentBase64: string; size: number }
    | { ok: false; error: string }
  >

  // Python MCP packages (uvx)
  installPythonMcpPackage: (args: { package: string; name: string }) =>
    Promise<{ success: boolean; error?: string; installed?: McpInstalledPackage }>
  uninstallPythonMcpPackage: (args: { package: string }) =>
    Promise<{ success: boolean; error?: string }>
  ensurePythonRuntime: () =>
    Promise<{ success: boolean; error?: string; uvAvailable: boolean; pythonAvailable: boolean; uvVersion?: string | null; uvPath?: string }>

  // Sandbox packages
  checkMissingSandboxPackages: (packages: Array<{ name: string; version: string }>) =>
    Promise<{ success: boolean; missing: Array<{ name: string; version: string }>; error?: string }>
  installSandboxPackages: (packages: Array<{ name: string; version: string }>) =>
    Promise<{ success: boolean; results: Record<string, { success: boolean; version?: string; error?: string }> }>
  onSandboxInstallProgress: (callback: (event: { package: string; status: string; progress?: string; error?: string }) => void) => () => void
  listInstalledSandboxPackages: () =>
    Promise<{ packages: Array<{ name: string; version: string; installedAt: number; size_mb: number; installedBy?: string }> }>

  // MCP Credential management (multi-ADF)
  setMcpCredential: (args: { filePath: string; serverName: string; envKey: string; value: string }) =>
    Promise<{ success: boolean; error?: string }>
  getMcpCredentials: (args: { filePath: string; serverName: string }) =>
    Promise<{ credentials: Record<string, string>; error?: string }>
  listMcpCredentialFiles: (args: { serverName: string }) =>
    Promise<{ files: McpCredentialFileInfo[] }>
  attachMcpServer: (args: {
    filePath: string
    serverConfig: {
      name: string
      type?: 'npm' | 'uvx' | 'pip' | 'custom' | 'http'
      npmPackage?: string
      pypiPackage?: string
      command?: string
      args?: string[]
      url?: string
      oauth?: boolean
      envKeys?: string[]
      headers?: { key: string; value: string }[]
      headerEnv?: { key: string; value: string }[]
      bearerTokenEnvVar?: string
      credentialStorage?: 'app' | 'agent'
      runLocation?: 'host' | 'shared'
    }
  }) => Promise<{ success: boolean; alreadyAttached?: boolean; error?: string }>
  detachMcpServer: (args: {
    filePath: string
    serverName: string
  }) => Promise<{ success: boolean; error?: string }>
  pickAdfFile: () =>
    Promise<{ filePath: string | null; fileName?: string }>

  // Channel Adapters
  installAdapterPackage: (args: { package: string }) =>
    Promise<{ success: boolean; error?: string; installed?: McpInstalledPackage }>
  uninstallAdapterPackage: (args: { package: string }) =>
    Promise<{ success: boolean; error?: string }>
  listAdapterInstalled: () =>
    Promise<{ packages: McpInstalledPackage[] }>
  getAdapterStatus: () =>
    Promise<{ adapters: AdapterState[]; perAgent?: AdapterAgentStatus[] }>
  /** `filePath` picks the agent hosting the adapter; omitted = the open agent. */
  restartAdapter: (args: { type: string; filePath?: string }) =>
    Promise<{ success: boolean; error?: string }>
  /** `running` is false when that agent has no adapter manager (it is not running). */
  getAdapterLogs: (args: { type: string; filePath?: string }) =>
    Promise<{ logs: AdapterLogEntry[]; running?: boolean; status?: AdapterStatus; pairingCode?: string }>
  onAdapterInstallProgress: (callback: (event: AdapterInstallProgress) => void) => () => void
  onAdapterStatusChanged: (callback: (event: AdapterStatusEvent) => void) => () => void
  setAdapterCredential: (args: { filePath: string; adapterType: string; envKey: string; value: string }) =>
    Promise<{ success: boolean; error?: string }>
  getAdapterCredentials: (args: { filePath: string; adapterType: string }) =>
    Promise<{ credentials: Record<string, string>; storedKeys?: string[]; error?: string }>
  listAdapterCredentialFiles: (args: { adapterType: string }) =>
    Promise<{ files: AdapterCredentialFileInfo[] }>
  attachAdapter: (args: {
    filePath: string
    adapterType: string
    config: { enabled: boolean; policy?: { dm?: string; groups?: string; allow_from?: string[] }; limits?: { max_attachment_size?: number } }
  }) => Promise<{ success: boolean; alreadyAttached?: boolean; error?: string }>
  detachAdapter: (args: { filePath: string; adapterType: string }) =>
    Promise<{ success: boolean; error?: string }>

  // Provider Credentials (per-ADF)
  setProviderCredential: (args: { filePath: string; providerId: string; value: string }) =>
    Promise<{ success: boolean; error?: string }>
  getProviderCredentials: (args: { filePath: string; providerId: string }) =>
    Promise<{
      credentials: Record<string, string>
      providerConfig?: { defaultModel?: string; params?: { key: string; value: string }[]; requestDelayMs?: number }
      error?: string
    }>
  listProviderCredentialFiles: (args: { providerId: string }) =>
    Promise<{ files: ProviderCredentialFileInfo[] }>
  attachProvider: (args: {
    filePath: string
    provider: { id: string; type: string; name: string; baseUrl: string; preset?: string; defaultModel?: string; params?: { key: string; value: string }[]; requestDelayMs?: number }
  }) => Promise<{ success: boolean; alreadyAttached?: boolean; error?: string }>
  detachProvider: (args: { filePath: string; providerId: string }) =>
    Promise<{ success: boolean; error?: string }>
  /** Where each provider copy on the agent gets its key, by provider id. */
  getAgentProviderKeySources: (args: { filePath: string; providers: { id: string; type: string; baseUrl: string }[] }) =>
    Promise<{ sources: Record<string, AgentProviderKeySource>; error?: string }>

  // Identity / Keystore
  setIdentity: (purpose: string, value: string) => Promise<void>
  getIdentity: (purpose: string) => Promise<string | null>
  deleteIdentity: (purpose: string) => Promise<void>
  deleteIdentityByPrefix: (prefix: string) => Promise<number>
  listIdentityPurposes: (prefix?: string) => Promise<string[]>

  // Identity password & encryption
  checkPassword: () => Promise<{ needsPassword: boolean }>
  /** converted: true = own legacy file was auto-converted on unlock (keys + envelopes provisioned, opens silently; the same password is preserved as a share password). */
  unlockPassword: (password: string) => Promise<{ success: boolean; converted?: boolean; error?: string }>
  /** @deprecated Whole-file password creation is removed — always fails; use a share password. */
  setPassword: (password: string) => Promise<{ success: boolean; error?: string }>
  removePassword: () => Promise<{ success: boolean; error?: string }>
  /** @deprecated Whole-file password re-keying is removed — always fails; remove the password instead. */
  changePassword: (newPassword: string) => Promise<{ success: boolean; error?: string }>
  listIdentityEntries: () => Promise<{ entries: Array<{ purpose: string; encrypted: boolean; code_access: boolean }> }>
  setIdentityCodeAccess: (purpose: string, codeAccess: boolean) => Promise<{ success: boolean }>
  /** `reason`: why no value is shown (key material is never revealed; a remote daemon sends no values). */
  revealIdentity: (purpose: string) => Promise<{ value: string | null; reason?: string }>
  wipeAllIdentity: () => Promise<{ success: boolean }>
  getDid: () => Promise<{ did: string | null }>
  generateIdentityKeys: () => Promise<{ success: boolean; did?: string; error?: string }>

  // Owner identity (app-level, mnemonic-backed)
  getOwnerIdentityStatus: () => Promise<{
    ownerDid: string
    runtimeDid: string
    hasMnemonic: boolean
    mnemonicLocked: boolean
    /** Locked, and the passphrase of the daemon's owner file unlocks it (no keychain; so after each daemon start). */
    passphraseLocked?: boolean
    /** Seed-derived owner whose phrase this install cannot read (e.g. made by the daemon): restore, never mint. */
    restoreRequired: boolean
    backupConfirmed: boolean
    legacyOwnerDids: string[]
    legacyRuntimeDids: string[]
    safeStorageAvailable: boolean
    runtimeDelegation: { issuer: string; subject: string; role: string; issued_at: string; expires_at?: string; scope?: string; signature: string } | null
    runtimeDelegationValid: boolean
  }>
  /** How Studio stores its own secrets in its settings file; null when it holds none (no plain-text choice saved). */
  getStudioSecretStorage: () => Promise<SecretStorageView | null>
  /** Encrypt Studio's plain-text secrets with the keychain and save that choice, in one verified swap. */
  useKeyringForSecrets: () => Promise<{ success: boolean; encrypted?: number; error?: string }>
  revealOwnerMnemonic: () => Promise<{ mnemonic: string | null; reason?: string }>
  confirmOwnerBackup: () => Promise<{ success: boolean }>
  /**
   * `expectedOwnerDid`: restore only that owner (a different phrase is refused, not switched to).
   * `passphrase`: of the daemon's owner file, asked for after `code` passphrase_required (no keychain there).
   */
  importOwnerMnemonic: (mnemonic: string, expectedOwnerDid?: string, passphrase?: string) => Promise<{ success: boolean; ownerDid?: string; restamped?: number; attested?: number; failures?: string[]; error?: string; code?: string }>
  getAgentAttestations: () => Promise<{ attestations: Array<{ issuer: string; subject: string; role: string; issued_at: string; expires_at?: string; scope?: string; signature: string }>; did?: string | null }>
  reissueAgentAttestations: () => Promise<{ success: boolean; attestations?: Array<{ issuer: string; subject: string; role: string; issued_at: string; expires_at?: string; scope?: string; signature: string }>; error?: string }>

  // Envelope keystore (dual-envelope secret protection)
  getEnvelopeStatus: () => Promise<{ success: boolean; identity?: 'absent' | 'unlocked' | 'locked' | 'foreign'; credentials?: 'absent' | 'unlocked' | 'locked' | 'foreign'; sharePasswordSet?: boolean; error?: string }>
  setSharePassword: (password: string) => Promise<{ success: boolean; error?: string }>
  removeSharePassword: () => Promise<{ success: boolean; error?: string }>
  /** adopt: false (pre-accept review flow) unlocks for the session without writing anything; default true re-wraps to the local owner while preserving the share-password slot (multi-route). */
  unlockEnvelopeWithPassword: (password: string, adopt?: boolean) => Promise<{ success: boolean; credentials?: string; adopted?: boolean; warning?: string; error?: string }>

  // Agent registry (bundled .adf files + live index)
  getAgentRegistry: () => Promise<AgentRegistryGetResult>
  refreshAgentRegistry: () => Promise<AgentRegistryGetResult>
  /** Copy a registry agent into the agents folder; open the returned path to review and claim it. */
  bringHomeRegistryAgent: (id: string) => Promise<AgentRegistryBringHomeResult>
  /** Set model.provider/model_id on a file that is neither open in the foreground nor running. */
  setAgentModelForFile: (filePath: string, model: { provider: string; model_id: string }) => Promise<{ success: boolean; error?: string }>

  // Share by drag: prepare a consistent snapshot, then start the native drag with its token.
  // `contents` absent means 'agent' (no history).
  prepareShareFile: (filePath: string, contents?: ShareContents, lineage?: boolean, omit?: string[]) => Promise<FileSharePrepareResult>
  startShareDrag: (token: string) => void
  /** Drop a prepared snapshot now (drag ended / sheet dismissed) instead of waiting out its TTL. */
  discardShareFile: (token: string) => Promise<void>
  /** Save the same identity-free copy to a path the user picks (no drag). */
  saveShareCopy: (filePath: string, contents?: ShareContents, lineage?: boolean, omit?: string[]) => Promise<{ success: boolean; filePath?: string; lineage?: boolean; error?: string }>

  // Agent review (file open flow). `digest`: configSummary.digest of the review shown; accept refuses another file.
  checkAgentReview: () => Promise<{ needsReview: boolean; configSummary?: AgentConfigSummary }>
  acceptAgentReview: (args: { digest: string | undefined; claim?: boolean; expectedPath: string; model?: { provider: string; model_id: string }; limitAccess?: boolean }) => Promise<{ success: boolean; movedTo?: string; moveError?: string; error?: string }>
  /** What limited access would change on the open agent, accepted already. */
  checkLimitedAccess: () => Promise<{ reviewed: boolean; changes: string[]; remaining: string[]; error?: string }>
  /** Limited access for the open agent. It must be stopped. */
  limitAgentAccess: (args: { expectedPath: string }) => Promise<{ success: boolean; changes?: string[]; error?: string }>
  /** What a claim would change on the open agent, accepted already: nothing without keys of a recorded previous owner. `error`: why it cannot be claimed now. */
  checkAgentClaim: () => Promise<{ reviewed: boolean; changes: string[]; error?: string }>
  /** Claim the open agent, accepted already. It must be stopped. */
  claimAgent: (args: { expectedPath: string }) => Promise<{ success: boolean; changes?: string[]; error?: string }>

  // ChatGPT Subscription Auth
  chatgptAuthStart: () => Promise<{ success: boolean; error?: string }>
  chatgptAuthStatus: () => Promise<{ authenticated: boolean; email?: string; expiresAt?: number }>
  chatgptAuthLogout: () => Promise<{ success: boolean }>

  // Grok (xAI) Subscription Auth — device-code flow
  grokAuthStart: () => Promise<{ success: boolean; userCode?: string; verificationUri?: string; verificationUriComplete?: string; expiresIn?: number; error?: string }>
  grokAuthStatus: () => Promise<{ authenticated: boolean; email?: string; expiresAt?: number; flowPending?: boolean; flowError?: string }>
  grokAuthLogout: () => Promise<{ success: boolean }>

  // Claude Subscription Auth — delegated to the user's Claude Code install
  claudeAuthStart: () => Promise<{ success: boolean; url?: string; error?: string }>
  /** `recheck` re-probes for Claude Code (e.g. right after installing it). */
  claudeAuthStatus: (recheck?: boolean) => Promise<ClaudeAuthStatusView>
  claudeAuthSubmitCode: (code: string) => Promise<{ success: boolean; error?: string }>
  claudeAuthCancel: () => Promise<{ success: boolean }>
  claudeAuthLogout: () => Promise<{ success: boolean; error?: string }>
  /** Install Claude Code (or update one too old for ADF) where the runtime runs. */
  claudeCodeInstall: () => Promise<{ success: boolean; status?: ClaudeAuthStatusView; error?: string }>

  // Open file request (main -> renderer)
  /** `runtimeId`: Open Recent of another runtime (multi-runtime.md §6.6); absent for This computer. */
  onOpenFileRequest: (callback: (data: { filePath: string; runtimeId?: string }) => void) => () => void
  /** Cold-start pull: fetch-and-clear the double-click path queued before the renderer's listener registered. */
  getPendingOpenFile: () => Promise<{ filePath: string | null; runtimeId?: string }>
  /** Generic directory picker (no side effects); null when cancelled. */
  pickDirectory: () => Promise<{ path: string | null }>

  // Application menu actions (main -> renderer)
  onMenuAction: (callback: (action: string) => void) => () => void

  // App lifecycle
  onShuttingDown: (callback: () => void) => () => void
  /** Current in-app update state (for a freshly mounted status bar). */
  getUpdateState: () => Promise<AppUpdateState>
  /** Check now and report the outcome. Never downloads. */
  checkForUpdates: () => Promise<AppUpdateCheckResult>
  /** Start downloading the available update; progress arrives via onUpdateState. */
  downloadUpdate: () => Promise<void>
  /** Restart into a downloaded update. Main does this itself after a download; exposed for completeness. */
  installUpdate: () => Promise<void>
  /** Linux: allow and fetch the spell-check dictionaries (Google CDN). */
  downloadSpellcheckDictionaries: () => Promise<SpellcheckDownloadResult>
  onUpdateState: (callback: (state: AppUpdateState) => void) => () => void
  getFullscreenState: () => Promise<boolean>
  setFullscreen: (fullscreen: boolean) => Promise<void>
  onFullscreenChanged: (callback: (isFullscreen: boolean) => void) => () => void

  // Rendered agent orbitals (disk cache under userData/orbitals)
  /** Cached PNG bytes, or null when this seed/theme/kind was never stored. */
  orbitalCacheGet: (req: OrbitalCacheRequest) => Promise<Uint8Array | null>
  /** Store a rendered PNG. False when refused (not a PNG, too large) or the write failed. */
  orbitalCachePut: (req: OrbitalCacheRequest, bytes: Uint8Array) => Promise<boolean>

  // Emergency stop
  emergencyStop: () => Promise<EmergencyStopResult>
  /** The tool calls the last Kill stopped that have still not returned. */
  emergencyStopStatus: () => Promise<EmergencyStopStatus>

  // Settings → Connections (studio-backend.json; applies at next launch)
  /** The view never contains the remote token, only whether one is saved. */
  getBackendSettings: () => Promise<BackendSettingsView>
  setBackendSettings: (patch: BackendSettingsPatch) => Promise<BackendSettingsSaveResult>
  /**
   * Quit and start Studio again: the restart main asked for after the
   * daemon connection failed (`stash-edits-and-reconnect`), once the window
   * kept its unsaved editor text as recovery copies.
   */
  restartStudio: () => Promise<void>

  // Remote access (remote-access.md §7, §9.1). Host: Settings → Connections → Add → Share, and Devices.
  /** The host panel: the daemon's remote-access status, in local mode only. */
  getRemoteAccess: (opts?: { refresh?: boolean }) => Promise<RemoteAccessView>
  /**
   * The switch (turning it on is confirmed in a native dialog first) and the
   * name. Networks: allowNetwork / forgetNetwork. Main window only.
   */
  setRemoteAccess: (request: { enabled?: boolean; name?: string }) => Promise<RemoteAccessResult>
  /** Add → Share: main asks once (a native dialog naming every network it listens on), then turns remote access on and allows them. */
  shareRemoteAccess: () => Promise<RemoteShareResult>
  /** Leaving Add → Share: main closes what Share opened and turns off what it turned on (RemoteAccessHost.shareLeave). */
  leaveRemoteShare: () => Promise<{ left: 'off' | 'stays' | 'claim' | 'pending' | null }>
  /** "Add a computer": a device token, returned this once. */
  addRemoteDevice: (label: string) => Promise<RemoteDeviceAddResult>
  /** Remove a computer (confirmed first): disconnected now, its token stops working. */
  removeRemoteDevice: (id: string) => Promise<RemoteAccessResult>
  /** "Pair a computer": a 6-digit code for 120 s; main asks "Allow <device>?" when a computer enters it. */
  openRemotePairing: () => Promise<RemoteAccessResult>
  closeRemotePairing: () => Promise<RemoteAccessResult>
  /** `tailscale serve` for the daemon port, confirmed first with the exact command. */
  setRemoteTailscaleServe: (enabled: boolean, httpsPort?: number) => Promise<RemoteAccessResult & { output?: string }>
  onRemoteAccessChanged: (callback: (change: RemoteAccessChange) => void) => () => void
  // Settings → Connections (settings-scopes.md §5). No token reaches the renderer.
  /** The runtimes this window can use, and the one it uses. */
  listConnections: () => Promise<ConnectionsView>
  /** Open this computer's Studio in its browser using a single-use sign-in link. */
  openStudioInBrowser: () => Promise<{ success: true } | { success: false; error: string }>
  /** Add connection with a token; the code path is startRemotePairing. */
  addConnection: (request: ConnectionAddRequest) => Promise<ConnectionResult>
  /** Remove a saved connection (confirmed first in a native dialog). */
  removeConnection: (id: string) => Promise<ConnectionResult>
  onConnectionChanged: (callback: (view: ConnectionsView) => void) => () => void
  /** Ids of the set that are the same computer under another id now (`moves`), or another computer (`replaced`). */
  onRuntimesMoved: (callback: (change: RuntimesMoved) => void) => () => void
  /** Look for ADF computers (mDNS, tailnet) while the Connection page is open. */
  startRemoteDiscovery: () => Promise<boolean>
  stopRemoteDiscovery: () => Promise<boolean>
  onRemoteDiscoveryUpdate: (callback: (update: RemoteDiscoveryUpdate) => void) => () => void
  /** Pairing: hello the host, then the code, then the host's Allow; the token is saved in main. */
  startRemotePairing: (request: RemotePairStartRequest) => Promise<RemotePairState>
  submitRemotePairingCode: (code: string) => Promise<RemotePairState>
  cancelRemotePairing: () => Promise<RemotePairState>
  onRemotePairingState: (callback: (state: RemotePairState) => void) => () => void
  /** Settings → Networking's status card: the networks and whether each is allowed, LAN address, Tailscale, firewall. */
  getNetworkStatus: () => Promise<NetworkStatusView>
  /** Allow (remote access and the mesh's LAN mode listen there). */
  allowNetwork: (id: string) => Promise<NetworkConsentResult>
  /** Remove an allowed network: its listeners close now. */
  forgetNetwork: (id: string) => Promise<NetworkConsentResult>
  /** "<Service> paused on <network>." notices on screen now (non-modal, in the window). */
  getNetworkNotices: () => Promise<NetworkNotice[]>
  /** Dismiss: the notice goes and is not shown again this session. */
  dismissNetworkNotice: (key: string) => Promise<boolean>
  onNetworkNoticesChanged: (callback: (notices: NetworkNotice[]) => void) => () => void

  // Remote mode: the daemon-side picker (design §9.3). Main asks; the renderer browses the daemon's folders and answers.
  onRemotePickerRequest: (callback: (request: RemotePickRequest) => void) => () => void
  /** Answer a pick; `null` cancels. */
  respondRemotePicker: (requestId: string, answer: RemotePickAnswer | null) => Promise<boolean>
  /** One folder on the daemon's machine (GET /fs/browse); no path lists the browse roots. */
  browseRemoteFolder: (args: { path?: string; showHidden?: boolean }) => Promise<RemoteBrowseResult>
  /** New folder in a listed daemon folder (POST /fs/folders). */
  createRemoteFolder: (args: { parent: string; name: string }) => Promise<RemoteMkdirResult>

  // Agent windows (docs/design/agent-windows.md)
  /** Open in new window: the agent's own window, focused when it has one. Daemon mode only. */
  openAgentWindow: (request: { filePath: string; agentId?: string | null; name?: string; runtimeId?: string }) => Promise<{ success: boolean; created?: boolean; error?: string }>
  /** Close this agent window (never the main window). */
  closeAgentWindow: () => Promise<{ success: boolean }>
  /** This agent window could not open its agent: it is not saved for the next launch. */
  agentWindowOpenFailed: () => Promise<void>
  /** Focus the main window and open Settings there. */
  openMainSettings: (request: { section?: string; anchor?: string }) => Promise<void>
  /** This agent window kept its unsaved editor text (the `stash-edits` menu action). */
  agentWindowStashed: () => Promise<void>
  /** This agent window's queued messages, held in main; the main window takes them when it closes. */
  syncQueuedMessages: (entries: QueueHandoverEntry[]) => Promise<void>
  /** This agent window's queued messages as main holds them (a reloaded page takes them back first). */
  getWindowQueue: () => Promise<QueueHandoverEntry[]>
  /** The main window: queued messages closed agent windows left (taken once). */
  takeQueueHandover: () => Promise<QueueHandoverEntry[]>
  onQueueHandover: (callback: () => void) => () => void
  /** The main window: the agents open in agent windows now. */
  listAgentWindows: () => Promise<{ windows: Array<{ filePath: string; agentId: string | null; runtimeId?: string }> }>
  /** The main window: that list, pushed when an agent window opens, closes or fails to open its agent. */
  onAgentWindowsChanged: (callback: (payload: { windows: Array<{ filePath: string; agentId: string | null; runtimeId?: string }> }) => void) => () => void
  /** Menu actions sent while this page loaded; marks the page as listening. */
  takePendingMenuActions: () => Promise<string[]>
  onAppearanceChanged: (callback: (changed: Partial<AppSettings>) => void) => () => void

  // Recovery copies of unsaved text under a "changed elsewhere" notice (W3-F)
  /** Keep (or, with `content: null`, drop) the copy at <userData>/recovered/<agent>/<path>. */
  /** `kept`: a hand-off's stamp; the copy goes to that hand-off's own folder (multi-runtime.md §20 item 3). */
  recoveryStash: (stash: { agentFilePath: string; path: string; content: string | null; runtimeId?: string; kept?: string }) => Promise<{ success: boolean }>
  /** Copies left by a quit or crash with the notice up, and those a hand-off kept (`kept`). */
  recoveryList: () => Promise<{ root: string; files: Array<{ agent: string; folder: string; path: string; file: string; modifiedAt: number; runtimeId?: string; kept?: boolean }> }>
  /** Dismiss: move them under recovered/archive/<time>/. */
  recoveryArchive: () => Promise<{ moved: number }>
  recoveryReveal: () => Promise<{ success: boolean }>

  // Platform ('darwin' | 'win32' | 'linux' | ...)
  platform: NodeJS.Platform | 'web'

  // --- Runtimes (docs/design/multi-runtime.md §4.1) ---
  /** The runtime this surface talks to: `local` for window.adfApi in the main window. */
  runtimeId: string
  /** The same surface bound to runtime `id`: its runtime calls carry its tag (none for `local`; a Studio call never does), `on` delivers its pushes. */
  runtime(id: string): AdfApi
  /** Every push on an IPC channel with its runtime id (`local` for an untagged one). Returns the unsubscribe. */
  onAnyRuntime(channel: string, callback: (runtimeId: string, ...args: unknown[]) => void): () => void
}

declare global {
  interface Window {
    adfApi: AdfApi
  }
}
