import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { uptime as osUptime } from 'node:os'
import type { FastifyInstance } from 'fastify'
import type { RuntimeService } from '../runtime/runtime-service'
import { RuntimeGate } from '../runtime/runtime-gate'
import { withDeadline } from '../utils/concurrency'
import {
  createDaemonHttpApi,
  type DaemonComputeService,
  type DaemonHttpApiOptions,
  type DaemonNetworkService,
  type DaemonPackageService,
  type DaemonPythonPackageService,
  type DaemonSandboxPackageService,
  type DaemonSettingsStore,
  type DaemonWsService,
} from './http-api'
import type { DaemonEventBus } from './event-bus'
import type { DaemonRouteDeps } from './routes'
import { daemonHostAllowList, isLoopbackName, parseAllowedHostsEnv } from './request-guard'
import { shutdownSandboxHosts } from '../runtime/sandbox-host'
import { shutdownDbReaders } from '../adf/db-reader'

export interface DaemonHostOptions {
  runtime: RuntimeService
  host?: string
  port?: number
  /**
   * Bearer token required on every route but GET /health (daemon/index.ts:
   * ADF_DAEMON_TOKEN, else the install's daemon-token file). Absent =
   * ADF_DAEMON_TOKEN only.
   */
  token?: string | null
  /**
   * Extra allowed Host names (ADF_DAEMON_ALLOWED_HOSTS; default: that env
   * var). Honoured on every bind: a TLS proxy or `tailscale serve` in front
   * of a loopback daemon forwards its own public name as Host.
   */
  allowedHosts?: string[]
  /** Proxy mode for the local-only routes (local-access.ts; default: ADF_DAEMON_BEHIND_PROXY). */
  behindProxy?: boolean
  /** The X-ADF-Local-Proof secret proxy mode requires (see local-access.ts). */
  localProof?: string | null
  pidFile?: string
  /** Reported by GET /runtime and GET /version (daemon/index.ts: the build's version). */
  version?: string
  /** Passed through to the route modules (routes/index.ts). */
  routes?: DaemonRouteDeps
  logger?: boolean
  shutdownAgentTimeoutMs?: number
  computeService?: DaemonComputeService
  settingsStore?: DaemonSettingsStore
  eventBus?: DaemonEventBus
  wsService?: DaemonWsService
  networkService?: DaemonNetworkService
  /** See DaemonHttpApiOptions.mesh. */
  mesh?: DaemonHttpApiOptions['mesh']
  mcpPackageService?: DaemonPackageService
  mcpPythonPackageService?: DaemonPythonPackageService
  adapterPackageService?: DaemonPackageService
  sandboxPackageService?: DaemonSandboxPackageService
  identity?: DaemonHttpApiOptions['identity']
  agentFactory?: DaemonHttpApiOptions['agentFactory']
  /** See DaemonHttpApiOptions.providerKeys. */
  providerKeys?: DaemonHttpApiOptions['providerKeys']
  /** POST /daemon/shutdown handler (see DaemonHttpApiOptions.requestShutdown). */
  requestShutdown?: () => void
  /** See DaemonHttpApiOptions.onTrackedDirectoriesChanged. */
  onTrackedDirectoriesChanged?: (dirs: string[]) => void
  /**
   * Hooks run FIRST during stop(), before the HTTP server closes and before
   * agent unload — for durability-critical flushes (token usage) that a hang
   * later in shutdown must not cost. Each hook is independently try-caught.
   */
  onShutdownStart?: Array<() => void | Promise<void>>
  /**
   * Extra teardown hooks run during stop(), after agents and compute are
   * down. Each hook is independently try-caught; the composition root
   * (daemon/index.ts) uses this for mesh/WS/sandbox/WAL teardown.
   */
  onShutdown?: Array<() => void | Promise<void>>
  /**
   * Install the host's own SIGINT/SIGTERM handlers on start (default true).
   * Composition roots that install their own signal handling (daemon/index.ts
   * boundedShutdown) pass false so stop() isn't double-run on a signal.
   */
  installSignalHandlers?: boolean
}

export interface DaemonHostAddress {
  host: string
  port: number
}

// Backstop only — RuntimeService.unloadAgent({ mode: 'immediate' }) should
// normally complete well under this. Override via ADF_SHUTDOWN_TIMEOUT_MS.
const DEFAULT_AGENT_UNLOAD_TIMEOUT_MS = 10_000
const SERVER_CLOSE_DEADLINE_MS = 3_000

function envShutdownTimeoutMs(): number | undefined {
  const raw = Number(process.env.ADF_SHUTDOWN_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : undefined
}

function isLoopbackHost(host: string): boolean {
  return isLoopbackName(host)
}

export class DaemonHost {
  private readonly runtime: RuntimeService
  private readonly host: string
  private readonly port: number
  private readonly token: string | null
  private readonly allowedHosts: string[]
  private readonly behindProxy?: boolean
  private readonly localProof: string | null
  private readonly pidFile?: string
  private readonly version?: string
  private readonly routes?: DaemonRouteDeps
  private readonly logger: boolean
  private readonly shutdownAgentTimeoutMs: number
  private readonly computeService?: DaemonComputeService
  private readonly settingsStore?: DaemonSettingsStore
  private readonly eventBus?: DaemonEventBus
  private readonly wsService?: DaemonWsService
  private readonly networkService?: DaemonNetworkService
  private readonly mesh?: DaemonHttpApiOptions['mesh']
  private readonly mcpPackageService?: DaemonPackageService
  private readonly mcpPythonPackageService?: DaemonPythonPackageService
  private readonly adapterPackageService?: DaemonPackageService
  private readonly sandboxPackageService?: DaemonSandboxPackageService
  private readonly identity?: DaemonHttpApiOptions['identity']
  private readonly providerKeys?: DaemonHttpApiOptions['providerKeys']
  private readonly agentFactory?: DaemonHttpApiOptions['agentFactory']
  private readonly requestShutdown?: () => void
  private readonly onTrackedDirectoriesChanged?: (dirs: string[]) => void
  private readonly onShutdownStart: Array<() => void | Promise<void>>
  private readonly onShutdown: Array<() => void | Promise<void>>
  private readonly shouldInstallSignalHandlers: boolean
  private server: FastifyInstance | null = null
  private signalHandlersInstalled = false
  private stopping: Promise<void> | null = null

  constructor(opts: DaemonHostOptions) {
    this.runtime = opts.runtime
    this.host = opts.host ?? '127.0.0.1'
    this.port = opts.port ?? 7385
    this.token = opts.token ?? process.env.ADF_DAEMON_TOKEN ?? null
    this.allowedHosts = opts.allowedHosts ?? parseAllowedHostsEnv(process.env.ADF_DAEMON_ALLOWED_HOSTS)
    this.behindProxy = opts.behindProxy
    this.localProof = opts.localProof ?? null
    this.pidFile = opts.pidFile
    this.version = opts.version
    this.routes = opts.routes
    this.logger = opts.logger ?? false
    this.shutdownAgentTimeoutMs = opts.shutdownAgentTimeoutMs ?? envShutdownTimeoutMs() ?? DEFAULT_AGENT_UNLOAD_TIMEOUT_MS
    this.computeService = opts.computeService
    this.settingsStore = opts.settingsStore
    this.eventBus = opts.eventBus
    this.wsService = opts.wsService
    this.networkService = opts.networkService
    this.mesh = opts.mesh
    this.mcpPackageService = opts.mcpPackageService
    this.mcpPythonPackageService = opts.mcpPythonPackageService
    this.adapterPackageService = opts.adapterPackageService
    this.sandboxPackageService = opts.sandboxPackageService
    this.identity = opts.identity
    this.providerKeys = opts.providerKeys
    this.agentFactory = opts.agentFactory
    this.requestShutdown = opts.requestShutdown
    this.onTrackedDirectoriesChanged = opts.onTrackedDirectoriesChanged
    this.onShutdownStart = opts.onShutdownStart ?? []
    this.onShutdown = opts.onShutdown ?? []
    this.shouldInstallSignalHandlers = opts.installSignalHandlers ?? true
  }

  async start(): Promise<DaemonHostAddress> {
    if (this.server) return { host: this.host, port: this.port }

    // Binding beyond loopback needs a token the operator chose and hands to
    // remote clients (the per-install file token is for this machine).
    const loopback = isLoopbackHost(this.host)
    if (!loopback && !process.env.ADF_DAEMON_TOKEN) {
      throw new Error(
        `Refusing to bind daemon to non-loopback host ${this.host} without authentication. ` +
        'Set ADF_DAEMON_TOKEN to enable bearer-token auth, or bind to 127.0.0.1.',
      )
    }

    this.assertNotAlreadyRunning()

    this.server = createDaemonHttpApi(this.runtime, {
      logger: this.logger,
      version: this.version,
      routes: this.routes,
      computeService: this.computeService,
      settingsStore: this.settingsStore,
      eventBus: this.eventBus,
      wsService: this.wsService,
      networkService: this.networkService,
      mesh: this.mesh,
      mcpPackageService: this.mcpPackageService,
      mcpPythonPackageService: this.mcpPythonPackageService,
      adapterPackageService: this.adapterPackageService,
      sandboxPackageService: this.sandboxPackageService,
      identity: this.identity,
      providerKeys: this.providerKeys,
      agentFactory: this.agentFactory,
      requestShutdown: this.requestShutdown,
      onTrackedDirectoriesChanged: this.onTrackedDirectoriesChanged,
      security: {
        token: this.token,
        // Remote access adds this machine's names and its listening addresses (remote-access.md §3.5).
        allowedHosts: () => daemonHostAllowList(this.host, this.boundPort(), [...this.allowedHosts, ...(this.routes?.remoteAccess?.allowedHostEntries() ?? [])]),
        ipLiteralPort: () => (loopback ? null : this.boundPort()),
        behindProxy: this.behindProxy,
        localProof: this.localProof,
      },
    })
    await this.server.listen({ host: this.host, port: this.port })
    this.writePidFile()
    this.installSignalHandlers()
    // Remote listeners hand their requests to this Fastify instance (remote-access.md §3.2).
    const server = this.server
    // @fastify/websocket upgrades on the main server's 'upgrade' event (the Computer tab's desktop stream).
    await this.routes?.remoteAccess?.attach((req, res) => server.routing(req, res), (req, socket, head) => { server.server.emit('upgrade', req, socket, head) })
    return { host: this.host, port: this.port }
  }

  async stop(): Promise<void> {
    // The promise is deliberately never reset: stop() is terminal for this
    // host instance. Resetting it let a late caller re-run every shutdown
    // hook against already-torn-down services.
    if (this.stopping) return this.stopping
    this.stopping = this.stopOnce()
    return this.stopping
  }

  /** The listening port (differs from `port` when it was 0). */
  private boundPort(): number {
    const address = this.server?.server.address()
    return address && typeof address === 'object' ? address.port : this.port
  }

  getServer(): FastifyInstance | null {
    return this.server
  }

  /**
   * Refuse to start when the pid file points at a live ADF daemon; delete a
   * stale pid file (owner died without cleanup, or the machine rebooted and
   * the pid was recycled) and continue.
   *
   * Identity, not just pid: kill(pid, 0) false-positives when the OS recycled
   * the pid onto an unrelated process (and reports EPERM for other users'
   * processes) — either would permanently block daemon start after a crash.
   * The pid file therefore records startedAt; a record older than the current
   * OS boot is always stale, whatever now occupies that pid.
   */
  private assertNotAlreadyRunning(): void {
    if (!this.pidFile || !existsSync(this.pidFile)) return
    let pid = NaN
    let startedAt: number | undefined
    try {
      const raw = readFileSync(this.pidFile, 'utf-8').trim()
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown }
        if (typeof parsed.pid === 'number') pid = parsed.pid
        if (typeof parsed.startedAt === 'number') startedAt = parsed.startedAt
      } else {
        // Legacy plain-integer pid file (pre-identity format). No startedAt
        // to validate against boot time — fall back to pid-liveness only.
        pid = Number.parseInt(raw, 10)
        startedAt = undefined
      }
    } catch { /* unreadable = stale */ }
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
      const bootTimeMs = Date.now() - osUptime() * 1000
      // A record from before this OS boot cannot be the same process, no
      // matter what kill(pid, 0) says about the recycled pid.
      const preReboot = startedAt !== undefined && startedAt < bootTimeMs
      if (!preReboot) {
        let alive = false
        try {
          process.kill(pid, 0)
          alive = true
        } catch (err) {
          // EPERM: exists but not signalable — still alive. ESRCH: gone.
          alive = (err as NodeJS.ErrnoException)?.code === 'EPERM'
        }
        if (alive) {
          throw new Error(
            `ADF daemon already running as PID ${pid} (pid file: ${this.pidFile}). ` +
            'Stop it first, or remove the pid file if this is wrong.',
          )
        }
      }
    }
    console.log(`[ADF Daemon] Removing stale pid file ${this.pidFile}`)
    try { rmSync(this.pidFile) } catch { /* ignore */ }
  }

  private writePidFile(): void {
    if (!this.pidFile) return
    try {
      // JSON identity record (see assertNotAlreadyRunning). 'wx' after the
      // stale-check unlink: fail loudly instead of silently clobbering a pid
      // file written by a daemon that raced us to start.
      const record = JSON.stringify({ pid: process.pid, startedAt: Date.now(), image: 'adf-daemon' })
      writeFileSync(this.pidFile, `${record}\n`, { encoding: 'utf-8', flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error(
          `Pid file ${this.pidFile} appeared during startup — another daemon is starting concurrently.`,
        )
      }
      throw err
    }
  }

  private removePidFile(): void {
    if (!this.pidFile || !existsSync(this.pidFile)) return
    rmSync(this.pidFile)
  }

  private installSignalHandlers(): void {
    if (!this.shouldInstallSignalHandlers) return
    if (this.signalHandlersInstalled) return
    this.signalHandlersInstalled = true
    const shutdown = async () => {
      console.log('[ADF Daemon] Shutting down...')
      try {
        await this.stop()
      } finally {
        console.log('[ADF Daemon] Shutdown complete.')
        process.exit(0)
      }
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    // Terminal close on macOS/Linux delivers SIGHUP; without a handler the
    // default action kills the daemon with no flush (parity with Studio's
    // signal list in src/main/index.ts).
    process.once('SIGHUP', shutdown)
  }

  private async stopOnce(): Promise<void> {
    // Flip the global gate FIRST so any in-flight microtasks (queued 'trigger'
    // listeners, pending executeTurn calls, mid-tick checkTimers) noop instead
    // of leaking past shutdown, and latch it — the daemon process exits after
    // stop, so resume() must stay a no-op. Latch compute the same way so new
    // ensureRunning calls reject instead of racing stopAll.
    RuntimeGate.beginTeardown()
    this.computeService?.beginShutdown?.()
    // Durability-critical flushes (token usage) run before anything that can
    // hang — a wedged HTTP close or agent unload must not cost this data.
    for (const hook of this.onShutdownStart) {
      try { await hook() } catch (err) {
        console.error('[ADF Daemon] Shutdown-start hook failed:', err)
      }
    }
    // Remote listeners and the mDNS announcement go first; their sockets are not the server's.
    try { await this.routes?.remoteAccess?.shutdown() } catch (err) {
      console.error('[ADF Daemon] Remote access shutdown failed:', err)
    }
    try {
      if (this.server) {
        const server = this.server
        this.server = null
        // forceCloseConnections + the SSE-socket sweep in http-api should make
        // close fast; the deadline is a backstop so a wedged connection can
        // never block agent/compute teardown.
        await withDeadline(server.close(), SERVER_CLOSE_DEADLINE_MS, () => {
          console.error(`[ADF Daemon] HTTP server close exceeded ${SERVER_CLOSE_DEADLINE_MS}ms — continuing shutdown`)
        })
      }
    } finally {
      await this.stopRuntimeAgents()
      shutdownSandboxHosts()
      shutdownDbReaders()
      await this.stopCompute()
      await this.runShutdownHooks()
      this.removePidFile()
    }
  }

  private async runShutdownHooks(): Promise<void> {
    for (const hook of this.onShutdown) {
      try { await hook() } catch (err) {
        console.error('[ADF Daemon] Shutdown hook failed:', err)
      }
    }
  }

  private async stopRuntimeAgents(): Promise<void> {
    const agents = this.runtime.listAgents()
    if (agents.length > 0) console.log(`[ADF Daemon] Unloading ${agents.length} agent(s)...`)
    // Single teardown path shared with every other shutdown surface:
    // shutdownAll latches the gate (idempotent here — stopOnce already did),
    // awaits in-flight loads so no agent finishes starting behind teardown's
    // back, then unloads each agent in immediate mode under a per-agent
    // deadline so one wedged unload can never block daemon shutdown.
    await this.runtime.shutdownAll({ mode: 'immediate', agentTimeoutMs: this.shutdownAgentTimeoutMs })
  }

  private async stopCompute(): Promise<void> {
    if (!this.computeService) return
    try {
      if (this.computeService.stopAll) {
        // Wait for in-flight container starts so a container that finishes
        // starting mid-teardown cannot outlive the single stopAll below.
        if (this.computeService.pendingStarts) {
          try { await this.computeService.pendingStarts() } catch { /* proceed to stop */ }
        }
        console.log('[ADF Daemon] Stopping compute containers...')
        await this.computeService.stopAll()
      } else {
        await this.computeService.stop()
      }
    } catch (err) {
      console.error('[ADF Daemon] Failed to stop compute containers:', err)
    }
  }
}

