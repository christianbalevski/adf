import { EventEmitter } from 'events'
import { mkdirSync } from 'fs'
import { join } from 'path'
import type {
  ChannelAdapter,
  AdapterContext,
  AdapterInstanceConfig,
  AdapterStatus,
  AdapterLogEntry,
  AdapterState,
  InboundMessage,
  OutboundMessage,
  DeliveryResult,
  ChatInfoResult,
  CreateAdapterFn,
  AdapterRegistration,
  AdaptersConfig
} from '../../shared/types/channel-adapter.types'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { backoffDelay } from '../utils/backoff'
import { getEnabledAgentAdapterConfig, withAgentEnabledAdapterRegistrations } from '../../shared/constants/adapter-registry'

const MAX_LOG_ENTRIES = 500
/** Deadline for adapter.start() — a hung network connect must not block agent startup */
const START_TIMEOUT_MS = 10_000
const MAX_RETRIES = 5
const INITIAL_BACKOFF_MS = 2000
const MAX_BACKOFF_MS = 60_000
const HEALTH_CHECK_INTERVAL_MS = 30_000
const MAX_DELIVERY_MAP_SIZE = 10_000

/** Structural equality for adapter config blocks (change detection during reconcile). */
function adapterConfigEqual(a: AdapterInstanceConfig, b: AdapterInstanceConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The adapter's live pairing payload, when it is waiting to be linked. */
function pairingOf(adapter: ChannelAdapter): { pairingCode?: string } {
  try {
    const code = adapter.pairingCode?.()
    return code ? { pairingCode: code } : {}
  } catch {
    return {}
  }
}

interface ManagedAdapter {
  type: string
  adapter: ChannelAdapter
  config: AdapterInstanceConfig
  status: AdapterStatus
  error?: string
  connectedAt?: number
  restartCount: number
  logs: AdapterLogEntry[]
  healthCheckTimer?: ReturnType<typeof setInterval>
  autoRestart: boolean
  /** True while handleAutoRestart is in-flight (prevents concurrent restarts) */
  restarting: boolean
  /**
   * True while an adapter.start() call has not yet settled.  Third-party
   * adapters have no reentrancy guards — two concurrent start() calls on one
   * instance duplicate pollers (e.g. Telegram getUpdates 409 storms), so no
   * path may call start() while this is set.
   */
  startInFlight: boolean
  /** The adapter context passed to adapter.start() */
  ctx: AdapterContext
}

export interface ChannelAdapterManagerEvents {
  /** Emitted when an inbound message is received from a platform */
  'inbound': (type: string, msg: InboundMessage, meta: {
    inboxId: string
    parentId?: string
    /**
     * `false` on every message of a catch-up drain except the last: the agent's
     * own on_inbox wake fires once for the whole backlog (the trigger text is an
     * unread summary anyway, and N wakes in one tick means N interleaved turns).
     * System-scope lambdas still see every message. Absent ⇒ wake as usual.
     */
    agentWake?: boolean
  }) => void
  /** Emitted when adapter status changes */
  'status-changed': (type: string, status: AdapterStatus, error?: string) => void
  /** Emitted on adapter log entries */
  'log': (type: string, entry: AdapterLogEntry) => void
}

/**
 * Manages in-process channel adapter instances.
 *
 * Each adapter runs in the Electron main process. The manager handles
 * lifecycle (start/stop), health checks with auto-reconnect, log capture,
 * and outbound message routing.
 *
 * Mirrors the McpClientManager pattern.
 */
export class ChannelAdapterManager extends EventEmitter {
  private adapters = new Map<string, ManagedAdapter>()
  /** In-memory map: `{adapterType}:{platformMessageId}` → outboxId for O(1) reply resolution */
  private deliveryMap = new Map<string, string>()
  /**
   * Per-adapter catch-up drains in progress. While active, ingested messages
   * land in the inbox immediately but their 'inbound' notifications are
   * buffered, then flushed in one tight pass by the outermost endCatchUp() —
   * a slow backfill wakes the agent once, not per message.
   */
  private catchUps = new Map<string, {
    depth: number
    buffered: Parameters<ChannelAdapterManagerEvents['inbound']>[]
    ingested: number
    deduped: number
  }>()
  /**
   * 'inbound' gate: the assembler is the sole owner of adapter-inbound
   * trigger delivery, and adapters start (and may fully drain their offline
   * catch-up) before it is wired — events emitted into a listener-less
   * emitter would be silently lost while the messages sit unread in the
   * inbox. Until releaseInbound() every 'inbound' is buffered here. A manager
   * that is never released (the agent failed to assemble) drops the buffer
   * with the instance: the rows are safely in the inbox and the startup
   * unread sweep recovers awareness on the next successful start.
   */
  private inboundReleased = false
  private pendingInbound: Parameters<ChannelAdapterManagerEvents['inbound']>[] = []

  // Type-safe event emitter overrides
  override on<K extends keyof ChannelAdapterManagerEvents>(event: K, listener: ChannelAdapterManagerEvents[K]): this {
    return super.on(event, listener)
  }
  override emit<K extends keyof ChannelAdapterManagerEvents>(event: K, ...args: Parameters<ChannelAdapterManagerEvents[K]>): boolean {
    return super.emit(event, ...args)
  }

  /**
   * Flush buffered 'inbound' events in order and pass through from now on.
   * Called by the assembler immediately after its listener is registered and
   * dispatches are accepted. Idempotent — a second call is a no-op.
   */
  releaseInbound(): void {
    if (this.inboundReleased) return
    this.inboundReleased = true
    const pending = this.pendingInbound
    this.pendingInbound = []
    for (const args of pending) {
      this.emit('inbound', ...args)
    }
  }

  /** Sole emit path for 'inbound' — buffered until releaseInbound(). */
  private emitInbound(...args: Parameters<ChannelAdapterManagerEvents['inbound']>): void {
    if (!this.inboundReleased) {
      this.pendingInbound.push(args)
      return
    }
    this.emit('inbound', ...args)
  }

  /**
   * Start an adapter instance.
   *
   * @param type       Adapter type key (e.g. 'telegram')
   * @param createFn   Factory function from the adapter package
   * @param config     Per-agent adapter config
   * @param workspace  The agent's workspace (for inbox writes, file storage, identity)
   * @param derivedKey Optional derived key for encrypted identity entries
   */
  async startAdapter(
    type: string,
    createFn: CreateAdapterFn,
    config: AdapterInstanceConfig,
    workspace: AdfWorkspace,
    derivedKey?: Buffer | null
  ): Promise<boolean> {
    if (this.adapters.has(type)) {
      console.warn(`[AdapterManager] Adapter "${type}" already running`)
      return true
    }

    const adapter = createFn()

    const ctx = this.createContext(type, config, workspace, derivedKey ?? null)

    const managed: ManagedAdapter = {
      type,
      adapter,
      config,
      status: 'connecting',
      restartCount: 0,
      logs: [],
      autoRestart: true,
      restarting: false,
      startInFlight: false,
      ctx
    }
    this.adapters.set(type, managed)
    this.emitStatusChange(managed)
    this.addLog(managed, 'system', `Starting adapter "${type}"`)

    // Kick off start() and race it against a deadline. Adapters do blocking
    // network I/O in start() (IMAP connect, bot.init, gateway login) — an
    // unreachable host must not hang agent startup forever.
    const startPromise = this.beginStart(managed)

    const timedOut = await this.startTimedOut(startPromise)
    // Boot can now publish the agent during start(). A stop or reconcile
    // may have retired this instance in the meantime. Never arm a health
    // check or retry for it, and close a login that finishes after stop().
    if (!managed.autoRestart || this.adapters.get(type) !== managed) {
      void startPromise.then(() => adapter.stop()).catch(() => {})
      return false
    }
    if (!timedOut) {
      try {
        await startPromise
        managed.status = adapter.status()
        managed.connectedAt = Date.now()
        this.emitStatusChange(managed)
        this.addLog(managed, 'system', `Adapter "${type}" started`)
        this.startHealthCheck(managed)
        return true
      } catch (error) {
        managed.status = 'error'
        managed.error = String(error instanceof Error ? error.message : error)
        this.emitStatusChange(managed)
        this.addLog(managed, 'error', `Failed to start: ${managed.error}`)
        // Parity with the timeout path: keep the health check + auto-restart
        // machinery running (bounded by MAX_RETRIES) so the adapter can
        // recover later, e.g. once credentials become available.
        this.startHealthCheck(managed)
        this.handleAutoRestart(managed).catch(err =>
          console.error(`[AdapterManager] Auto-restart error for "${type}":`, err)
        )
        return false
      }
    }

    // Deadline hit — mark errored and return so the agent finishes starting
    // degraded. Recovery is chained on the hung start() settling (NOT kicked
    // immediately — a restart would run a second start() concurrently on the
    // same instance while the first is still in flight).
    managed.status = 'error'
    managed.error = `Start timed out after ${START_TIMEOUT_MS / 1000}s`
    this.emitStatusChange(managed)
    this.addLog(managed, 'error', `Start timed out after ${START_TIMEOUT_MS / 1000}s — continuing degraded, retrying once start() settles`)
    this.startHealthCheck(managed)
    this.trackHungStart(managed, startPromise)
    return false
  }

  /**
   * Dispatch adapter.start() with the in-flight flag maintained.  Wrapped in
   * an async IIFE so a synchronous throw from a third-party start() surfaces
   * as a rejection instead of unwinding the caller.
   */
  private beginStart(managed: ManagedAdapter): Promise<void> {
    managed.startInFlight = true
    const startPromise = (async () => managed.adapter.start(managed.ctx))()
    startPromise.catch(() => { /* observed by callers */ }).finally(() => {
      managed.startInFlight = false
    })
    return startPromise
  }

  /**
   * A start() outlived its deadline.  Track it until it settles: adopt a late
   * success, otherwise kick the auto-restart machinery.  Restarting only
   * after settlement guarantees two start() calls never run concurrently on
   * one adapter instance (duplicate pollers → e.g. Telegram 409 storms).
   */
  private trackHungStart(managed: ManagedAdapter, startPromise: Promise<void>): void {
    startPromise.then(
      () => this.adoptLateStart(managed),
      () => { /* late failure — fall through to the restart check */ }
    ).then(() => {
      if (this.adapters.get(managed.type) !== managed) return
      if (!managed.autoRestart || managed.restarting) return
      if (managed.status === 'connected' || managed.adapter.status() === 'connected') return
      this.handleAutoRestart(managed).catch(err =>
        console.error(`[AdapterManager] Auto-restart error for "${managed.type}":`, err)
      )
    })
  }

  /**
   * Resolve true if the given start() promise doesn't settle within
   * START_TIMEOUT_MS. Never rejects — the caller decides how to handle
   * the underlying promise's eventual settlement.
   */
  private startTimedOut(startPromise: Promise<void>): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(true), START_TIMEOUT_MS)
      timer.unref?.()
      startPromise.then(
        () => { clearTimeout(timer); resolve(false) },
        () => { clearTimeout(timer); resolve(false) }
      )
    })
  }

  /**
   * A start() that outlived the deadline finally resolved. Adopt the
   * connection only if this managed entry is still current and the restart
   * machinery hasn't already re-established it (no double-registration).
   */
  private adoptLateStart(managed: ManagedAdapter): void {
    if (this.adapters.get(managed.type) !== managed) {
      // Stopped or replaced while start() was hung — tear down the zombie
      managed.adapter.stop().catch(() => { /* ignore */ })
      return
    }
    if (managed.restarting) return // restart cycle owns the lifecycle now
    if (managed.status === 'connected') return // auto-restart already succeeded
    if (managed.adapter.status() !== 'connected') return
    managed.status = 'connected'
    managed.connectedAt = Date.now()
    managed.error = undefined
    this.emitStatusChange(managed)
    this.addLog(managed, 'system', `Adapter "${managed.type}" connected (late, after start deadline)`)
    this.startHealthCheck(managed) // clears any existing timer first
  }

  /**
   * Stop a specific adapter.
   */
  async stopAdapter(type: string): Promise<void> {
    const managed = this.adapters.get(type)
    if (!managed) return

    managed.autoRestart = false
    this.stopHealthCheck(managed)

    try {
      await managed.adapter.stop()
    } catch (error) {
      console.warn(`[AdapterManager] Error stopping "${type}":`, error)
    }

    managed.status = 'disconnected'
    this.emitStatusChange(managed)
    this.addLog(managed, 'system', `Adapter "${type}" stopped`)
    this.adapters.delete(type)
    this.flushOrphanedCatchUp(type)
  }

  /**
   * Flush a catch-up drain whose endCatchUp() never ran (adapter crashed or
   * was stopped mid-backfill). The messages are already in the inbox; without
   * this their trigger notifications would be lost and they'd sit unread
   * until unrelated traffic woke the agent.
   */
  private flushOrphanedCatchUp(type: string): void {
    const state = this.catchUps.get(type)
    if (!state) return
    this.catchUps.delete(type)
    for (const args of state.buffered) {
      this.emitInbound(...args)
    }
  }

  /**
   * Stop all adapters.
   */
  async stopAll(): Promise<void> {
    const types = Array.from(this.adapters.keys())
    await Promise.allSettled(types.map(type => this.stopAdapter(type)))
  }

  /**
   * Send an outbound message through a specific adapter.
   */
  async send(type: string, message: OutboundMessage): Promise<DeliveryResult> {
    const managed = this.adapters.get(type)
    if (!managed) {
      return { success: false, error: `Adapter "${type}" not running` }
    }
    if (managed.status !== 'connected') {
      return { success: false, error: `Adapter "${type}" not connected (status: ${managed.status})` }
    }

    try {
      const result = await managed.adapter.send(message)
      this.addLog(managed, 'info', `Sent to ${message.recipientId}: ${result.success ? 'delivered' : result.error}`)
      return result
    } catch (error) {
      const errorMsg = String(error instanceof Error ? error.message : error)
      this.addLog(managed, 'error', `Send failed: ${errorMsg}`)
      return { success: false, error: errorMsg }
    }
  }

  /**
   * Check if an adapter can deliver to a given recipient.
   */
  canDeliver(type: string, recipientId: string): boolean {
    const managed = this.adapters.get(type)
    if (!managed || managed.status !== 'connected') return false
    return managed.adapter.canDeliver(recipientId)
  }

  /**
   * Read-only chat metadata lookup through an adapter (title, roster, counts).
   * Never sends or mutates platform state. Adapters without a live query
   * surface (e.g. email) simply don't implement getChatInfo.
   */
  async getChatInfo(type: string, chatId: string, opts?: { limit?: number }): Promise<ChatInfoResult> {
    const managed = this.adapters.get(type)
    if (!managed) {
      return { supported: false, reason: `Adapter "${type}" not running` }
    }
    if (managed.status !== 'connected') {
      return { supported: false, reason: `Adapter "${type}" not connected (status: ${managed.status})` }
    }
    if (!managed.adapter.getChatInfo) {
      return { supported: false, reason: `Adapter "${type}" does not support chat info lookup` }
    }
    try {
      return await managed.adapter.getChatInfo(chatId, opts)
    } catch (error) {
      return { supported: false, reason: String(error instanceof Error ? error.message : error) }
    }
  }

  /**
   * Get status of a specific adapter.
   */
  getStatus(type: string): AdapterStatus | null {
    const managed = this.adapters.get(type)
    if (managed) this.syncConnected(managed)
    return managed?.status ?? null
  }

  /**
   * Adapters whose start() returns before the connection is up (a poll loop
   * that connects on its first answer) report it only through status(); the
   * health check would pick that up 30s later. Take it as soon as anyone
   * asks, so a reply right after start is not refused as "connecting".
   */
  private syncConnected(managed: ManagedAdapter): void {
    if (managed.status === 'connected') return
    let live: AdapterStatus
    try { live = managed.adapter.status() } catch { return }
    if (live !== 'connected') return
    managed.status = 'connected'
    managed.error = undefined
    managed.connectedAt ??= Date.now()
    this.emitStatusChange(managed)
  }

  /**
   * Get states of all running adapters.
   */
  getStates(): AdapterState[] {
    return Array.from(this.adapters.values()).map(m => (this.syncConnected(m), {
      type: m.type,
      status: m.status,
      error: m.error,
      connectedAt: m.connectedAt,
      restartCount: m.restartCount,
      logs: [...m.logs],
      ...pairingOf(m.adapter)
    }))
  }

  /**
   * Get the state of a specific adapter.
   */
  getState(type: string): AdapterState | null {
    const managed = this.adapters.get(type)
    if (!managed) return null
    this.syncConnected(managed)
    return {
      type: managed.type,
      status: managed.status,
      error: managed.error,
      connectedAt: managed.connectedAt,
      restartCount: managed.restartCount,
      logs: [...managed.logs],
      ...pairingOf(managed.adapter)
    }
  }

  /**
   * Get logs for a specific adapter.
   */
  getLogs(type: string): AdapterLogEntry[] {
    return [...(this.adapters.get(type)?.logs ?? [])]
  }

  /**
   * Restart a specific adapter.
   */
  async restart(type: string): Promise<boolean> {
    const managed = this.adapters.get(type)
    if (!managed) return false

    this.addLog(managed, 'system', 'Manual restart requested')
    this.stopHealthCheck(managed)

    try {
      await managed.adapter.stop()
    } catch { /* ignore */ }
    this.flushOrphanedCatchUp(type)

    managed.restartCount = 0
    managed.autoRestart = true
    managed.status = 'connecting'
    this.emitStatusChange(managed)

    try {
      const startPromise = this.beginStart(managed)
      if (await this.startTimedOut(startPromise)) {
        // Adopt a very late success if it ever lands; meanwhile report the
        // timeout — recovery is chained on the hung start() settling so no
        // second start() runs concurrently on this instance.
        managed.status = 'error'
        managed.error = `Start timed out after ${START_TIMEOUT_MS / 1000}s`
        this.emitStatusChange(managed)
        this.addLog(managed, 'error', `Restart timed out after ${START_TIMEOUT_MS / 1000}s — retrying once start() settles`)
        this.startHealthCheck(managed)
        this.trackHungStart(managed, startPromise)
        return false
      }
      await startPromise
      managed.status = managed.adapter.status()
      managed.connectedAt = Date.now()
      this.emitStatusChange(managed)
      this.addLog(managed, 'system', `Adapter "${type}" restarted`)
      this.startHealthCheck(managed)
      return true
    } catch (error) {
      managed.status = 'error'
      managed.error = String(error instanceof Error ? error.message : error)
      this.emitStatusChange(managed)
      this.addLog(managed, 'error', `Restart failed: ${managed.error}`)
      return false
    }
  }

  /**
   * Reconcile running adapters against the agent's desired config.
   *
   * Called when the agent's config changes (via sys_update_config /
   * attachAgentAdapter) so adapter edits take effect live, without an app
   * restart:
   *   - newly-enabled adapter   → started
   *   - now-disabled / removed  → stopped
   *   - config block changed    → stopped + restarted with the new config
   *
   * A full stop+start (rather than restart(), which reuses the captured ctx)
   * ensures the fresh config closure is used. Both paths re-read the credential
   * from the keystore via ctx.getCredential, so a token set through
   * set_identity is picked up on the next start.
   *
   * NOTE: a credential-only rotation (set_identity with the adapter's config
   * unchanged) does NOT reach this path — onConfigChanged only fires on config
   * writes. Re-enable the adapter or call restart() to pick up a rotated
   * credential when nothing else changed.
   *
   * @param resolveFactory Host-supplied factory resolver (built-in loader plus
   *                       any npm-package fallback).
   */
  async reconcile(opts: {
    registrations: AdapterRegistration[]
    adaptersConfig: AdaptersConfig | undefined
    workspace: AdfWorkspace
    derivedKey?: Buffer | null
    resolveFactory: (type: string, registration: AdapterRegistration) => Promise<CreateAdapterFn | null>
  }): Promise<void> {
    const { registrations, adaptersConfig, workspace, derivedKey, resolveFactory } = opts

    // Build the desired set: type → { config, registration }
    const desired = new Map<string, { config: AdapterInstanceConfig; registration: AdapterRegistration }>()
    for (const registration of withAgentEnabledAdapterRegistrations(registrations, adaptersConfig)) {
      const config = getEnabledAgentAdapterConfig(adaptersConfig, registration.type)
      if (config) desired.set(registration.type, { config, registration })
    }

    // Stop adapters that are running but no longer desired
    for (const type of this.getRunningTypes()) {
      if (!desired.has(type)) await this.stopAdapter(type)
    }

    // Start newly-enabled adapters; reload adapters whose config block changed
    for (const [type, { config, registration }] of desired) {
      const managed = this.adapters.get(type)
      if (managed && adapterConfigEqual(managed.config, config)) continue // unchanged — leave connected
      if (managed) await this.stopAdapter(type) // changed — tear down before restart

      const createFn = (await resolveFactory(type, registration)) ?? (() => createUnavailableAdapter(type))
      await this.startAdapter(type, createFn, config, workspace, derivedKey ?? null)
    }
  }

  /**
   * Check if a given adapter type is running and connected.
   */
  isConnected(type: string): boolean {
    const managed = this.adapters.get(type)
    if (managed) this.syncConnected(managed)
    return managed?.status === 'connected'
  }

  /**
   * Get all running adapter type keys.
   */
  getRunningTypes(): string[] {
    return Array.from(this.adapters.keys())
  }

  /**
   * Register a delivery mapping so inbound replies can resolve parent_id in O(1).
   * Called by the mesh-manager after a successful adapter send.
   */
  registerDelivery(type: string, platformMessageId: number | string, outboxId: string): void {
    const key = `${type}:${platformMessageId}`
    this.deliveryMap.set(key, outboxId)
    // Evict oldest entries when over capacity
    if (this.deliveryMap.size > MAX_DELIVERY_MAP_SIZE) {
      const it = this.deliveryMap.keys()
      for (let i = 0; i < this.deliveryMap.size - MAX_DELIVERY_MAP_SIZE; i++) {
        this.deliveryMap.delete(it.next().value!)
      }
    }
  }

  /**
   * Look up an outboxId for a platform reply reference.
   * Checks the in-memory map first (O(1)), falls back to SQL on miss.
   */
  private resolveParentFromReply(
    type: string,
    replyToMessageId: string | number,
    workspace: AdfWorkspace
  ): string | null {
    // The SQL lookup covers deliveries from before a restart.
    return this.deliveryMap.get(`${type}:${replyToMessageId}`)
      ?? workspace.findOutboxByPlatformMessageId(replyToMessageId)
  }

  // --- Private helpers ---

  /**
   * Create an AdapterContext that bridges the adapter to the ADF runtime.
   */
  private createContext(
    type: string,
    config: AdapterInstanceConfig,
    workspace: AdfWorkspace,
    derivedKey: Buffer | null
  ): AdapterContext {
    return {
      ingest: (msg: InboundMessage): string | null => {
        const catchUp = this.catchUps.get(type)

        // Dedup guard: adapters that set a deterministic platform messageId
        // get idempotent ingest — redelivery (offline-queue replay, backfill
        // overlap, crash-window re-fetch) skips instead of duplicating the
        // inbox row and re-firing triggers.
        if (msg.messageId && workspace.hasInboxMessage(type, msg.messageId)) {
          if (catchUp) catchUp.deduped++
          return null
        }

        // Resolve parent_id from reply_to_message_id
        let parentId = msg.parentId
        if (!parentId && msg.sourceMeta) {
          const replyToMsgId = msg.sourceMeta.reply_to_message_id
          if (typeof replyToMsgId === 'string' || typeof replyToMsgId === 'number') {
            const outboxId = this.resolveParentFromReply(type, replyToMsgId, workspace)
            if (outboxId) {
              parentId = outboxId
            }
          }
        }

        // Write to inbox
        const inboxId = workspace.addToInbox({
          from: `${type}:${msg.sender}`,
          thread_id: msg.traceId,
          parent_id: parentId,
          subject: msg.subject,
          message_id: msg.messageId,
          sender_alias: msg.senderName,
          return_path: msg.returnPath,
          content: msg.payload,
          attachments: msg.attachments?.map(a => ({
            filename: a.filename,
            content_type: a.mimeType ?? 'application/octet-stream',
            transfer: 'imported' as const,
            path: a.path,
            size_bytes: a.size
          })),
          source: type,
          source_context: msg.sourceMeta,
          meta: msg.meta,
          original_message: msg.originalMessage,
          sent_at: msg.sentAt,
          received_at: Date.now(),
          status: 'unread'
        })

        // Emit event for IPC layer to handle trigger firing — held during a
        // catch-up drain so the backlog wakes the agent once at flush time.
        if (catchUp) {
          catchUp.ingested++
          catchUp.buffered.push([type, msg, { inboxId, parentId }])
        } else {
          this.emitInbound(type, msg, { inboxId, parentId })
        }
        return inboxId
      },

      beginCatchUp: () => {
        const existing = this.catchUps.get(type)
        if (existing) {
          existing.depth++
        } else {
          this.catchUps.set(type, { depth: 1, buffered: [], ingested: 0, deduped: 0 })
        }
      },

      endCatchUp: () => {
        const state = this.catchUps.get(type)
        if (!state) return { ingested: 0, deduped: 0 }
        state.depth--
        if (state.depth > 0) return { ingested: state.ingested, deduped: state.deduped }
        this.catchUps.delete(type)
        // One agent wake per drain, carried by the LAST message. Emitting a
        // wake per buffered message put N agent-scope dispatches into one
        // tick; the executor ran them interleaved and compacted twice
        // (aom 2026-09-03). System-scope targets still fire per message.
        const last = state.buffered.length - 1
        state.buffered.forEach(([adapterType, msg, meta], i) => {
          this.emitInbound(adapterType, msg, i === last ? meta : { ...meta, agentWake: false })
        })
        if (state.ingested > 0 || state.deduped > 0) {
          const managed = this.adapters.get(type)
          if (managed) {
            this.addLog(managed, 'info',
              `Catch-up: ingested ${state.ingested} missed message${state.ingested === 1 ? '' : 's'}` +
              (state.deduped > 0 ? ` (${state.deduped} duplicate${state.deduped === 1 ? '' : 's'} skipped)` : ''))
          }
        }
        return { ingested: state.ingested, deduped: state.deduped }
      },

      writeAttachment: (path: string, data: Buffer, mimeType?: string) =>
        workspace.writeFileBufferUnique(path, data, mimeType),

      getConfig: () => config,

      getCredential: (key: string) => {
        // Credentials live only in this agent's identity keystore. Adapters
        // run per agent, so there is no app-wide fallback: a shared token
        // would start one poller per agent against the same bot.
        return workspace.getIdentityDecrypted(`adapter:${type}:${key}`, derivedKey) ?? null
      },

      log: (level: 'info' | 'warn' | 'error', message: string) => {
        const managed = this.adapters.get(type)
        if (managed) {
          this.addLog(managed, level, message)
        }
      },

      getDataDir: () => {
        // On-disk (not workspace-DB) state for adapters that need a real
        // filesystem directory (e.g. WhatsApp signal-key auth state, which
        // rewrites many small files on nearly every message). Lives next to
        // the .adf file so it travels with the agent and is easy to wipe.
        const dir = join(`${workspace.getFilePath()}.adapters`, type)
        mkdirSync(dir, { recursive: true })
        return dir
      }
    }
  }

  /**
   * Start periodic health checks for a connected adapter.
   */
  private startHealthCheck(managed: ManagedAdapter): void {
    this.stopHealthCheck(managed)
    managed.healthCheckTimer = setInterval(() => {
      if (!this.adapters.has(managed.type)) return

      const currentStatus = managed.adapter.status()

      if (currentStatus !== managed.status) {
        managed.status = currentStatus
        this.emitStatusChange(managed)
      }

      // Never restart while a start() is still in flight — the settle chain
      // (trackHungStart) owns recovery until it resolves.
      if ((currentStatus === 'disconnected' || currentStatus === 'error') && managed.autoRestart && !managed.restarting && !managed.startInFlight) {
        this.addLog(managed, 'system', `Health check: adapter ${currentStatus}, attempting reconnect`)
        this.handleAutoRestart(managed).catch(err =>
          console.error(`[AdapterManager] Auto-restart error for "${managed.type}":`, err)
        )
      }
    }, HEALTH_CHECK_INTERVAL_MS)
    // Don't let health checks hold the event loop open at shutdown
    managed.healthCheckTimer.unref?.()
  }

  private stopHealthCheck(managed: ManagedAdapter): void {
    if (managed.healthCheckTimer) {
      clearInterval(managed.healthCheckTimer)
      managed.healthCheckTimer = undefined
    }
  }

  /**
   * Handle auto-restart after disconnection with exponential backoff.
   */
  private async handleAutoRestart(managed: ManagedAdapter): Promise<void> {
    if (managed.restartCount >= MAX_RETRIES) {
      this.addLog(managed, 'system', `Max restart attempts (${MAX_RETRIES}) reached, giving up`)
      managed.autoRestart = false
      return
    }

    managed.restarting = true
    managed.restartCount++
    const backoff = backoffDelay(managed.restartCount - 1, INITIAL_BACKOFF_MS, MAX_BACKOFF_MS)
    this.addLog(managed, 'system', `Auto-restart ${managed.restartCount}/${MAX_RETRIES} in ${Math.round(backoff / 1000)}s...`)

    await new Promise<void>(r => {
      const timer = setTimeout(r, backoff)
      timer.unref?.() // don't hold the event loop open at shutdown
    })

    // Check if still managed and wants restart
    if (!this.adapters.has(managed.type) || !managed.autoRestart) {
      managed.restarting = false
      return
    }

    try {
      await managed.adapter.stop()
    } catch { /* ignore */ }
    this.flushOrphanedCatchUp(managed.type)

    managed.status = 'connecting'
    this.emitStatusChange(managed)

    try {
      const startPromise = this.beginStart(managed)
      if (await this.startTimedOut(startPromise)) {
        // Treat this attempt as failed; recovery (or adopting a late success)
        // is chained on the hung start() settling — never a concurrent start().
        this.trackHungStart(managed, startPromise)
        throw new Error(`Start timed out after ${START_TIMEOUT_MS / 1000}s`)
      }
      await startPromise
      managed.status = managed.adapter.status()
      managed.connectedAt = Date.now()
      // Don't reset restartCount here — the adapter may appear connected briefly
      // then fail asynchronously (e.g. polling 409). Count only resets on manual restart.
      this.emitStatusChange(managed)
      this.addLog(managed, 'system', `Auto-restart successful`)
    } catch (error) {
      managed.status = 'error'
      managed.error = String(error instanceof Error ? error.message : error)
      this.emitStatusChange(managed)
      this.addLog(managed, 'error', `Auto-restart failed: ${managed.error}`)
    } finally {
      managed.restarting = false
    }
  }

  private addLog(managed: ManagedAdapter, level: AdapterLogEntry['level'], message: string): void {
    const entry: AdapterLogEntry = {
      timestamp: Date.now(),
      level,
      message
    }
    managed.logs.push(entry)
    // Ring buffer: batch-trim at 20% over capacity
    if (managed.logs.length > MAX_LOG_ENTRIES + 100) {
      managed.logs.splice(0, managed.logs.length - MAX_LOG_ENTRIES)
    }
    this.emit('log', managed.type, entry)
  }

  private emitStatusChange(managed: ManagedAdapter): void {
    this.emit('status-changed', managed.type, managed.status, managed.error)
  }
}

/**
 * Stand-in for an enabled channel this runtime cannot load: it fails to start
 * with a reason the owner can act on, so the channel shows as an error in its
 * status and logs rather than silently never starting.
 */
export function createUnavailableAdapter(type: string): ChannelAdapter {
  const error = `This ADF runtime has no "${type}" channel, so it cannot start. It may come from a newer ADF version than the one running this agent: update ADF where the agent runs (on a remote daemon, update that host), then restart the agent.`
  return {
    start: async () => { throw new Error(error) },
    stop: async () => {},
    send: async () => ({ success: false, error }),
    canDeliver: () => false,
    status: () => 'error',
  }
}
