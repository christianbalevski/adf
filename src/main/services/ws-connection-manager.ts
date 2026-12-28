import { AgentNetworks } from './agent-network'
/**
 * WebSocket Connection Manager
 *
 * Manages all WebSocket connections (inbound + outbound) for all agents in the runtime.
 * This is runtime state — nothing persisted to SQLite.
 *
 * Responsibilities:
 * - Outbound connections: connect, authenticate, keepalive, reconnect
 * - Inbound connections: accept upgrade, authenticate, wire to lambda
 * - Frame dispatch: hot-path (lambda) and cold-path (ingress pipeline)
 * - Connection registry: track all connections by agent
 */

import { Agent as HttpsAgent } from 'node:https'
import { isDeepStrictEqual } from 'node:util'
import { permits, type Scope } from '../runtime/scope-resolver'
import WebSocket from 'ws'
import { nanoid } from 'nanoid'
import type { StreamWsTarget } from '../../shared/utils/host-stream-bindings'
import type {
  AgentConfig,
  WsConnectionConfig,
  WsLambdaEvent,
  WsConnectionInfo,
  AlfMessage,
  ServingApiRoute
} from '../../shared/types/adf-v02.types'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { CodeSandboxService } from '../runtime/code-sandbox'
import { sandboxIdFor } from '../runtime/sandbox-id'
import type { AdfCallHandler } from '../runtime/adf-call-handler'
import { MAX_AUTH_FRAME_BYTES, MAX_BUFFERED_BYTES, MAX_PENDING_BYTES, MAX_PENDING_MESSAGES, MAX_WS_PAYLOAD_BYTES, mib } from './mesh-limits'
import {
  WS_AUTH_VERSION,
  isAuthNonce,
  isKeyDid,
  newAuthNonce,
  signTranscript,
  verifyTranscript,
  type WsAuthTranscript
} from './ws-handshake'
import { withSource } from '../runtime/execution-context'
import { emitUmbilicalEvent } from '../runtime/emit-umbilical'
import { withAuthorization } from '../runtime/authorization-context'
import { loadLambdaSource, type LambdaSource } from '../runtime/ts-transpiler'
import { liveExecutionTimeout } from '../runtime/live-execution-timeout'
import { outsideToolCall } from '../tools/tool-registry'
import { addressCheck, daemonGuardPort, guardedLookup } from '../utils/guarded-fetch'
import { checkLiteralConnectTarget, type FetchGuardOptions } from '../utils/ssrf-guard'

// =============================================================================
// Delegate Interface
// =============================================================================

export interface WsManagerDelegate {
  getAgentDid(agentFilePath: string): string | null
  getPrivateKey(agentFilePath: string): Buffer | null
  getPublicKey(did: string): Buffer | null
  processIngressMessage(
    agentFilePath: string,
    message: AlfMessage,
    /** The DID of the handshake, and whether `from` is that DID. The ingress path checks the message's own signature. */
    transport?: { identityVerified?: boolean; remoteDid?: string }
  ): Promise<{ messageId?: string; error?: string }>
  getCodeSandbox(agentFilePath: string): CodeSandboxService | null
  getAdfCallHandler(agentFilePath: string): AdfCallHandler | null
  getWorkspace(agentFilePath: string): AdfWorkspace | null
  getToolConfig(agentFilePath: string): { enabledTools: string[]; hilTools: string[] } | null
  requiresSignature(agentFilePath: string): boolean
}

// =============================================================================
// Internal Types
// =============================================================================

interface ManagedConnection {
  id: string
  agentFilePath: string
  /** Inbound: the remote's scope at upgrade, as the visibility check classified it. */
  scope?: Scope
  /**
   * Agent id captured at connect time. Used to attribute umbilical lifecycle
   * events (ws.opened/ws.closed) to the owning agent. Captured up front because
   * the live `getWorkspace()` lookup returns null once the agent is torn down
   * (mesh disable / agent stop), and the `close` event commonly fires *during*
   * that teardown — re-deriving it then yields undefined and the event silently
   * misses the per-agent tap bus.
   */
  agentId?: string
  socket: WebSocket
  direction: 'inbound' | 'outbound'
  remoteDid?: string
  /** Outbound: the address this connection was opened to. */
  url?: string
  authenticated: boolean
  configId?: string
  lambdaRef?: string
  keepaliveTimer?: ReturnType<typeof setInterval>
  keepaliveIntervalMs: number
  pongReceived: boolean
  /**
   * Armed on every keepalive tick right after `ping()`; fires if no pong lands
   * within PONG_TIMEOUT_MS. Tracked (rather than fire-and-forget) so
   * `clearTimers` can cancel it — an untracked timer keeps the event loop alive
   * and can close a connection that has already been torn down and re-created.
   */
  pongTimer?: ReturnType<typeof setTimeout>
  /** Guards the CONNECTING phase; cleared on `open`. See connectOutbound. */
  connectTimer?: ReturnType<typeof setTimeout>
  reconnectAttempts: number
  connectedAt: number
  lastMessageAt: number
  closed: boolean
  /** Terminates a refused peer's socket when it does not answer our close frame. */
  closeTimer?: ReturnType<typeof setTimeout>
  /** Inbound: the serving.api path this connection was accepted on. */
  routePath?: string
  /** Ends the raw stream binding as soon as this side closes. */
  endRawBinding?: (reason: string) => void
  /** `remoteDid` completed a version 2 handshake. Not who sent a message: see ws-handshake. */
  identityVerified: boolean
  /** Inbound: the challenge sent to this client; its proof is checked against it, once. */
  challenge?: WsAuthTranscript
  /**
   * Outbound: the server's agent requires signatures. Where it does not, the
   * server may pass on messages of others, and mail for it goes to its inbox.
   */
  peerRequiresSignature?: boolean
  authTimeout?: ReturnType<typeof setTimeout>
  highWaterMarkBytes: number
  urlParams?: Record<string, string>
  headers?: Record<string, string>
}

const DEFAULT_HIGH_WATER_MARK_BYTES = 1048576 // 1 MiB

interface AgentWsState {
  configs: WsConnectionConfig[]
}

/**
 * Per-(agentFilePath, config.id) reconnect bookkeeping. Held at manager level
 * rather than on ManagedConnection because a reconnect timer outlives the
 * connection that triggered it — the old connection object is already gone from
 * the registry by the time the timer fires.
 */
interface ReconnectState {
  timer: ReturnType<typeof setTimeout>
  attempt: number
}

export interface WsRawBindingHandle {
  connectionId: string
  agentFilePath: string
  direction: 'inbound' | 'outbound'
  remoteDid?: string
  write(data: Buffer | Uint8Array | string): Promise<void>
  close(code?: number, reason?: string): void
  detach(): void
  /**
   * Stop/restart delivery of inbound frames. `ws` forwards this to the net
   * socket it wraps, so once paused the kernel receive window closes and the
   * peer feels real backpressure. A noop while CONNECTING or CLOSED.
   */
  pause(): void
  resume(): void
}

export interface WsRawBindingCallbacks {
  onData(data: Buffer): void | Promise<void>
  onClose(reason: string): void | Promise<void>
  onError(error: Error): void | Promise<void>
}

/** An `auth` message as it arrived: every field is wire data. */
type AuthMessage = { type: 'auth' } & Record<string, unknown>

const AUTH_TIMEOUT_MS = 30_000
/** Older peers remembered. A client can claim any DID, so the list is bounded. */
const MAX_OLDER_PEERS = 1000
const OWN_DID = "The other side uses this agent's own DID"
const DEFAULT_KEEPALIVE_MS = 30_000
const DEFAULT_RECONNECT_DELAY_MS = 5_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const PONG_TIMEOUT_MS = 10_000
/** How long a refused peer gets to answer our close frame before its socket is terminated. */
const REFUSED_CLOSE_GRACE_MS = 2_000
const MAX_RECONNECT_ATTEMPTS = 5
/**
 * TTL for the transpiled-lambda cache. The workspace file-change callback is a
 * single sink already owned by the assembled runtime (see
 * AdfWorkspace.setOnFileChangeCallback), so hooking it here would clobber that
 * owner; a short TTL bounds staleness after an edit without that coupling.
 */
const LAMBDA_SOURCE_TTL_MS = 5_000

// =============================================================================
// WsConnectionManager
// =============================================================================

export class WsConnectionManager {
  private connections = new Map<string, ManagedConnection>()
  private agentConnections = new Map<string, Set<string>>()
  private agentState = new Map<string, AgentWsState>()
  private streamBoundConnections = new Set<string>()
  /** key = reconnectKey(agentFilePath, configId) → at most one pending timer. */
  private reconnectStates = new Map<string, ReconnectState>()
  /**
   * When reconnecting was last called off, for one config (reconnectKey) or a
   * whole agent (its file path). A connection from before that must not
   * reconnect, however late its close event arrives. See stopMark.
   */
  private reconnectStops = new Map<string, number>()
  private stopCount = 0
  /** key = `${agentFilePath}\u0000${lambdaFilePath}` → transpiled source + expiry. */
  private lambdaSourceCache = new Map<string, { source: LambdaSource; expiresAt: number }>()
  /** `${agentFilePath}\u0000${did}` of peers that last used version 1 of the handshake, oldest first. */
  private olderPeers = new Set<string>()
  private delegate: WsManagerDelegate

  constructor(delegate: WsManagerDelegate, private readonly networks: AgentNetworks) {
    this.delegate = delegate
  }

  private log(agentFilePath: string, level: string, event: string, target: string | null, message: string, data?: unknown): void {
    try {
      const workspace = this.delegate.getWorkspace(agentFilePath)
      if (workspace) {
        workspace.insertLog(level, 'websocket', event, target, message, data)
      }
    } catch (err) {
      console.error(`[WS] Failed to write log:`, err)
    }
  }

  // ===========================================================================
  // Agent Lifecycle
  // ===========================================================================

  registerAgent(agentFilePath: string, configs: WsConnectionConfig[]): void {
    // The manager's own copy: upsertConfig adds runtime entries (also
    // persist: false ones) that must never appear in the caller's config.
    this.agentState.set(agentFilePath, { configs: structuredClone(configs) })
    if (!this.agentConnections.has(agentFilePath)) {
      this.agentConnections.set(agentFilePath, new Set())
    }

    // Skip outbound connections if agent already has active connections (e.g. foreground→background transition)
    const existing = this.agentConnections.get(agentFilePath)
    if (existing && existing.size > 0) return

    for (const config of configs) {
      if (config.enabled) {
        this.connectOutbound(agentFilePath, config).catch(err => {
          console.error(`[WS] Failed to connect outbound ${config.id} for ${agentFilePath}:`, err)
        })
      }
    }
  }

  /**
   * Add or replace a runtime WS connection config for an already-registered
   * agent, so a later `ws_connect { id }` (and reconnect-by-id) can resolve it.
   * No-op when the agent is not registered.
   */
  upsertConfig(agentFilePath: string, config: WsConnectionConfig): void {
    const state = this.agentState.get(agentFilePath)
    if (!state) return
    const idx = state.configs.findIndex(c => c.id === config.id)
    if (idx >= 0) state.configs[idx] = config
    else state.configs.push(config)
  }

  /**
   * The saved list changed from `previous` (last applied) to `next`, by id: a
   * removed, disabled or edited entry closes (also an attempt in flight) and
   * loses its pending reconnect; an added, enabled or edited one connects,
   * replacing a ws_connect connection of the same id. Untouched entries and
   * inbound connections are left alone.
   */
  applyConfigs(agentFilePath: string, previous: WsConnectionConfig[], next: WsConnectionConfig[]): void {
    let state = this.agentState.get(agentFilePath)
    if (!state) this.agentState.set(agentFilePath, state = { configs: [] })
    const before = new Map(previous.map(c => [c.id, c]))
    const after = new Map(next.map(c => [c.id, c]))
    for (const [id, old] of before) {
      const cur = after.get(id)
      if (cur && isDeepStrictEqual(old, cur)) continue
      this.disconnectByConfigId(agentFilePath, id, 1000, 'Config changed')
      if (!cur) state.configs = state.configs.filter(c => c.id !== id)
    }
    for (const [id, cur] of after) {
      const old = before.get(id)
      if (old && isDeepStrictEqual(old, cur)) continue
      const entry = structuredClone(cur)
      if (!old) this.disconnectByConfigId(agentFilePath, id, 1000, 'Config changed')
      this.upsertConfig(agentFilePath, entry)
      if (entry.enabled) {
        this.connectOutbound(agentFilePath, entry).catch(err => {
          console.error(`[WS] Failed to connect outbound ${cur.id} for ${agentFilePath}:`, err)
        })
      }
    }
  }

  /**
   * Close the agent's inbound connections that `config` would not accept now:
   * the remote's scope is no longer permitted, the WS route is gone, or a
   * signature is required and the peer never gave one.
   */
  closeInboundRefused(agentFilePath: string, config: Pick<AgentConfig, 'messaging' | 'serving' | 'security'>): void {
    const visibility = config.messaging?.visibility ?? 'localhost'
    const paths = new Set((config.serving?.api ?? []).filter(r => r.method === 'WS').map(r => r.path))
    for (const connId of [...(this.agentConnections.get(agentFilePath) ?? [])]) {
      const conn = this.connections.get(connId)
      if (conn?.direction !== 'inbound') continue
      const refusal = conn.scope && !permits(visibility, conn.scope) ? 'Visibility changed'
        : conn.routePath !== undefined && !paths.has(conn.routePath) ? 'Route removed'
          // One still authenticating is held to the signature already.
          : config.security?.require_signature && conn.authenticated && !conn.identityVerified ? 'Signature required'
            : null
      if (refusal) this.closeConnection(connId, 1008, refusal, REFUSED_CLOSE_GRACE_MS)
    }
  }

  unregisterAgent(agentFilePath: string): void {
    // Cancel pending reconnects first — otherwise a timer that fires between
    // the closes below and the agentState delete would re-open a connection.
    this.stopAgentReconnects(agentFilePath)

    const connIds = this.agentConnections.get(agentFilePath)
    if (connIds) {
      for (const connId of connIds) {
        this.closeConnection(connId, 1001, 'Going Away')
      }
    }
    this.agentConnections.delete(agentFilePath)
    this.agentState.delete(agentFilePath)

    // Drop cached lambda sources owned by this agent
    const prefix = `${agentFilePath}\u0000`
    for (const key of this.lambdaSourceCache.keys()) {
      if (key.startsWith(prefix)) this.lambdaSourceCache.delete(key)
    }

    // Destroy warm sandbox
    const sandbox = this.delegate.getCodeSandbox(agentFilePath)
    if (sandbox) {
      sandbox.destroy(sandboxIdFor(agentFilePath, 'ws'))
    }
  }

  // ===========================================================================
  // Outbound Connections
  // ===========================================================================

  /**
   * Every outbound socket is held to the egress guard (W4-B follow-up):
   * `guard` (ws_connect's policy for an ad-hoc URL), else the agent's own
   * policy read now (`security.allow_local_fetch`, the daemon control port),
   * so stored configs, the ones registerAgent starts and every reconnect
   * are covered. A literal address is checked before the socket exists; a
   * host name's answers are checked by the socket's lookup, so it connects
   * only to an address the policy allows.
   */
  async connectOutbound(
    agentFilePath: string,
    configOrId: string | WsConnectionConfig,
    inheritedAttempts?: number,
    guard?: FetchGuardOptions
  ): Promise<{ connection_id?: string; error?: string }> {
    let agent: AgentConfig | undefined
    try { agent = this.delegate.getWorkspace(agentFilePath)?.getAgentConfig() } catch { /* unreadable workspace */ }
    if (!agent?.id) return { error: 'The agent could not be read, so its network limit is unknown.' }
    let config: WsConnectionConfig
    if (typeof configOrId === 'string') {
      const state = this.agentState.get(agentFilePath)
      const found = state?.configs.find(c => c.id === configOrId)
      if (!found) return { error: `No WS connection config with id "${configOrId}"` }
      config = found
    } else {
      config = configOrId
    }
    // A saved connection, a retry or an ad-hoc guard never weakens the network limit.
    const pinnedTo = this.networks.egressGuard(agent.id, guard ?? { allowLocal: agent.security?.allow_local_fetch === true, daemonPort: daemonGuardPort() })
    const literalRefusal = checkLiteralConnectTarget(config.url, pinnedTo)
    if (literalRefusal) {
      this.log(agentFilePath, 'warn', 'ws_connect', config.id, `Outbound connection refused: ${literalRefusal}`)
      return { error: literalRefusal }
    }

    const connectionId = nanoid(10)
    const stopMark = this.stopMark(agentFilePath, config.id)

    return new Promise<{ connection_id?: string; error?: string }>((resolve) => {
      let resolved = false

      const target = new URL(config.url)
      // A fresh direct agent avoids global proxy settings and pooled sockets.
      // ws derives Host from the same URL. Never forward caller-supplied headers or TLS options.
      const socket = new WebSocket(target.href, {
        lookup: guardedLookup(addressCheck(target, pinnedTo, 'connect')),
        followRedirects: false,
        maxPayload: MAX_WS_PAYLOAD_BYTES,
        ...(pinnedTo.siteRefusal && { agent: new HttpsAgent(), servername: target.hostname, rejectUnauthorized: true }),
      } as WebSocket.ClientOptions)
      const conn: ManagedConnection = {
        id: connectionId,
        agentFilePath,
        agentId: agent.id,
        socket,
        direction: 'outbound',
        url: config.url,
        authenticated: false,
        configId: config.id,
        lambdaRef: config.lambda,
        keepaliveIntervalMs: config.keepalive_interval_ms ?? DEFAULT_KEEPALIVE_MS,
        pongReceived: true,
        reconnectAttempts: inheritedAttempts ?? 0,
        connectedAt: 0,
        lastMessageAt: 0,
        closed: false,
        identityVerified: false,
        highWaterMarkBytes: config.high_water_mark_bytes ?? DEFAULT_HIGH_WATER_MARK_BYTES
      }

      this.connections.set(connectionId, conn)
      this.addAgentConnection(agentFilePath, connectionId)

      // A socket wedged in CONNECTING (SYN blackhole, TLS stall, unresponsive
      // proxy) emits neither 'open' nor 'close', so without this the returned
      // promise never settles and the entry leaks in `connections`.
      const connectTimeoutMs = config.connect_timeout_ms ?? DEFAULT_CONNECT_TIMEOUT_MS
      conn.connectTimer = setTimeout(() => {
        conn.connectTimer = undefined
        if (conn.closed || socket.readyState !== WebSocket.CONNECTING) return

        conn.closed = true
        this.clearTimers(conn)
        this.log(agentFilePath, 'warn', 'ws_connect', config.id,
          `Outbound ${connectionId} connect timeout after ${connectTimeoutMs}ms (${config.url})`)

        // terminate + removeAllListeners: skip the close handshake (the peer is
        // not answering) and make sure the 'close'/'error' handlers below cannot
        // fire into already-removed state or schedule a second reconnect.
        try { socket.terminate() } catch { /* best-effort */ }
        try { socket.removeAllListeners() } catch { /* best-effort */ }
        swallowLateSocketErrors(socket)
        this.removeConnection(connectionId)

        if (!resolved) { resolved = true; resolve({ error: `Connect timeout after ${connectTimeoutMs}ms` }) }

        if (config.auto_reconnect !== false) {
          this.scheduleReconnect(agentFilePath, config, conn.reconnectAttempts, stopMark)
        }
      }, connectTimeoutMs)

      socket.on('open', async () => {
        if (conn.connectTimer) { clearTimeout(conn.connectTimer); conn.connectTimer = undefined }
        conn.connectedAt = Date.now()

        const authMode = config.auth ?? 'auto'
        const privateKey = this.delegate.getPrivateKey(agentFilePath)

        // 'required' -> always auth (fail if no key)
        // 'none' -> never auth
        // 'auto' -> auth if privateKey is available (regardless of require_signature),
        //           and always when `did` is set: it is checked in the handshake
        const shouldAuth = authMode === 'required'
          || (authMode === 'auto' && (privateKey != null || !!config.did))

        if (shouldAuth) {
          if (!privateKey) {
            this.log(agentFilePath, 'error', 'ws_auth', config.id,
              `Auth required but no private key for outbound ${connectionId}`)
            if (!resolved) { resolved = true; resolve({ error: 'Auth required but no private key' }) }
            this.closeConnection(connectionId, 4001, 'No private key')
            return
          }
          try {
            await this.runClientAuth(conn, config.did, authMode === 'required')
            conn.reconnectAttempts = 0
            this.log(agentFilePath, 'info', 'ws_auth', config.id, `Authenticated outbound ${connectionId} → ${conn.remoteDid ?? config.url}`)
          } catch (err) {
            this.log(agentFilePath, 'error', 'ws_auth', config.id, `Auth failed for outbound ${connectionId}: ${err}`)
            if (!resolved) { resolved = true; resolve({ error: `Auth failed: ${err}` }) }
            this.closeConnection(connectionId, 4001, 'Auth failed')
            return
          }
          // Closed by this side while the peer was answering.
          if (conn.closed) {
            if (!resolved) { resolved = true; resolve({ error: 'Connection closed during authentication' }) }
            return
          }
        } else {
          conn.authenticated = true
          conn.reconnectAttempts = 0
        }

        // Connected (and authenticated, if required) — retire the reconnect
        // ladder for this config so the next failure starts at attempt 1.
        this.clearReconnectState(agentFilePath, config.id)

        this.startKeepalive(conn)
        this.log(agentFilePath, 'info', 'ws_connect', config.id, `Outbound ${connectionId} connected to ${config.url}`, { remote_did: conn.remoteDid })
        this.dispatchToLambda(conn, { type: 'open', connection_id: connectionId, remote_did: conn.remoteDid, timestamp: Date.now() })

        if (!resolved) { resolved = true; resolve({ connection_id: connectionId }) }
      })

      socket.on('message', (data: Buffer | string, isBinary?: boolean) => {
        // The peer can keep sending until it answers our close frame.
        if (conn.closed) return
        conn.lastMessageAt = Date.now()

        // Auth messages are handled in runClientAuth/runServerAuth
        if (!conn.authenticated) {
          // Auth in progress — messages handled by auth flow
          return
        }
        if (this.streamBoundConnections.has(conn.id)) return

        const binary = isBinary === true || (typeof data !== 'string' && isBinary !== false)
        // Note: the `ws` library passes Buffer for both text and binary by default.
        // isBinary (WS v8+) disambiguates. When absent, fall back to Buffer-means-binary heuristic.

        if (binary) {
          if (conn.lambdaRef) {
            const bytes = typeof data === 'string' ? Buffer.from(data) : data
            this.dispatchToLambda(conn, {
              type: 'message',
              connection_id: connectionId,
              remote_did: conn.remoteDid,
              data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
              binary: true,
              timestamp: Date.now()
            })
          } else {
            const size = typeof data === 'string' ? data.length : data.byteLength
            this.log(conn.agentFilePath, 'warn', 'ws_binary_drop', conn.configId ?? null,
              `Dropping binary frame on cold-path connection ${connectionId} (${size} bytes)`)
          }
          return
        }

        const text = typeof data === 'string' ? data : data.toString('utf-8')

        if (conn.lambdaRef) {
          // Hot path
          this.dispatchToLambda(conn, {
            type: 'message',
            connection_id: connectionId,
            remote_did: conn.remoteDid,
            data: text,
            binary: false,
            timestamp: Date.now()
          })
        } else {
          // Cold path — parse as ALF message
          this.handleColdPathMessage(conn, text)
        }
      })

      socket.on('close', (code: number, reason: Buffer) => {
        const reasonStr = reason.toString('utf-8')
        conn.closed = true
        this.clearTimers(conn)

        const durationMs = conn.connectedAt ? Date.now() - conn.connectedAt : 0
        this.log(agentFilePath, code === 1000 || code === 1001 ? 'info' : 'warn', 'ws_close', config.id,
          `Outbound ${connectionId} closed (${code}: ${reasonStr || 'no reason'}, up ${durationMs}ms)`)

        this.dispatchToLambda(conn, {
          type: 'close',
          connection_id: connectionId,
          remote_did: conn.remoteDid,
          code,
          reason: reasonStr,
          timestamp: Date.now()
        })

        this.removeConnection(connectionId)

        if (!resolved) { resolved = true; resolve({ error: `Connection closed: ${code} ${reasonStr}` }) }

        // Schedule reconnect for unexpected close (scheduleReconnect drops
        // it when this side called it off: the code is the peer's to choose).
        if (code !== 1000 && code !== 1001 && config.auto_reconnect !== false) {
          this.scheduleReconnect(agentFilePath, config, conn.reconnectAttempts, stopMark)
        }
      })

      socket.on('error', (err: Error) => {
        this.log(agentFilePath, 'error', 'ws_error', config.id, `Outbound ${connectionId} error: ${err.message}`)

        this.dispatchToLambda(conn, {
          type: 'error',
          connection_id: connectionId,
          remote_did: conn.remoteDid,
          error: err.message,
          timestamp: Date.now()
        })

        if (!resolved) { resolved = true; resolve({ error: err.message }) }
      })

      socket.on('pong', () => this.handlePong(conn))
    })
  }

  /** Pong landed — mark alive and disarm the pending pong-timeout timer. */
  private handlePong(conn: ManagedConnection): void {
    conn.pongReceived = true
    if (conn.pongTimer) { clearTimeout(conn.pongTimer); conn.pongTimer = undefined }
  }

  // ===========================================================================
  // Inbound Connections
  // ===========================================================================

  handleInboundUpgrade(
    agentFilePath: string,
    socket: WebSocket,
    route: ServingApiRoute,
    requestMeta?: { url_params?: Record<string, string>; headers?: Record<string, string>; scope?: Scope }
  ): void {
    const connectionId = nanoid(10)
    const conn: ManagedConnection = {
      id: connectionId,
      agentFilePath,
      agentId: this.delegate.getWorkspace(agentFilePath)?.getAgentConfig().id,
      socket,
      direction: 'inbound',
      authenticated: false,
      lambdaRef: route.lambda,
      routePath: route.path,
      keepaliveIntervalMs: DEFAULT_KEEPALIVE_MS,
      pongReceived: true,
      reconnectAttempts: 0,
      connectedAt: Date.now(),
      lastMessageAt: 0,
      closed: false,
      identityVerified: false,
      highWaterMarkBytes: route.high_water_mark_bytes ?? DEFAULT_HIGH_WATER_MARK_BYTES,
      urlParams: requestMeta?.url_params,
      headers: requestMeta?.headers,
      scope: requestMeta?.scope
    }

    this.connections.set(connectionId, conn)
    this.addAgentConnection(agentFilePath, connectionId)

    // The pre-auth 'message' listener, tracked here so the close handler and the
    // auth-timeout path (both declared/armed below) can detach it. Without this
    // it was only removed on the success path and leaked on every socket that
    // connected but never authenticated.
    let pendingAuthHandler: ((data: Buffer | string, isBinary?: boolean) => void) | null = null
    const detachAuthHandler = (): void => {
      if (!pendingAuthHandler) return
      socket.removeListener('message', pendingAuthHandler)
      pendingAuthHandler = null
    }

    // Register close/error/pong handlers immediately so they're active during auth
    socket.on('close', (code: number, reason: Buffer) => {
      const reasonStr = reason.toString('utf-8')
      conn.closed = true
      this.clearTimers(conn)
      detachAuthHandler()

      const durationMs = conn.connectedAt ? Date.now() - conn.connectedAt : 0
      this.log(agentFilePath, code === 1000 || code === 1001 ? 'info' : 'warn', 'ws_close', null,
        `Inbound ${conn.id} closed (${code}: ${reasonStr || 'no reason'}, up ${durationMs}ms)`)

      this.dispatchToLambda(conn, {
        type: 'close',
        connection_id: conn.id,
        remote_did: conn.remoteDid,
        code,
        reason: reasonStr,
        timestamp: Date.now()
      })

      this.removeConnection(conn.id)
    })

    socket.on('error', (err: Error) => {
      this.log(agentFilePath, 'error', 'ws_error', null, `Inbound ${conn.id} error: ${err.message}`)

      this.dispatchToLambda(conn, {
        type: 'error',
        connection_id: conn.id,
        remote_did: conn.remoteDid,
        error: err.message,
        timestamp: Date.now()
      })
    })

    socket.on('pong', () => this.handlePong(conn))

    if (this.delegate.requiresSignature(agentFilePath)) {
      // Set auth timeout
      conn.authTimeout = setTimeout(() => {
        detachAuthHandler()
        if (!conn.authenticated && !conn.closed) {
          this.log(agentFilePath, 'warn', 'ws_auth', null, `Inbound ${connectionId} auth timeout after ${AUTH_TIMEOUT_MS}ms`)
          this.closeConnection(connectionId, 4001, 'Auth timeout')
        }
      }, AUTH_TIMEOUT_MS)

      // Wait for client auth message, buffering non-auth messages for replay
      const pendingMessages: Array<{ data: Buffer | string; isBinary?: boolean }> = []
      let pendingBytes = 0

      const authHandler = (data: Buffer | string, isBinary?: boolean) => {
        if (conn.closed) return
        const msg = parseAuthMessage(data)
        if (msg) {
          this.handleServerAuth(conn, msg, () => {
            detachAuthHandler()
            this.wireInboundEvents(conn)
            // Replay buffered messages (per-message try/catch so one bad message doesn't kill the rest)
            for (const pending of pendingMessages) {
              try {
                socket.emit('message', pending.data, pending.isBinary)
              } catch (err) {
                this.log(conn.agentFilePath, 'warn', 'ws_replay', null,
                  `Failed to replay buffered message for ${conn.id}: ${err}`)
              }
            }
            pendingMessages.length = 0
          })
          return
        }
        // Non-auth message during auth — buffer for replay. Over the cap the
        // client is disconnected: it would take a dropped message for sent.
        pendingBytes += Buffer.byteLength(data)
        if (pendingMessages.length >= MAX_PENDING_MESSAGES || pendingBytes > MAX_PENDING_BYTES) {
          pendingMessages.length = 0
          this.log(agentFilePath, 'warn', 'ws_auth', null,
            `Closed ${conn.id}: more than ${MAX_PENDING_MESSAGES} messages or ${mib(MAX_PENDING_BYTES)} sent before authentication`)
          this.closeConnection(conn.id, 1008, 'Too much sent before authentication', REFUSED_CLOSE_GRACE_MS)
          return
        }
        pendingMessages.push({ data, isBinary })
      }
      pendingAuthHandler = authHandler
      socket.on('message', authHandler)
    } else {
      conn.authenticated = true
      conn.remoteDid = 'anonymous'
      this.wireInboundEvents(conn, true)
    }
  }

  private wireInboundEvents(conn: ManagedConnection, optionalAuth = false): void {
    this.startKeepalive(conn)
    this.log(conn.agentFilePath, 'info', 'ws_connect', null, `Inbound ${conn.id} connected`, { remote_did: conn.remoteDid })

    this.dispatchToLambda(conn, {
      type: 'open',
      connection_id: conn.id,
      remote_did: conn.remoteDid,
      url_params: conn.urlParams,
      headers: conn.headers,
      timestamp: Date.now()
    })

    // Without require_signature, intercept an optional auth frame from the client (one-shot)
    let authFrameHandled = !optionalAuth

    conn.socket.on('message', (data: Buffer | string, isBinary?: boolean) => {
      if (conn.closed) return
      conn.lastMessageAt = Date.now()
      if (this.streamBoundConnections.has(conn.id)) return

      const binary = isBinary === true || (typeof data !== 'string' && isBinary !== false)

      if (binary) {
        // Binary auth frames are not a thing — skip the auth-frame inspection
        authFrameHandled = true
        const bytes = typeof data === 'string' ? Buffer.from(data) : data
        this.dispatchToLambda(conn, {
          type: 'message',
          connection_id: conn.id,
          remote_did: conn.remoteDid,
          data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          binary: true,
          timestamp: Date.now()
        })
        return
      }

      const text = typeof data === 'string' ? data : data.toString('utf-8')

      // One-shot: check if first message is an auth frame from the client
      if (!authFrameHandled) {
        authFrameHandled = true
        const msg = parseAuthMessage(data)
        if (msg && (this.canChallenge(conn, msg) || this.isOwnDid(conn, msg))) {
          this.handleServerAuth(conn, msg)
          return
        }
        if (msg && typeof msg.did === 'string' && msg.did) {
          // Accept the claimed DID without verification, send auth_result success.
          // Never signed: the client chose every byte a signature would cover.
          conn.remoteDid = msg.did
          if (msg.version === undefined) this.noteOlderPeer(conn.agentFilePath, msg.did)
          this.sendAuthMessage(conn, { type: 'auth_result', success: true, server_did: this.delegate.getAgentDid(conn.agentFilePath) ?? undefined })
          this.log(conn.agentFilePath, 'info', 'ws_auth', null,
            `Inbound ${conn.id} accepted DID (unsigned)`, { remote_did: conn.remoteDid })
          return // Don't forward auth frame to lambda
        }
      } else if (conn.challenge) {
        const msg = parseAuthMessage(data)
        if (msg) {
          this.handleServerAuth(conn, msg)
          return
        }
      }

      // Inbound WS always has lambda (schema enforces this)
      this.dispatchToLambda(conn, {
        type: 'message',
        connection_id: conn.id,
        remote_did: conn.remoteDid,
        data: text,
        binary: false,
        timestamp: Date.now()
      })
    })
  }

  // ===========================================================================
  // Send / Disconnect / Query
  // ===========================================================================

  private ownedConnection(connectionId: string, agentFilePath: string) {
    const conn = this.connections.get(connectionId)
    return conn?.agentFilePath === agentFilePath ? conn : undefined
  }

  /** `success` means that the peer accepts a message of this size and that it was handed to the socket. */
  async send(connectionId: string, data: string | Uint8Array | Buffer, agentFilePath: string): Promise<{ success: boolean; error?: string }> {
    const conn = this.ownedConnection(connectionId, agentFilePath)
    if (!conn) return { success: false, error: 'Connection not found' }
    if (conn.closed || conn.socket.readyState !== WebSocket.OPEN) {
      return { success: false, error: 'Connection not open' }
    }

    // Normalize binary to Buffer so the ws library sends a binary frame.
    // Strings are always sent as text frames.
    const payload: string | Buffer = typeof data === 'string'
      ? data
      : (Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    const size = Buffer.byteLength(payload)
    if (size > MAX_WS_PAYLOAD_BYTES) {
      return { success: false, error: `Not sent: the message is ${mib(size)}, and a WebSocket message may be up to ${mib(MAX_WS_PAYLOAD_BYTES)}` }
    }

    try {
      const bufferedBefore = (conn.socket as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0
      if (bufferedBefore > Math.max(MAX_BUFFERED_BYTES, conn.highWaterMarkBytes)) {
        this.log(conn.agentFilePath, 'warn', 'ws_send', conn.configId ?? null,
          `Closed ${conn.id}: ${bufferedBefore} bytes unsent, the peer is not reading`)
        this.closeConnection(conn.id, 1008, 'Send buffer full', REFUSED_CLOSE_GRACE_MS)
        return { success: false, error: 'Connection closed: the peer is not reading' }
      }
      // Send; the `ws` library buffers if the TCP write cannot drain immediately.
      conn.socket.send(payload)
      conn.lastMessageAt = Date.now()

      // Backpressure: if buffered bytes now exceed the high-water mark, await drain.
      const hwm = conn.highWaterMarkBytes
      const currentBuffered = bufferedBefore + size
      if (currentBuffered >= hwm) {
        const drain = await this.waitForDrain(conn)
        if (!drain.ok) {
          // The frame is still sitting in the socket's buffer with no evidence
          // it will ever go out. Reporting success here made mesh delivery mark
          // the message `delivered` and skip the HTTP fallback.
          this.log(conn.agentFilePath, 'warn', 'ws_send', conn.configId ?? null,
            `Send on ${conn.id} not confirmed: ${drain.error}`)
          return { success: false, error: drain.error }
        }
      }

      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  disconnect(connectionId: string, agentFilePath: string, code?: number, reason?: string): boolean {
    // A user ws_disconnect is a deliberate, permanent teardown: call off
    // reconnecting for this connection's config first, so nothing re-opens
    // what the user just closed.
    const conn = this.ownedConnection(connectionId, agentFilePath)
    if (!conn) return false
    if (conn.configId) this.stopReconnects(conn.agentFilePath, conn.configId)
    this.closeConnection(connectionId, code ?? 1000, reason)
    return true
  }

  /**
   * Close every live connection an agent holds for a configured connection id.
   * Returns the number closed. Also calls off reconnecting for that config:
   * a deliberate disconnect should stay disconnected.
   */
  disconnectByConfigId(agentFilePath: string, configId: string, code?: number, reason?: string): number {
    this.stopReconnects(agentFilePath, configId)

    const connIds = this.agentConnections.get(agentFilePath)
    if (!connIds) return 0

    // Snapshot: closeConnection mutates the live set.
    const targets: string[] = []
    for (const connId of connIds) {
      const conn = this.connections.get(connId)
      if (conn && conn.configId === configId) targets.push(connId)
    }
    for (const connId of targets) {
      this.closeConnection(connId, code ?? 1000, reason)
    }
    return targets.length
  }

  /** What a live connection of this agent leads to; null when there is none with this id. */
  describeConnection(agentFilePath: string, connectionId: string): StreamWsTarget | null {
    const conn = this.connections.get(connectionId)
    if (!conn || conn.closed || conn.agentFilePath !== agentFilePath) return null
    return { direction: conn.direction, url: conn.url ?? null, did: conn.remoteDid ?? null }
  }

  bindRawConnection(connectionId: string, callbacks: WsRawBindingCallbacks): { handle?: WsRawBindingHandle; error?: string } {
    const conn = this.connections.get(connectionId)
    if (!conn) return { error: 'Connection not found' }
    if (!conn.authenticated) return { error: 'Connection is not authenticated yet' }
    if (conn.closed || conn.socket.readyState !== WebSocket.OPEN) return { error: 'Connection not open' }
    if (this.streamBoundConnections.has(connectionId)) return { error: 'Connection is already stream-bound' }

    this.streamBoundConnections.add(connectionId)

    const messageHandler = (data: Buffer | string) => {
      if (conn.closed) return
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf-8') : Buffer.from(data)
      void Promise.resolve(callbacks.onData(bytes)).catch((err) => {
        void Promise.resolve(callbacks.onError(err instanceof Error ? err : new Error(String(err))))
      })
    }
    let ended = false
    const end = (reason: string) => {
      if (ended) return
      ended = true
      this.streamBoundConnections.delete(connectionId)
      void Promise.resolve(callbacks.onClose(reason))
    }
    conn.endRawBinding = end
    const closeHandler = (code: number, reason: Buffer) => {
      end(`${code}${reason.length > 0 ? `:${reason.toString('utf-8')}` : ''}`)
    }
    const errorHandler = (err: Error) => {
      void Promise.resolve(callbacks.onError(err))
    }

    conn.socket.on('message', messageHandler)
    conn.socket.on('close', closeHandler)
    conn.socket.on('error', errorHandler)

    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      this.streamBoundConnections.delete(connectionId)
      if (conn.endRawBinding === end) conn.endRawBinding = undefined
      conn.socket.removeListener('message', messageHandler)
      conn.socket.removeListener('close', closeHandler)
      conn.socket.removeListener('error', errorHandler)
    }

    return {
      handle: {
        connectionId,
        agentFilePath: conn.agentFilePath,
        direction: conn.direction,
        remoteDid: conn.remoteDid,
        write: async (data) => {
          const result = await this.send(connectionId, data, conn.agentFilePath)
          if (!result.success) throw new Error(result.error ?? 'WebSocket send failed')
        },
        close: (code?: number, reason?: string) => this.disconnect(connectionId, conn.agentFilePath, code, reason),
        detach,
        pause: () => { try { conn.socket.pause() } catch { /* socket already gone */ } },
        resume: () => { try { conn.socket.resume() } catch { /* socket already gone */ } },
      }
    }
  }

  /**
   * Wait for the socket's buffered byte count to drop below its high-water mark.
   * The `ws` library does not emit a native drain event, so we poll bufferedAmount.
   *
   * Fails closed: if the buffer never drains (or the socket dies mid-wait) the
   * caller is told the send was NOT confirmed. Previously this returned as if
   * the frame had gone out, so `send()` reported success for bytes stuck in a
   * dead socket and mesh delivery recorded a message as delivered.
   */
  private async waitForDrain(conn: ManagedConnection): Promise<{ ok: boolean; error?: string }> {
    const hwm = conn.highWaterMarkBytes
    const maxWaitMs = 30_000
    const started = Date.now()
    // 10ms base interval; polls less frequently for larger backlogs.
    const pollMs = 10

    while (!conn.closed && conn.socket.readyState === WebSocket.OPEN) {
      const buffered = (conn.socket as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0
      if (buffered < hwm) return { ok: true }
      if (Date.now() - started >= maxWaitMs) {
        return { ok: false, error: `Send buffer did not drain within ${maxWaitMs}ms (${buffered} bytes pending)` }
      }
      await new Promise<void>(resolve => setTimeout(resolve, pollMs))
    }

    return { ok: false, error: 'Connection closed before send buffer drained' }
  }

  getConnections(agentFilePath?: string, filter?: { direction?: 'inbound' | 'outbound' }): WsConnectionInfo[] {
    const results: WsConnectionInfo[] = []
    for (const conn of this.connections.values()) {
      if (agentFilePath && conn.agentFilePath !== agentFilePath) continue
      if (filter?.direction && conn.direction !== filter.direction) continue
      if (!conn.authenticated) continue

      results.push({
        connection_id: conn.id,
        remote_did: conn.remoteDid ?? '',
        direction: conn.direction,
        connected_at: conn.connectedAt,
        last_message_at: conn.lastMessageAt
      })
    }
    return results
  }

  /**
   * The connection msg_send may use for mail to `remoteDid`: one whose remote
   * proved that DID. A DID the remote only claimed is never matched; a reply
   * to it goes through ws_send, which names the connection itself.
   */
  findConnectionByDid(agentFilePath: string, remoteDid: string): string | null {
    const connIds = this.agentConnections.get(agentFilePath)
    if (!connIds) return null

    let best: ManagedConnection | null = null
    for (const connId of connIds) {
      const conn = this.connections.get(connId)
      if (!conn || conn.closed || !conn.authenticated) continue
      if (!conn.identityVerified || conn.remoteDid !== remoteDid) continue
      if (conn.direction === 'outbound' && !conn.peerRequiresSignature) continue
      if (conn.socket.readyState !== WebSocket.OPEN) continue
      if (!best || conn.lastMessageAt > best.lastMessageAt) {
        best = conn
      }
    }
    return best?.id ?? null
  }

  /** True when `remoteDid` last used version 1 of the handshake here, which msg_send cannot use. */
  needsUpdate(agentFilePath: string, remoteDid: string): boolean {
    return this.olderPeers.has(`${agentFilePath}\u0000${remoteDid}`)
  }

  private noteOlderPeer(agentFilePath: string, did: unknown): void {
    if (!isKeyDid(did)) return
    this.olderPeers.add(`${agentFilePath}\u0000${did}`)
    if (this.olderPeers.size > MAX_OLDER_PEERS) this.olderPeers.delete(this.olderPeers.values().next().value!)
  }

  private setVerified(conn: ManagedConnection, did: string): void {
    conn.remoteDid = did
    conn.identityVerified = true
    this.olderPeers.delete(`${conn.agentFilePath}\u0000${did}`)
  }

  stopAll(): void {
    this.streamBoundConnections.clear()
    for (const state of this.reconnectStates.values()) clearTimeout(state.timer)
    this.reconnectStates.clear()

    for (const conn of this.connections.values()) {
      this.clearTimers(conn)
      // Detach before closing: the registries are cleared below, so a 'close'
      // or 'error' callback firing afterwards would dispatch lambdas and log
      // against connection state that no longer exists.
      try { conn.socket.removeAllListeners() } catch { /* best-effort */ }
      if (!conn.closed) {
        if (conn.socket.readyState === WebSocket.OPEN) {
          try { conn.socket.close(1001, 'Shutting down') } catch { /* best-effort */ }
        } else if (conn.socket.readyState === WebSocket.CONNECTING) {
          // A CONNECTING socket must be terminated, not close()d — close()
          // aborts the handshake (code 1006) and leaks the OS socket; and its
          // connectTimer is about to be cleared below, so it would never
          // self-terminate. terminate() reaps it for good.
          try { conn.socket.terminate() } catch { /* best-effort */ }
        }
      }
      conn.closed = true
      try { conn.socket.removeAllListeners() } catch { /* best-effort */ }
      swallowLateSocketErrors(conn.socket)
    }
    this.connections.clear()
    this.agentConnections.clear()
    this.agentState.clear()
    this.lambdaSourceCache.clear()
  }

  // ===========================================================================
  // Auth Handshake
  // ===========================================================================

  /**
   * Client-side auth. The client names itself, the server answers with a
   * challenge that states the server's DID, and only then does the client
   * sign: for that DID and that challenge. A server without version 2 accepts
   * the unsigned claim (the connection is then unverified) or refuses it.
   */
  private runClientAuth(conn: ManagedConnection, expectedDid: string | undefined, proofRequired: boolean): Promise<void> {
    const clientDid = this.delegate.getAgentDid(conn.agentFilePath)
    const privateKey = this.delegate.getPrivateKey(conn.agentFilePath)
    if (!clientDid || !privateKey) throw new Error('Agent DID or private key not available')

    const clientNonce = newAuthNonce()
    let transcript: WsAuthTranscript | null = null

    /** One handshake message; true when the handshake is complete. Throws to refuse. */
    const step = (msg: Record<string, unknown>): boolean => {
      if (msg.type === 'auth_challenge') {
        if (transcript) throw new Error('Unexpected second challenge')
        const { server_did: serverDid, nonce: serverNonce, client_nonce: echoed } = msg
        if (msg.version !== WS_AUTH_VERSION || !isKeyDid(serverDid) || !isAuthNonce(serverNonce) || echoed !== clientNonce) {
          throw new Error('Invalid challenge')
        }
        if (serverDid === clientDid) throw new Error(OWN_DID)
        if (expectedDid && serverDid !== expectedDid) {
          throw new Error(`Server DID mismatch: expected ${expectedDid}, got ${serverDid}`)
        }
        transcript = { clientDid, serverDid, clientNonce, serverNonce }
        conn.peerRequiresSignature = msg.signature_required === true
        conn.socket.send(JSON.stringify({
          type: 'auth', version: WS_AUTH_VERSION, did: clientDid, nonce: clientNonce, server_nonce: serverNonce,
          signature: signTranscript('client', transcript, privateKey)
        }))
        return false
      }
      if (msg.type !== 'auth_result') return false
      if (!transcript) this.noteOlderPeer(conn.agentFilePath, msg.success === true ? msg.server_did : expectedDid)
      if (msg.success !== true) {
        const reason = typeof msg.error === 'string' ? msg.error : 'Auth rejected'
        throw new Error(transcript ? reason
          : `${reason}. The server sent no version ${WS_AUTH_VERSION} challenge; if it runs an older ADF, update it`)
      }
      if (transcript && msg.signature !== undefined) {
        if (!verifyTranscript('server', transcript, msg.signature)) throw new Error('Invalid server signature')
        this.setVerified(conn, transcript.serverDid)
      } else if (expectedDid || proofRequired) {
        throw new Error('The server did not prove its identity')
      }
      return true
    }

    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown): void => {
        clearTimeout(conn.authTimeout)
        conn.authTimeout = undefined
        conn.socket.removeListener('message', handler)
        if (error !== undefined) { reject(error); return }
        conn.authenticated = true
        resolve()
      }
      const handler = (data: Buffer | string) => {
        if (conn.closed) return
        const msg = parseJsonFrame(data)
        if (!msg) return
        try {
          if (step(msg)) finish()
        } catch (err) {
          finish(err)
        }
      }
      conn.authTimeout = setTimeout(() => finish(new Error('Auth timeout')), AUTH_TIMEOUT_MS)
      conn.socket.on('message', handler)
      conn.socket.send(JSON.stringify({ type: 'auth', version: WS_AUTH_VERSION, did: clientDid, nonce: clientNonce }))
    })
  }

  /** The client asked for version 2 (or later: this side answers with its own) and there is an identity to answer with. */
  private canChallenge(conn: ManagedConnection, msg: AuthMessage): boolean {
    return Number.isSafeInteger(msg.version) && (msg.version as number) >= WS_AUTH_VERSION
      && isKeyDid(msg.did) && isAuthNonce(msg.nonce)
      && isKeyDid(this.delegate.getAgentDid(conn.agentFilePath))
  }

  private isOwnDid(conn: ManagedConnection, msg: AuthMessage): boolean {
    return typeof msg.did === 'string' && msg.did === this.delegate.getAgentDid(conn.agentFilePath)
  }

  /**
   * Server-side auth: the first message gets a challenge, the second is
   * checked against it. The challenge is used once, so a signature is good for
   * this connection only.
   */
  private handleServerAuth(conn: ManagedConnection, authMsg: AuthMessage, onAuthenticated?: () => void): void {
    const refuse = (reason: string): void => {
      this.log(conn.agentFilePath, 'warn', 'ws_auth', null, `Inbound ${conn.id} auth failed: ${reason}`, { client_did: authMsg.did })
      this.sendAuthMessage(conn, { type: 'auth_result', success: false, error: reason })
      this.closeConnection(conn.id, 4001, 'Auth failed')
    }
    try {
      const challenge = conn.challenge
      if (!challenge) {
        if (this.isOwnDid(conn, authMsg)) {
          refuse(OWN_DID)
          return
        }
        if (!this.canChallenge(conn, authMsg)) {
          if (authMsg.version === undefined) this.noteOlderPeer(conn.agentFilePath, authMsg.did)
          refuse(authMsg.version === undefined
            ? `This agent requires a signature, and version 1 of the WebSocket handshake is not accepted for it. Update the connecting runtime`
            : 'Invalid auth message')
          return
        }
        conn.challenge = {
          clientDid: authMsg.did as string,
          serverDid: this.delegate.getAgentDid(conn.agentFilePath)!,
          clientNonce: authMsg.nonce as string,
          serverNonce: newAuthNonce()
        }
        this.sendAuthMessage(conn, {
          type: 'auth_challenge', version: WS_AUTH_VERSION, server_did: conn.challenge.serverDid,
          nonce: conn.challenge.serverNonce, client_nonce: conn.challenge.clientNonce, signature_required: !conn.authenticated
        })
        return
      }

      conn.challenge = undefined
      if (authMsg.did !== challenge.clientDid || authMsg.nonce !== challenge.clientNonce || authMsg.server_nonce !== challenge.serverNonce) {
        refuse('The auth message does not answer the challenge')
        return
      }
      if (!verifyTranscript('client', challenge, authMsg.signature)) {
        refuse('Invalid signature')
        return
      }

      this.setVerified(conn, challenge.clientDid)

      // Without a readable key the client learns that this side is unproven.
      const privateKey = this.delegate.getPrivateKey(conn.agentFilePath)
      this.sendAuthMessage(conn, {
        type: 'auth_result', version: WS_AUTH_VERSION, success: true, server_did: challenge.serverDid,
        signature: privateKey ? signTranscript('server', challenge, privateKey) : undefined
      })

      if (conn.authTimeout) {
        clearTimeout(conn.authTimeout)
        conn.authTimeout = undefined
      }
      conn.authenticated = true
      this.log(conn.agentFilePath, 'info', 'ws_auth', null, `Inbound ${conn.id} authenticated`, { remote_did: conn.remoteDid })
      if (onAuthenticated) onAuthenticated()
    } catch (err) {
      console.error(`[WS] Server auth error:`, err)
      refuse('Internal error')
    }
  }

  private sendAuthMessage(conn: ManagedConnection, message: Record<string, unknown>): void {
    try {
      conn.socket.send(JSON.stringify(message))
    } catch { /* socket may already be closed */ }
  }

  // ===========================================================================
  // Cold-Path Frame Handling
  // ===========================================================================

  private handleColdPathMessage(conn: ManagedConnection, text: string): void {
    let message: AlfMessage
    try {
      message = JSON.parse(text) as AlfMessage
    } catch {
      this.closeConnection(conn.id, 4003, 'Invalid JSON')
      return
    }

    // Basic ALF validation
    if (!message.from || !message.payload?.content) {
      this.closeConnection(conn.id, 4003, 'Invalid ALF message')
      return
    }

    // Reject forged from when identity is cryptographically verified. A server
    // that takes unsigned connections may pass on messages of others: those
    // are not from the verified identity, and are stamped so.
    const fromVerified = conn.identityVerified && message.from === conn.remoteDid
    if (conn.identityVerified && conn.peerRequiresSignature && !fromVerified) {
      this.log(conn.agentFilePath, 'warn', 'ws_cold_path', null,
        `Rejected message: from=${message.from} does not match authenticated DID=${conn.remoteDid}`)
      this.closeConnection(conn.id, 4003, 'From field mismatch')
      return
    }

    // Identity verification is passed out-of-band, NOT stamped into message.meta
    // here: meta is covered by the message signature, so mutating it before the
    // ingress crypto tier would invalidate every signed frame. The ingress path
    // strips any wire-supplied stamp and re-stamps from these values.
    this.delegate.processIngressMessage(conn.agentFilePath, message, {
      identityVerified: fromVerified,
      remoteDid: conn.remoteDid
    }).then(({ error }) => {
      // ALF has no answer to a message on a WebSocket: this log is the only trace.
      if (error) this.log(conn.agentFilePath, 'warn', 'ws_cold_path', null, `Refused a message from ${message.from}: ${error}`)
    }).catch(err => {
      console.error(`[WS] Cold-path ingress error for ${conn.id}:`, err)
    })
  }

  // ===========================================================================
  // Lambda Dispatch
  // ===========================================================================

  private async dispatchToLambda(conn: ManagedConnection, event: WsLambdaEvent): Promise<void> {
    // Emit ws lifecycle events independently of whether a lambda is configured.
    // Prefer the agent id captured at connect time — the live workspace lookup
    // returns null during teardown, which is exactly when `close` tends to fire.
    const agentId = conn.agentId
      ?? this.delegate.getWorkspace(conn.agentFilePath)?.getAgentConfig().id
      ?? undefined
    if (event.type === 'open') {
      emitUmbilicalEvent({
        event_type: 'ws.opened',
        agentId,
        source: `system:ws`,
        payload: {
          connection_id: conn.id,
          direction: conn.direction,
          remote_did: conn.remoteDid ?? null,
          url_params: conn.urlParams ?? null,
        }
      })
    } else if (event.type === 'close') {
      emitUmbilicalEvent({
        event_type: 'ws.closed',
        agentId,
        source: `system:ws`,
        payload: {
          connection_id: conn.id,
          direction: conn.direction,
          remote_did: conn.remoteDid ?? null,
          code: event.code ?? null,
          reason: event.reason ?? null,
          duration_ms: conn.connectedAt ? Date.now() - conn.connectedAt : null,
        }
      })
    }

    if (!conn.lambdaRef) {
      // Per-event, and on a cold-path connection it is the expected steady
      // state — 'debug' so it stays out of the default log stream.
      this.log(conn.agentFilePath, 'debug', 'ws_lambda', null,
        `Skipped ${event.type} dispatch on ${conn.direction} conn ${conn.id}: no lambda configured`)
      return
    }

    const lastColon = conn.lambdaRef.lastIndexOf(':')
    if (lastColon <= 0) {
      this.log(conn.agentFilePath, 'error', 'ws_lambda', conn.lambdaRef,
        `Invalid lambda ref format "${conn.lambdaRef}" for ${conn.id} (expected "file:fn")`)
      return
    }
    const filePath = conn.lambdaRef.slice(0, lastColon)
    const fnName = conn.lambdaRef.slice(lastColon + 1)

    const workspace = this.delegate.getWorkspace(conn.agentFilePath)
    const codeSandbox = this.delegate.getCodeSandbox(conn.agentFilePath)
    const callHandler = this.delegate.getAdfCallHandler(conn.agentFilePath)
    const toolConfig = this.delegate.getToolConfig(conn.agentFilePath)

    // Agent may have been unregistered
    if (!workspace || !codeSandbox || !callHandler || !toolConfig) {
      this.log(conn.agentFilePath, 'error', 'ws_lambda', null, `Lambda dispatch failed for ${conn.id}: agent unavailable`)
      this.closeConnection(conn.id, 1001, 'Agent unavailable')
      return
    }

    let lambda: LambdaSource
    try {
      const loaded = await this.loadLambdaCode(conn.agentFilePath, workspace, filePath)
      if (loaded === null) {
        this.log(conn.agentFilePath, 'error', 'ws_lambda', conn.lambdaRef, `Lambda file not found: ${filePath}`)
        return
      }
      lambda = loaded
    } catch (err) {
      this.log(conn.agentFilePath, 'error', 'ws_lambda', conn.lambdaRef,
        `TypeScript transpile failed for ${filePath}: ${err}`)
      return
    }

    const sandboxId = sandboxIdFor(conn.agentFilePath, 'ws')
    // Bind authorization to the WS lambda's own source file — otherwise
    // handleCall falls back to the sticky isAuthorized field and the lambda
    // inherits whatever auth flag another entry point last left on the shared
    // handler, silently bypassing protection. (Same fix as tap-manager.)
    const { code, authorized: fileAuthorized } = lambda
    const onAdfCall = (method: string, args: unknown) =>
      withAuthorization(fileAuthorized, () => callHandler.handleCall(method, args))

    try {
      const t0 = performance.now()
      emitUmbilicalEvent({
        event_type: 'lambda.started',
        agentId,
        source: `lambda:${filePath}:${fnName}`,
        payload: { lambda_path: filePath, function_name: fnName, kind: 'ws', connection_id: conn.id }
      })
      const result = await outsideToolCall(() => withSource(`lambda:${filePath}:${fnName}`, agentId, () =>
        codeSandbox.execute(sandboxId, code, liveExecutionTimeout(workspace)(), onAdfCall, { ...toolConfig, isAuthorized: fileAuthorized }, {
          handlerAuthorized: fileAuthorized,
          agent: conn.agentFilePath,
          call: { fn: fnName, arg: event, missing: `WS lambda function ${fnName} not found in ${filePath}` },
        })
      ))
      const durationMs = +(performance.now() - t0).toFixed(2)
      if (result.error) {
        emitUmbilicalEvent({
          event_type: 'lambda.failed',
          agentId,
          source: `lambda:${filePath}:${fnName}`,
          payload: { lambda_path: filePath, function_name: fnName, kind: 'ws', duration_ms: durationMs, error: result.error }
        })
        this.log(conn.agentFilePath, 'error', 'ws_lambda', conn.lambdaRef,
          `Lambda error for ${conn.id} (${event.type}): ${result.error}`, { stdout: result.stdout || undefined })
      } else {
        emitUmbilicalEvent({
          event_type: 'lambda.completed',
          agentId,
          source: `lambda:${filePath}:${fnName}`,
          payload: { lambda_path: filePath, function_name: fnName, kind: 'ws', duration_ms: durationMs }
        })
        // 'message' fires once per frame — at 'info' it drowns the log table on
        // any busy socket. Lifecycle dispatches (open/close/error) stay at
        // 'info'. Note `conn.direction` is the *connection's* direction (who
        // dialed whom); every event reaching dispatchToLambda is received-side,
        // so the wording keeps the two apart.
        const level = event.type === 'message' ? 'debug' : 'info'
        this.log(conn.agentFilePath, level, 'ws_lambda', conn.lambdaRef,
          `Handled ${event.type} on ${conn.direction} conn ${conn.id}`, { stdout: result.stdout || undefined })
      }
      // Do NOT destroy sandbox — warm by default
    } catch (err) {
      emitUmbilicalEvent({
        event_type: 'lambda.failed',
        agentId,
        source: `lambda:${filePath}:${fnName}`,
        payload: { lambda_path: filePath, function_name: fnName, kind: 'ws', error: String(err) }
      })
      this.log(conn.agentFilePath, 'error', 'ws_lambda', conn.lambdaRef,
        `Lambda dispatch failed for ${conn.id} (${event.type}): ${err}`)
    }
  }

  /**
   * Read + transpile a lambda file, memoized for LAMBDA_SOURCE_TTL_MS.
   *
   * The hot path runs this once per *frame*; without the cache a busy socket
   * re-read the file from SQLite and re-ran the TypeScript strip on every
   * message. `loadLambdaSource` (shared with tap-manager and mesh-server) adds
   * a content-hash transpile cache underneath, so a TTL miss on an unchanged
   * file costs only the read.
   *
   * A changed authorization ends the entry early: a version the owner authorized
   * runs at once, and a version that lost its authorization is not run with it.
   *
   * Returns null when the file does not exist; throws on transpile failure.
   */
  private async loadLambdaCode(agentFilePath: string, workspace: AdfWorkspace, filePath: string): Promise<LambdaSource | null> {
    const key = `${agentFilePath}\u0000${filePath}`
    const now = Date.now()
    const cached = this.lambdaSourceCache.get(key)
    if (cached && cached.expiresAt > now && cached.source.authorized === workspace.isFileAuthorized(filePath)) return cached.source

    const source = await loadLambdaSource(workspace, filePath)
    if (source === null) {
      this.lambdaSourceCache.delete(key)
      return null
    }
    this.lambdaSourceCache.set(key, { source, expiresAt: now + LAMBDA_SOURCE_TTL_MS })
    return source
  }

  // ===========================================================================
  // Keepalive
  // ===========================================================================

  private startKeepalive(conn: ManagedConnection): void {
    conn.keepaliveTimer = setInterval(() => {
      if (conn.closed || conn.socket.readyState !== WebSocket.OPEN) {
        this.clearTimers(conn)
        return
      }

      if (!conn.pongReceived) {
        // No pong to previous ping — connection is dead
        console.warn(`[WS] No pong received for ${conn.id}, closing`)
        this.closeConnection(conn.id, 1001, 'Ping timeout')
        return
      }

      conn.pongReceived = false
      try { conn.socket.ping() } catch { /* best-effort */ }

      // Schedule pong timeout check. Tracked on the connection so clearTimers
      // (close / shutdown) can cancel it; the pong handler disarms it too.
      if (conn.pongTimer) clearTimeout(conn.pongTimer)
      conn.pongTimer = setTimeout(() => {
        conn.pongTimer = undefined
        if (!conn.closed && !conn.pongReceived) {
          console.warn(`[WS] Pong timeout for ${conn.id}, closing`)
          this.closeConnection(conn.id, 1001, 'Pong timeout')
        }
      }, PONG_TIMEOUT_MS)
    }, conn.keepaliveIntervalMs)
  }

  // ===========================================================================
  // Reconnection
  // ===========================================================================

  private static reconnectKey(agentFilePath: string, configId: string): string {
    // \u0000 cannot appear in a path or a config id, so the join is unambiguous.
    return `${agentFilePath}\u0000${configId}`
  }

  /** Cancel and forget the pending reconnect (if any) for one config. */
  private clearReconnectState(agentFilePath: string, configId: string): void {
    const key = WsConnectionManager.reconnectKey(agentFilePath, configId)
    const state = this.reconnectStates.get(key)
    if (!state) return
    clearTimeout(state.timer)
    this.reconnectStates.delete(key)
  }

  /** Call off reconnecting for one config, also for connections still closing. */
  private stopReconnects(agentFilePath: string, configId: string): void {
    this.clearReconnectState(agentFilePath, configId)
    this.reconnectStops.set(WsConnectionManager.reconnectKey(agentFilePath, configId), ++this.stopCount)
  }

  /** The last time reconnecting was called off for a config, or for its whole agent. */
  private stopMark(agentFilePath: string, configId: string): number {
    return Math.max(
      this.reconnectStops.get(agentFilePath) ?? 0,
      this.reconnectStops.get(WsConnectionManager.reconnectKey(agentFilePath, configId)) ?? 0,
    )
  }

  /** Call off every reconnect belonging to an agent. */
  private stopAgentReconnects(agentFilePath: string): void {
    const prefix = `${agentFilePath}\u0000`
    for (const [key, state] of this.reconnectStates) {
      if (!key.startsWith(prefix)) continue
      clearTimeout(state.timer)
      this.reconnectStates.delete(key)
    }
    // One mark for the whole agent replaces those of its configs.
    for (const key of this.reconnectStops.keys()) {
      if (key.startsWith(prefix)) this.reconnectStops.delete(key)
    }
    this.reconnectStops.set(agentFilePath, ++this.stopCount)
  }

  /** Pending reconnect attempt number for a config, or 0 if none. Test seam. */
  getPendingReconnect(agentFilePath: string, configId: string): number {
    return this.reconnectStates.get(WsConnectionManager.reconnectKey(agentFilePath, configId))?.attempt ?? 0
  }

  /**
   * Arm the single reconnect timer for (agentFilePath, config.id).
   *
   * Two independent paths can ask for a reconnect after one failure — the
   * socket's `close` handler and the reconnect-failure recursion — so this
   * cancels and replaces any timer already pending for the same key. That, plus
   * clearing on successful connect / disconnect / unregister, is what keeps the
   * invariant of at most one pending timer per config.
   *
   * `stopMark` is the config's mark when the failed connection was started: a
   * disconnect, an edit or a removal since then has called this off.
   */
  private scheduleReconnect(agentFilePath: string, config: WsConnectionConfig, previousAttempts: number, stopMark = this.stopMark(agentFilePath, config.id)): void {
    if (config.auto_reconnect === false) return
    if (this.stopMark(agentFilePath, config.id) !== stopMark) return

    // Check agent is still registered
    if (!this.agentState.has(agentFilePath)) {
      this.clearReconnectState(agentFilePath, config.id)
      return
    }

    if (previousAttempts >= MAX_RECONNECT_ATTEMPTS) {
      console.error(`[WS] Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) for ${config.id}, giving up`)
      this.clearReconnectState(agentFilePath, config.id)
      return
    }

    const key = WsConnectionManager.reconnectKey(agentFilePath, config.id)
    const attempt = previousAttempts + 1

    const existing = this.reconnectStates.get(key)
    if (existing) {
      // A duplicate scheduler for the same failure — keep exactly one timer.
      if (existing.attempt >= attempt) return
      clearTimeout(existing.timer)
      this.reconnectStates.delete(key)
    }

    const baseDelay = config.reconnect_delay_ms ?? DEFAULT_RECONNECT_DELAY_MS
    const delay = baseDelay * attempt

    console.log(`[WS] Scheduling reconnect ${attempt}/${MAX_RECONNECT_ATTEMPTS} for ${config.id} in ${delay}ms`)

    // ALS context is absent here (the trigger is a socket callback), so the
    // agent id is resolved explicitly — same reason as the ws.opened/ws.closed
    // emits in dispatchToLambda.
    emitUmbilicalEvent({
      event_type: 'ws.reconnecting',
      agentId: this.delegate.getWorkspace(agentFilePath)?.getAgentConfig().id ?? undefined,
      source: `system:ws`,
      payload: {
        config_id: config.id,
        attempt,
        max_attempts: MAX_RECONNECT_ATTEMPTS,
        delay_ms: delay
      }
    })

    const timer = setTimeout(async () => {
      // The timer is firing — it is no longer pending.
      if (this.reconnectStates.get(key)?.timer === timer) this.reconnectStates.delete(key)

      // Check agent is still registered before reconnecting
      if (!this.agentState.has(agentFilePath)) return

      const result = await this.connectOutbound(agentFilePath, config, attempt)
      if (result.error) {
        console.warn(`[WS] Reconnect attempt ${attempt} failed for ${config.id}: ${result.error}`)
        // reconnectAttempts is tracked on the new connection; schedule next from here
        this.scheduleReconnect(agentFilePath, config, attempt, stopMark)
      }
    }, delay)

    this.reconnectStates.set(key, { timer, attempt })
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private addAgentConnection(agentFilePath: string, connectionId: string): void {
    let set = this.agentConnections.get(agentFilePath)
    if (!set) {
      set = new Set()
      this.agentConnections.set(agentFilePath, set)
    }
    set.add(connectionId)
  }

  private removeConnection(connectionId: string): void {
    const conn = this.connections.get(connectionId)
    if (conn) {
      const agentSet = this.agentConnections.get(conn.agentFilePath)
      if (agentSet) agentSet.delete(connectionId)
    }
    this.connections.delete(connectionId)
  }

  /** `terminateAfterMs`: do not leave it to ws's own 30 s wait for the peer's close frame. */
  private closeConnection(connectionId: string, code?: number, reason?: string, terminateAfterMs?: number): void {
    const conn = this.connections.get(connectionId)
    if (!conn) return

    conn.closed = true
    this.clearTimers(conn)

    // Every caller of closeConnection is a deliberate, permanent teardown
    // (user disconnect, unregister, auth/protocol failure, ping timeout). The
    // CONNECTING-vs-OPEN disposition is centralized here so it can't be applied
    // inconsistently:
    //   - CONNECTING: terminate() + removeAllListeners, NOT close(). close() on
    //     a CONNECTING socket routes through the ws library's abortHandshake(),
    //     which leaves _closeCode at its 1006 default; the outbound 'close'
    //     handler's reconnect gate (`code !== 1000 && code !== 1001`) then PASSES
    //     and silently reconnects a socket we are deliberately killing (and the
    //     handshake/OS socket leaks). Removing listeners first means the aborted
    //     handshake's 'close' can never schedule that reconnect. Same discipline
    //     as the connect-timeout path.
    //   - OPEN: graceful close(code) so the peer sees the intended close code.
    if (conn.socket.readyState === WebSocket.CONNECTING) {
      try { conn.socket.terminate() } catch { /* best-effort */ }
      try { conn.socket.removeAllListeners() } catch { /* best-effort */ }
      swallowLateSocketErrors(conn.socket)
    } else if (conn.socket.readyState === WebSocket.OPEN) {
      try { conn.socket.close(code ?? 1000, reason) } catch { /* best-effort */ }
      if (terminateAfterMs !== undefined) {
        conn.closeTimer = setTimeout(() => {
          try { conn.socket.terminate() } catch { /* best-effort */ }
        }, terminateAfterMs)
        conn.closeTimer.unref?.()
      }
    }

    this.removeConnection(connectionId)
    // Last: the stream's end calls back into disconnect() for this connection.
    conn.endRawBinding?.(`${code ?? 1000}${reason ? `:${reason}` : ''}`)
  }

  /**
   * Cancel every timer owned by a connection. Reconnect timers are deliberately
   * NOT here — they outlive the connection and live in `reconnectStates`.
   */
  private clearTimers(conn: ManagedConnection): void {
    if (conn.keepaliveTimer) { clearInterval(conn.keepaliveTimer); conn.keepaliveTimer = undefined }
    if (conn.pongTimer) { clearTimeout(conn.pongTimer); conn.pongTimer = undefined }
    if (conn.connectTimer) { clearTimeout(conn.connectTimer); conn.connectTimer = undefined }
    if (conn.authTimeout) { clearTimeout(conn.authTimeout); conn.authTimeout = undefined }
    if (conn.closeTimer) { clearTimeout(conn.closeTimer); conn.closeTimer = undefined }
  }
}

/** The JSON object in a text frame short enough to be a handshake message, else null. */
function parseJsonFrame(data: Buffer | string): Record<string, unknown> | null {
  if (Buffer.byteLength(data) > MAX_AUTH_FRAME_BYTES) return null
  try {
    const value: unknown = JSON.parse(data.toString())
    return value && typeof value === 'object' ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function parseAuthMessage(data: Buffer | string): AuthMessage | null {
  const msg = parseJsonFrame(data)
  return msg?.type === 'auth' ? msg as AuthMessage : null
}

/**
 * terminate() on a CONNECTING socket makes ws abortHandshake() emit
 * "WebSocket was closed before the connection was established" as an 'error'
 * event on process.nextTick — AFTER removeAllListeners() has stripped every
 * handler, so the emit is unhandled and crashes the process. Park a swallow
 * listener so the deferred emit lands somewhere. Must be called after the
 * final removeAllListeners() on that socket.
 */
function swallowLateSocketErrors(socket: WebSocket): void {
  try { socket.on('error', () => { /* socket already reaped */ }) } catch { /* best-effort */ }
}
