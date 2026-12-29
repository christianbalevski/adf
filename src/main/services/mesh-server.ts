/**
 * MeshServer — Fastify HTTP server for agent mesh networking.
 *
 * Routes:
 *   GET  /health                — server health check       (runtime)
 *   GET  /ping                  — runtime identity probe    (runtime)
 *   GET  /agents                — visibility-filtered agent directory
 *   GET  /agents/:handle/card   — single agent card    (reserved protocol mailbox)
 *   GET  /agents/:handle/health — agent health         (reserved protocol mailbox)
 *   POST /agents/:handle/inbox  — ALF message delivery (reserved protocol mailbox)
 *   ALL  /agents/:handle/*      — agent web/api (public files, shared files,
 *                                 serving.api lambdas incl. path-matched WS upgrades)
 *
 * Agents live under the `/agents` prefix so the runtime root stays free: no
 * handle can ever shadow a runtime route, and no future runtime route can
 * steal a handle. `/agents` itself is the collection — GET returns the
 * directory, so the listing needs no special path.
 *
 * `inbox`/`card`/`health` are reserved top-level segments *within* a handle
 * (see RESERVED_AGENT_PATH_SEGMENTS) because agent serving routes share that
 * space; everything else under `/agents/:handle/` is agent-controlled.
 * WebSocket routes are ordinary `serving.api` entries (method `WS`) matched on
 * path, upgraded via the hybrid `/agents/:handle/*` route.
 *
 * Middleware is Fastify preHandlers — the preHandler array IS the pipeline.
 * User/agent-defined middleware (from adf_files) will also be preHandlers.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { WebSocket } from 'ws'
import picomatch from 'picomatch'
import { createServer, isIP } from 'net'
import { hostname } from 'os'
import { isDeepStrictEqual } from 'node:util'
import type { MeshManager, ServableAgent } from '../runtime/mesh-manager'
import type { CodeSandboxService } from '../runtime/code-sandbox'
import { configIdOwner, sandboxIdFor } from '../runtime/sandbox-id'
import { loadLambdaSource, type LambdaSource } from '../runtime/ts-transpiler'
import type { WsConnectionManager } from './ws-connection-manager'
import { MAX_WS_PAYLOAD_BYTES, MESH_INBOX_BODY_LIMIT } from './mesh-limits'
import type { AgentConfig, AlfAgentCard, AlfAttestation, AlfMessage, HttpRequest, HttpResponse, ServingApiRoute } from '../../shared/types/adf-v02.types'
import { RESERVED_AGENT_PATH_SEGMENTS } from '../../shared/types/adf-v02.types'
import { readAdfAttestations } from './attestation.service'
import {
  signEd25519,
  verifyEd25519,
  didToPublicKey,
  rawPublicKeyToSpki
} from '../crypto/identity-crypto'
import { canonicalJsonStringify } from './alf-pipeline'
import { ApiResponseCache } from './api-response-cache'
import { routeData } from './middleware-data'
import { executeMiddlewareChain } from './middleware-executor'
import { classifyRemote, permits, denialReason } from '../runtime/scope-resolver'
import { withSource } from '../runtime/execution-context'
import { withAuthorization } from '../runtime/authorization-context'
import { emitUmbilicalEvent } from '../runtime/emit-umbilical'
import { hasProxyHeaders } from '../daemon/local-access'
import { LanListeners, LanReach, type LanReachSnapshot } from './lan-reach'
import { isLoopbackIp, isOwnInterfaceIp } from '../utils/ssrf-guard'
import { serialQueue } from '../utils/concurrency'

export interface MeshServerSettings {
  get(key: string): unknown
}

/** Longest wait of a request for a cold API slot; also its Retry-After. */
const COLD_API_WAIT_MS = 10_000
const COLD_API_MAX_WAITING = 50

/**
 * The cold API runs of this runtime. They take permits that the cold trigger
 * and timer lambdas and the hooks of all agents share, and any client can
 * start them, so they get half. The others wait: a page sends about six
 * requests at once, and a small computer has two slots. The wait ends, so a
 * route that calls another one cannot hold its slot forever.
 */
class ColdApiSlots {
  private running = 0
  private limit = 1
  private readonly waiting: Array<() => void> = []

  /** False: `signal` fired, too many wait, or the wait was too long. True: call release() after the run. */
  async take(maxCold: number, signal: AbortSignal): Promise<boolean> {
    this.limit = Math.max(1, Math.floor(maxCold / 2))
    if (signal.aborted) return false
    if (this.running < this.limit) {
      this.running++
      return true
    }
    if (this.waiting.length >= COLD_API_MAX_WAITING) return false
    return new Promise((resolve) => {
      const settle = (taken: boolean): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', giveUp)
        resolve(taken)
      }
      const start = (): void => settle(true)
      const giveUp = (): void => {
        this.waiting.splice(this.waiting.indexOf(start), 1)
        settle(false)
      }
      const timer = setTimeout(giveUp, COLD_API_WAIT_MS)
      signal.addEventListener('abort', giveUp, { once: true })
      this.waiting.push(start)
    })
  }

  release(): void {
    this.running--
    while (this.running < this.limit && this.waiting.length > 0) {
      this.running++
      this.waiting.shift()!()
    }
  }
}

// ===========================================================================
// Fastify Request Augmentation
// ===========================================================================

declare module 'fastify' {
  interface FastifyRequest {
    /** Resolved agent (set by resolveAgent preHandler) */
    agent?: ServableAgent | null
    /** Agent config (set by resolveAgent preHandler) */
    agentConfig?: AgentConfig | null
  }
}

// ===========================================================================
// Built-in Fastify PreHandlers (ALF Ingress Middleware)
// ===========================================================================

/**
 * PreHandler: Resolve agent by handle or DID, validate state.
 * Attaches request.agent and request.agentConfig for downstream handlers.
 */
function createResolveAgentHook(getMeshManager: () => MeshManager | null) {
  return async (request: FastifyRequest<{ Params: { handle: string } }>, reply: FastifyReply) => {
    const meshManager = getMeshManager()
    if (!meshManager) {
      return reply.code(404).send({ error: 'Mesh not enabled' })
    }

    const identifier = request.params.handle
    let agent = meshManager.getServableAgent(identifier)
    if (!agent) {
      agent = meshManager.getServableAgents().find(a => a.workspace.getDid() === identifier) ?? null
    }
    if (!agent) {
      return reply.code(404).send({ error: 'No agent with matching handle or DID' })
    }

    const config = agent.workspace.getAgentConfig()
    if (config.state === 'off') {
      return reply.code(503).send({ error: 'Agent is off' })
    }

    request.agent = agent
    request.agentConfig = config
  }
}

/**
 * PreHandler: Validate that the request body is a valid ALF message structure.
 */
async function validateAlfMessage(request: FastifyRequest, reply: FastifyReply) {
  const body = request.body as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return reply.code(400).send({ error: 'Invalid JSON body' })
  }
  if (!body.from || typeof body.from !== 'string') {
    return reply.code(400).send({ error: 'Missing required field: from' })
  }
  if (!body.payload || typeof body.payload !== 'object') {
    return reply.code(400).send({ error: 'Missing required field: payload' })
  }
  const payload = body.payload as Record<string, unknown>
  if (!payload.content) {
    return reply.code(400).send({ error: 'Missing required field: payload.content' })
  }
}

/**
 * Name suffixes public DNS never answers for (RFC 6761, 6762, 8375 and
 * `.internal`, the container names of this computer), and Tailscale's own.
 */
const PRIVATE_NAME_SUFFIXES = ['localhost', 'local', 'internal', 'test', 'lan', 'home.arpa', 'ts.net']

/** A name no website can hold: this computer's own, a single label, or a private suffix. */
function isPrivateName(name: string): boolean {
  const n = name.toLowerCase().replace(/\.$/, '')
  return !n.includes('.') || n === hostname().toLowerCase() || PRIVATE_NAME_SUFFIXES.some((suffix) => n.endsWith(`.${suffix}`))
}

/** `host[:port]` of every address an agent here advertises for itself (its public endpoint). */
function advertisedHosts(meshManager: MeshManager | null): Set<string> {
  const hosts = new Set<string>()
  for (const { config } of meshManager?.getServableAgents() ?? []) {
    for (const url of [config.reply_to, ...Object.values(config.card?.endpoints ?? {})]) {
      if (typeof url !== 'string') continue
      try { hosts.add(new URL(url).host.toLowerCase()) } catch { /* a handle or a DID */ }
    }
  }
  return hosts
}

/**
 * The network scope a request counts for. The socket address decides, except
 * that a website open in a browser on this computer also connects from
 * loopback. Such a request counts as `lan`, so an agent visible beyond this
 * computer still answers it and a `localhost` one does not:
 *
 * - Host names a website on this server's own port (a DNS name pointed at this
 *   computer; the browser always sends that port). A tunnel or proxy sends its
 *   own port or none; one on the same port passes when an agent advertises
 *   that address (card.endpoints, reply_to).
 * - A WebSocket upgrade from a website's Origin that is not the Host, not an
 *   advertised address and came through no proxy. Plain HTTP needs no such
 *   rule: the browser withholds the answer unless a lambda allows the origin.
 */
export function requestScope(request: Pick<FastifyRequest, 'headers' | 'socket'>, meshManager: MeshManager | null): ReturnType<typeof classifyRemote> {
  const scope = classifyRemote(request.socket?.remoteAddress)
  if (scope !== 'localhost') return scope
  const { host, origin, upgrade } = request.headers
  if (host) {
    let url: URL
    try { url = new URL(`http://${host}`) } catch { return 'lan' }
    const name = url.hostname.replace(/^\[|\]$/g, '')
    if (Number(url.port || 80) === request.socket?.localPort && isIP(name) === 0 && !isPrivateName(name) &&
      !advertisedHosts(meshManager).has(url.host)) return 'lan'
  }
  if (origin && upgrade?.toLowerCase() === 'websocket' && !isTrustedOrigin(origin, request, meshManager)) return 'lan'
  return scope
}

/** An upgrade's Origin that is no foreign website: the page's own host, this computer, an app, or behind a proxy. */
function isTrustedOrigin(origin: string, request: Pick<FastifyRequest, 'headers'>, meshManager: MeshManager | null): boolean {
  let url: URL
  // `null`: a sandboxed frame, which any website can make.
  try { url = new URL(origin) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
  if (url.host === request.headers.host?.toLowerCase()) return true
  const name = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(name) ? isLoopbackIp(name) || isOwnInterfaceIp(name) : isPrivateName(name)) return true
  // A page cannot set any header on an upgrade, so a proxy's headers prove a proxy.
  return hasProxyHeaders(request.headers) || advertisedHosts(meshManager).has(url.host)
}

/**
 * PreHandler: Enforce the recipient agent's messaging.visibility tier against
 * the requester's network scope. Runs after resolveAgent (needs request.agentConfig)
 * and before any ingress-writing step.
 *
 * - visibility === 'off'      → 403 "agent not accepting messages"
 * - scope > visibility tier   → 403 "visibility tier mismatch"
 *
 * Cross-runtime requests can never satisfy 'directory' scope, so a 'directory'-tier
 * agent always rejects HTTP traffic. Same-runtime delivery uses a separate enforcement
 * path in MeshManager that can compute the ancestor-directory scope.
 */
function createEnforceVisibilityHook(getMeshManager: () => MeshManager | null) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const config = request.agentConfig
    if (!config) return // resolveAgent must run first; if missing, let downstream 404
    const visibility = config.messaging?.visibility ?? 'localhost'
    const scope = requestScope(request, getMeshManager())
    if (!permits(visibility, scope)) {
      return reply.code(403).send({ error: denialReason(visibility), visibility, scope })
    }
  }
}

// ===========================================================================
// MeshServer
// ===========================================================================

/** How often LAN mode re-reads the addresses (a Wi-Fi change, another network). */
const LAN_CHECK_MS = 10_000

/**
 * - `loopback`: 127.0.0.1 only.
 * - `lan` (the Network switch, or an agent with lan or public visibility):
 *   127.0.0.1 plus each private and Tailscale address on a network the user
 *   allowed (lan-reach.ts), never without that consent. A `public` agent
 *   gets no wildcard bind: listening needs the same per-network consent
 *   (owner decision 2026-10-21). `getHost()` reports '0.0.0.0' as the
 *   LAN-mode marker.
 * - `env`: MESH_HOST, as given (the operator's own choice, e.g. 0.0.0.0 on a server).
 */
export type MeshBindMode = 'loopback' | 'lan' | 'env'

/**
 * A public agent in LAN mode with nothing listening beyond loopback (no
 * allowed network: a headless VPS has only a public address, which never
 * listens): logged once, and in the server status (`warning`), so
 * `adf daemon status` and Studio's status card show it.
 */
export const PUBLIC_LOOPBACK_WARNING = 'Public agents listen on this computer only. No network is allowed. On a computer with only a public address, set MESH_HOST=0.0.0.0. Then restart the server.'

export class MeshServer {
  private server: FastifyInstance | null = null
  private meshManager: MeshManager | null = null
  private wsConnectionManager: WsConnectionManager | null = null
  private port = 7295
  private host = '127.0.0.1'
  private bindMode: MeshBindMode = 'loopback'
  /** syncBindMode runs one switch at a time. */
  private readonly bindModeSwitches = serialQueue()
  private running = false
  private starting: Promise<void> | null = null
  private stopping: Promise<void> | null = null
  private agentCaches = new Map<string, ApiResponseCache>()
  private readonly coldApiSlots = new ColdApiSlots()
  private lanReach: LanReach | null = null
  private lanListeners: LanListeners | null = null
  private lanTimer: ReturnType<typeof setInterval> | null = null
  private lanSnapshot: LanReachSnapshot | null = null
  private lanSyncing: Promise<void> | null = null
  private lanBindAddress: ((address: string) => string) | null = null
  /** PUBLIC_LOOPBACK_WARNING was logged and still holds (logged again only after it cleared). */
  private warned = false

  constructor(
    private codeSandboxService: CodeSandboxService,
    private settings: MeshServerSettings
  ) {}

  setMeshManager(manager: MeshManager | null): void {
    this.meshManager = manager
    // If the server already bound its port before the manager was attached
    // (startup order: start() runs, then setMeshManager() later), propagate
    // the real address now. Otherwise the manager keeps its default port
    // (7295) and derives wrong reply_to / card URLs — e.g. when meshPort was
    // overridden to 7296 because 7295 was taken, replies would target 7295.
    if (manager && this.running) {
      manager.setMeshServerAddress(this.host, this.port)
    }
  }

  /** Where LAN mode reads the networks the user allowed (remote-access.json's directory). */
  setLanReach(reach: LanReach, seams: { bindAddress?: (address: string) => string } = {}): void {
    this.lanReach = reach
    this.lanBindAddress = seams.bindAddress ?? null
  }

  setWsConnectionManager(manager: WsConnectionManager | null): void {
    this.wsConnectionManager = manager
  }

  start(): Promise<void> {
    if (this.stopping) return this.stopping.then(() => this.start())
    if (this.starting) return this.starting
    if (this.running) return Promise.resolve()
    this.starting = this.startServer().finally(() => { this.starting = null })
    return this.starting
  }

  private async startServer(): Promise<void> {
    // Resolve port: env > settings > default
    const envPort = process.env.MESH_PORT
    if (envPort) {
      const parsed = parseInt(envPort, 10)
      if (!isNaN(parsed) && parsed > 0 && parsed < 65536) {
        this.port = parsed
      }
    } else {
      const settingsPort = this.settings.get('meshPort')
      if (typeof settingsPort === 'number' && settingsPort > 0) {
        this.port = settingsPort
      }
    }

    // Resolve host: binding is OR of {env override, meshLan setting, any lan-tier agent}.
    // A runtime with no reachable agent (all 'off') skips the server entirely.
    if (this.meshManager && !this.meshManager.hasAnyReachableAgent()) {
      console.log('[MeshServer] No reachable agents (all visibility=off); skipping server start')
      return
    }
    const envHost = process.env.MESH_HOST
    if (envHost) {
      this.host = envHost
      this.bindMode = 'env'
    } else {
      this.setBindMode(this.wantedBindMode())
    }
    const listenHost = this.bindMode === 'lan' ? '127.0.0.1' : this.host

    // Keep the bind decision synchronous, before Studio attaches the manager.
    // Loading Fastify can overlap the first window's navigation.
    const { default: Fastify } = await import('fastify')
    if (this.stopping) return
    this.server = Fastify({ logger: false, forceCloseConnections: true })

    // Register WebSocket plugin (non-fatal — server works without WS support)
    try {
      const { default: fastifyWebsocket } = await import('@fastify/websocket')
      await this.server.register(fastifyWebsocket, { options: { maxPayload: MAX_WS_PAYLOAD_BYTES } })
    } catch (err) {
      console.error('[MeshServer] Failed to register WebSocket plugin:', err)
    }

    // Decorate request with agent slots
    this.server.decorateRequest('agent', null)
    this.server.decorateRequest('agentConfig', null)

    this.registerRoutes()

    // Auto-fallback: if the configured port is taken (e.g. a second runtime on
    // this machine while the first holds 7295), bind the next free port instead
    // of failing. getPort()/setMeshServerAddress report the actual bound port,
    // so reply_to and card URLs stay correct.
    const requestedPort = this.port
    this.port = await findAvailablePort(requestedPort, listenHost)
    if (this.stopping) return
    if (this.port !== requestedPort) {
      console.log(`[MeshServer] Port ${requestedPort} unavailable; using ${this.port}`)
    }

    try {
      await this.server.listen({ port: this.port, host: listenHost })
      if (this.stopping) return
      this.running = true
      if (this.meshManager) {
        this.meshManager.setMeshServerAddress(this.host, this.port)
      }
      console.log(`[MeshServer] Listening on http://${listenHost}:${this.port}${this.bindMode === 'lan' ? ' (LAN mode: private networks and Tailscale only)' : ''}`)
      if (this.bindMode === 'lan') await this.startLan()
    } catch (err) {
      console.error(`[MeshServer] Failed to start on port ${this.port}:`, err)
      this.server = null
    }
  }

  private wantedBindMode(): 'lan' | 'loopback' {
    const meshLan = !!this.settings.get('meshLan')
    // A public agent needs other computers too, and so the same consent per network (never 0.0.0.0).
    const sharedAgent = (this.meshManager?.hasAgentOfTier('lan') ?? false) || (this.meshManager?.hasAgentOfTier('public') ?? false)
    // LAN mode follows remote access's rule (remote-access.md §3.3): private networks and Tailscale only.
    return meshLan || sharedAgent ? 'lan' : 'loopback'
  }

  private setBindMode(mode: 'lan' | 'loopback'): void {
    this.bindMode = mode
    this.host = mode === 'loopback' ? '127.0.0.1' : '0.0.0.0'
    // The address agents name stays 127.0.0.1 in both modes (setMeshServerAddress).
  }

  /**
   * Switch a running server between loopback and lan by opening or closing
   * only the LAN listeners; the loopback listener and its connections stay.
   * MESH_HOST ('env' mode) never switches.
   */
  syncBindMode(): Promise<void> {
    return this.bindModeSwitches.run(async () => {
      if (!this.running || !this.server || this.stopping || this.bindMode === 'env') return
      const wanted = this.wantedBindMode()
      if (wanted === this.bindMode) return
      if (wanted === 'lan') {
        this.setBindMode('lan')
        await this.startLan()
        console.log('[MeshServer] LAN mode on: private networks and Tailscale only')
      } else {
        await this.stopLan()
        this.setBindMode('loopback')
        console.log('[MeshServer] LAN mode off: loopback only')
      }
    }).catch(err => console.error('[MeshServer] Bind mode switch failed:', err))
  }

  private async stopLan(): Promise<void> {
    if (this.lanTimer) clearInterval(this.lanTimer)
    this.lanTimer = null
    const lan = this.lanListeners
    this.lanListeners = null
    this.lanSnapshot = null
    this.warned = false
    if (lan) await lan.closeAll().catch(() => {})
  }

  private async startLan(): Promise<void> {
    const fastify = this.server!
    this.lanListeners = new LanListeners({
      port: this.port,
      handler: (req, res) => fastify.routing(req, res),
      // @fastify/websocket upgrades on the main server's 'upgrade' event.
      upgrade: (req, socket, head) => { fastify.server.emit('upgrade', req, socket, head) },
      log: (line) => console.log(`[MeshServer] ${line}`),
      ...(this.lanBindAddress ? { bindAddress: this.lanBindAddress } : {}),
    })
    // A check still running for listeners since closed would be returned as this one.
    if (this.lanSyncing) await this.lanSyncing
    await this.syncLan(true)
    this.lanTimer = setInterval(() => { void this.syncLan(false) }, LAN_CHECK_MS)
    this.lanTimer.unref?.()
  }

  /** Re-read the addresses and make the LAN listeners match. */
  syncLan(force: boolean): Promise<void> {
    this.lanSyncing ??= (async () => {
      try {
        const listeners = this.lanListeners
        if (!listeners) return
        this.lanReach ??= new LanReach({ settingsDir: null })
        const snapshot = await this.lanReach.snapshot({
          force,
          // A network change closes that interface's listeners at once; they open again only on an allowed network.
          onNetworkChanged: async (ifaces) => {
            const closing = new Set((this.lanSnapshot?.addresses ?? []).filter((a) => a.kind === 'lan' && ifaces.includes(a.iface)).map((a) => a.address))
            const keep = listeners.addresses().filter((a) => !closing.has(a))
            if (keep.length === listeners.addresses().length) return
            console.log(`[MeshServer] Network changed on ${ifaces.join(', ')}: closing its LAN listeners until that network is allowed`)
            await listeners.sync(keep)
          },
        })
        if (this.lanListeners !== listeners) return
        const before = this.lanSnapshot?.listenable.join(',')
        this.lanSnapshot = snapshot
        const problems = await listeners.sync(snapshot.listenable)
        for (const problem of problems.values()) console.warn(`[MeshServer] ${problem}`)
        if (before !== snapshot.listenable.join(',')) {
          const refused = snapshot.addresses.filter((a) => a.refusal).map((a) => `${a.address} (${a.iface})`)
          console.log(`[MeshServer] LAN addresses: ${listeners.addresses().join(', ') || 'none'}${refused.length ? `; on a network not allowed: ${refused.join(', ')}` : ''}`)
        }
        const warning = this.getWarning()
        if (warning && !this.warned) console.warn(`[MeshServer] ${warning}`)
        this.warned = warning !== null
      } catch (err) {
        console.warn('[MeshServer] LAN address check failed:', err instanceof Error ? err.message : err)
      } finally {
        this.lanSyncing = null
      }
    })()
    return this.lanSyncing
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopServer().finally(() => { this.stopping = null })
    return this.stopping
  }

  private async stopServer(): Promise<void> {
    // A stop during the imports must not leave a listener behind. The start
    // caller handles its error, and we still close any partially built server.
    if (this.starting) await this.starting.catch(() => {})
    await this.bindModeSwitches.idle()
    await this.stopLan()
    if (this.server) {
      try {
        await this.server.close()
      } catch (err) {
        console.error('[MeshServer] Error closing server:', err)
      }
      this.server = null
      this.running = false
      this.agentCaches.clear()
      console.log('[MeshServer] Stopped')
    }
  }

  private getAgentCache(filePath: string): ApiResponseCache {
    let cache = this.agentCaches.get(filePath)
    if (!cache) {
      cache = new ApiResponseCache()
      this.agentCaches.set(filePath, cache)
    }
    return cache
  }

  // The boot callback must not start peer discovery while stop awaits startup.
  isRunning(): boolean { return this.running && !this.stopping }
  getPort(): number { return this.port }
  getHost(): string { return this.host }
  getBindMode(): MeshBindMode { return this.bindMode }
  /** The non-loopback addresses listening now: LAN mode's private and Tailscale addresses on allowed networks. */
  getLanAddresses(): string[] {
    if (!this.running) return []
    if (this.bindMode === 'lan') return this.lanListeners?.addresses() ?? []
    if (this.bindMode === 'env') return this.host === '127.0.0.1' || this.host === 'localhost' || this.host === '::1' ? [] : [this.host]
    return []
  }
  /** Other computers can reach this server now (mDNS announces only then). */
  /** LAN mode is on (it listens only on allowed networks). */
  isLanMode(): boolean {
    return this.running && this.bindMode === 'lan'
  }

  isLanReachable(): boolean {
    return this.getLanAddresses().length > 0
  }

  /** PUBLIC_LOOPBACK_WARNING while a public agent has no allowed network to listen on; else null. */
  getWarning(): string | null {
    if (!this.isLanMode() || !this.lanListeners || this.lanSnapshot === null) return null
    if (!(this.meshManager?.hasAgentOfTier('public') ?? false)) return null
    return this.lanListeners.addresses().length === 0 ? PUBLIC_LOOPBACK_WARNING : null
  }

  // ===========================================================================
  // Route Registration
  // ===========================================================================

  private registerRoutes(): void {
    const server = this.server!
    const resolveAgent = createResolveAgentHook(() => this.meshManager)
    const enforceVisibility = createEnforceVisibilityHook(() => this.meshManager)

    // --- Health check ---
    server.get('/health', async () => {
      const agents = this.meshManager ? this.meshManager.getServableAgents().length : 0
      return { status: 'ok', uptime: process.uptime(), agents, port: this.port }
    })

    // --- Runtime ping (identity probe) ---
    // The TXT-record equivalent over HTTP: lets non-mDNS discovery (tailnet
    // sweep, manual peers) confirm "an ADF runtime lives here" and learn its
    // runtime_id without the heavier /agents directory fetch.
    server.get('/ping', async () => {
      const runtimeId = this.settings.get('runtimeId')
      const runtimeDid = this.settings.get('runtimeDid')
      const runtimeAlias = this.settings.get('runtimeAlias')
      const resp: Record<string, unknown> = {
        runtime_id: typeof runtimeId === 'string' && runtimeId.length > 0 ? runtimeId : null,
        runtime_did: typeof runtimeDid === 'string' && runtimeDid.length > 0 ? runtimeDid : undefined,
        proto: 'alf/0.2'
      }
      // Runtime alias — a friendly name for this install. Naturally gated by
      // discoverability: /ping is only reachable off-box when the server is
      // LAN-bound (0.0.0.0). Loopback-only runtimes only leak it to themselves.
      if (typeof runtimeAlias === 'string' && runtimeAlias.trim()) resp.runtime_alias = runtimeAlias.trim()
      // Owner identity — opt-in (default off): links this runtime to its owner
      // for anyone on the LAN/tailnet. Ships the delegation so the peer can
      // VERIFY the owner→runtime link, not just take the claimed alias on faith.
      if (this.settings.get('shareOwnerIdentity') === true) {
        const ownerDid = this.settings.get('ownerDid')
        const ownerAlias = this.settings.get('ownerAlias')
        const delegation = this.settings.get('runtimeDelegation')
        if (typeof ownerDid === 'string' && ownerDid) resp.owner_did = ownerDid
        if (typeof ownerAlias === 'string' && ownerAlias.trim()) resp.owner_alias = ownerAlias.trim()
        if (delegation) resp.owner_delegation = delegation
      }
      return resp
    })

    // --- Directory (visibility-filtered agent list) ---
    // Cards are built with requester-aware host substitution: endpoints reflect
    // the interface the request arrived on (request.socket.localAddress), not the
    // server's bind address. A LAN peer hitting a 0.0.0.0-bound server receives
    // the specific interface IP it reached us at, not 0.0.0.0 or 127.0.0.1.
    server.get('/agents', async (request) => {
      if (!this.meshManager) return []
      const scope = requestScope(request, this.meshManager)
      const servingHost = request.socket?.localAddress
      return this.meshManager.getDirectoryForScope(scope, servingHost)
    })

    // --- Agent card ---
    // Same requester-aware host substitution as /agents.
    server.get<{ Params: { handle: string } }>('/agents/:handle/card', {
      preHandler: [resolveAgent, enforceVisibility]
    }, async (request) => {
      return this.getAgentCard(request.agent!, request.socket?.localAddress)
    })

    // --- Agent health ---
    server.get<{ Params: { handle: string } }>('/agents/:handle/health', {
      preHandler: [resolveAgent, enforceVisibility]
    }, async (request) => {
      // Live executor state when available — config.state is a persisted
      // lifecycle setting that says 'active' even while the executor idles
      // between turns, which is exactly what a health caller must not see.
      const state = this.meshManager?.getLiveAgentState(request.agent!.filePath)
        ?? request.agentConfig!.state
      return { status: state === 'off' ? 'off' : 'ok', state }
    })

    // --- ALF message receive ---
    // Transport preHandlers (resolve → visibility → structural validation);
    // the full receive — crypto, allow/block, inbox middleware, audit, store,
    // trigger — is handled by MeshManager.processIngressMessage, the single
    // implementation shared with same-runtime and WebSocket delivery.
    server.post<{ Params: { handle: string } }>('/agents/:handle/inbox', {
      bodyLimit: MESH_INBOX_BODY_LIMIT,
      preHandler: [resolveAgent, enforceVisibility, validateAlfMessage]
    }, async (request, reply) => {
      const agent = request.agent!
      const message = request.body as AlfMessage

      // Compute the return path from transport context WITHOUT mutating the
      // message: reply_to is covered by the message signature, so it must be
      // verified (inside processIngressMessage) against the value the sender
      // signed. Senders build reply_to before they know the delivery route, so
      // cross-host packets commonly carry http://127.0.0.1:<port>/... — we
      // rewrite the loopback host to the transport-observed peer for the stored
      // return path only. Senders that declared a real endpoint keep it.
      const observedPeer = request.socket.remoteAddress
      const forwardedHost = request.headers['x-forwarded-host'] as string | undefined
      const requestHost = forwardedHost || request.headers.host
      const returnPath = requestHost && typeof message.reply_to === 'string'
        ? rewriteLoopbackHost(message.reply_to, observedPeer)
        : undefined

      const result = await this.meshManager!.processIngressMessage(agent.filePath, message, returnPath, 'mesh')
      if (!result.success) {
        return reply.code(result.statusCode ?? 500).send({ error: result.error })
      }
      return reply.code(202).send({ message_id: result.messageId })
    })

    // --- WebSocket upgrade (path-matched agent serving.api WS route) ---
    // WS routes are ordinary serving.api entries (method 'WS') living in the
    // agent's own namespace, so an upgrade is matched on path exactly like an
    // HTTP route. Wired as the `wsHandler` of the hybrid `/agents/:handle/*` routes
    // below — Fastify routes upgrade requests here and plain GETs to agentCatchAll.
    const wsUpgradeHandler = (socket: WebSocket, request: FastifyRequest<{ Params: { handle: string; '*'?: string } }>) => {
      const agent = request.agent!
      const config = request.agentConfig!
      const subpath = request.params['*'] || ''

      const match = config.serving?.api
        ? this.matchApiRoute(config.serving.api, 'WS', subpath)
        : null
      if (!match) {
        socket.close(4004, 'No WebSocket route configured at this path')
        return
      }
      if (!this.wsConnectionManager) {
        socket.close(4503, 'WebSocket manager not available')
        return
      }

      const url_params: Record<string, string> = { ...match.params }
      const rawQuery = request.query as Record<string, unknown> | undefined
      if (rawQuery) {
        for (const [key, value] of Object.entries(rawQuery)) {
          if (typeof value === 'string') url_params[key] = value
          else if (Array.isArray(value) && typeof value[0] === 'string') url_params[key] = value[0] as string
        }
      }
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers[key] = value
        else if (Array.isArray(value)) headers[key] = value.join(', ')
      }
      const scope = requestScope(request, this.meshManager)
      this.wsConnectionManager.handleInboundUpgrade(agent.filePath, socket, match.route, { url_params, headers, scope })
    }

    // --- Agent web/api routes (API lambdas, public files, shared files) ---
    const agentCatchAll = async (request: FastifyRequest<{ Params: { handle: string; '*'?: string } }>, reply: FastifyReply) => {
      const agent = request.agent!
      const config = request.agentConfig!
      const subpath = request.params['*'] || ''
      const serving = config.serving

      // Reserved protocol mailboxes (inbox/card/health) are served by the
      // dedicated routes above. Refuse them here too so agent content can never
      // satisfy a method/path combination those routes don't register (e.g.
      // GET /agents/:handle/inbox, which is POST-only above). Keeps the reservation
      // total and method-independent — matching the schema-level rejection.
      const firstSegment = subpath.split('/')[0]
      if ((RESERVED_AGENT_PATH_SEGMENTS as readonly string[]).includes(firstSegment)) {
        return reply.code(404).send({ error: `/${firstSegment} is a reserved protocol path` })
      }

      // Resolution order (matches standard web framework conventions):
      // 1. Exact & parameterized API routes  (e.g. /registry, /users/:id)
      // 2. Static files                      (public/, shared patterns)
      // 3. Catch-all API routes              (e.g. /*)

      // 1 — Exact & parameterized API routes
      if (serving?.api && serving.api.length > 0) {
        const match = this.matchApiRoute(serving.api, request.method, subpath, false)
        if (match) {
          return this.handleApiRoute(agent, match.route, match.params, request, reply)
        }
      }

      // 2 — Static files (public folder, then shared patterns)
      if (serving?.public?.enabled) {
        const publicPath = subpath === '' ? (serving.public.index || 'index.html') : subpath
        const fullPath = `public/${publicPath}`
        const fileBuffer = agent.workspace.readFileBuffer(fullPath)
        if (fileBuffer) {
          const mime = this.getMimeType(publicPath)
          return reply.header('content-type', mime).send(fileBuffer)
        }
      }

      if (serving?.shared?.enabled && serving.shared.patterns?.length && subpath) {
        const isMatch = picomatch(serving.shared.patterns)
        if (isMatch(subpath)) {
          const fileBuffer = agent.workspace.readFileBuffer(subpath)
          if (fileBuffer) {
            const mime = this.getMimeType(subpath)
            return reply.header('content-type', mime).send(fileBuffer)
          }
        }
      }

      // 3 — Catch-all API routes
      if (serving?.api && serving.api.length > 0) {
        const match = this.matchApiRoute(serving.api, request.method, subpath, true)
        if (match) {
          return this.handleApiRoute(agent, match.route, match.params, request, reply)
        }
      }

      return reply.code(404).send({ error: 'Not found' })
    }
    // GET is a hybrid route: `Upgrade: websocket` requests dispatch to wsHandler
    // (path-matched WS routes), plain GETs to agentCatchAll. Non-GET methods
    // can't carry an upgrade, so they register separately. HEAD is auto-exposed
    // by Fastify for the GET route.
    const nonGetMethods = ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const
    server.route<{ Params: { handle: string; '*': string } }>({
      method: 'GET',
      url: '/agents/:handle/*',
      preHandler: [resolveAgent, enforceVisibility],
      handler: (request, reply) => agentCatchAll(request, reply),
      wsHandler: (socket, request) => wsUpgradeHandler(socket, request)
    })
    server.route<{ Params: { handle: string; '*': string } }>({
      method: [...nonGetMethods],
      url: '/agents/:handle/*',
      preHandler: [resolveAgent, enforceVisibility],
      handler: (request, reply) => agentCatchAll(request, reply)
    })
    server.route<{ Params: { handle: string } }>({
      method: 'GET',
      url: '/agents/:handle/',
      preHandler: [resolveAgent, enforceVisibility],
      handler: (request, reply) => agentCatchAll(request, reply),
      wsHandler: (socket, request) => wsUpgradeHandler(socket, request)
    })
    server.route<{ Params: { handle: string } }>({
      method: [...nonGetMethods],
      url: '/agents/:handle/',
      preHandler: [resolveAgent, enforceVisibility],
      handler: (request, reply) => agentCatchAll(request, reply)
    })

    // Bare /agents/:handle — redirect GET/HEAD to /agents/:handle/ so relative URLs
    // in served HTML resolve correctly. Other methods (POST etc.) fall through to
    // the same handler as /agents/:handle/.
    server.all<{ Params: { handle: string } }>('/agents/:handle', { preHandler: [resolveAgent, enforceVisibility] }, async (request, reply) => {
      if (request.method === 'GET' || request.method === 'HEAD') {
        const qs = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : ''
        return reply.redirect(`/agents/${request.params.handle}/${qs}`, 301)
      }
      return agentCatchAll(request, reply)
    })
  }

  // ===========================================================================
  // Agent Card (delegates to exported buildAgentCard)
  // ===========================================================================

  private getAgentCard(agent: ServableAgent, servingHost?: string | null): AlfAgentCard {
    // If the caller provided a socket localAddress, use it so endpoints reflect
    // the interface the request arrived on. Otherwise fall back to the bind host
    // (normalized away from 0.0.0.0 by buildAgentCard).
    const host = servingHost ?? (this.host === '0.0.0.0' ? '127.0.0.1' : this.host)
    return buildAgentCard(agent, host, this.port)
  }

  // ===========================================================================
  // API Route Matching
  // ===========================================================================

  private matchApiRoute(
    routes: ServingApiRoute[],
    method: string,
    subpath: string,
    wildcard?: boolean
  ): { route: ServingApiRoute; params: Record<string, string> } | null {
    for (const route of routes) {
      if (route.method !== method) continue
      const isWildcard = route.path.includes('*')
      if (wildcard !== undefined && isWildcard !== wildcard) continue
      const params = this.matchPath(route.path, subpath)
      if (params !== null) {
        return { route, params }
      }
    }
    return null
  }

  private matchPath(pattern: string, actual: string): Record<string, string> | null {
    const patternParts = pattern.replace(/^\/+/, '').split('/')
    const actualParts = actual.replace(/^\/+/, '').split('/')
    const params: Record<string, string> = {}
    for (let i = 0; i < patternParts.length; i++) {
      const pp = patternParts[i]
      if (pp === '*') {
        params['*'] = actualParts.slice(i).join('/')
        return params
      }
      if (i >= actualParts.length) return null
      const ap = actualParts[i]
      if (pp.startsWith(':')) {
        params[pp.slice(1)] = decodeURIComponent(ap)
      } else if (pp !== ap) {
        return null
      }
    }
    if (patternParts.length !== actualParts.length) return null
    return params
  }

  // ===========================================================================
  // API Lambda Execution
  // ===========================================================================

  private async handleApiRoute(
    agent: ServableAgent,
    route: ServingApiRoute,
    params: Record<string, string>,
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const reqPath = '/' + ((request.params as Record<string, string>)['*'] || '')
    const reqLabel = `${request.method} ${reqPath}`
    const t0 = performance.now()

    if (!agent.adfCallHandler || !agent.codeSandboxService) {
      const missing = [
        !agent.adfCallHandler ? 'adfCallHandler' : null,
        !agent.codeSandboxService ? 'codeSandboxService' : null,
      ].filter(Boolean).join(', ')
      agent.workspace.insertLog('error', 'serving', 'api_request', route.lambda,
        `${reqLabel} → 503 (agent registered on mesh without ${missing}; API routes cannot execute)`)
      reply.code(503).send({ error: `Agent not serving-capable (missing: ${missing})` })
      return
    }

    const codeSandbox = agent.codeSandboxService
    const lastColon = route.lambda.lastIndexOf(':')
    if (lastColon <= 0) {
      agent.workspace.insertLog('error', 'serving', 'api_request', route.lambda, `${reqLabel} → 500 (invalid lambda format)`)
      reply.code(500).send({ error: `Invalid lambda format: ${route.lambda}` })
      return
    }
    const filePath = route.lambda.slice(0, lastColon)
    const fnName = route.lambda.slice(lastColon + 1)

    let source: LambdaSource | null
    try {
      source = await loadLambdaSource(agent.workspace, filePath)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      agent.workspace.insertLog('error', 'serving', 'api_request', route.lambda, `${reqLabel} → 500 (${msg})`)
      reply.code(500).send({ error: msg })
      return
    }
    if (source === null) {
      agent.workspace.insertLog('error', 'serving', 'api_request', route.lambda, `${reqLabel} → 500 (file not found: ${filePath})`)
      reply.code(500).send({ error: `Lambda file not found: ${filePath}` })
      return
    }

    agent.workspace.insertLog('info', 'serving', 'api_request', route.lambda, `${reqLabel}`, {
      params: Object.keys(params).length > 0 ? params : undefined,
      query: Object.keys(request.query as Record<string, unknown>).length > 0 ? request.query : undefined
    })

    const url = new URL(request.url, `http://127.0.0.1:${this.port}`)
    const query: Record<string, string> = {}
    for (const [k, v] of url.searchParams) {
      query[k] = v
    }

    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(request.headers)) {
      if (typeof v === 'string') headers[k] = v
      else if (Array.isArray(v)) headers[k] = v.join(', ')
    }

    const wireReq: HttpRequest = {
      method: request.method,
      path: reqPath,
      params,
      query,
      headers,
      body: request.body ?? null
    }
    let httpReq = wireReq

    // Run route-level custom middleware
    if (route.middleware?.length && agent.adfCallHandler && agent.codeSandboxService) {
      const mwResult = await executeMiddlewareChain(
        route.middleware,
        { point: 'route', data: httpReq, meta: {} },
        routeData,
        agent.workspace,
        agent.codeSandboxService,
        agent.adfCallHandler,
        agent.config.id
      )
      if (mwResult.rejected) {
        reply.code(mwResult.rejected.code).send({ error: mwResult.rejected.reason })
        return
      }
      httpReq = mwResult.data
    }

    const isCacheable = route.method === 'GET' && (route.cache_ttl_ms ?? 0) > 0
    // Keyed by file: a handle can move to another agent after a save or a reload.
    const cache = this.getAgentCache(agent.filePath)
    let cacheKey = ''

    // After the middleware: a request it rejects gets no cached answer either.
    if (isCacheable) {
      cacheKey = cache.buildKey(route.method, reqPath, query, cacheCaller(wireReq, httpReq))
      const cached = cache.get(cacheKey)
      if (cached) {
        const durationMs = +(performance.now() - t0).toFixed(2)
        agent.workspace.insertLog('info', 'serving', 'api_response', route.lambda, `${reqLabel} → ${cached.status} (${durationMs}ms, cache HIT)`)
        reply.header('x-cache', 'HIT')
        if (cached.headers) {
          for (const [k, v] of Object.entries(cached.headers)) {
            reply.header(k, v)
          }
        }
        reply.code(cached.status).send(cached.body)
        return
      }
    }

    // Authorization is bound to THIS route's source file for every call the
    // lambda makes. Without it, handleCall falls back to the sticky
    // isAuthorized field, so a serving route would inherit whatever auth flag
    // some other entry point (an authorized sys_lambda/tap) last left on the
    // shared handler — silently bypassing file/table/config protection.
    const { code, authorized: fileAuthorized } = source
    const onAdfCall = (method: string, args: unknown) =>
      withAuthorization(fileAuthorized, () => agent.adfCallHandler!.handleCall(method, args))

    const toolConfig = {
      enabledTools: agent.adfCallHandler.getEnabledToolNames(),
      hilTools: agent.adfCallHandler.getHilToolNames(),
      isAuthorized: fileAuthorized
    }

    const warm = route.warm ?? false
    // Warm routes share this sandbox. The others run isolated, each request in a
    // worker of its own, as cold trigger lambdas do (system-scope-handler.ts).
    const sandboxId = sandboxIdFor(agent.config.id, 'api')

    // Without its client a cold request does not wait for a slot. A running one
    // stops only when it is a read: another one may be in the middle of its work.
    const client = new AbortController()
    const isRead = request.method === 'GET' || request.method === 'HEAD'
    if (!warm) {
      reply.raw.once('close', () => client.abort())
      if (reply.raw.destroyed) client.abort()
    }
    const clientGone = (): void => {
      agent.workspace.insertLog('info', 'serving', 'api_response', route.lambda, `${reqLabel} → client disconnected`)
      reply.code(499).send()
    }
    if (!warm && !await this.coldApiSlots.take(codeSandbox.getResourceStats().maxCold, client.signal)) {
      if (client.signal.aborted) return clientGone()
      agent.workspace.insertLog('warn', 'serving', 'api_response', route.lambda, `${reqLabel} → 503 (too many API requests at once)`)
      reply.code(503).header('Retry-After', String(COLD_API_WAIT_MS / 1000)).send({ error: 'Too many API requests at once. Try again later.' })
      return
    }

    try {
      const agentConfig = agent.workspace.getAgentConfig()
      const timeout = agentConfig.limits?.execution_timeout_ms

      const t0 = performance.now()
      emitUmbilicalEvent({
        event_type: 'lambda.started',
        agentId: agent.config.id,
        source: `lambda:${filePath}:${fnName}`,
        payload: { lambda_path: filePath, function_name: fnName, kind: 'api_route' }
      })
      const opts = {
        handlerAuthorized: fileAuthorized,
        agent: configIdOwner(agent.config.id),
        call: { fn: fnName, arg: httpReq, missing: `API function "${fnName}" not found in "${filePath}"` },
      }
      const result = await withSource(`lambda:${filePath}:${fnName}`, agent.config.id, () => warm
        ? codeSandbox.execute(sandboxId, code, timeout, onAdfCall, toolConfig, opts)
        : codeSandbox.executeIsolated(sandboxId, code, timeout, onAdfCall, toolConfig, { ...opts, ephemeral: true, ...(isRead ? { signal: client.signal } : {}) })
      )
      emitUmbilicalEvent({
        event_type: result.error ? 'lambda.failed' : 'lambda.completed',
        agentId: agent.config.id,
        source: `lambda:${filePath}:${fnName}`,
        payload: {
          lambda_path: filePath, function_name: fnName, kind: 'api_route',
          duration_ms: +(performance.now() - t0).toFixed(2),
          ...(result.error ? { error: result.error } : {})
        }
      })

      const durationMs = +(performance.now() - t0).toFixed(2)

      if (result.errorCode === 'ABORTED') return clientGone()
      if (result.error) {
        console.error(`[MeshServer] API lambda error (${route.lambda}):`, result.error)
        agent.workspace.insertLog('error', 'serving', 'api_response', route.lambda, `${reqLabel} → 500 (${durationMs}ms)`, { error: result.error, stdout: result.stdout || undefined })
        reply.code(500).send({ error: result.error })
        return
      }

      let httpRes: HttpResponse
      try {
        const parsed = typeof result.result === 'string' ? JSON.parse(result.result) : result.result
        httpRes = {
          status: parsed?.status ?? 200,
          headers: parsed?.headers,
          body: parsed?.body ?? parsed
        }
      } catch {
        httpRes = { status: 200, body: result.result ?? result.stdout ?? null }
      }

      if (httpRes.headers?.['x-cache-invalidate']) {
        const invalidPath = httpRes.headers['x-cache-invalidate']
        const invalidated = cache.invalidate(invalidPath)
        if (invalidated > 0) {
          agent.workspace.insertLog('info', 'serving', 'cache_invalidate', route.lambda,
            `Invalidated ${invalidated} cached entries for prefix "${invalidPath}"`)
        }
        delete httpRes.headers['x-cache-invalidate']
      }

      const noCache = !!httpRes.headers?.['x-no-cache']
      if (noCache && httpRes.headers) {
        delete httpRes.headers['x-no-cache']
      }

      let cacheLabel = ''
      if (isCacheable) {
        if (httpRes.status >= 200 && httpRes.status < 300 && !noCache) {
          cache.set(cacheKey, httpRes.status, httpRes.headers, httpRes.body, route.cache_ttl_ms!)
          cacheLabel = ', cache MISS'
        } else {
          cacheLabel = ', cache SKIP'
        }
      }

      agent.workspace.insertLog(
        httpRes.status >= 400 ? 'warn' : 'info',
        'serving', 'api_response', route.lambda,
        `${reqLabel} → ${httpRes.status} (${durationMs}ms${cacheLabel})`,
        result.stdout ? { stdout: result.stdout } : undefined
      )

      if (httpRes.headers) {
        for (const [k, v] of Object.entries(httpRes.headers)) {
          reply.header(k, v)
        }
      }
      if (isCacheable) {
        reply.header('x-cache', 'MISS')
      }

      reply.code(httpRes.status).send(httpRes.body)
    } catch (err) {
      const durationMs = +(performance.now() - t0).toFixed(2)
      console.error(`[MeshServer] API lambda exception (${route.lambda}):`, err)
      agent.workspace.insertLog('error', 'serving', 'api_response', route.lambda, `${reqLabel} → 500 (${durationMs}ms)`, { error: String(err) })
      reply.code(500).send({ error: String(err) })
    } finally {
      if (!warm) this.coldApiSlots.release()
    }
  }

  // ===========================================================================
  // MIME Type
  // ===========================================================================

  private getMimeType(path: string): string {
    const ext = path.split('.').pop()?.toLowerCase()
    const types: Record<string, string> = {
      html: 'text/html', htm: 'text/html',
      css: 'text/css', js: 'application/javascript',
      json: 'application/json', xml: 'application/xml',
      txt: 'text/plain', md: 'text/markdown',
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp',
      ico: 'image/x-icon',
      pdf: 'application/pdf',
      woff: 'font/woff', woff2: 'font/woff2',
      csv: 'text/csv', yaml: 'text/yaml', yml: 'text/yaml',
      ts: 'text/typescript'
    }
    return types[ext ?? ''] ?? 'application/octet-stream'
  }
}

/**
 * What a cached answer depends on besides the URL: the caller's credentials,
 * and everything the middleware changed on the request (who the caller is, for
 * one). Empty for a plain request, whose answer is shared.
 */
function cacheCaller(wire: HttpRequest, request: HttpRequest): Record<string, unknown> {
  const caller: Record<string, unknown> = {}
  for (const name of ['authorization', 'cookie']) if (wire.headers[name] !== undefined) caller[name] = wire.headers[name]
  const { headers, ...rest } = request
  const changedHeaders = Object.entries(headers ?? {}).filter(([name, value]) => wire.headers[name] !== value)
  if (changedHeaders.length > 0) caller.headers = Object.fromEntries(changedHeaders)
  for (const [key, value] of Object.entries(rest)) {
    if (!isDeepStrictEqual(value, wire[key as keyof typeof rest])) caller[key] = value
  }
  return caller
}

// =============================================================================
// Agent Card Builder (standalone, used by MeshServer and mesh-manager)
// =============================================================================

/**
 * Serialize the signed subset of an agent card — deterministic and
 * observer-independent so signatures survive per-requester URL rewriting.
 *
 * The signature covers identity + policy + shared-content metadata only.
 * Explicitly excluded:
 *  - `signature` (a signature can't cover itself).
 *  - `endpoints` (inbox/card/health/ws URLs are rewritten per-observer by the
 *    directory endpoint).
 *  - `resolution.endpoint` (URL inside the resolution block is observer-specific).
 *  - Any decoration added downstream of signing (`visibility`, `source`,
 *    `in_subdirectory`, `runtime_did`) — these are directory-endpoint metadata,
 *    not card identity.
 *
 * We pick fields explicitly rather than blacklisting. New AlfAgentCard identity
 * fields must be added here to become part of the signed payload.
 */
export function canonicalizeCardForSignature(card: AlfAgentCard): string {
  const signable: Record<string, unknown> = {}
  if (card.did !== undefined) signable.did = card.did
  if (card.public_key !== undefined) signable.public_key = card.public_key
  if (card.signed_at !== undefined) signable.signed_at = card.signed_at
  signable.handle = card.handle
  signable.description = card.description
  if (card.icon !== undefined) signable.icon = card.icon
  if (card.resolution) {
    const { endpoint, ...resolutionRest } = card.resolution as unknown as { endpoint?: string; [k: string]: unknown }
    signable.resolution = resolutionRest
  }
  if (card.api_routes !== undefined) signable.api_routes = card.api_routes
  signable.public = card.public
  signable.shared = card.shared
  if (card.attestations !== undefined) signable.attestations = card.attestations
  if (card.policies !== undefined) signable.policies = card.policies
  return canonicalJsonStringify(signable)
}

/**
 * Verify a card's ed25519 signature against its own DID over the canonical
 * (observer-independent) card bytes. False for unsigned cards, non-did:key
 * DIDs, or any parse/verify failure.
 */
export function verifyCardSignature(card: AlfAgentCard): boolean {
  if (!card.did || !card.signature?.startsWith('ed25519:')) return false
  const rawPubKey = didToPublicKey(card.did)
  if (!rawPubKey) return false
  return verifyEd25519(
    Buffer.from(canonicalizeCardForSignature(card)),
    card.signature.slice('ed25519:'.length),
    rawPublicKeyToSpki(rawPubKey)
  )
}

/** How many consecutive ports to probe from the configured one before giving up. */
export const MESH_PORT_SEARCH_SPAN = 20

/** Resolve to true if nothing is bound to (host, port) — used to skip taken ports. */
function isPortFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = createServer()
    tester.once('error', () => resolve(false))
    tester.once('listening', () => tester.close(() => resolve(true)))
    tester.listen(port, host)
  })
}

/**
 * Find the first free port at or above startPort (inclusive), scanning up to
 * MESH_PORT_SEARCH_SPAN ports. Lets a second runtime on the same machine bind
 * automatically instead of failing when the default 7295 is taken. Returns
 * startPort if none are free — the caller's listen() then surfaces the real
 * bind error. Best-effort: a probed-free port can still be taken by the time
 * listen() runs (TOCTOU), which listen() reports normally.
 */
export async function findAvailablePort(startPort: number, host: string, span = MESH_PORT_SEARCH_SPAN): Promise<number> {
  for (let p = startPort; p < startPort + span && p < 65536; p++) {
    if (await isPortFree(p, host)) return p
  }
  return startPort
}

/**
 * True iff the host portion of a URL (already-parsed or raw) looks like a
 * loopback: 127.0.0.0/8, localhost, ::1, or their bracketed/IPv4-mapped forms.
 */
export function isLoopbackHost(host: string): boolean {
  if (!host) return false
  let h = host.trim().toLowerCase()
  // strip brackets if present
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  // strip IPv6 zone id
  const pctIdx = h.indexOf('%')
  if (pctIdx >= 0) h = h.slice(0, pctIdx)
  // unwrap IPv4-mapped IPv6
  if (h.startsWith('::ffff:')) h = h.slice(7)
  if (h === 'localhost') return true
  if (h === '::1') return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  return false
}

/**
 * Rewrite a reply_to URL whose host is loopback with the transport-observed
 * peer address, so replies from the receiver can route back to the sender.
 *
 * - Non-loopback hosts are left alone (sender's explicit public endpoint wins).
 * - Loopback peer (same-host delivery) is left alone (no benefit to rewriting).
 * - Malformed URLs return the original string unchanged.
 * - Port and path are preserved; only host changes.
 */
export function rewriteLoopbackHost(replyToUrl: string, observedPeer: string | undefined | null): string {
  if (!observedPeer) return replyToUrl
  let parsed: URL
  try { parsed = new URL(replyToUrl) } catch { return replyToUrl }
  if (!isLoopbackHost(parsed.hostname)) return replyToUrl
  // Canonicalize the observed peer: strip zone id, unwrap IPv4-mapped IPv6.
  // Leave IPv6 bare — URL.hostname setter re-brackets on serialization.
  let peerHost = observedPeer.trim()
  const pctIdx = peerHost.indexOf('%')
  if (pctIdx >= 0) peerHost = peerHost.slice(0, pctIdx)
  if (peerHost.toLowerCase().startsWith('::ffff:')) peerHost = peerHost.slice(7)
  if (!peerHost) return replyToUrl
  if (isLoopbackHost(peerHost)) return replyToUrl  // same-host, no rewrite
  // URL.hostname setter rejects bare IPv6 — brackets are required.
  const isIpv6 = peerHost.includes(':') && !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(peerHost)
  parsed.hostname = isIpv6 ? `[${peerHost}]` : peerHost
  return parsed.toString()
}

/**
 * Normalize a host value for URL construction. Unwraps IPv4-mapped IPv6,
 * falls back to 127.0.0.1 for unknown/missing addresses (Unix sockets, etc.),
 * and wraps bare IPv6 addresses in brackets for URL safety.
 */
function normalizeServingHost(addr: string | undefined | null): string {
  if (!addr) return '127.0.0.1'
  let h = addr.trim()
  if (!h) return '127.0.0.1'
  // Strip IPv6 zone id
  const pctIdx = h.indexOf('%')
  if (pctIdx >= 0) h = h.slice(0, pctIdx)
  // Unwrap IPv4-mapped IPv6
  if (h.startsWith('::ffff:')) h = h.slice(7)
  if (h.startsWith('::FFFF:')) h = h.slice(7)
  // 0.0.0.0 should never be handed out as a reachable address; treat as loopback.
  if (h === '0.0.0.0' || h === '::') return '127.0.0.1'
  // IPv6 addresses need brackets in URLs. Heuristic: contains a colon but isn't an IPv4 dotted-quad.
  if (h.includes(':') && !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) {
    return `[${h}]`
  }
  return h
}

export function buildAgentCard(agent: ServableAgent, servingHost: string, port: number): AlfAgentCard {
  const config = agent.config
  const serving = config.serving
  const cardOverrides = config.card
  const did = agent.workspace.getDid()
  const host = normalizeServingHost(servingHost)
  const base = `http://${host}:${port}/agents/${agent.handle}`

  // Sharing is fully opt-in: the card advertises EXACTLY what the serving
  // layer will serve (serving.shared enabled + pattern match) — one source
  // of truth. A hardcoded README.md used to be listed here unconditionally,
  // which the server never honored: every card advertised a file that
  // 404'd unless the patterns happened to cover it.
  let sharedFiles: string[] = []
  const patterns = serving?.shared?.patterns
  if (serving?.shared?.enabled && patterns?.length) {
    const allFiles = agent.workspace.listFiles().map(f => f.path)
    const isMatch = picomatch(patterns)
    sharedFiles = allFiles.filter(f => isMatch(f))
  }

  // Build endpoints: auto-derived, then merge card overrides
  const endpoints: AlfAgentCard['endpoints'] = {
    inbox: cardOverrides?.endpoints?.inbox ?? `${base}/inbox`,
    card: cardOverrides?.endpoints?.card ?? `${base}/card`,
    health: cardOverrides?.endpoints?.health ?? `${base}/health`
  }

  // WS endpoint: override, else auto-derive from the agent's first WS route.
  // The path is the route's own path — WS routes live in the agent namespace
  // and are reached at /agents/:handle/<route.path>, not a fixed protocol path.
  if (cardOverrides?.endpoints?.ws) {
    endpoints.ws = cardOverrides.endpoints.ws
  } else {
    const wsRoute = serving?.api?.find(r => r.method === 'WS')
    if (wsRoute) {
      const wsPath = wsRoute.path.replace(/^\/+/, '')
      endpoints.ws = `ws://${host}:${port}/agents/${agent.handle}/${wsPath}`
    }
  }

  // Resolution: override wins, otherwise self-resolution (always — cards resolve via card endpoint).
  const resolution = cardOverrides?.resolution
    ?? { method: 'self', endpoint: endpoints.card }

  // Policies project the security config: `send` is what egress does
  // (level 1 signs, level 2 also encrypts, or refuses to send), `receive` is
  // what ingress rejects. A policy with nothing required is left out.
  const security = config.security ?? {}
  const level = security.level ?? 0
  const policies: AlfAgentCard['policies'] = []
  const pushPolicy = (type: string, standard: string, send: boolean, receive: boolean) => {
    if (send || receive) policies.push({ type, standard, send: send ? 'required' : 'optional', receive: receive ? 'required' : 'optional' })
  }
  pushPolicy('signing', 'ed25519', level >= 1, !!security.require_signature || !!security.require_payload_signature)
  pushPolicy('encryption', 'x25519-hkdf-aes256gcm', level >= 2, !!security.require_encryption)

  // Attestations are published only when the agent opts in — an unpublished
  // agent stays unlinkable to its owner by card inspection. Filter to certs
  // about the current DID (re-keying invalidates old subjects) and unexpired.
  const publishAttestations = !!cardOverrides?.publish_attestations && !!did
  let attestations: AlfAttestation[] = []
  if (publishAttestations) {
    const now = Date.now()
    attestations = readAdfAttestations(agent.workspace).filter((a) =>
      a.subject === did && (!a.expires_at || Date.parse(a.expires_at) > now)
    )
    policies.push({ type: 'owner_attestation', receive: 'optional' })
  }

  // Identity is opt-in. Only populate did/public_key/signature fields when the agent has a DID.
  const card: AlfAgentCard = {
    handle: agent.handle,
    description: config.description ?? '',
    icon: config.icon ?? '',
    resolution,
    endpoints,
    api_routes: serving?.api?.filter(r => r.on_card).map(r => ({ method: r.method, path: r.path })) ?? [],
    public: serving?.public?.enabled ?? false,
    shared: sharedFiles,
    attestations,
    policies
  }

  if (did) {
    card.did = did
    if (did.startsWith('did:key:')) {
      card.public_key = did.slice(8)
    }

    // Sign the card if we have a signing key. Only meaningful when the agent has an identity.
    const signingKey = agent.getSigningKey?.()
    if (signingKey) {
      card.signed_at = new Date().toISOString()
      // Signature scope excludes `endpoints` and `resolution.endpoint` — those are observer-
      // dependent and rewritten per-requester by the directory endpoint. See canonicalizeCardForSignature.
      const data = Buffer.from(canonicalizeCardForSignature(card))
      const sig = signEd25519(data, signingKey)
      card.signature = `ed25519:${sig}`
    }
  }

  return card
}
