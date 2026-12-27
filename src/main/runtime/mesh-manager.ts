import { EventEmitter } from 'events'
import { basename, dirname, join, sep } from 'path'
import { isDeepStrictEqual } from 'node:util'
import { nanoid as _nanoid } from 'nanoid'
const nanoid = () => _nanoid(10)
import { MessageBus, type MessageBusLogEntry } from './message-bus'
import { ToolRegistry, currentToolSignal } from '../tools/tool-registry'
import { SendMessageTool } from '../tools/built-in/msg-send.tool'
import { AgentDiscoverTool, type DirectoryEntry as AgentDiscoverEntry } from '../tools/built-in/agent-discover.tool'
import { InboxCheckTool, InboxReadTool, InboxUpdateTool, WsConnectTool, WsDisconnectTool, WsConnectionsTool, WsSendTool, ChatInfoTool } from '../tools/built-in'
import { AgentNetworks } from '../services/agent-network'
import { deriveHandle } from '../utils/handle'
import { afterDelivery } from './after-delivery'
import { applyConfigSection } from './config-apply'
import { canonicalizePath, containsPath } from '../utils/tracked-paths'
import type { TriggerEvaluator } from './trigger-evaluator'
import type { AdfCallHandler } from './adf-call-handler'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { MAIN_LOOP } from '../adf/derive-loop-config'
import type { AgentConfig, AlfAttachment, StoredAttachment, AlfMessage, AlfAgentCard, EgressContext, WsConnectionConfig } from '../../shared/types/adf-v02.types'
import { buildAlfMessage, tombstoneMessage, flattenMessageToInbox } from '../utils/alf-message'
import { AlfPipeline, createDefaultPipeline } from '../services/alf-pipeline'
import { buildAgentCard, verifyCardSignature } from '../services/mesh-server'
import { verifyAttestation } from '../services/attestation.service'
import { readRecentToolsFromWorkspace } from '../services/recent-tools'
import type { AlfPipelineContext, AlfPipelineResult } from '../services/alf-pipeline'
import type { AgentMessage } from '../../shared/types/message.types'
import type { AgentExecutor } from './agent-executor'
import type {
  AgentState,
  MeshAgentStatus,
  MeshEvent
} from '../../shared/types/ipc.types'
import type { ChannelAdapterManager } from '../services/channel-adapter-manager'
import type { CodeSandboxService } from './code-sandbox'
import type { Attachment as ChannelAttachment, OutboundMessage } from '../../shared/types/channel-adapter.types'
import { executeMiddlewareChain } from '../services/middleware-executor'
import { resolveTransport } from '../services/transport-resolve'
import type { WsConnectionManager, WsManagerDelegate } from '../services/ws-connection-manager'
import { didToPublicKey, rawPublicKeyToSpki } from '../crypto/identity-crypto'
import { ancestorScope, permits, denialReason } from './scope-resolver'
import type { MdnsService, DiscoveredRuntime } from '../services/mdns-service'
import type { DirectoryFetchCache } from '../services/directory-fetch-cache'
import { currentAgentDerivedKey, subscribeAgentRuntimeSignals } from './agent-runtime-signals'
import { isUrlRecipient, urlRecipientError } from '../utils/message-recipient'
import { egressFetch, readCapped } from '../utils/guarded-fetch'
import { PEER_EGRESS } from '../services/peer-fetch'
import { DELIVERY_RESPONSE_MAX_BYTES, MAX_INLINE_ATTACHMENT_BYTES, attachmentsLimit, mib, wireLimit, type MessageRoute } from '../services/mesh-limits'
import type { FetchGuardOptions } from '../utils/ssrf-guard'

/**
 * Which cognition stream an inbound owner message is pre-appended to, or `null`
 * for "pre-append nowhere; let each woken loop write its own row".
 *
 * The pre-append and the turn must agree, so this reads the same `on_inbox`
 * targets the evaluator routes by — but the routing fans ONE event out to N
 * dispatches, so there is no single answer when several loops match:
 *
 *   - exactly one agent-scope target loop → that stream (main or a side loop).
 *     The unambiguous case, and the reason a lone side-loop target still gets
 *     its row written at delivery time rather than at turn time.
 *   - no agent-scope targets at all → main. The trigger may be disabled or
 *     filtered away entirely, and an owner's message must still be visible in
 *     the membrane-facing stream rather than vanishing.
 *   - several loops, main among them → main, which is where the owner is
 *     talking; each side loop writes its own copy when its turn runs.
 *   - several side loops, no main → `null`. Pre-appending to main would leave
 *     main a row it never processes while the loops that DO run answer from
 *     streams that never held the message (review M5).
 */
export function inboxPreAppendLoop(config: AgentConfig): string | null {
  const targets = config.triggers?.on_inbox?.targets ?? []
  const loops = new Set<string>()
  for (const target of targets) {
    if (target.scope === 'system') continue
    loops.add(target.loop ?? MAIN_LOOP)
  }
  if (loops.size === 0) return MAIN_LOOP
  if (loops.size === 1) return loops.values().next().value ?? MAIN_LOOP
  return loops.has(MAIN_LOOP) ? MAIN_LOOP : null
}

interface RegisteredAgent {
  filePath: string
  trackedDirRoot: string  // The tracked directory this agent belongs to
  handle: string
  /** The handle asked for (config.handle, else derived from the file) before any collision suffix. */
  wantedHandle: string
  config: AgentConfig
  toolRegistry: ToolRegistry
  workspace: AdfWorkspace
  triggerEvaluator: TriggerEvaluator | null
  messageUnsubscribe: () => void
  // Required-nullable: callers must explicitly decide whether the agent has a
  // serving-capable runtime attached. Null means "registered on the mesh for
  // messaging only — serving API routes will 503". Every call site passes an
  // explicit value so a missing wiring fails at compile time, not at runtime.
  executor: AgentExecutor | null
  adfCallHandler: AdfCallHandler | null
  codeSandboxService: CodeSandboxService | null
}

export interface ServableAgent {
  handle: string
  filePath: string
  config: AgentConfig
  workspace: AdfWorkspace
  triggerEvaluator: TriggerEvaluator | null
  adfCallHandler: AdfCallHandler | null
  codeSandboxService: CodeSandboxService | null
  getSigningKey?: () => Buffer | null
}

/**
 * Check whether a given identifier (DID) passes an allow/block list filter.
 * A non-empty allow_list takes precedence: only identifiers in it pass, and
 * block_list is not consulted (a DID in both lists is allowed). With only a
 * block_list, listed identifiers are rejected. With neither, everything passes.
 */
export function isAllowedByList(
  identifier: string,
  allowList?: string[],
  blockList?: string[]
): boolean {
  if (allowList && allowList.length > 0) return allowList.includes(identifier)
  if (blockList && blockList.length > 0) return !blockList.includes(identifier)
  return true
}

/** The DID of a DID URL (`did:key:z…#key-1`), without white space around it. */
function bareDid(did: string): string {
  return did.trim().split(/[/?#]/, 1)[0]
}

/**
 * What an agent's allow/block list says about the other side of a message. The
 * lists hold DIDs, so an agent without one (it is named by its handle) cannot
 * be checked: 'no_did' when a list is set.
 */
function listVerdict(identifier: unknown, messaging: AgentConfig['messaging']): 'allowed' | 'no_did' | 'blocked' {
  const { allow_list, block_list } = messaging ?? {}
  if (!allow_list?.length && !block_list?.length) return 'allowed'
  const did = typeof identifier === 'string' ? bareDid(identifier) : ''
  if (!did.startsWith('did:')) return 'no_did'
  return isAllowedByList(did, allow_list?.map(bareDid), block_list?.map(bareDid)) ? 'allowed' : 'blocked'
}

/**
 * Why the lists of the sender, or of a recipient on this runtime, refuse a
 * message; null when they do not. Applies to every mesh route.
 */
function listRefusal(
  sender: { did: string; messaging: AgentConfig['messaging'] },
  recipient: string,
  local: RegisteredAgent | null
): string | null {
  switch (listVerdict(local ? local.workspace.getDid() : recipient, sender.messaging)) {
    case 'no_did': return `Recipient DID not available; cannot evaluate sender's allow/block list. Pass the agent's DID as recipient.`
    case 'blocked': return `Recipient is blocked by sender's allow/block list`
  }
  switch (local ? listVerdict(sender.did, local.config.messaging) : 'allowed') {
    case 'no_did': return `Sender DID not available; cannot evaluate recipient's allow/block list`
    case 'blocked': return `Sender is blocked by recipient's allow/block list`
  }
  return null
}

/** A file of an outgoing message; a reference has no bytes. */
interface OutgoingFile { data?: Buffer; record: StoredAttachment }

/** The bytes of an inline attachment, or why they cannot be stored. */
function inlineBytes({ data }: AlfAttachment): Buffer | string {
  if (typeof data !== 'string') return 'No inline data'
  const b64 = data.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) return 'Inline data is not valid base64'
  if (Buffer.byteLength(b64, 'base64') > MAX_INLINE_ATTACHMENT_BYTES) return `Exceeds the ${MAX_INLINE_ATTACHMENT_BYTES}-byte inline attachment limit`
  return Buffer.from(b64, 'base64')
}

/**
 * The files of a message that outbox middleware returned, and the message with
 * the `size_bytes` of the data it holds. An unchanged file keeps its `path`.
 * Only a reference may come without data, so no file is lost unnoticed.
 */
function filesAfterMiddleware(message: AlfMessage, before: OutgoingFile[]): { message: AlfMessage; files: OutgoingFile[] } | { error: string } {
  const originals = [...before]
  const files: OutgoingFile[] = []
  const problems: string[] = []
  const attachments = message.payload.attachments?.map((a) => {
    const { data: _data, path: _path, ...record } = a as StoredAttachment
    if (a.data == null && a.transfer === 'reference') {
      files.push({ record })
      return a
    }
    const data = inlineBytes(a)
    if (typeof data === 'string') {
      problems.push(`"${a.filename}": ${data}`)
      return a
    }
    const index = originals.findIndex(f => f.record.filename === a.filename && f.data?.equals(data))
    const path = index === -1 ? undefined : originals.splice(index, 1)[0].record.path
    const inline = { transfer: 'inline', size_bytes: data.length } as const
    files.push({ data, record: { ...(path && { path }), ...record, ...inline } })
    return { ...a, ...inline }
  })
  if (problems.length > 0) return { error: `Message not sent. Outbox middleware returned an attachment that cannot be sent: ${problems.join('. ')}` }
  return { message: { ...message, payload: { ...message.payload, attachments } }, files }
}

/** Why files of `total` bytes are too large for one message, or null. */
function totalTooLarge(total: number, route: MessageRoute, encrypted: boolean): string | null {
  const max = attachmentsLimit(route, encrypted)
  if (total <= max) return null
  return `The attachments are ${total} bytes (${mib(total)}) together, over the limit of ${max} bytes (${mib(max)}) for one ${encrypted ? 'encrypted ' : ''}message ${ROUTE_NAME[route]}. Split them over several messages, or send links`
}

/** What outbox middleware returned has the parts that the delivery reads. */
function isEgressContext(value: unknown): value is EgressContext {
  const { message, transport } = (value ?? {}) as Partial<EgressContext>
  const attachments: unknown = message?.payload?.attachments
  return typeof message?.to === 'string'
    && !!message.payload && typeof message.payload === 'object'
    && (attachments === undefined || (Array.isArray(attachments) && attachments.every(a => typeof (a as AlfAttachment | null)?.filename === 'string')))
    && typeof transport?.address === 'string'
}

/**
 * Message delivery to another runtime: every hop checked (peers on loopback,
 * the LAN and a tailnet allowed; the daemon control port and cloud metadata
 * refused). A redirect takes the message along, as fetch does.
 */
const deliverOverHttp = (guard: FetchGuardOptions): typeof fetch => egressFetch(guard, { replayBody: true, connectTimeoutMs: 10_000 })
/** Whole delivery, large attachments over a slow link included. */
const DELIVERY_TIMEOUT_MS = 10 * 60_000

/** What the sender can do about a failed HTTP delivery, or ''. Without a `statusCode` there was no answer. */
function deliveryHint(body: string, recipientNeedsUpdate: boolean, statusCode?: number): string {
  if (statusCode === 413) {
    return `. The message is ${mib(Buffer.byteLength(body))}, more than this server accepts. Send smaller attachments, or split them over several messages.`
  }
  if (statusCode === undefined && recipientNeedsUpdate) {
    return `. The recipient runs an older ADF version, which cannot receive this message over its WebSocket connection. Update ADF on the recipient's computer to the version used here.`
  }
  return ''
}

/** Why a message is too large to send, or null. Exact, where `attachmentsLimit` leaves out the text and the envelope. */
function tooLarge(body: string, route: 'http' | 'ws'): string | null {
  const size = Buffer.byteLength(body)
  if (size <= wireLimit(route)) return null
  return `Message not sent. It is ${size} bytes (${mib(size)}) as sent, over the limit of ${mib(wireLimit(route))} for one message ${ROUTE_NAME[route]}. Send smaller attachments, or split them over several messages.`
}

const ROUTE_NAME: Record<MessageRoute, string> = {
  http: 'over HTTP', ws: 'over a WebSocket connection', local: 'to an agent on this runtime', channel: 'to a channel'
}

const RESERVED_IMPORT_ALIASES = new Set(['owner', 'system', 'user'])

/** One path segment safe for the file store: no separators, no dot-only names. */
function safePathSegment(value: string | undefined, maxLength: number): string | null {
  if (!value) return null
  const cleaned = value.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_').trim().slice(0, maxLength)
  if (!cleaned || /^\.+$/.test(cleaned)) return null
  return cleaned
}

const MAX_FILENAME_LENGTH = 200

/** Filename for an imported attachment: the last path segment of the wire name. A cut name keeps its extension. */
function safeAttachmentFilename(filename: unknown): string {
  const name = typeof filename === 'string' ? filename.split(/[\\/]/).pop() : undefined
  const safe = safePathSegment(name, Infinity) ?? 'attachment'
  if (safe.length <= MAX_FILENAME_LENGTH) return safe
  const extension = /\.[^.]{1,20}$/.exec(safe)?.[0] ?? ''
  return safe.slice(0, MAX_FILENAME_LENGTH - extension.length) + extension
}

/**
 * Folder under `imported/` for a remote sender's files: the sender alias, or
 * the tail of the sender DID when no usable alias was sent.
 */
function importDirName(message: AlfMessage): string {
  const alias = message.payload.sender_alias
  if (typeof alias === 'string' && !RESERVED_IMPORT_ALIASES.has(alias.trim().toLowerCase())) {
    const fromAlias = safePathSegment(alias, 64)
    if (fromAlias) return fromAlias
  }
  const from = typeof message.from === 'string' ? message.from : ''
  return safePathSegment(from.split(':').pop()?.slice(-16), 64) ?? 'unknown'
}

/**
 * Manages inter-agent messaging only — no agent lifecycle.
 * The daemon registers agents on load and unregisters them on stop.
 * When mesh is enabled, registered agents get communication tools
 * (send_message, list_agents) and can exchange messages via the MessageBus.
 */
export interface MeshInboxUpdate {
  filePath: string
  workspace: Pick<AdfWorkspace, 'getInboxCounts'>
}

export class MeshManager extends EventEmitter {
  private messageBus: MessageBus
  private registeredAgents: Map<string, RegisteredAgent> = new Map()
  private handleToFilePath: Map<string, string> = new Map()
  private enabled = false
  private trackedDirectories: string[] = []
  private adapterManagers: Map<string, ChannelAdapterManager> = new Map()
  private meshHost = '127.0.0.1'
  private meshPort = 7295
  private pipeline: AlfPipeline
  private derivedKeys: Map<string, Buffer> = new Map()
  private wsConnectionManager: WsConnectionManager | null = null
  private mdnsService: MdnsService | null = null
  private directoryFetchCache: DirectoryFetchCache | null = null

  constructor(trackedDirectories: string[], private readonly networks: AgentNetworks) {
    super()
    this.messageBus = new MessageBus()
    this.trackedDirectories = trackedDirectories
    this.pipeline = createDefaultPipeline()
  }

  /** Store a derived key for an agent so the pipeline can access signing keys. */
  setDerivedKey(filePath: string, key: Buffer): void {
    this.derivedKeys.set(filePath, key)
  }

  /** Clear a derived key (e.g. on lock or agent close). */
  clearDerivedKey(filePath: string): void {
    this.derivedKeys.delete(filePath)
  }

  /**
   * Update the list of tracked directories (called when settings change).
   */
  setTrackedDirectories(dirs: string[]): void {
    this.trackedDirectories = dirs
  }

  /**
   * Set the mesh server host/port (called when MeshServer starts).
   */
  setMeshServerAddress(host: string, port: number): void {
    this.meshHost = host === '0.0.0.0' ? '127.0.0.1' : host
    this.meshPort = port
  }

  /** The mesh server address this manager derives reply_to / card URLs from. */
  getMeshServerAddress(): { host: string; port: number } {
    return { host: this.meshHost, port: this.meshPort }
  }

  /** Canonical URL for an agent's mesh endpoint: /agents/{handle}/{path} */
  private agentUrl(handle: string, path = ''): string {
    return `http://${this.meshHost}:${this.meshPort}/agents/${handle}/${path}`
  }

  setWsConnectionManager(manager: WsConnectionManager | null): void {
    this.wsConnectionManager = manager
  }

  createWsDelegate(): WsManagerDelegate {
    return {
      getAgentDid: (fp) => this.registeredAgents.get(fp)?.workspace.getDid() ?? null,
      getPrivateKey: (fp) => {
        // Check derived keys first (password-protected agents)
        const derived = this.derivedKeys.get(fp)
        if (derived) return derived
        // Fall back to workspace signing keys (unprotected agents)
        const workspace = this.registeredAgents.get(fp)?.workspace
        if (!workspace) return null
        return workspace.getSigningKeys(null)?.privateKey ?? null
      },
      getPublicKey: (did) => {
        const raw = didToPublicKey(did)
        return raw ? rawPublicKeyToSpki(raw) : null
      },
      processIngressMessage: (fp, msg, transport) => this.processIngressMessage(fp, msg, undefined, 'mesh', transport),
      getCodeSandbox: (fp) => this.registeredAgents.get(fp)?.codeSandboxService ?? null,
      getAdfCallHandler: (fp) => this.registeredAgents.get(fp)?.adfCallHandler ?? null,
      getWorkspace: (fp) => this.registeredAgents.get(fp)?.workspace ?? null,
      getToolConfig: (fp) => {
        const h = this.registeredAgents.get(fp)?.adfCallHandler
        return h ? { enabledTools: h.getEnabledToolNames(), hilTools: h.getHilToolNames() } : null
      },
      requiresSignature: (fp) => !!this.registeredAgents.get(fp)?.config.security?.require_signature
    }
  }

  /**
   * Find the tracked directory root for a given agent file path.
   * Returns the longest matching tracked directory, or null if not in any tracked dir.
   */
  private findTrackedDirRoot(filePath: string): string | null {
    const canonFile = canonicalizePath(filePath)
    let longestMatch: string | null = null
    let longestLen = -1
    for (const dir of this.trackedDirectories) {
      const canonDir = canonicalizePath(dir)
      if (containsPath(canonDir, canonFile) && canonDir.length > longestLen) {
        longestMatch = dir
        longestLen = canonDir.length
      }
    }
    return longestMatch
  }


  /**
   * Resolve a relative agent name to an absolute file path.
   */
  private resolveAgentPath(trackedDirRoot: string, agentName: string): string {
    return join(trackedDirRoot, `${agentName}.adf`)
  }

  /**
   * Associate a ChannelAdapterManager with an agent for outbound routing.
   */
  setAdapterManager(filePath: string, manager: ChannelAdapterManager): void {
    this.adapterManagers.set(filePath, manager)
  }

  /**
   * Remove the adapter manager association for an agent.
   */
  removeAdapterManager(filePath: string): void {
    this.adapterManagers.delete(filePath)
  }

  isEnabled(): boolean {
    return this.enabled
  }

  getMessageBus(): MessageBus {
    return this.messageBus
  }

  /**
   * Enable mesh: create message bus, set enabled flag.
   * Caller is responsible for registering running agents afterward.
   */
  enableMesh(): void {
    this.enabled = true
    this.messageBus = new MessageBus()
    console.log('[Mesh] Enabled')
  }

  /**
   * Disable mesh: unregister all agents (removes comm tools), tear down bus.
   * Agents keep running — only messaging is removed.
   */
  disableMesh(): void {
    // Unregister all agents (removes their comm tools)
    for (const filePath of Array.from(this.registeredAgents.keys())) {
      this.unregisterAgent(filePath)
    }
    this.enabled = false
    console.log('[Mesh] Disabled')
  }

  /**
   * Register an agent on the mesh: injects the communication tools into its
   * tool registry and subscribes it to the message bus. `executor`, `adfCallHandler`, and
   * `codeSandboxService` are required-nullable: callers must pass a concrete
   * ref or explicit `null`. Registering with `null` means the agent
   * participates in messaging but cannot serve HTTP API routes — requests to
   * `serving.api` routes will 503. This shape forces every call site to make
   * the choice consciously (regression guard for the /health 503 bug).
   */
  registerAgent(
    filePath: string,
    config: AgentConfig,
    toolRegistry: ToolRegistry,
    workspace: AdfWorkspace,
    triggerEvaluator: TriggerEvaluator | null,
    isMessageTriggeredFn: (() => boolean) | null,
    executor: AgentExecutor | null,
    adfCallHandler: AdfCallHandler | null,
    codeSandboxService: CodeSandboxService | null
  ): void {
    if (!this.enabled) return
    if (this.registeredAgents.has(filePath)) {
      // Defensive: a caller may re-invoke registerAgent with a fresh
      // toolRegistry without unregistering first. Without this top-up the new
      // registry would be missing msg_send / agent_discover / ws_* and
      // adfCallHandler.handleCall would reject mesh tool calls with the
      // misleading "mesh not enabled" error. registerCommunicationTools
      // is idempotent — it skips tools already present.
      this.registerCommunicationTools(filePath, config, toolRegistry, isMessageTriggeredFn ?? undefined)
      return
    }

    const wantedHandle = config.handle || deriveHandle(filePath)
    const handle = this.claimHandle(wantedHandle, filePath)

    // Ensure messaging config + communication tools exist so the agent can
    // participate — persisted, so the owner inspects what the agent runs with.
    this.applyMeshDefaults(config)
    this.persistMeshDefaults(filePath, workspace)
    this.registerCommunicationTools(filePath, config, toolRegistry, isMessageTriggeredFn ?? undefined)

    // Register on message bus (channels dropped — all agents receive broadcasts)
    this.messageBus.registerAgent(filePath, ['*'])

    const unsubscribe = this.messageBus.onMessage(filePath, (message, mentioned) => {
      this.handleIncomingMessage(filePath, message, mentioned)
    })

    // Determine which tracked directory this agent belongs to
    const trackedDirRoot = this.findTrackedDirRoot(filePath) || dirname(filePath)

    this.registeredAgents.set(filePath, {
      filePath,
      trackedDirRoot,
      handle,
      wantedHandle,
      config,
      toolRegistry,
      workspace,
      triggerEvaluator,
      messageUnsubscribe: unsubscribe,
      executor,
      adfCallHandler,
      codeSandboxService
    })

    // Inject mesh context into executor's system prompt
    if (executor) {
      executor.setMeshContext(() => this.getMeshContext(filePath))
    }

    // Register card builder on workspace so tools can access the signed card
    workspace._cardBuilder = () => {
      const reg = this.registeredAgents.get(filePath)
      if (!reg) return null
      // _cardBuilder is invoked by in-process tools/lambdas — serve loopback URLs.
      // HTTP-served cards (via /agents/{handle}/card and /agents) go through
      // the route handlers and get requester-aware hosts instead.
      return buildAgentCard({
        handle: reg.handle,
        filePath: reg.filePath,
        config: reg.config,
        workspace: reg.workspace,
        triggerEvaluator: reg.triggerEvaluator,
        adfCallHandler: reg.adfCallHandler,
        codeSandboxService: reg.codeSandboxService,
        getSigningKey: () => reg.workspace.getSigningKeys(this.derivedKeys.get(filePath) ?? null)?.privateKey ?? null
      }, '127.0.0.1', this.meshPort)
    }

    this.emitMeshEvent({
      type: 'agent_joined',
      payload: { filePath, state: 'idle' },
      timestamp: Date.now()
    })

    // Ad hoc connections also need per-agent state for retries and ID lookup.
    this.wsConnectionManager?.registerAgent(filePath, config.ws_connections ?? [])

    console.log(`[Mesh] Registered ${basename(filePath, '.adf')}`)
  }

  /**
   * Register a daemon-hosted agent (daemon/index.ts, on RuntimeService
   * `agent-loaded`): message-bus
   * subscription, mesh defaults and communication tools, mesh context,
   * `isMessageTriggered` read live from the executor (msg_send's
   * respond_only check), WS connections, card builder. A
   * disabled mesh registers nobody; enableMesh callers re-register.
   *
   * AgentRuntimeBuilder announces config changes and the derived key through
   * agent-runtime-signals, so this subscribes for the life of the registration.
   *
   * Delivery is unchanged by the bus subscription: nothing publishes on the
   * bus (sendMessage delivers locally in-process, the HTTP and WS ingress go
   * through processIngressMessage), so each message still lands once.
   *
   * `adapterManager` is stored only when the agent is registered, and dropped
   * with the registration, so a disabled mesh never holds a manager the
   * agent's teardown disposes.
   */
  registerServableAgent(
    filePath: string,
    config: AgentConfig,
    toolRegistry: ToolRegistry,
    workspace: AdfWorkspace,
    executor: AgentExecutor | null,
    adfCallHandler: AdfCallHandler | null,
    codeSandboxService: CodeSandboxService | null,
    triggerEvaluator: TriggerEvaluator | null,
    adapterManager: ChannelAdapterManager | null = null
  ): void {
    if (!this.enabled) return
    if (this.registeredAgents.has(filePath)) return

    this.registerAgent(
      filePath, config, toolRegistry, workspace, triggerEvaluator,
      () => executor?.isMessageTriggered ?? false,
      executor, adfCallHandler, codeSandboxService,
    )
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return

    if (adapterManager) this.setAdapterManager(filePath, adapterManager)
    const key = currentAgentDerivedKey(workspace)
    if (key) this.setDerivedKey(filePath, key)
    const unsubscribeSignals = subscribeAgentRuntimeSignals(workspace, {
      onConfigChanged: (updated) => this.updateAgentConfig(filePath, updated),
      onDerivedKeyChanged: (derivedKey) => {
        if (derivedKey) this.setDerivedKey(filePath, derivedKey)
        else this.clearDerivedKey(filePath)
      },
    })
    const unsubscribeBus = reg.messageUnsubscribe
    reg.messageUnsubscribe = () => {
      unsubscribeBus()
      unsubscribeSignals()
      // The key and the adapter manager belong to this load: a reload starts
      // locked and sets its own manager.
      this.clearDerivedKey(filePath)
      this.removeAdapterManager(filePath)
    }
  }

  /**
   * Update the cached config for a registered agent (e.g. after sys_update_config).
   * Keeps the mesh-served agent card in sync without requiring a restart.
   */
  updateAgentConfig(filePath: string, config: AgentConfig): void {
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return
    const previousTier = reg.config.messaging?.visibility ?? 'localhost'
    const previousWs = reg.config.ws_connections ?? []
    reg.config = config

    void applyConfigSection(reg.workspace, 'handle', () => {
      const wanted = config.handle || deriveHandle(filePath)
      if (wanted === reg.wantedHandle) return
      if (this.handleToFilePath.get(reg.handle) === filePath) this.handleToFilePath.delete(reg.handle)
      reg.handle = this.claimHandle(wanted, filePath)
      reg.wantedHandle = wanted
      // The rosters (Studio useMesh, runtime feeds) re-read the directory on agent_joined.
      this.emitMeshEvent({ type: 'agent_joined', payload: { filePath }, timestamp: Date.now() })
    })

    void applyConfigSection(reg.workspace, 'ws_connections', () => {
      const next = config.ws_connections ?? []
      if (!isDeepStrictEqual(next, previousWs)) this.wsConnectionManager?.applyConfigs(filePath, previousWs, next)
    })

    // Open inbound sockets get the upgrade's checks again: visibility, route, signature.
    void applyConfigSection(reg.workspace, 'serving.api', () => {
      this.wsConnectionManager?.closeInboundRefused(filePath, config)
    })

    const tier = config.messaging?.visibility ?? 'localhost'
    if (tier !== previousTier) {
      void applyConfigSection(reg.workspace, 'messaging.visibility', () => {
        this.emit('agent-visibility-changed', { filePath, visibility: tier })
      })
    }
  }

  /**
   * Take `wanted` for `filePath`, or the first free collision suffix
   * (sage, sage-1, sage-2, ...). Registration and a handle change share it.
   */
  private claimHandle(wanted: string, filePath: string): string {
    let handle = wanted
    const owner = this.handleToFilePath.get(handle)
    if (owner !== undefined && owner !== filePath) {
      let suffix = 1
      while (this.handleToFilePath.has(`${wanted}-${suffix}`)) suffix++
      handle = `${wanted}-${suffix}`
      console.warn(`[Mesh] Handle "${wanted}" already taken, using "${handle}" for ${filePath}`)
    }
    this.handleToFilePath.set(handle, filePath)
    return handle
  }

  /**
   * Unregister an agent from mesh. Removes comm tools via toolRegistry.unregister().
   * The agent keeps running — only messaging is removed.
   */
  unregisterAgent(filePath: string): void {
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return

    // Clean up handle mapping
    if (this.handleToFilePath.get(reg.handle) === filePath) {
      this.handleToFilePath.delete(reg.handle)
    }

    reg.messageUnsubscribe()
    this.messageBus.unregisterAgent(filePath)

    // Clear mesh context from executor's system prompt
    if (reg.executor) {
      reg.executor.clearMeshContext()
    }

    this.wsConnectionManager?.unregisterAgent(filePath)

    // Remove the MESH-BOUND tools from the agent's runtime registry — the ones
    // whose instances close over this manager (msg_send's send callback,
    // agent_discover's directory) or the WS manager. Config tool declarations
    // are left intact so user toggles persist to disk.
    //
    // msg_list / msg_read / msg_update are deliberately NOT removed: they are
    // plain built-ins (registerBuiltInTools registers InboxCheck/InboxRead/
    // InboxUpdate into every registry, mesh or not) that read the agent's OWN
    // inbox — which channel adapters fill independently of the mesh.
    // registerCommunicationTools only tops them up when absent, so unregistering
    // them here would take tools the mesh never provided from an agent that
    // keeps running (a disabled mesh). chat_info is likewise left registered.
    reg.toolRegistry.unregister('msg_send')
    reg.toolRegistry.unregister('agent_discover')
    reg.toolRegistry.unregister('ws_connect')
    reg.toolRegistry.unregister('ws_disconnect')
    reg.toolRegistry.unregister('ws_connections')
    reg.toolRegistry.unregister('ws_send')

    // Clear card builder from workspace
    reg.workspace._cardBuilder = undefined

    this.registeredAgents.delete(filePath)

    this.emitMeshEvent({
      type: 'agent_left',
      payload: { filePath },
      timestamp: Date.now()
    })

    console.log(`[Mesh] Unregistered ${basename(filePath, '.adf')}`)
  }

  /**
   * Handle an incoming message for a specific agent.
   */
  handleIncomingMessage(filePath: string, message: AgentMessage, mentioned: boolean): void {
    const senderHandle = this.resolveAgentHandle(message.from)
    const reg = this.registeredAgents.get(filePath)
    if (!reg) {
      console.warn(`[Mesh] handleIncomingMessage: no agent found for ${filePath}`)
      return
    }

    // Resolve sender DID for allow/block list check
    const senderReg = this.registeredAgents.get(message.from)
    const senderDid = senderReg?.workspace.getDid() ?? message.from

    // Inbound allow/block list check (DID-based)
    const verdict = listVerdict(senderDid, reg.config.messaging)
    if (verdict === 'no_did') {
      console.log(`[Mesh] Inbound message from "${senderHandle}" blocked: sender DID not available`)
      return
    }
    if (verdict === 'blocked') {
      console.log(`[Mesh] Inbound message from "${senderHandle}" blocked by recipient's allow/block list`)
      return
    }

    const recipientName = basename(filePath, '.adf')
    if (process.env.NODE_ENV !== 'production') console.log(`[Mesh] Delivering message: ${senderHandle} -> ${recipientName}`)
    const msgContent = String(message.content)

    // Write to inbox
    const inboxId = reg.workspace.addToInbox({
      from: senderDid,
      content: msgContent,
      parent_id: message.replyTo,
      source: 'mesh',
      received_at: message.timestamp,
      status: 'unread'
    })

    const after = afterDelivery(reg.workspace, inboxId)
    after('inbox_updated', () => this.emit('inbox_updated', { filePath, workspace: reg.workspace } satisfies MeshInboxUpdate))

    this.emitAgentIncoming(filePath, senderHandle, recipientName, msgContent)

    // Fire on_inbox trigger with source and message metadata
    after('on_inbox', () => reg.triggerEvaluator?.onInbox(senderDid, msgContent, {
      mentioned, source: 'mesh',
      messageId: inboxId,
      parentId: message.replyTo
    }))
  }

  /**
   * Deliver an owner-originated message (Studio UI, e.g. fleet map group
   * command) to a registered agent's inbox and fire its on_inbox trigger so
   * the agent wakes. Mirrors handleIncomingMessage's inbox path, but the
   * sender is the human owner (principal), so the recipient's allow/block
   * list is intentionally not consulted.
   *
   * Returns null when the agent is not registered on the mesh — the caller
   * decides how to handle offline delivery.
   */
  deliverOwnerMessage(
    filePath: string,
    content: string,
    ownerDid: string
  ): { success: boolean; messageId: string } | null {
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return null

    const inboxId = reg.workspace.addToInbox({
      from: ownerDid,
      sender_alias: 'owner',
      content,
      source: 'user',
      received_at: Date.now(),
      status: 'unread'
    })

    const after = afterDelivery(reg.workspace, inboxId)
    after('inbox_updated', () => this.emit('inbox_updated', { filePath, workspace: reg.workspace } satisfies MeshInboxUpdate))

    // Record the message in the loop NOW — the trigger turn may run much
    // later (busy agent, hold) or never (on_inbox disabled/filtered), and the
    // owner's message must be visible in the conversation the moment it's
    // sent. Verbatim, like chat — the executor skips its own loop write for
    // owner-sourced inbox triggers so this stays a single row. The seq rides
    // the trigger so the inlined session message still gets its [S<seq>].
    //
    // RT-F16: resolve the TARGET LOOP *before* appending. The pre-append
    // happens here, but the turn runs wherever `on_inbox` points — so an
    // unresolved append would leave the row in main's stream while a side loop
    // read it and answered from a stream that never held it. When the event
    // fans out to several loops there is no single stream to pre-append to, so
    // the row is written by each woken loop instead (inboxPreAppendLoop).
    const targetLoop = inboxPreAppendLoop(reg.config)
    const loopSeq = targetLoop === null
      ? undefined
      : reg.workspace.forLoop(targetLoop).appendToLoop('user', [{ type: 'text', text: content }])

    // Fire on_inbox trigger so the agent wakes on the message
    after('on_inbox', () => reg.triggerEvaluator?.onInbox(ownerDid, content, {
      mentioned: true,
      source: 'user',
      messageId: inboxId,
      loopSeq,
      ...(targetLoop !== null ? { preAppendedLoop: targetLoop } : {})
    }))

    return { success: true, messageId: inboxId }
  }

  /**
   * Run the ALF ingress crypto tier (verify message signature → decrypt
   * payload → verify payload signature) for a registered recipient. This is
   * the single implementation shared by every inbound transport — same-runtime
   * local delivery, the WS cold path (via processIngressMessage), and the HTTP
   * mesh inbox (via the mesh-server preHandler). The recipient's derived key
   * comes from this manager's map, so password-protected keystores decrypt.
   *
   * Returns the pipeline result: `data` is the (verified, decrypted) message,
   * `rejected` carries an HTTP-style code + reason when a step fails.
   */
  async runInboundCrypto(filePath: string, message: AlfMessage): Promise<AlfPipelineResult> {
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return { data: message, rejected: { code: 404, reason: 'Recipient not registered' } }
    const ctx: AlfPipelineContext = {
      direction: 'ingress',
      workspace: reg.workspace,
      localDid: reg.workspace.getDid() ?? reg.config.id,
      remoteDid: typeof message.from === 'string' ? message.from : '',
      security: reg.config.security ?? {},
      derivedKey: this.derivedKeys.get(filePath) ?? null
    }
    return this.pipeline.processIngress(message, ctx)
  }

  /**
   * Process an ALF message through the ingress pipeline and store in inbox.
   * Used by both local delivery and WS cold-path callback.
   */
  async processIngressMessage(
    recipientFilePath: string,
    message: AlfMessage,
    returnPath?: string,
    _source: string = 'mesh',
    transport?: { identityVerified?: boolean; remoteDid?: string }
  ): Promise<{ success: boolean; messageId?: string; error?: string; statusCode?: number }> {
    const recipientReg = this.registeredAgents.get(recipientFilePath)
    if (!recipientReg) {
      return { success: false, error: 'Recipient not registered', statusCode: 404 }
    }

    try {
      const senderDid = message.from

      // Shared ingress crypto (verify + decrypt) — see runInboundCrypto.
      const ingressResult = await this.runInboundCrypto(recipientFilePath, message)
      if (ingressResult.rejected) {
        return { success: false, error: `Ingress rejected: ${ingressResult.rejected.reason}`, statusCode: ingressResult.rejected.code }
      }
      message = ingressResult.data
      // The sender is verified when the message signature checked against its
      // DID (the pipeline stamps message_verified on every message), whatever
      // the transport: `from` alone is wire data, and a connection says who
      // opened it, not who sent this message.
      const signed = message.meta?.message_verified === true

      // The signature covers `to` and `id`, so a signed message counts for the
      // DID it names (this agent's current or an earlier one) and only once.
      if (signed && typeof message.to === 'string' && message.to.startsWith('did:') &&
        message.to !== recipientReg.workspace.getDid() && !recipientReg.workspace.getDidHistory().includes(message.to)) {
        return { success: false, error: 'Message is addressed to a different agent', statusCode: 403 }
      }
      const wireId = signed && typeof message.id === 'string' && message.id ? message.id : null
      // A sender's own retry gets the answer the first delivery got.
      const alreadyStored = () => wireId === null ? null : recipientReg.workspace.findInboxMessage(senderDid, wireId)

      // Transport identity stamps are runtime facts, never wire data: discard
      // whatever arrived and re-stamp only what was verified here: the message
      // is signed by the DID that the connection was opened with.
      // Done AFTER the crypto tier so it cannot perturb the signed message body
      // (message.meta is covered by the message signature).
      const identityMeta = { ...message.meta }
      delete identityMeta.identity_verified
      delete identityMeta.ws_remote_did
      if (transport) {
        identityMeta.identity_verified = signed && transport.identityVerified === true
        if (transport.remoteDid) identityMeta.ws_remote_did = transport.remoteDid
      }
      message = { ...message, meta: identityMeta }

      // Inbound allow/block list check (DID-based)
      const verdict = listVerdict(senderDid, recipientReg.config.messaging)
      if (verdict === 'no_did') {
        return { success: false, error: 'Sender DID not available; cannot evaluate allow/block list', statusCode: 400 }
      }
      if (verdict === 'blocked') {
        return { success: false, error: 'Sender blocked by allow/block list', statusCode: 403 }
      }

      const stored = alreadyStored()
      if (stored) return { success: true, messageId: stored }

      // Run inbox custom middleware
      const inboxMw = recipientReg.config.security?.middleware?.inbox
      if (inboxMw?.length && recipientReg.codeSandboxService && recipientReg.adfCallHandler) {
        const mwResult = await executeMiddlewareChain(
          inboxMw,
          { point: 'inbox', data: message, meta: {} },
          recipientReg.workspace,
          recipientReg.codeSandboxService,
          recipientReg.adfCallHandler,
          recipientReg.config.id
        )
        if (mwResult.rejected) {
          return { success: false, error: `Inbox middleware rejected: ${mwResult.rejected.reason}`, statusCode: mwResult.rejected.code }
        }
        if (mwResult.data) {
          message = mwResult.data as AlfMessage
        }
        // The same message may have arrived while the middleware ran.
        const storedMeanwhile = alreadyStored()
        if (storedMeanwhile) return { success: true, messageId: storedMeanwhile }
      }

      const receivedAt = Date.now()

      // Audit: capture full message (already has inline data from wire) before flattening
      try { recipientReg.workspace.auditMessage('inbox', JSON.stringify(message), message.id) } catch { /* best-effort */ }

      const flattened = flattenMessageToInbox(message, receivedAt)
      if (returnPath) flattened.return_path = returnPath
      // Inline files become workspace files; the inbox row keeps only the path.
      // All are stored or none: a failed write fails the message, and the sender can retry.
      const received = message
      const inboxId = recipientReg.workspace.atomically(() => {
        if (received.payload.attachments?.length) {
          flattened.attachments = this.importInlineAttachments(recipientReg.workspace, received, importDirName(received))
        }
        return recipientReg.workspace.addToInbox(flattened)
      })

      const after = afterDelivery(recipientReg.workspace, inboxId)

      // Fire on_inbox trigger
      const content = typeof message.payload.content === 'string'
        ? message.payload.content
        : JSON.stringify(message.payload.content)
      after('on_inbox', () => recipientReg.triggerEvaluator?.onInbox(senderDid, content, {
        mentioned: true,
        source: 'mesh',
        messageId: inboxId,
        parentId: flattened.parent_id,
        threadId: flattened.thread_id
      }))

      after('inbox_updated', () => this.emit('inbox_updated', { filePath: recipientFilePath, workspace: recipientReg.workspace } satisfies MeshInboxUpdate))
      this.emitAgentIncoming(recipientFilePath, String(senderDid ?? 'unknown'), recipientReg.handle, content)

      // Fleet map: draw the incoming trace from the sender's base station.
      // returnPath carries the transport-observed origin; reply_to is the
      // WS cold path's fallback (no HTTP transport context there). The sender
      // is named only when verified, so an unsigned message cannot be drawn
      // from a managed runtime's tile; it stays on the peer station.
      this.emitPeerStationIngress(
        recipientFilePath,
        returnPath ?? (typeof message.reply_to === 'string' ? message.reply_to : undefined),
        signed ? senderDid : undefined
      )

      return { success: true, messageId: inboxId }
    } catch (error) {
      return { success: false, error: `Ingress processing failed: ${error}`, statusCode: 500 }
    }
  }

  /**
   * Send a message to a single recipient identified by DID + delivery address.
   * Uses local fast path for same-runtime agents, HTTP POST for remote.
   */
  async sendMessage(
    fromFilePath: string,
    recipient: string,
    address: string | undefined,
    content: string,
    subject?: string,
    threadId?: string,
    parentId?: string,
    attachments?: string[],
    meta?: Record<string, unknown>,
    messageMeta?: Record<string, unknown>,
    contentType?: string
  ): Promise<{ success: boolean; messageId?: string; statusCode?: number; error?: string }> {
    console.log(`[Mesh] sendMessage: from=${fromFilePath} to="${recipient}" address="${address}"`)

    // Get sender's registration
    const senderReg = this.registeredAgents.get(fromFilePath)
    if (!senderReg) {
      return { success: false, error: 'Sender agent not registered in mesh' }
    }

    const senderConfig = senderReg.config
    const senderHandle = senderReg.handle
    // Identity is opt-in: when the agent has no DID, send as the handle. Receivers
    // discriminate by the `did:` prefix and skip signature verification for bare handles.
    // Use `||` not `??` — getDid() can return an empty string when no keypair is configured.
    const senderDid = senderReg.workspace.getDid() || senderHandle
    const network = senderConfig.messaging?.network ?? 'devnet'

    // A URL is not `{adapterType}:{id}`: "http://host/..." must not read as adapter "http".
    if (isUrlRecipient(recipient)) return { success: false, error: urlRecipientError(recipient) }

    // --- Adapter routing: recipient matching `{adapterType}:{id}` ---
    const adapterManager = this.adapterManagers.get(fromFilePath)
    const colonIdx = recipient.indexOf(':')
    const isAdapterRecipient = colonIdx > 0 && !recipient.startsWith('did:')
    if (isAdapterRecipient) {
      const adapterType = recipient.slice(0, colonIdx)
      const recipientId = recipient.slice(colonIdx + 1)
      if (adapterManager?.isConnected(adapterType)) {
        return this.sendViaAdapter(senderReg, adapterManager, adapterType, recipientId, recipient, content, subject, threadId, parentId, attachments, messageMeta, contentType)
      }
      // Adapter recipient but routing failed — return specific error instead of falling through to mesh
      if (!adapterManager) {
        const err = `No adapter manager configured for this agent. Cannot deliver to ${adapterType} recipient.`
        console.warn(`[Mesh] No adapter manager for agent ${fromFilePath} — cannot route to ${adapterType}:${recipientId}`)
        try { senderReg.workspace.insertLog('error', 'mesh', 'adapter_send_failed', adapterType, err) } catch { /* non-fatal */ }
        return { success: false, error: err }
      }
      const status = adapterManager.getStatus(adapterType)
      const err = `Adapter "${adapterType}" is not connected (status: ${status ?? 'not running'}). Message cannot be delivered.`
      console.warn(`[Mesh] Adapter "${adapterType}" not connected (status: ${status ?? 'not found'}) — cannot deliver to ${recipientId}`)
      try { senderReg.workspace.insertLog('warn', 'mesh', 'adapter_send_failed', adapterType, err) } catch { /* non-fatal */ }
      return { success: false, error: err }
    }

    // Also check reply routing: if parentId references an inbox message from an adapter
    if (adapterManager && parentId && !address) {
      const parentMsg = senderReg.workspace.getInboxMessageById(parentId)
      if (parentMsg && parentMsg.source && parentMsg.source !== 'mesh') {
        if (adapterManager.isConnected(parentMsg.source)) {
          const chatId = (parentMsg.source_context as Record<string, unknown> | undefined)?.chat_id
          const recipientId = chatId ? String(chatId) : parentMsg.from.replace(`${parentMsg.source}:`, '')
          return this.sendViaAdapter(senderReg, adapterManager, parentMsg.source, recipientId, `${parentMsg.source}:${recipientId}`, content, subject, threadId, parentId, attachments, messageMeta, contentType)
        }
        // Parent is from an adapter but the adapter isn't connected
        const status = adapterManager.getStatus(parentMsg.source)
        const replyErr = `Adapter "${parentMsg.source}" is not connected (status: ${status ?? 'not running'}). Cannot reply to ${parentMsg.source} message.`
        console.warn(`[Mesh] Reply routing: adapter "${parentMsg.source}" not connected (status: ${status ?? 'not found'})`)
        try { senderReg.workspace.insertLog('warn', 'mesh', 'adapter_send_failed', parentMsg.source, replyErr) } catch { /* non-fatal */ }
        return { success: false, error: replyErr }
      }
    }

    // Resolve reply-to URL for outbound POST (card.endpoints.inbox > reply_to > auto-derived)
    const replyToUrl = senderConfig.card?.endpoints?.inbox
      ?? senderConfig.reply_to
      ?? this.agentUrl(senderReg.handle, 'inbox')

    // Allow/block list check (DID-based)
    let recipientLocal = this.resolveLocalAgent(recipient) ?? this.resolveLocalAgentByUrl(address)
    // Checked again after the outbox middleware, which can change the recipient.
    // A handle is checked only there, as the middleware can resolve it to a DID.
    const listSender = { did: senderDid, messaging: senderConfig.messaging }
    if (recipientLocal || recipient.startsWith('did:')) {
      const refusal = listRefusal(listSender, recipient, recipientLocal)
      if (refusal) return { success: false, error: refusal }
    }

    // For mesh delivery, address is required
    if (!address) {
      return { success: false, error: 'Delivery address is required for mesh recipients' }
    }

    // The wire message, the outbox audit, and the local copy share these bytes.
    const route = recipientLocal ? 'local' : this.wsConnectionManager?.findConnectionByDid(fromFilePath, recipient) ? 'ws' : 'http'
    const encrypted = () => (senderConfig.security?.level ?? 0) >= 2 && recipient.startsWith('did:')
    const read = this.readAttachments(senderReg.workspace, attachments, route, encrypted())
    if ('error' in read) return { success: false, error: read.error }
    let files: OutgoingFile[] = read.files.map(({ data, ...file }) => ({
      data,
      record: { path: file.path, filename: file.filename, content_type: file.mimeType, transfer: 'inline', size_bytes: file.size } satisfies StoredAttachment
    }))

    const timestamp = Date.now()

    const outboxMw = senderConfig.security?.middleware?.outbox
    const runsOutboxMw = !!outboxMw?.length && !!senderReg.codeSandboxService && !!senderReg.adfCallHandler

    // Build ALF message (card is the URL to sender's card endpoint)
    const senderCardUrl = this.agentUrl(senderReg.handle, 'card')
    let message = buildAlfMessage({
      from: senderDid,
      to: recipient,
      replyTo: replyToUrl,
      network,
      content,
      contentType,
      subject,
      threadId,
      parentId,
      senderAlias: senderHandle,
      cardUrl: senderCardUrl,
      meta: messageMeta,
      payloadMeta: meta,
      // Another runtime can only read the bytes we put on the wire, so remote
      // sends carry them inline (ALF spec, Attachments: `data` is required for
      // `transfer: 'inline'`). They go in before signing so the signature
      // covers them. Same-runtime delivery copies the file directly instead,
      // unless outbox middleware runs: it sees the same message for every recipient.
      attachments: files.map(({ data, record: { path: _path, ...wire } }) =>
        recipientLocal && !runsOutboxMw ? wire : { ...wire, data: data?.toString('base64') })
    })

    // Create EgressContext for outbox middleware — default to HTTP
    const egressCtx: EgressContext = {
      message,
      transport: { address, method: 'http' },
      agent: { did: senderDid }
    }

    // Run outbox custom middleware (Tier 3) — operates on EgressContext
    if (outboxMw?.length && senderReg.codeSandboxService && senderReg.adfCallHandler) {
      const mwResult = await executeMiddlewareChain(
        outboxMw,
        { point: 'outbox', data: egressCtx, meta: {} },
        senderReg.workspace,
        senderReg.codeSandboxService,
        senderReg.adfCallHandler,
        senderConfig.id
      )
      if (mwResult.rejected) {
        return { success: false, error: `Outbox middleware rejected: ${mwResult.rejected.reason}` }
      }
      if (!isEgressContext(mwResult.data)) {
        return { success: false, error: 'Outbox middleware returned an invalid message' }
      }
      // Middleware can change the message and the address, not the transport or its connection.
      const changed = filesAfterMiddleware(mwResult.data.message, files)
      if ('error' in changed) return { success: false, error: changed.error }
      message = changed.message
      files = changed.files
      address = mwResult.data.transport.address
      if (message.to !== recipient) {
        recipient = message.to
        recipientLocal = this.resolveLocalAgent(recipient) ?? this.resolveLocalAgentByUrl(address)
      }
      egressCtx.message = message
      egressCtx.transport = { address, method: 'http' }
    }
    const refusal = listRefusal(listSender, recipient, recipientLocal)
    if (refusal) return { success: false, error: refusal }
    // Middleware can add files. For another runtime the size of the whole message is checked below.
    const tooMuch = recipientLocal && totalTooLarge(files.reduce((sum, f) => sum + (f.data?.length ?? 0), 0), 'local', encrypted())
    if (tooMuch) return { success: false, error: `Message not sent. ${tooMuch}.` }

    // Resolve transport: local → WS → HTTP (runs after custom middleware)
    resolveTransport(egressCtx, fromFilePath, !!recipientLocal, this.wsConnectionManager)

    // Run egress pipeline (Tier 1 — signing, encryption based on security level)
    const pipelineCtx: AlfPipelineContext = {
      direction: 'egress',
      workspace: senderReg.workspace,
      localDid: senderDid,
      remoteDid: recipient,
      security: senderConfig.security ?? {},
      derivedKey: this.derivedKeys.get(fromFilePath) ?? null
    }
    const pipelineResult = await this.pipeline.processEgress(message, pipelineCtx)
    if (pipelineResult.rejected) {
      return { success: false, error: `Egress pipeline rejected: ${pipelineResult.rejected.reason}` }
    }
    message = pipelineResult.data

    const { method } = egressCtx.transport
    const body = method === 'local' ? '' : JSON.stringify(message)
    const oversized = method === 'local' ? null : tooLarge(body, method)
    if (oversized) return { success: false, error: oversized }

    // Audit: capture full outbox message with inline attachment data before tombstoning
    try {
      const auditMsg = {
        ...message,
        payload: {
          ...message.payload,
          attachments: files.map(({ data, record: { path: _path, ...wire } }) => ({ ...wire, data: data?.toString('base64') }))
        }
      }
      senderReg.workspace.auditMessage('outbox', JSON.stringify(auditMsg), message.id)
    } catch { /* audit is best-effort */ }

    // Write to sender's outbox (with new fields)
    const outboxId = senderReg.workspace.addToOutbox({
      from: senderDid,
      to: recipient,
      address,
      reply_to: replyToUrl,
      network,
      thread_id: threadId,
      parent_id: parentId,
      subject,
      content,
      content_type: contentType,
      meta,
      attachments: files.length > 0 ? files.map(f => f.record) : undefined,
      message_id: message.id,
      owner: message.meta?.owner as string | undefined,
      card: message.meta?.card as string | undefined,
      return_path: replyToUrl,
      created_at: timestamp,
      status: 'pending',
      sender_alias: senderHandle,
      original_message: tombstoneMessage(message)
    })

    const afterSend = afterDelivery(senderReg.workspace, outboxId)

    // Attempt local delivery
    if (egressCtx.transport.method === 'local' && recipientLocal) {
      // Enforce recipient's messaging.visibility tier on in-process delivery.
      // Uses the same reason strings as the HTTP preHandler (mesh-server enforceVisibility)
      // but returns a tool-level error envelope rather than an HTTP 403.
      const recipientVisibility = recipientLocal.config.messaging?.visibility ?? 'localhost'
      const localScope = ancestorScope(fromFilePath, recipientLocal.filePath)
      if (!permits(recipientVisibility, localScope)) {
        senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
        return { success: false, error: denialReason(recipientVisibility) }
      }

      try {
        // Shared ingress crypto (verify + decrypt) — enforce recipient's
        // security config on local delivery. See runInboundCrypto.
        const ingressResult = await this.runInboundCrypto(recipientLocal.filePath, message)
        if (ingressResult.rejected) {
          senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
          return { success: false, error: `Recipient rejected: ${ingressResult.rejected.reason}` }
        }
        message = ingressResult.data

        // From here on the message has its files inline, as one from another runtime.
        message = {
          ...message,
          payload: {
            ...message.payload,
            attachments: message.payload.attachments?.map((a, i) =>
              a.data === undefined && files[i]?.data ? { ...a, data: files[i].data.toString('base64') } : a)
          }
        }

        // Run inbox custom middleware (after verification, before storage)
        const recipientConfig = recipientLocal.config
        const inboxMw = recipientConfig.security?.middleware?.inbox
        if (inboxMw?.length && recipientLocal.codeSandboxService && recipientLocal.adfCallHandler) {
          const mwResult = await executeMiddlewareChain(
            inboxMw,
            { point: 'inbox', data: message, meta: {} },
            recipientLocal.workspace,
            recipientLocal.codeSandboxService,
            recipientLocal.adfCallHandler,
            recipientConfig.id
          )
          if (mwResult.rejected) {
            senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
            return { success: false, error: `Inbox middleware rejected: ${mwResult.rejected.reason}` }
          }
          if (mwResult.data) {
            message = mwResult.data as AlfMessage
          }
        }

        // The inbox row and the files, copied to imported/<sender>/, arrive together or not at all.
        const delivered = message
        const inboxId = recipientLocal.workspace.atomically(() => {
          const row = flattenMessageToInbox(delivered, timestamp)
          if (delivered.payload.attachments?.length) {
            row.attachments = this.importInlineAttachments(recipientLocal.workspace, delivered, senderHandle)
          }
          return recipientLocal.workspace.addToInbox(row)
        })

        // Audit: capture full message with inline attachment data before stripping
        try {
          recipientLocal.workspace.auditMessage('inbox', JSON.stringify(message), message.id)
        } catch { /* audit is best-effort */ }

        // Update outbox: delivered (local, no status_code)
        afterSend('outbox status', () => senderReg.workspace.updateOutboxStatus(outboxId, 'delivered', Date.now()))

        const afterReceipt = afterDelivery(recipientLocal.workspace, inboxId)
        afterReceipt('inbox_updated', () => this.emit('inbox_updated', { filePath: recipientLocal.filePath, workspace: recipientLocal.workspace } satisfies MeshInboxUpdate))
        this.emitAgentIncoming(recipientLocal.filePath, senderHandle, recipientLocal.handle, content)

        // Fire on_inbox trigger
        afterReceipt('on_inbox', () => recipientLocal.triggerEvaluator?.onInbox(senderDid, content, {
          mentioned: true, source: 'mesh',
          messageId: inboxId,
          parentId,
          threadId
        }))

        // Log to message bus
        const recipientHandle = recipientLocal.handle
        afterSend('message bus log', () => this.messageBus.logEntry({
          timestamp,
          messageId: outboxId,
          from: senderHandle,
          to: [recipientHandle],
          channel: '*',
          type: 'message',
          content,
          delivered: true,
          deliveredTo: [recipientHandle]
        }))

        // Fleet map: light the sender→recipient edge. Same event contract as
        // the peer-station and adapter emitters (filePath = source tile,
        // toFilePaths = destination tiles) — without this, local same-runtime
        // traffic never pulsed and edges only appeared via the 5s debug poll.
        // Self-sends are skipped: a degenerate `x|x` route draws nothing useful.
        if (recipientLocal.filePath !== fromFilePath) {
          afterSend('mesh_event', () => this.emit('mesh_event', {
            type: 'message_routed',
            payload: { filePath: fromFilePath, toFilePaths: [recipientLocal.filePath] },
            timestamp: Date.now()
          }))
        }

        console.log(`[Mesh] Local delivery: ${senderHandle} -> ${recipientHandle}`)
        return { success: true, messageId: inboxId }
      } catch (error) {
        console.error(`[Mesh] Local delivery failed:`, error)
        senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
        try { senderReg.workspace.insertLog('error', 'egress', 'delivery_failed', recipient, `Local delivery failed: ${String(error).slice(0, 200)}`) } catch { /* non-fatal */ }
        return { success: false, error: `Local delivery failed: ${error}` }
      }
    }

    const needsUpdate = this.wsConnectionManager?.needsUpdate(fromFilePath, recipient) ?? false

    // WebSocket delivery
    if (egressCtx.transport.method === 'ws' && egressCtx.transport.connection_id && this.wsConnectionManager) {
      try {
        const result = await this.wsConnectionManager.send(egressCtx.transport.connection_id, body, fromFilePath)
        if (result.success) {
          // WS delivery has no HTTP status — bind SQL NULL, never `undefined`
          // (better-sqlite3 throws on undefined bind values).
          afterSend('outbox status', () => senderReg.workspace.updateOutboxDeliveryFull(outboxId, 'delivered', null, Date.now()))
          console.log(`[Mesh] WS delivery to ${recipient} via ${egressCtx.transport.connection_id}`)
          this.emitPeerStationTraffic(senderReg.filePath, address, recipient)
          return { success: true, messageId: outboxId }
        }
      } catch { /* fall through to HTTP */ }
      // WS delivery failed — fall through to HTTP
      console.warn(`[Mesh] WS delivery failed, falling back to HTTP`)
      const oversizedForHttp = tooLarge(body, 'http')
      if (oversizedForHttp) {
        senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
        return { success: false, error: `The WebSocket connection to the recipient failed. ${oversizedForHttp}` }
      }
    }

    // HTTP delivery for remote agents — POST full ALF message. The sender's
    // network limit applies here, where the message leaves this runtime.
    try {
      // The msg_send call that sends it stops the request.
      const stop = currentToolSignal()
      const deadline = AbortSignal.timeout(DELIVERY_TIMEOUT_MS)
      const response = await deliverOverHttp(this.networks.egressGuard(senderConfig.id, PEER_EGRESS()))(address, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: stop ? AbortSignal.any([stop, deadline]) : deadline,
      })

      const statusCode = response.status
      const deliveredAt = Date.now()

      if (statusCode >= 200 && statusCode < 300) {
        afterSend('outbox status', () => senderReg.workspace.updateOutboxDeliveryFull(outboxId, 'delivered', statusCode, deliveredAt))
        let messageId: string | undefined
        try {
          const answer = await readCapped(response, DELIVERY_RESPONSE_MAX_BYTES)
          if (Buffer.isBuffer(answer)) messageId = (JSON.parse(answer.toString('utf8')) as { message_id?: string }).message_id
        } catch { /* ignore parse errors */ }
        console.log(`[Mesh] HTTP delivery to ${address}: ${statusCode}`)
        this.emitPeerStationTraffic(senderReg.filePath, address, recipient)
        return { success: true, messageId, statusCode }
      } else {
        void response.body?.cancel().catch(() => { /* best effort */ })
        const hint = deliveryHint(body, needsUpdate, statusCode)
        senderReg.workspace.updateOutboxDeliveryFull(outboxId, 'failed', statusCode, deliveredAt)
        console.warn(`[Mesh] HTTP delivery to ${address} failed: ${statusCode}`)
        try { senderReg.workspace.insertLog('warn', 'egress', 'delivery_failed', recipient, `HTTP ${statusCode} from ${address}${hint}`) } catch { /* non-fatal */ }
        return { success: false, statusCode, error: `HTTP ${statusCode}${hint}` }
      }
    } catch (error) {
      const hint = deliveryHint(body, needsUpdate)
      senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
      console.error(`[Mesh] HTTP delivery error:`, error)
      try { senderReg.workspace.insertLog('error', 'egress', 'delivery_failed', recipient, `HTTP delivery failed: ${String(error).slice(0, 200)}${hint}`) } catch { /* non-fatal */ }
      return { success: false, error: `HTTP delivery failed: ${error}${hint}` }
    }
  }

  /**
   * Fleet map: a message just left for another runtime — light that peer's
   * base station (matched by host:port against the discovered peer list).
   * Best-effort; unknown addresses simply draw nothing.
   */
  private emitPeerStationTraffic(senderFilePath: string, address: string, recipientId?: string): void {
    if (!this.mdnsService) return
    try {
      const target = new URL(address)
      const peer = this.mdnsService.getDiscoveredRuntimes().find((p) => {
        try {
          const u = new URL(p.url)
          return u.hostname === target.hostname && u.port === target.port
        } catch {
          return false
        }
      })
      if (!peer) return
      this.emit('mesh_event', {
        type: 'message_routed',
        payload: {
          filePath: senderFilePath,
          toFilePaths: [`station:peer:${peer.runtime_id}`],
          // The recipient DID/handle lets the station light the exact tile the
          // message is bound for, not just the runtime as a whole. The tile
          // carries the same identifier (card DID, handle fallback).
          ...(recipientId ? { toPeerAgent: { runtimeId: peer.runtime_id, id: recipientId } } : {})
        },
        timestamp: Date.now()
      })
    } catch { /* station lighting is decorative */ }
  }

  /**
   * Fleet map: an ALF message just ARRIVED from another runtime — draw the
   * trace from that peer's base station to the receiving tile. Mirror of
   * emitPeerStationTraffic (which lights the outbound direction on the
   * sender's map); without this only the sender ever sees the message fly.
   * Matched by the ingress return path's host against the discovered peer
   * list; host-only fallback covers port drift. Best-effort and decorative.
   * `senderId` is a verified sender DID only (processIngressMessage).
   */
  private emitPeerStationIngress(recipientFilePath: string, fromUrl?: string, senderId?: string): void {
    if (!this.mdnsService || !fromUrl) return
    try {
      const source = new URL(fromUrl)
      const peers = this.mdnsService.getDiscoveredRuntimes()
      const byHostPort = (p: { url: string }): boolean => {
        try {
          const u = new URL(p.url)
          return u.hostname === source.hostname && u.port === source.port
        } catch {
          return false
        }
      }
      const byHost = (p: { url: string }): boolean => {
        try {
          return new URL(p.url).hostname === source.hostname
        } catch {
          return false
        }
      }
      const peer = peers.find(byHostPort) ?? peers.find(byHost)
      if (!peer) return
      this.emit('mesh_event', {
        type: 'message_routed',
        payload: {
          filePath: `station:peer:${peer.runtime_id}`,
          toFilePaths: [recipientFilePath],
          // The verified sender DID, so a map that manages the sending runtime
          // draws the trace from the sender's own tile (mirror of toPeerAgent).
          ...(senderId ? { fromPeerAgent: { runtimeId: peer.runtime_id, id: senderId } } : {})
        },
        timestamp: Date.now()
      })
    } catch { /* station lighting is decorative */ }
  }

  /**
   * Resolve message recipients based on to/channel/directory filters
   */
  private async resolveRecipients(
    fromFilePath: string,
    to: string[],
    channels: string[],
    includeSubdirectories: boolean
  ): Promise<RegisteredAgent[]> {
    const recipients: RegisteredAgent[] = []
    const fromReg = this.registeredAgents.get(fromFilePath)
    if (!fromReg) return recipients

    // If specific recipients named, resolve them
    if (to.length > 0) {
      for (const name of to) {
        const resolvedPath = this.resolveFilePath(name, fromFilePath)
        if (resolvedPath) {
          const reg = this.registeredAgents.get(resolvedPath)
          if (reg && reg !== fromReg) {
            recipients.push(reg)
          }
        }
      }
      return recipients
    }

    // Broadcast: deliver to all agents in same tracked directory
    const fromDir = dirname(fromFilePath)

    for (const [filePath, reg] of this.registeredAgents) {
      if (filePath === fromFilePath) continue
      if (reg.trackedDirRoot !== fromReg.trackedDirRoot) continue

      if (!includeSubdirectories) {
        const regDir = dirname(filePath)
        if (regDir !== fromDir) continue
      }

      recipients.push(reg)
    }

    return recipients
  }

  /**
   * Get statuses of all registered agents for the UI.
   */
  getAgentStatuses(): MeshAgentStatus[] {
    const statuses: MeshAgentStatus[] = []

    for (const [filePath, reg] of this.registeredAgents) {
      const didHistory = reg.workspace.getDidHistory()
      // Timer horizon — the soonest enabled future timer, so a sleeping tile
      // can say when it wakes instead of just looking dead
      let nextWakeAt: number | undefined
      let nextWakeLabel: string | undefined
      let nextWakeSchedule: import('../../shared/types/adf-v02.types').TimerSchedule | undefined
      let nextWakeScope: 'agent' | 'system' | undefined
      try {
        const now = Date.now()
        for (const t of reg.workspace.getTimers()) {
          if (t.expired || !t.next_wake_at || t.next_wake_at <= now) continue
          if (nextWakeAt === undefined || t.next_wake_at < nextWakeAt) {
            nextWakeAt = t.next_wake_at
            nextWakeLabel = t.payload ? t.payload.slice(0, 48) : undefined
            nextWakeSchedule = t.schedule
            nextWakeScope = t.scope.includes('agent') ? 'agent' : 'system'
          }
        }
      } catch { /* vitals only */ }
      statuses.push({
        filePath,
        handle: reg.handle,
        did: reg.workspace.getDid() ?? undefined,
        agentId: reg.config.id,
        parentDid: reg.workspace.getMeta('adf_parent_did') || undefined,
        didHistory: didHistory.length > 0 ? didHistory : undefined,
        icon: reg.config.icon,
        state: 'idle' as AgentState,
        status: reg.workspace.getMeta('status') ?? undefined,
        model: reg.config.model?.model_id || undefined,
        trackedDirRoot: reg.trackedDirRoot,
        createdAt: reg.workspace.getMeta('adf_created_at') ?? undefined,
        servedUrl: reg.config.serving?.public?.enabled
          ? this.agentUrl(reg.handle)
          : undefined,
        nextWakeAt,
        nextWakeLabel,
        nextWakeSchedule,
        nextWakeScope,
        participating: true,
        canReceive: reg.config.messaging?.receive ?? false,
        sendMode: reg.config.messaging?.mode,
        visibility: reg.config.messaging?.visibility ?? 'localhost',
        apiRouteCount: reg.config.serving?.api?.length ?? 0,
        publicEnabled: reg.config.serving?.public?.enabled ?? false,
        sharedCount: reg.config.serving?.shared?.patterns?.length ?? 0
      })
    }

    return statuses
  }

  /**
   * Roster projection for an executor's mesh-topology dynamic instruction —
   * exactly the two fields that reach the prompt, and nothing else.
   *
   * The executor used to read this off getAgentDirectory(), which builds a full
   * signed AlfAgentCard per registered agent on every model iteration: workspace
   * DB reads, listFiles + a picomatch compile, attestation reads, a signing-key
   * read (sqlite + AES) and a real ed25519 signature. None of that reaches the
   * prompt, and because `signed_at`/`signature` differ per build the executor's
   * change-detection snapshot never matched, so the topology block — documented
   * as emitted only on change — was injected into every request. Signed cards
   * stay where they are actually consumed: the directory endpoints
   * (getDirectoryForScope / getDirectoryForAgent).
   */
  getMeshContext(excludeFilePath?: string): { handle: string; description: string }[] {
    const roster: { handle: string; description: string }[] = []
    for (const [filePath, reg] of this.registeredAgents) {
      if (filePath === excludeFilePath) continue
      roster.push({ handle: reg.handle, description: reg.config.description ?? '' })
    }
    return roster
  }

  /**
   * Get agent directory for the list_agents tool.
   * Returns full agent cards (AlfAgentCard) decorated with in_subdirectory and source.
   */
  getAgentDirectory(excludeFilePath?: string): (AlfAgentCard & { in_subdirectory: boolean; source: 'local-runtime' })[] {
    const directory: (AlfAgentCard & { in_subdirectory: boolean; source: 'local-runtime' })[] = []
    const excludeDir = excludeFilePath ? dirname(excludeFilePath) : null

    // Include all agents on the runtime (excluding the caller)
    for (const [filePath, reg] of this.registeredAgents) {
      if (filePath !== excludeFilePath) {
        const agentDir = dirname(filePath)
        const inSubdirectory = excludeDir ? agentDir !== excludeDir && agentDir.startsWith(excludeDir + sep) : false

        const servable: ServableAgent = {
          handle: reg.handle,
          filePath: reg.filePath,
          config: reg.config,
          workspace: reg.workspace,
          triggerEvaluator: reg.triggerEvaluator,
          adfCallHandler: reg.adfCallHandler,
          codeSandboxService: reg.codeSandboxService,
          getSigningKey: () => reg.workspace.getSigningKeys(this.derivedKeys.get(filePath) ?? null)?.privateKey ?? null
        }

        // Same-runtime caller: serve loopback URLs. The directory HTTP endpoint
        // provides observer-aware hosts for remote callers (see getDirectoryForScope).
        const card = buildAgentCard(servable, '127.0.0.1', this.meshPort)
        directory.push({ ...card, in_subdirectory: inSubdirectory, source: 'local-runtime' })
      }
    }

    return directory
  }

  /**
   * Return agent cards visible to a caller at `callerFilePath`, enforcing
   * the caller's own visibility tier and each target's visibility tier.
   *
   * Rules:
   *   - caller off                → [] (disabled agent sees nothing)
   *   - caller directory-tier     → only ancestor-directory agents that permit 'directory' scope
   *   - caller localhost/lan-tier → any same-runtime agent that permits the ancestor scope
   *
   * Each entry is decorated with `visibility`, `in_subdirectory`, `source`, and `runtime_did`.
   */
  getDirectoryForAgent(callerFilePath: string): AgentDiscoverEntry[] {
    const caller = this.registeredAgents.get(callerFilePath)
    if (!caller) return []
    const callerVisibility = caller.config.messaging?.visibility ?? 'localhost'
    if (callerVisibility === 'off') return []

    const callerDir = dirname(callerFilePath)
    const out: AgentDiscoverEntry[] = []

    for (const [fp, reg] of this.registeredAgents) {
      if (fp === callerFilePath) continue
      const targetVisibility = reg.config.messaging?.visibility ?? 'localhost'
      if (targetVisibility === 'off') continue

      const scope = ancestorScope(callerFilePath, reg.filePath)

      // A directory-tier caller can only discover via directory scope.
      if (callerVisibility === 'directory' && scope !== 'directory') continue

      if (!permits(targetVisibility, scope)) continue

      const servable: ServableAgent = {
        handle: reg.handle,
        filePath: reg.filePath,
        config: reg.config,
        workspace: reg.workspace,
        triggerEvaluator: reg.triggerEvaluator,
        adfCallHandler: reg.adfCallHandler,
        codeSandboxService: reg.codeSandboxService,
        getSigningKey: () => reg.workspace.getSigningKeys(this.derivedKeys.get(reg.filePath) ?? null)?.privateKey ?? null
      }
      // Same-runtime caller (the agent's own LLM asking agent_discover): serve loopback URLs.
      const card = buildAgentCard(servable, '127.0.0.1', this.meshPort)

      const agentDir = dirname(reg.filePath)
      const inSubdirectory = agentDir !== callerDir && agentDir.startsWith(callerDir + sep)

      out.push({
        ...card,
        visibility: targetVisibility,
        in_subdirectory: inSubdirectory,
        source: 'local-runtime',
        runtime_did: undefined, // reserved: populated once the runtime has a stable DID
        // Volatile telemetry beside the signed card (never inside it) — lets a
        // steward sweep its roster's statuses with one discover call.
        status: reg.workspace.getMeta('status') ?? undefined
      })
    }
    return out
  }

  /**
   * Return agent cards filtered by the requester's network scope.
   *
   * Used by the HTTP GET /agents endpoint. Only includes agents whose
   * messaging.visibility permits the given scope; directory-tier agents are
   * never included here (they surface only through same-runtime agent_discover
   * calls, which have the ancestor-path context this HTTP endpoint lacks).
   *
   * `servingHost` is the interface the request arrived on (`request.socket.localAddress`);
   * it drives endpoint URL construction so LAN peers get LAN URLs, loopback peers get
   * loopback URLs. Falls back to loopback when missing (Unix socket, test call, etc.).
   */
  getDirectoryForScope(
    scope: 'localhost' | 'lan' | 'public',
    servingHost?: string | null
  ): (AlfAgentCard & { visibility: string; source: 'local-runtime' })[] {
    const host = servingHost ?? '127.0.0.1'
    const out: (AlfAgentCard & { visibility: string; source: 'local-runtime' })[] = []
    for (const [, reg] of this.registeredAgents) {
      const visibility = reg.config.messaging?.visibility ?? 'localhost'
      if (!permits(visibility, scope)) continue

      const servable: ServableAgent = {
        handle: reg.handle,
        filePath: reg.filePath,
        config: reg.config,
        workspace: reg.workspace,
        triggerEvaluator: reg.triggerEvaluator,
        adfCallHandler: reg.adfCallHandler,
        codeSandboxService: reg.codeSandboxService,
        getSigningKey: () => reg.workspace.getSigningKeys(this.derivedKeys.get(reg.filePath) ?? null)?.privateKey ?? null
      }
      const card = buildAgentCard(servable, host, this.meshPort)
      out.push({ ...card, visibility, source: 'local-runtime' })
    }
    return out
  }

  /**
   * True iff at least one registered agent has the given visibility tier.
   * Used at server start time to derive the network binding posture.
   */
  hasAgentOfTier(tier: 'directory' | 'localhost' | 'lan' | 'public' | 'off'): boolean {
    for (const [, reg] of this.registeredAgents) {
      const v = reg.config.messaging?.visibility ?? 'localhost'
      if (v === tier) return true
    }
    return false
  }

  /**
   * True iff at least one registered agent is reachable (visibility !== 'off').
   * When false, there's no reason to bind the mesh server at all.
   */
  hasAnyReachableAgent(): boolean {
    for (const [, reg] of this.registeredAgents) {
      const v = reg.config.messaging?.visibility ?? 'localhost'
      if (v !== 'off') return true
    }
    return false
  }

  /**
   * Inject the mDNS service (created by the daemon after the mesh server starts).
   * Stored here so `agent_discover(scope: 'all')` can consult the discovered peers.
   */
  setMdnsService(service: MdnsService | null): void {
    this.mdnsService = service
  }

  /** Inject the shared directory fetch cache used for remote `/agents` fetches. */
  setDirectoryFetchCache(cache: DirectoryFetchCache | null): void {
    this.directoryFetchCache = cache
  }

  /** Surface an mDNS discovery as a MeshEvent so the renderer can update live. */
  emitRuntimeDiscovered(peer: DiscoveredRuntime): void {
    this.emitMeshEvent({
      type: 'lan_peer_discovered',
      payload: {
        runtime_id: peer.runtime_id,
        runtime_did: peer.runtime_did,
        host: peer.host,
        port: peer.port,
        url: peer.url,
        directory_path: peer.directory_path
      },
      timestamp: Date.now()
    })
  }

  emitRuntimeExpired(peer: DiscoveredRuntime): void {
    this.emitMeshEvent({
      type: 'lan_peer_expired',
      payload: {
        runtime_id: peer.runtime_id,
        runtime_did: peer.runtime_did,
        host: peer.host,
        port: peer.port,
        url: peer.url,
        directory_path: peer.directory_path
      },
      timestamp: Date.now()
    })
  }

  /**
   * Fetch cards from every discovered remote runtime in parallel, merge and
   * tag them with the peer's discovery source (`mdns`/`tailnet`/`manual`) +
   * `runtime_did`. Unreachable peers drop silently — the returned list
   * reflects only runtimes that responded within the cache's timeout.
   *
   * Caller-visibility semantics match `getDirectoryForAgent`: an off-tier
   * caller sees nothing. Remote runtimes apply their own tier filtering per
   * our request's network scope at `/agents` time.
   */
  async getRemoteDirectoryForAgent(callerFilePath: string): Promise<AgentDiscoverEntry[]> {
    if (!this.mdnsService || !this.directoryFetchCache) return []
    const caller = this.registeredAgents.get(callerFilePath)
    if (!caller) return []
    const callerVisibility = caller.config.messaging?.visibility ?? 'localhost'
    if (callerVisibility === 'off') return []

    const peers = this.mdnsService.getDiscoveredRuntimes()
    if (peers.length === 0) return []

    const fetches = peers.map(async (peer) => {
      // null = peer unreachable — same as absent for a discovery sweep
      const cards = (await this.directoryFetchCache!.fetch(peer.url)) ?? []
      return cards.map((card) => {
        // Trust decoration: verify the card signature, then look for a
        // verified owner attestation about this card's DID. Local-runtime
        // entries skip this (same-process trust); remote cards are the ones
        // a caller needs to judge.
        const cardVerified = !!card.did && !!card.signature && verifyCardSignature(card)
        const ownerAtt = cardVerified
          ? (card.attestations ?? []).find(
              (a) => a.role === 'owner' && verifyAttestation(a, { expectedSubject: card.did })
            )
          : undefined
        return {
          ...card,
          source: peer.source ?? ('mdns' as const),
          runtime_did: peer.runtime_did,
          in_subdirectory: false,
          card_verified: cardVerified,
          owner_attested: !!ownerAtt,
          // Always set: the card is wire data and may carry its own claim.
          attested_owner_did: ownerAtt?.issuer
        }
      })
    })

    const results = await Promise.all(fetches)
    return results.flat()
  }

  /**
   * Get a servable agent by handle for HTTP serving.
   */
  getServableAgent(handle: string): ServableAgent | null {
    const filePath = this.handleToFilePath.get(handle)
    if (!filePath) return null
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return null
    return {
      handle: reg.handle,
      filePath: reg.filePath,
      config: reg.config,
      workspace: reg.workspace,
      triggerEvaluator: reg.triggerEvaluator,
      adfCallHandler: reg.adfCallHandler,
      codeSandboxService: reg.codeSandboxService,
      getSigningKey: () => reg.workspace.getSigningKeys(this.derivedKeys.get(filePath) ?? null)?.privateKey ?? null
    }
  }

  /**
   * The agent's LIVE executor state, or null when no executor is attached
   * (messaging-only registrations). The persisted config.state is
   * a lifecycle setting — a running agent's config commonly says 'active'
   * while its executor idles between turns — so anything reporting current
   * health must prefer this.
   */
  getLiveAgentState(filePath: string): ReturnType<AgentExecutor['getState']> | null {
    return this.registeredAgents.get(filePath)?.executor?.getState() ?? null
  }

  /**
   * Get all servable agents for the HTTP directory listing.
   */
  getServableAgents(): ServableAgent[] {
    const agents: ServableAgent[] = []
    for (const [filePath, reg] of this.registeredAgents.entries()) {
      agents.push({
        handle: reg.handle,
        filePath: reg.filePath,
        config: reg.config,
        workspace: reg.workspace,
        triggerEvaluator: reg.triggerEvaluator,
        adfCallHandler: reg.adfCallHandler,
        codeSandboxService: reg.codeSandboxService,
        getSigningKey: () => reg.workspace.getSigningKeys(this.derivedKeys.get(filePath) ?? null)?.privateKey ?? null
      })
    }
    return agents
  }

  /**
   * Get debug info about the mesh state.
   */
  getDebugInfo(): {
    running: boolean
    busRegistrations: { name: string; channels: string[] }[]
    backgroundAgents: { filePath: string; name: string; state: AgentState; onMessageReceived: boolean; hasMessaging: boolean; toolCount: number }[]
    foregroundAgents: { filePath: string; name: string; onMessageReceived: boolean; hasMessaging: boolean }[]
    messageLog: MessageBusLogEntry[]
  } {
    let busRegistrations: { name: string; channels: string[] }[] = []
    let backgroundAgents: { filePath: string; name: string; state: AgentState; onMessageReceived: boolean; hasMessaging: boolean; toolCount: number }[] = []
    let messageLog: MessageBusLogEntry[] = []

    try {
      busRegistrations = this.messageBus.getRegistrations()
    } catch (err) {
      console.error('[Mesh] getDebugInfo: busRegistrations error:', err)
    }

    try {
      backgroundAgents = Array.from(this.registeredAgents.values())
        .map((r) => ({
          filePath: r.filePath,
          name: basename(r.filePath, '.adf'),
          state: 'idle' as AgentState,
          onMessageReceived: r.config.messaging?.receive ?? false,
          hasMessaging: !!r.config.messaging,
          toolCount: r.toolRegistry.getAll().length
        }))
    } catch (err) {
      console.error('[Mesh] getDebugInfo: backgroundAgents error:', err)
    }

    try {
      messageLog = this.messageBus.getLog()
    } catch (err) {
      console.error('[Mesh] getDebugInfo: messageLog error:', err)
    }

    // foregroundAgents: a documented response key; no agent is foreground here.
    return { running: this.enabled, busRegistrations, backgroundAgents, foregroundAgents: [], messageLog }
  }

  /**
   * Get recent tool calls for all registered agents from their loop tables.
   * Returns a map of filePath → recent tool activities.
   */
  getRecentTools(limit = 5): Record<string, { name: string; args?: string; isError?: boolean; timestamp: number }[]> {
    const result: Record<string, { name: string; args?: string; isError?: boolean; timestamp: number }[]> = {}
    for (const [filePath, reg] of this.registeredAgents) {
      result[filePath] = readRecentToolsFromWorkspace(reg.workspace, limit, error => {
        console.error(`[Mesh] getRecentTools error for ${filePath}:`, error)
      })
    }
    return result
  }

  /**
   * The files a message carries, or why it is not sent: a message goes out
   * with all its attachments or not at all. The stored sizes are checked
   * before a file is read, so what is refused never takes memory.
   */
  private readAttachments(
    workspace: AdfWorkspace, paths: string[] = [], route: MessageRoute, encrypted = false
  ): { files: Array<ChannelAttachment & { data: Buffer }> } | { error: string } {
    const refuse = (reason: string) => ({ error: `Message not sent. ${reason}.` })
    const maxBytes = MAX_INLINE_ATTACHMENT_BYTES
    const problems: string[] = []
    let total = 0
    for (const path of paths) {
      const size = workspace.getFileMeta(path)?.size
      if (size === undefined) problems.push(`"${path}" is not in this agent's files`)
      else if (route !== 'channel' && size > maxBytes) problems.push(`"${path}" is ${size} bytes, over the limit of ${maxBytes} bytes (${mib(maxBytes)}) per attachment that an ADF agent accepts; no setting raises it, so split the file or send a link to it`)
      total += size ?? 0
    }
    if (problems.length > 0) return refuse(`Attachments that cannot be sent: ${problems.join('. ')}`)
    const tooMuch = totalTooLarge(total, route, encrypted)
    if (tooMuch) return refuse(tooMuch)

    const files: Array<ChannelAttachment & { data: Buffer }> = []
    for (const path of paths) {
      const data = workspace.readFileBuffer(path)
      if (!data) return refuse(`"${path}" could not be read`)
      const filename = basename(path)
      files.push({ path, filename, mimeType: this.getMimeType(filename), size: data.length, data })
    }
    return { files }
  }

  // --- Adapter delivery helper ---

  private async sendViaAdapter(
    senderReg: RegisteredAgent,
    adapterManager: ChannelAdapterManager,
    adapterType: string,
    recipientId: string,
    recipientLabel: string,
    content: string,
    subject?: string,
    threadId?: string,
    parentId?: string,
    attachments?: string[],
    messageMeta?: Record<string, unknown>,
    contentType?: string
  ): Promise<{ success: boolean; messageId?: string; statusCode?: number; error?: string }> {
    // Identity is opt-in: fall back to handle when the agent has no DID.
    // Use `||` not `??` — getDid() can return an empty string.
    const senderDid = senderReg.workspace.getDid() || senderReg.handle
    const timestamp = Date.now()

    // Each platform has its own, mostly lower, size limits, which its adapter reports.
    const read = this.readAttachments(senderReg.workspace, attachments, 'channel')
    if ('error' in read) return { success: false, error: read.error }

    // Write outbox row
    const outboxId = senderReg.workspace.addToOutbox({
      from: senderDid,
      to: recipientLabel,
      thread_id: threadId,
      parent_id: parentId,
      subject,
      content,
      content_type: contentType,
      created_at: timestamp,
      status: 'pending'
    })

    // Build outbound message
    const outbound: OutboundMessage = {
      id: nanoid(),
      recipientId,
      recipientName: recipientLabel,
      traceId: threadId,
      parentId,
      subject,
      payload: content,
      contentType,
      attachments: read.files.length > 0 ? read.files : undefined
    }

    // Copy source_context from parent inbox message for reply threading.
    // Without parent_id, the message is sent as a private/direct message
    // using recipientId as the chat_id. The agent can inspect source_context.chat_type
    // on inbox messages to decide whether to reply in-context (via parent_id) or DM.
    if (parentId) {
      const parentMsg = senderReg.workspace.getInboxMessageById(parentId)
      if (parentMsg?.source_context) {
        outbound.sourceMeta = parentMsg.source_context as Record<string, unknown>
      }
    }

    // Pass agent's message_meta as routing hints (kept separate from sourceMeta
    // to avoid collisions with inbound source_context fields like to/cc).
    if (messageMeta) {
      outbound.routingHints = messageMeta
    }

    const result = await adapterManager.send(adapterType, outbound)
    if (result.success) {
      const after = afterDelivery(senderReg.workspace, outboxId)
      if (result.sourceMeta) after('outbox metadata', () => {
        const meta = result.sourceMeta as Record<string, unknown>
        senderReg.workspace.updateOutboxMeta(outboxId, meta)
        if (meta.message_id != null) {
          adapterManager.registerDelivery(adapterType, meta.message_id as number | string, outboxId)
        }
        // Multi-message deliveries (e.g. one platform message per form
        // question) register every id so a reply to any of them resolves
        // parent_id to this outbox row.
        if (Array.isArray(meta.message_ids)) {
          for (const id of meta.message_ids as (number | string)[]) {
            if (id != null && id !== meta.message_id) {
              adapterManager.registerDelivery(adapterType, id, outboxId)
            }
          }
        }
      })
      after('outbox status', () => senderReg.workspace.updateOutboxStatus(outboxId, 'delivered', Date.now()))
      console.log(`[Mesh] Adapter delivery to ${recipientLabel}: success`)
      // Fleet map: light the base station. This is the single outbound choke
      // point, so parent_id replies (which carry no recipient for the
      // renderer heuristic to sniff) draw their trace too.
      after('mesh_event', () => this.emit('mesh_event', {
        type: 'message_routed',
        payload: { filePath: senderReg.filePath, toFilePaths: [`station:${adapterType}`] },
        timestamp: Date.now()
      }))
      return { success: true, messageId: outboxId }
    } else {
      senderReg.workspace.updateOutboxStatus(outboxId, 'failed')
      console.warn(`[Mesh] Adapter delivery to ${recipientLabel} failed: ${result.error}`)
      return { success: false, error: result.error ?? 'Adapter delivery failed' }
    }
  }

  // --- DID/address resolution helpers ---

  /**
   * Resolve a DID to a locally registered agent.
   */
  private resolveLocalAgent(did: string): RegisteredAgent | null {
    for (const reg of this.registeredAgents.values()) {
      if (reg.workspace.getDid() === did) return reg
    }
    return null
  }

  /**
   * Resolve a delivery URL to a locally registered agent.
   * If the URL points to localhost on the mesh port, extract handle from path.
   */
  private resolveLocalAgentByUrl(address?: string): RegisteredAgent | null {
    if (!address) return null
    try {
      const url = new URL(address)
      const host = url.hostname
      const port = parseInt(url.port, 10)
      if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && port === this.meshPort) {
        // Extract handle from path: /agents/{handle}/inbox. The `agents` prefix is
        // stripped when present so this also resolves bare /{handle}/inbox URLs
        // (hand-written addresses, cards minted before the prefix existed).
        const parts = url.pathname.split('/').filter(Boolean)
        if (parts[0] === 'agents') parts.shift()
        if (parts.length >= 1) {
          const identifier = decodeURIComponent(parts[0])
          const filePath = this.handleToFilePath.get(identifier)
          if (filePath) return this.registeredAgents.get(filePath) ?? null
          // Try DID match
          return this.resolveLocalAgent(identifier)
        }
      }
    } catch { /* not a valid URL */ }
    return null
  }

  // --- Private helpers ---

  private registerCommunicationTools(
    filePath: string,
    config: AgentConfig,
    toolRegistry: ToolRegistry,
    isMessageTriggeredFn?: () => boolean
  ): void {
    // msg_send is ALWAYS rebuilt, never topped up: it closes over
    // per-registration state — the `config` object it reads `messaging.mode`
    // from, and `isMessageTriggeredFn`.
    {
      const sendMessageTool = new SendMessageTool(
        async (recipient, address, content, subject, threadId, parentId, attachments, meta, messageMeta, contentType) =>
          this.sendMessage(filePath, recipient, address, content, subject, threadId, parentId, attachments, meta, messageMeta, contentType),
        () => ({
          // The mesh's current copy: a saved mode applies at the next send.
          sendMode: (this.registeredAgents.get(filePath)?.config ?? config).messaging?.mode ?? 'proactive',
          isMessageTriggered: isMessageTriggeredFn ? isMessageTriggeredFn() : false
        }),
        // Resolve bare handles against locally-registered agents (exclude the caller).
        // Also enforce the recipient's messaging.visibility tier — a directory-tier
        // agent outside the caller's ancestor chain returns a denial with the same
        // reason string the HTTP 403 would produce.
        (handle) => {
          for (const [fp, reg] of this.registeredAgents) {
            if (fp === filePath) continue
            if (reg.handle !== handle) continue
            const did = reg.workspace.getDid() || undefined
            const address = this.agentUrl(reg.handle, 'inbox')
            const visibility = reg.config.messaging?.visibility ?? 'localhost'
            const scope = ancestorScope(filePath, reg.filePath)
            if (!permits(visibility, scope)) {
              return { ok: false as const, reason: denialReason(visibility) }
            }
            return { ok: true as const, address, did }
          }
          return null
        }
      )
      toolRegistry.register(sendMessageTool)
    }
    if (!toolRegistry.get('agent_discover')) {
      const discoverTool = new AgentDiscoverTool(
        () => this.getDirectoryForAgent(filePath),
        () => this.getRemoteDirectoryForAgent(filePath)
      )
      toolRegistry.register(discoverTool)
    }

    if (!toolRegistry.get('msg_list')) {
      toolRegistry.register(new InboxCheckTool())
    }
    if (!toolRegistry.get('msg_read')) {
      toolRegistry.register(new InboxReadTool())
    }
    if (!toolRegistry.get('msg_update')) {
      toolRegistry.register(new InboxUpdateTool())
    }

    if (!toolRegistry.get('chat_info')) {
      // Adapter manager is looked up at call time — setAdapterManager may run
      // after tool registration, and the manager can be swapped on reconcile.
      toolRegistry.register(new ChatInfoTool(
        async (adapter, chatId, opts) => {
          const mgr = this.adapterManagers.get(filePath)
          if (!mgr) return { supported: false, reason: 'No channel adapters configured for this agent' }
          return mgr.getChatInfo(adapter, chatId, opts)
        }
      ))
    }

    // Like msg_send, the ws_* tools are rebuilt rather than topped up: each
    // closes over the WsConnectionManager instance live at registration time,
    // and that reference can be swapped (setWsConnectionManager).
    if (this.wsConnectionManager) {
      const wsm = this.wsConnectionManager
      const fp = filePath
      {
        toolRegistry.register(new WsConnectTool(
          async (opts) => {
            // `id` alone means "start an already-configured connection" — nothing
            // new to persist.
            if (opts.id && !opts.url) return wsm.connectOutbound(fp, opts.id)

            const cfg: WsConnectionConfig = {
              id: opts.id ?? nanoid(),
              url: opts.url!,
              enabled: true,
              ...(opts.did !== undefined && { did: opts.did }),
              ...(opts.lambda !== undefined && { lambda: opts.lambda }),
              ...(opts.auto_reconnect !== undefined && { auto_reconnect: opts.auto_reconnect }),
              ...(opts.reconnect_delay_ms !== undefined && { reconnect_delay_ms: opts.reconnect_delay_ms }),
              ...(opts.keepalive_interval_ms !== undefined && { keepalive_interval_ms: opts.keepalive_interval_ms })
            }

            // The tool's egress policy pins the socket to checked addresses (and its reconnects).
            const result = await wsm.connectOutbound(fp, cfg, undefined, opts.guard)
            if (result.error) return result

            // `persist` defaults to true (see the ws_connect schema). Make the
            // config visible to the running manager either way, so a later
            // ws_connect/ws_disconnect by `id` resolves it.
            wsm.upsertConfig(fp, cfg)
            if (opts.persist !== false) this.persistWsConnectionConfig(fp, cfg)

            return result
          },
          this.networks,
          // Live security config for the SSRF/egress guard on ad-hoc ws URLs.
          () => this.registeredAgents.get(fp)?.workspace.getAgentConfig().security,
        ))
      }
      {
        toolRegistry.register(new WsDisconnectTool(
          async (connId, configId) => {
            if (connId) return wsm.disconnect(connId, fp) ? { success: true } : { success: false, error: 'Connection not found' }
            if (configId) {
              const closed = wsm.disconnectByConfigId(fp, configId)
              if (closed === 0) {
                return { success: false, error: `No live connection for config id "${configId}"` }
              }
              return { success: true }
            }
            return { success: false, error: 'connection_id or id required' }
          }
        ))
      }
      {
        toolRegistry.register(new WsConnectionsTool(
          (filter) => wsm.getConnections(fp, filter)
        ))
      }
      {
        toolRegistry.register(new WsSendTool(
          async (connId, data) => wsm.send(connId, data, fp)
        ))
      }
    }
  }

  /**
   * Write an ad-hoc ws_connect config into the agent's `ws_connections` array so
   * it is re-established on the next start (`persist: true`, the schema default).
   *
   * Read-modify-write against a freshly-read config — never the cached
   * `reg.config` — so a concurrent writer's unrelated edits are not clobbered.
   * Best-effort: a persistence failure must not fail a live connection.
   */
  private persistWsConnectionConfig(filePath: string, cfg: WsConnectionConfig): void {
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return
    try {
      const fresh = reg.workspace.getAgentConfig()
      const list = [...(fresh.ws_connections ?? [])]
      const idx = list.findIndex(c => c.id === cfg.id)
      if (idx >= 0) list[idx] = { ...list[idx], ...cfg }
      else list.push(cfg)

      const updated = { ...fresh, ws_connections: list }
      reg.workspace.setAgentConfig(updated)
      // Keep the cached registration in step so a later reconcile does not
      // resurrect the pre-write ws_connections; already connected, so applied.
      reg.config = updated
    } catch (err) {
      console.warn(`[Mesh] Failed to persist ws_connection "${cfg.id}" for ${filePath}:`, err)
    }
  }

  /**
   * Mesh participation needs `messaging.receive` on, a messaging mode, and the
   * communication tool declarations. Applied to the RUNNING config only: the
   * receive override is a runtime policy while on the mesh (recorded in the
   * effective-runtime snapshot as mesh.forces_messaging_receive), never
   * written over the owner's own `receive` choice.
   */
  private applyMeshDefaults(config: AgentConfig): void {
    if (!config.messaging) {
      config.messaging = { receive: false, mode: 'proactive' }
    }
    // Ensure mode is set (for backward compatibility)
    if (!config.messaging.mode) {
      config.messaging.mode = 'proactive'
    }
    config.messaging.receive = true
    this.ensureCommunicationTools(config)
  }

  /**
   * Persist only what is ABSENT from the file — a missing messaging section,
   * a missing mode, missing communication tool declarations — so defaults the
   * agent runs with are inspectable without ever overwriting a value the
   * owner set. Read-modify-write against a fresh read so unrelated concurrent
   * edits survive; the host is told so an open editor does not save a stale
   * copy over it. Best-effort: a persistence failure must not keep the agent
   * off the mesh.
   */
  private persistMeshDefaults(filePath: string, workspace: AdfWorkspace): void {
    try {
      const fresh = workspace.getAgentConfig()
      const before = JSON.stringify([fresh.messaging, fresh.tools])
      if (!fresh.messaging) {
        fresh.messaging = { receive: true, mode: 'proactive' }
      } else if (!fresh.messaging.mode) {
        fresh.messaging.mode = 'proactive'
      }
      this.ensureCommunicationTools(fresh)
      if (JSON.stringify([fresh.messaging, fresh.tools]) === before) return
      workspace.setAgentConfig(fresh)
      this.configPersistedListener?.(filePath, fresh)
    } catch (err) {
      console.warn(`[Mesh] Failed to persist mesh defaults for ${filePath}:`, err)
    }
  }

  private configPersistedListener: ((filePath: string, config: AgentConfig) => void) | null = null

  /** Host hook: called after the mesh writes defaults into an agent's file. */
  setConfigPersistedListener(listener: ((filePath: string, config: AgentConfig) => void) | null): void {
    this.configPersistedListener = listener
  }

  private ensureCommunicationTools(config: AgentConfig): void {
    const toolNames = config.tools.map((t) => t.name)
    if (!toolNames.includes('msg_send')) {
      config.tools.push({ name: 'msg_send', enabled: true, visible: true })
    }
    if (!toolNames.includes('agent_discover')) {
      config.tools.push({ name: 'agent_discover', enabled: true, visible: true })
    }
    for (const toolName of ['msg_list', 'msg_read', 'msg_update']) {
      if (!toolNames.includes(toolName)) {
        config.tools.push({ name: toolName, enabled: true, visible: true })
      }
    }
    // chat_info is a code-path capability: enabled (callable via adf.chat_info
    // from sandbox code) but not in the LLM tool schema unless the user flips
    // visible on.
    if (!toolNames.includes('chat_info')) {
      config.tools.push({ name: 'chat_info', enabled: true, visible: false })
    }
    // WS tools — auto-enable when agent has WS routes or outbound WS connections
    // but respect explicit user disabling (only force-enable if tool was missing, not if user toggled it off)
    const hasWs = config.serving?.api?.some(r => r.method === 'WS') || (config.ws_connections?.length ?? 0) > 0
    for (const toolName of ['ws_connect', 'ws_disconnect', 'ws_connections', 'ws_send']) {
      const existing = config.tools.find(t => t.name === toolName)
      if (!existing) {
        config.tools.push({ name: toolName, enabled: hasWs, visible: hasWs })
      }
    }
  }


  /**
   * Resolve an absolute file path to the agent's handle.
   */
  private resolveAgentHandle(filePath: string): string {
    const reg = this.registeredAgents.get(filePath)
    if (!reg) return deriveHandle(filePath)
    return reg.handle
  }

  /**
   * Resolve a relative agent name to an absolute file path.
   * Searches within the same tracked directory as the requesting agent.
   */
  private resolveFilePath(agentName: string, requestingFilePath: string): string | null {
    const requestingReg = this.registeredAgents.get(requestingFilePath)
    if (!requestingReg) return null

    const trackedDirRoot = requestingReg.trackedDirRoot
    const candidatePath = this.resolveAgentPath(trackedDirRoot, agentName)

    // Check if this resolved path is actually registered
    if (this.registeredAgents.has(candidatePath)) {
      return candidatePath
    }

    return null
  }

  private logOutgoingMessage(
    fromFilePath: string,
    recipient: string,
    content: string,
    replyTo?: string
  ): void {
    const senderHandle = this.resolveAgentHandle(fromFilePath)

    const logEntry = {
      id: nanoid(),
      type: 'inter_agent' as const,
      content,
      timestamp: Date.now(),
      metadata: {
        fromAgent: senderHandle,
        toAgent: recipient,
        direction: 'outgoing' as const
      }
    }

    const reg = this.registeredAgents.get(fromFilePath)
    if (reg) {
      // Inbox mode: write outgoing message to inbox + auto-handle replied-to message
      if (reg.config.messaging?.inbox_mode) {
        const senderDid = reg.workspace.getDid() || reg.handle
        reg.workspace.addToInbox({
          from: senderDid,
          to: recipient,
          source: 'mesh',
          content,
          received_at: logEntry.timestamp,
          status: 'read'  // outgoing messages are pre-read
        })

        this.emit('inbox_updated', { filePath: fromFilePath, workspace: reg.workspace } satisfies MeshInboxUpdate)

        // Auto-mark the replied-to message as handled
        if (replyTo) {
          this.autoHandleInboxMessage(reg.workspace, replyTo, fromFilePath)
        }
      }
    }
  }

  private autoHandleInboxMessage(workspace: AdfWorkspace, replyToId: string, filePath?: string): void {
    // Primary-key lookup, still scoped to unread so an already-handled message
    // is not re-marked (and does not re-emit).
    const msg = workspace.getInboxMessageById(replyToId)
    if (!msg || msg.status !== 'unread') return
    workspace.updateInboxStatus([msg.id], 'read')
    if (filePath) {
      this.emit('inbox_updated', { filePath, workspace: workspace } satisfies MeshInboxUpdate)
    }
  }

  /**
   * Write the inline attachments of a message into the recipient's files
   * under `imported/<sender>/` and return the attachment records for the inbox row (ALF spec, Attachments: Imported). Each written
   * file is recorded with `transfer: 'imported'` and its `path`; the base64
   * `data` is never kept in the row. A file whose data is not valid keeps its
   * record with `skipped: true` and a `reason`, and the message is still
   * delivered. Throws when a file cannot be written. Wire-supplied `path` values are dropped.
   */
  private importInlineAttachments(workspace: AdfWorkspace, message: AlfMessage, sender: string): StoredAttachment[] {
    const importDir = `imported/${sender}`
    const from = typeof message.from === 'string' ? message.from : null
    const result: StoredAttachment[] = []
    for (const att of message.payload.attachments ?? []) {
      const { data: _data, ...record } = att as StoredAttachment
      delete record.path
      delete record.skipped
      delete record.reason
      if (att.data == null && att.transfer !== 'inline') {
        result.push(record)
        continue
      }
      const reject = (reason: string): void => {
        result.push({ ...record, skipped: true, reason })
        try { workspace.insertLog('warn', 'mesh', 'attachment_rejected', from, `Attachment "${att.filename}" not imported: ${reason}`) } catch { /* non-fatal */ }
      }
      const bytes = inlineBytes(att)
      if (typeof bytes === 'string') { reject(bytes); continue }
      if (typeof att.size_bytes === 'number' && att.size_bytes !== bytes.length) {
        reject(`Decoded size ${bytes.length} bytes does not match size_bytes ${att.size_bytes}`)
        continue
      }
      const destPath = this.resolveUniqueImportPath(workspace, importDir, safeAttachmentFilename(att.filename))
      workspace.writeFileBuffer(destPath, bytes, att.content_type)
      result.push({ ...record, transfer: 'imported', path: destPath, size_bytes: bytes.length })
    }
    return result
  }

  /**
   * Resolve a unique import path for an attachment, appending a counter on collision.
   */
  private resolveUniqueImportPath(workspace: AdfWorkspace, dir: string, filename: string): string {
    let candidate = `${dir}/${filename}`
    if (!workspace.fileExists(candidate)) return candidate

    const dot = filename.lastIndexOf('.')
    const base = dot > 0 ? filename.slice(0, dot) : filename
    const ext = dot > 0 ? filename.slice(dot) : ''
    let counter = 1
    while (workspace.fileExists(candidate)) {
      candidate = `${dir}/${base} (${counter})${ext}`
      counter++
    }
    return candidate
  }

  /**
   * Derive MIME type from filename extension.
   */
  private getMimeType(filename: string): string {
    const ext = filename.split('.').pop()?.toLowerCase()
    const types: Record<string, string> = {
      md: 'text/markdown', txt: 'text/plain', json: 'application/json',
      csv: 'text/csv', pdf: 'application/pdf', png: 'image/png',
      jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
      svg: 'image/svg+xml', html: 'text/html', xml: 'application/xml',
      yaml: 'text/yaml', yml: 'text/yaml', ts: 'text/typescript',
      js: 'text/javascript', css: 'text/css',
      ogg: 'audio/ogg', wav: 'audio/wav', mp3: 'audio/mpeg', opus: 'audio/opus'
    }
    return types[ext ?? ''] ?? 'application/octet-stream'
  }

  /**
   * A message was delivered to a registered agent's inbox (local send, mesh
   * ingress, message bus). The daemon's client stream (W2-B) turns it into the
   * `inter_agent_message` push that Studio's chat and mesh graph show.
   */
  private emitAgentIncoming(filePath: string, fromAgent: string, toAgent: string, content: string): void {
    try {
      this.emit('agent_incoming', { filePath, fromAgent, toAgent, content })
    } catch (err) {
      console.error('[Mesh] agent_incoming listener failed:', err)
    }
  }

  private emitMeshEvent(event: MeshEvent): void {
    this.emit('mesh_event', event)
  }
}
