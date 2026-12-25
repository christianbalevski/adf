import { mcpUrlProblem, shownMcpUrl } from '../../shared/utils/mcp-config'
import { McpAccessError } from './mcp-access'
import { join } from 'path'
import { homedir } from 'os'
import { filterBlockedEnv, inheritableEnv } from '../utils/child-env'
import { bundledMcpSpawnEnv } from './bundled-mcp-servers'
import { EventEmitter } from 'events'
import type { Client } from '@modelcontextprotocol/sdk/client'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type {
  McpServerConfig,
  McpToolInfo,
  McpServerStatus,
  McpServerLogEntry,
  McpServerState
} from '../../shared/types/adf-v02.types'
import { resolveMcpRequestHeaders } from './mcp-spawn-utils'
import { hostLinkedFileReader, loadLinkedImages, type McpLinkedFileReader } from './mcp-linked-files'
import { execFile } from 'child_process'
import { killTree } from '../utils/child-registry'
import { withDeadline } from '../utils/concurrency'
import { mcpHttpFetch, RedirectRefusedError } from '../utils/guarded-fetch'
import { windowsTool } from '../utils/windows-tool'
import { mcpAuth, mcpClient, mcpHttp, mcpStdio } from './mcp-sdk'
import type { StreamableHTTPClientTransport, StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { OAuthClientMissingError, refusedRedirectAdvice, type AdfOAuthClientProvider } from './mcp-http-oauth'
import { hashMcpToolInfo } from './mcp-tool-sync'
import { ComputeUnavailableError } from './mcp-container-ready'

/**
 * Connect-time OAuth provider factory. Given an http server config with
 * `oauth: true`, returns a store-backed OAuthClientProvider that silently
 * attaches the stored bearer token and refreshes it on 401 — it does NOT run
 * the interactive browser flow (that is the Settings sign-in / IPC test path).
 * Returns undefined when the server isn't oauth or no token store applies.
 */
export type McpOAuthProviderFactory = (cfg: McpServerConfig) => AdfOAuthClientProvider | undefined

const MAX_LOG_ENTRIES = 500
const MAX_RETRIES = 3
const INITIAL_BACKOFF_MS = 2000
/** How long a restarted server must stay connected before it gets its restarts back. */
const STABLE_CONNECTION_MS = 60_000
// 20s default — npx/uvx packages are pre-warmed/cached at install time, so a
// healthy server should connect fast.  Slow setups (cold first-run downloads)
// can raise it via ADF_MCP_CONNECT_TIMEOUT_MS.
const CONNECTION_TIMEOUT_MS = (() => {
  const raw = Number(process.env.ADF_MCP_CONNECT_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 20_000
})()

/**
 * The attempts after a first one that failed. Cold npx/uvx first-run installs
 * (60-90s under a Defender scan) need longer than the 20s fast default. An
 * explicit ADF_MCP_CONNECT_TIMEOUT_MS override is a floor for every attempt.
 */
const CONNECT_RETRIES = [
  { waitMs: INITIAL_BACKOFF_MS, timeoutMs: CONNECTION_TIMEOUT_MS },
  { waitMs: INITIAL_BACKOFF_MS, timeoutMs: Math.max(60_000, CONNECTION_TIMEOUT_MS) },
  { waitMs: 2 * INITIAL_BACKOFF_MS, timeoutMs: Math.max(120_000, CONNECTION_TIMEOUT_MS) },
]

const HEALTH_CHECK_INTERVAL_MS = 60_000
const TOOL_CALL_TIMEOUT_MS = 60_000
/** How long a closing stdio server gets to exit on stdin EOF before its process tree is killed (the SDK waits as long). */
const CLOSE_GRACE_MS = 2000

export interface McpConnectOptions {
  /** Pre-built transport (e.g. PodmanStdioTransport for container execution).
   *  When provided, the manager skips StdioClientTransport creation and uses
   *  this transport instead.  Everything else (health checks, auto-restart,
   *  tool discovery) works identically. */
  externalTransport?: Transport
  /** Where the server's cwd lives, for recovering images it saved but only
   *  linked in a result. Defaults to the host scratch dir; container
   *  transports must supply a reader that goes through podman. */
  linkedFileReader?: McpLinkedFileReader
  /**
   * Stops this connect: an attempt in flight closes the client and transport
   * it opened (the server process with them) at once instead of when its
   * connect settles, and no retry follows. The caller can tie it to
   * registration-test cancellation or the owning runtime's lifetime.
   */
  signal?: AbortSignal
  /**
   * Host servers: asked right before every start of the process, retries and
   * automatic restarts included. A reason means it may no longer run there:
   * nothing starts, and the reason is the server's error.
   */
  hostStartProblem?: () => string | null
  /** Throws when the setup changed since config and options were made of it: that attempt fails, and the next one uses the new. */
  checkCurrent?: () => void
  /** The server runs on the host by its own approval: a revoke stops it (stopRevokedServers). */
  byApproval?: boolean
  /** Host servers: makes the working folder of each start. Default: the agent's scratch folder. */
  createCwd?: () => string
  /** Return on the first failure, keeping the normal retries in the background. */
  backgroundRetry?: boolean
  /** The error when an OAuth sign-in is needed, for a server that isn't in Settings. */
  signInMessage?: string
  /**
   * Every start but connect()'s first goes through this (a retry, an automatic
   * restart, a start for a call): it makes config and options anew from what
   * the owner and the agent have set by now, and passes them to `attempt`. It
   * throws when the server may not start, with the reason. Default: as before.
   */
  again?: (attempt: McpAttempt) => Promise<McpToolInfo[] | null>
}

type McpAttempt = (config: McpServerConfig, options: McpConnectOptions) => Promise<McpToolInfo[] | null>

interface McpManagedServer {
  config: McpServerConfig
  client: Client | null
  transport: Transport | null
  status: McpServerStatus
  error?: string
  tools: McpToolInfo[]
  logs: McpServerLogEntry[]
  restartCount: number
  connectedAt?: number
  /** Version the server reported in the MCP initialize handshake (serverInfo.version). */
  serverVersion?: string
  healthCheckTimer?: ReturnType<typeof setInterval>
  /** Ends the wait before a retry or restart. */
  endWait?: () => void
  /** Forgives earlier restarts once the connection has lasted STABLE_CONNECTION_MS. */
  stableTimer?: ReturnType<typeof setTimeout>
  /** Ends the pending handshake or discovery, and waits for its transport to close. */
  cancelAttempt?: () => Promise<void>
  disconnecting?: boolean
  /** Whether the server should auto-restart on unexpected disconnection */
  autoRestart: boolean
  /** Preserved connect options for auto-restart with external transport. */
  connectOptions?: McpConnectOptions
}

/** The steps of a server's start that still run, and what ends the wait for them. */
interface StartInProgress {
  steps: number
  settled: Promise<void>
  settle: () => void
}

export interface McpClientManagerEvents {
  'status-changed': (name: string, status: McpServerStatus, error?: string) => void
  'tools-discovered': (name: string, tools: McpToolInfo[]) => void
  'log': (name: string, entry: McpServerLogEntry) => void
}

/** What is missing to start a server, or null. A container's transport has its command built in. */
function incompleteConfig({ name, transport, command, url }: McpServerConfig, options?: McpConnectOptions): string | null {
  if (options?.externalTransport) return null
  if (transport === 'stdio') return command ? null : `No command to start "${name}"`
  if (transport === 'http') return url ? null : `No URL for "${name}"`
  return `Unsupported transport "${String(transport)}"`
}

/**
 * Full process supervisor for MCP servers.
 *
 * Features:
 * - Auto-restart with exponential backoff (up to 3 times; then a tool call starts it)
 * - Per-server status tracking
 * - Ring buffer log capture (500 entries per server)
 * - Health check via periodic listTools()
 * - Event emitter for status changes
 */
export class McpClientManager extends EventEmitter {
  private servers = new Map<string, McpManagedServer>()
  private disconnectEpoch = 0
  private scratchDir: string | undefined
  /** Server name → why it is not on the host, though it asks for it. */
  private hostDenials = new Map<string, string>()
  /** Server name → its start in progress, from the first step until it is connected or the last retry ended (see settled). */
  private starting = new Map<string, StartInProgress>()

  constructor(
    scratchDir?: string,
    private readonly oauthProviderFactory?: McpOAuthProviderFactory,
  ) {
    super()
    this.scratchDir = scratchDir
  }

  /**
   * Seam for the HTTP transport construction. Extracted so tests can assert
   * the options passed (e.g. that an `authProvider` reaches the transport)
   * without going through the SDK's CJS require shim.
   */
  protected createHttpTransport(
    url: URL,
    opts: StreamableHTTPClientTransportOptions | undefined,
  ): StreamableHTTPClientTransport {
    const { StreamableHTTPClientTransport } = mcpHttp()
    return new StreamableHTTPClientTransport(url, opts)
  }

  // Type-safe event emitter overrides
  override on<K extends keyof McpClientManagerEvents>(event: K, listener: McpClientManagerEvents[K]): this {
    return super.on(event, listener)
  }
  override emit<K extends keyof McpClientManagerEvents>(event: K, ...args: Parameters<McpClientManagerEvents[K]>): boolean {
    return super.emit(event, ...args)
  }

  /**
   * Connect to an MCP server, discover tools, and return them.
   * The server is then managed with auto-restart and health checks.
   * Returns null on failure (graceful degradation), after one quick retry or,
   * with `backgroundRetry`, at once. More retries follow: settled() waits for
   * them, and 'status-changed'/'tools-discovered' announce a late success.
   */
  async connect(serverConfig: McpServerConfig, options?: McpConnectOptions): Promise<McpToolInfo[] | null> {
    if (options?.signal?.aborted) return null
    // Refused before any attempt: recorded as the server's error state, so
    // the status and its reason reach clients, not only the console.
    const incomplete = incompleteConfig(serverConfig, options)
    if (incomplete) {
      console.warn(`[MCP] ${incomplete}`)
      this.markFailed(serverConfig, incomplete)
      return null
    }

    // A cleanup may start while this replacement is waiting for an older
    // connection to close. It also belongs to the generation being stopped.
    const epoch = this.disconnectEpoch
    // Known until it reports its tools anew: a call to one waits for this start, or starts it again.
    const tools = this.servers.get(serverConfig.name)?.tools ?? []
    // Nothing runs yet, so there is no stop to announce.
    if (this.awaitsFirstCall(serverConfig.name)) this.servers.delete(serverConfig.name)
    while (this.servers.has(serverConfig.name)) {
      await this.disconnect(serverConfig.name)
      if (options?.signal?.aborted || epoch !== this.disconnectEpoch) return null
    }

    const managed: McpManagedServer = {
      config: serverConfig,
      client: null,
      transport: null,
      status: 'connecting',
      tools,
      logs: [],
      restartCount: 0,
      autoRestart: true,
      connectOptions: options
    }
    this.servers.set(serverConfig.name, managed)
    this.emitStatusChange(managed)
    const mode = options?.externalTransport ? ' (container)' : serverConfig.transport === 'http' ? ' (http)' : ''
    const target = serverConfig.transport === 'http'
      ? `url: ${shownMcpUrl(serverConfig.url)}`
      : `command: ${serverConfig.command ?? '(none)'}, args: ${JSON.stringify(serverConfig.args ?? [])}`
    this.addLog(managed, 'system', `Connecting to "${serverConfig.name}"${mode} — ${target}`)

    // A server that needs a second attempt (transient bind/warm-up failure)
    // still starts with its tools instead of flapping error→connected.
    const answerAfter = options?.backgroundRetry ? 1 : 2
    return new Promise((resolve, reject) => {
      const first = this.attemptConnection(managed, CONNECTION_TIMEOUT_MS)
      const connected = this.connectWithRetries(managed, first, CONNECT_RETRIES, (failures) => { if (failures === answerAfter) resolve(null) })
      this.trackStart(serverConfig.name, connected).then(resolve, reject)
    })
  }

  /** `work` starts the server, or is a part of that: settled() waits for it too. Returns `work`. */
  trackStart<T>(serverName: string, work: Promise<T>): Promise<T> {
    const start = this.starting.get(serverName) ?? this.beginStart(serverName)
    start.steps++
    const ended = (): void => { if (--start.steps === 0) start.settle() }
    work.then(ended, ended)
    return work
  }

  private beginStart(serverName: string): StartInProgress {
    let resolve!: () => void
    const start: StartInProgress = {
      steps: 0,
      settled: new Promise<void>((done) => { resolve = done }),
      settle: () => {
        if (this.starting.get(serverName) === start) this.starting.delete(serverName)
        resolve()
      },
    }
    this.starting.set(serverName, start)
    return start
  }

  /** Resolves once the server is connected, or no start of it is in progress. */
  async settled(serverName: string): Promise<void> {
    while (this.starting.has(serverName)) await this.starting.get(serverName)!.settled
  }

  /** Attempts until the server is connected, no longer wanted or allowed, or `retries` are used up. */
  private async connectWithRetries(
    managed: McpManagedServer,
    first: Promise<McpToolInfo[] | null>,
    retries: typeof CONNECT_RETRIES,
    onFailure?: (failures: number) => void,
  ): Promise<McpToolInfo[] | null> {
    let tools: McpToolInfo[] | null = null
    try {
      tools = await first
      for (const [i, { waitMs, timeoutMs }] of retries.entries()) {
        if (tools || !this.isWanted(managed)) break
        onFailure?.(i + 1)
        this.addLog(managed, 'system', `Retrying in ${waitMs / 1000}s (retry ${i + 1}/${retries.length}, ${timeoutMs / 1000}s timeout)...`)
        if (!(await this.wait(managed, waitMs))) break
        tools = await this.startAgain(managed, timeoutMs)
      }
    } catch (error) {
      // It may not start as things are: only a call asks again.
      if (this.isWanted(managed)) this.recordFailure(managed, error)
    }
    if (tools) this.startHealthCheck(managed)
    else if (this.isWanted(managed)) console.warn(`[MCP] Failed to connect to "${managed.config.name}" (set ADF_MCP_CONNECT_TIMEOUT_MS to raise the connect timeout): ${managed.error}`)
    return tools
  }

  /** One attempt with the server as it is set up now (McpConnectOptions.again). */
  private async startAgain(managed: McpManagedServer, timeoutMs = CONNECTION_TIMEOUT_MS): Promise<McpToolInfo[] | null> {
    const attempt: McpAttempt = async (config, options) => {
      if (!this.isWanted(managed)) return null
      const incomplete = incompleteConfig(config, options)
      if (incomplete) throw new Error(incomplete)
      managed.config = config
      managed.connectOptions = options
      return this.attemptConnection(managed, timeoutMs)
    }
    const options = managed.connectOptions ?? {}
    return options.again ? options.again(attempt) : attempt(managed.config, options)
  }

  /** The server is not running, and why. */
  private recordFailure(managed: McpManagedServer, error: unknown): void {
    managed.status = error instanceof ComputeUnavailableError ? 'needs_compute' : error instanceof McpAccessError ? 'needs_approval' : 'error'
    managed.error = error instanceof Error ? error.message : String(error)
    managed.client = null
    managed.transport = null
    managed.serverVersion = undefined
    this.addLog(managed, 'system', managed.error)
    this.emitStatusChange(managed)
  }

  /** Not disconnected, replaced, cancelled or stopped for good: it may be started and restarted. */
  private isWanted(managed: McpManagedServer): boolean {
    return this.servers.get(managed.config.name) === managed && managed.autoRestart && !managed.connectOptions?.signal?.aborted
  }

  /** Wait before a start. False when the server is not wanted any more; closing it ends the wait. */
  private async wait(managed: McpManagedServer, ms: number): Promise<boolean> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      // Never holds the process open.
      timer.unref?.()
      managed.endWait = () => { clearTimeout(timer); resolve() }
    })
    managed.endWait = undefined
    return this.isWanted(managed)
  }

  /**
   * Single connection attempt. The managed entry may be disconnected or
   * replaced while this attempt is awaiting (connect can take up to 120s) —
   * after every await the attempt re-checks that it still owns the map entry;
   * a stale attempt closes what it opened and abandons silently, never
   * mutating the map or emitting.
   */
  private async attemptConnection(managed: McpManagedServer, timeoutMs: number): Promise<McpToolInfo[] | null> {
    let client: Client | null = null
    let transport: Transport | null = null
    const signal = managed.connectOptions?.signal
    let wasCancelled = false
    const isStale = () => wasCancelled || !this.isWanted(managed)
    let finishCancellation!: () => void
    const cancelled = new Promise<null>((resolve) => { finishCancellation = () => resolve(null) })
    let finishAttempt!: () => void
    const finished = new Promise<void>((resolve) => { finishAttempt = resolve })
    let cleanup: Promise<void> | undefined
    const closeAttempt = (): Promise<void> => cleanup ??= this.abandonAttempt(client, transport)
    const cancelAttempt = (): Promise<void> => {
      wasCancelled = true
      finishCancellation()
      void closeAttempt()
      return finished
    }
    const onAbort = (): void => {
      this.addLog(managed, 'system', 'Connect cancelled — closing the server it started')
      void cancelAttempt()
    }
    const releaseAttempt = () => {
      if (managed.cancelAttempt === cancelAttempt) managed.cancelAttempt = undefined
      signal?.removeEventListener('abort', onAbort)
    }
    if (isStale()) return null
    managed.cancelAttempt = cancelAttempt
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      managed.status = 'connecting'
      this.emitStatusChange(managed)
      if (isStale()) return null
      managed.connectOptions?.checkCurrent?.()

      if (managed.connectOptions?.externalTransport) {
        // Use pre-built transport (e.g. PodmanStdioTransport for container execution)
        transport = managed.connectOptions.externalTransport
      } else if (managed.config.transport === 'http') {
        const problem = mcpUrlProblem(managed.config.url)
        if (problem) {
          managed.autoRestart = false
          this.recordFailure(managed, problem)
          return null
        }
        // OAuth (browser sign-in) and a static bearer are mutually exclusive as
        // the ACTIVE transport auth. When oauth is active the transport attaches
        // Authorization from the stored tokens (and refreshes them transparently
        // on 401), so we must NOT also send a static Authorization header — that
        // would double-auth and risk leaking a stale token. Any OTHER non-auth
        // headers the server declares (static config.headers and header_env
        // custom headers, e.g. an API-version/account/org header) are still
        // required, so we strip only Authorization and keep the rest.
        const authProvider = managed.config.oauth
          ? this.oauthProviderFactory?.(managed.config)
          : undefined
        const headers = resolveMcpRequestHeaders(managed.config)
        if (authProvider) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'authorization') delete headers[key]
          }
        }
        transport = this.createHttpTransport(new URL(managed.config.url!), {
          ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
          ...(authProvider ? { authProvider } : {}),
          // Every request (OAuth discovery included) connects only to an
          // address the egress guard checked: LAN and link-local servers
          // stay reachable, cloud metadata and the daemon control API do not,
          // and a DNS answer that changes to one of them is refused (W4-B).
          fetch: mcpHttpFetch(),
          // The fetch above decides about redirects, not the SDK (pinnedFetch).
          redirectPolicy: 'follow',
        })
      } else {
        // Default: spawn directly on host via StdioClientTransport
        const problem = managed.connectOptions?.hostStartProblem?.()
        if (problem) {
          managed.autoRestart = false
          this.hostDenials.set(managed.config.name, problem)
          this.recordFailure(managed, problem)
          return null
        }
        const expandHome = (p: string) => p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
        const command = expandHome(managed.config.command!)
        const args = managed.config.args?.map(expandHome)

        const { StdioClientTransport } = mcpStdio()
        const env = inheritableEnv()
        transport = new StdioClientTransport({
          command,
          args,
          // Never the runtime's own secrets (daemon token, owner passphrase): utils/child-env.ts.
          // ELECTRON_RUN_AS_NODE only for Studio's executable running a server
          // file it ships (bundled-mcp-servers.ts) — decided from the command
          // line, never settable through config env.
          env: bundledMcpSpawnEnv(command, args, env, managed.config.env ?? {})
            ?? { ...env, ...filterBlockedEnv(managed.config.env ?? {}) },
          stderr: 'pipe',
          cwd: managed.connectOptions?.createCwd?.() ?? this.scratchDir
        })
      }

      // Capture stderr output (works for both StdioClientTransport and
      // PodmanStdioTransport — both expose a .stderr stream)
      const stderrStream = (transport as { stderr?: import('stream').Stream }).stderr
      if (stderrStream) {
        stderrStream.on('data', (chunk: Buffer) => {
          const lines = chunk.toString().split('\n').filter(Boolean)
          for (const line of lines) {
            this.addLog(managed, 'stderr', line)
          }
        })
      }

      const { Client } = mcpClient()
      client = new Client({
        name: 'adf-app',
        version: '0.1.0'
      })

      const initialized = await withDeadline(Promise.race([client.connect(transport), cancelled]), timeoutMs)
      if (initialized.timedOut) throw new Error(`Connection timeout (${timeoutMs / 1000}s) — set ADF_MCP_CONNECT_TIMEOUT_MS to raise`)
      if (initialized.value === null || isStale()) {
        await closeAttempt()
        return null
      }

      // Bound discovery too. A server can finish initialize and never
      // answer tools/list, occupying a fleet slot for the SDK default (60s).
      const listOptions = managed.connectOptions?.backgroundRetry ? { timeout: timeoutMs } : undefined
      const result = await Promise.race([client.listTools(undefined, listOptions), cancelled])

      if (!result || isStale()) {
        await closeAttempt()
        return null
      }

      const tools: McpToolInfo[] = (result.tools ?? []).map((t) => ({
        name: t.name,
        // Omitted, not undefined: the list must equal the one stored as JSON.
        ...(t.description !== undefined ? { description: t.description } : {}),
        input_schema: (t.inputSchema ?? {}) as Record<string, unknown>
      }))

      // Transfer ownership before emitting: a listener can disconnect
      // synchronously and should close the published connection only once.
      releaseAttempt()
      managed.client = client
      managed.transport = transport
      managed.status = 'connected'
      managed.tools = tools
      managed.error = undefined
      managed.connectedAt = Date.now()
      // serverInfo from the initialize handshake — the truthful version for
      // servers whose registration has no resolvable package version.
      const reportedVersion = client.getServerVersion?.()?.version
      managed.serverVersion = typeof reportedVersion === 'string' && reportedVersion.length ? reportedVersion : undefined
      this.emitStatusChange(managed)
      this.addLog(managed, 'system', `Connected, discovered ${tools.length} tools`)
      if (managed.restartCount > 0) {
        managed.stableTimer = setTimeout(() => {
          managed.stableTimer = undefined
          managed.restartCount = 0
        }, STABLE_CONNECTION_MS)
        managed.stableTimer.unref?.()
      }
      this.safeEmit('tools-discovered', managed.config.name, tools)
      this.starting.get(managed.config.name)?.settle()

      // Listen for unexpected disconnection
      client.onclose = () => {
        if (managed.status === 'connected' && managed.autoRestart) {
          this.addLog(managed, 'system', 'Connection lost unexpectedly')
          this.clearStableTimer(managed)
          managed.client = null
          managed.transport = null
          managed.status = 'error'
          managed.error = 'Connection lost'
          this.emitStatusChange(managed)
          this.trackStart(managed.config.name, this.autoRestart(managed)).catch((err) =>
            console.error(`[MCP] Auto-restart error for "${managed.config.name}":`, err)
          )
        }
      }

      console.log(`[MCP] Connected to "${managed.config.name}", discovered ${tools.length} tools`)
      return tools
    } catch (error) {
      // Clean up failed attempt — close both client and transport to prevent orphan processes
      await closeAttempt()

      // Disconnected/replaced mid-attempt: the entry is gone — no status
      // mutation, no retry scheduling, no events for a disposed server.
      if (isStale()) return null

      // http + oauth: an authorization failure is NOT a transient error. The
      // token is missing/expired/locked and only an interactive
      // sign-in fixes it — so surface a distinct, terminal status and stop
      // retrying (autoRestart); a manual mcp_restart re-arms after the user
      // signs in.
      const isOAuthHttp = managed.config.transport === 'http' && managed.config.oauth === true
      // The owner's OAuth client is not stored or was rejected, or the server
      // redirects to another address: no retry fixes that, and the tokens are
      // not what failed.
      const ownerMustAct = isOAuthHttp && error instanceof OAuthClientMissingError ? error.message
        : error instanceof RedirectRefusedError ? refusedRedirectAdvice(error, managed.config.url!)
          : undefined
      if (ownerMustAct) {
        managed.autoRestart = false
        this.recordFailure(managed, ownerMustAct)
        return null
      }
      if (isOAuthHttp && (error instanceof mcpAuth().UnauthorizedError ||
        (error instanceof Error && /\bunauthorized\b|\b401\b/i.test(error.message)))) {
        // Self-heal: the stored token was rejected by the server. auth() cannot
        // know a token is server-invalid (revoked/insufficient/wrong-audience)
        // if it hasn't expired by its own clock — it would return that same dead
        // token on every retry, wedging the server permanently. Drop the tokens
        // (keep the DCR client registration) so the next connect re-runs the
        // interactive sign-in instead of re-attaching the rejected token.
        try {
          await Promise.race([this.oauthProviderFactory?.(managed.config)?.invalidateCredentials?.('tokens'), cancelled])
        } catch { /* best-effort; a locked/absent store just means nothing to clear */ }
        if (isStale()) return null
        managed.autoRestart = false
        managed.status = 'error'
        const signInMessage = managed.connectOptions?.signInMessage
        managed.error = signInMessage ?? 'Authorization required — sign in from Settings'
        managed.client = null
        managed.transport = null
        managed.serverVersion = undefined
        // Never log the token/URL query — just the actionable next step.
        this.addLog(managed, 'system', signInMessage ?? 'Authorization required — sign in from ADF Studio → Settings, then reconnect.')
        this.emitStatusChange(managed)
        return null
      }

      this.addLog(managed, 'system', 'Connection attempt failed')
      this.recordFailure(managed, error)
      return null
    } finally {
      releaseAttempt()
      finishAttempt()
    }
  }

  /**
   * Close a client/transport pair from a failed or stale attempt without
   * touching managed state.  Prevents orphaned MCP child processes.
   */
  private async abandonAttempt(
    client: Client | null,
    transport: McpManagedServer['transport']
  ): Promise<void> {
    // E3: the attempt is abandoned, so on Windows its process tree goes
    // first, while the shim is still alive. Read after client.close() the
    // transport no longer has its process (closing the client closes it), and
    // once close() has killed the cmd.exe shim of an npx/uvx server, a
    // `taskkill /T` of the dead shim no longer reaches the real server.
    const child = this.stdioTransportChild(transport)
    const exitedBeforeClose = child != null && (child.exitCode !== null || child.signalCode !== null)
    if (!exitedBeforeClose) await this.sweepPidTreeNow(this.stdioTransportPid(transport))
    if (client) {
      client.onclose = () => {}
      await withDeadline(Promise.resolve().then(() => client.close()).catch(() => {}), 4000)
    }
    if (transport) {
      await withDeadline(Promise.resolve().then(() => transport.close()).catch(() => {}), 1000)
    }
  }

  /** sweepPidTree, awaited (bounded): taskkill /T has run when it resolves. */
  private sweepPidTreeNow(pid: number | null): Promise<void> {
    if (pid == null || process.platform !== 'win32') return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000)
      timer.unref?.()
      try {
        execFile(windowsTool('taskkill'), ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => { clearTimeout(timer); resolve() })
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  private clearStableTimer(managed: McpManagedServer): void {
    clearTimeout(managed.stableTimer)
    managed.stableTimer = undefined
  }

  /**
   * Restart after unexpected disconnection. The count is kept over a
   * successful reconnect: a server that connects and then exits would
   * otherwise restart forever (see stableTimer). Once it is used up, only a
   * tool call starts the server (startForCall).
   */
  private async autoRestart(managed: McpManagedServer): Promise<void> {
    if (managed.restartCount >= MAX_RETRIES) {
      this.addLog(managed, 'system', `Max restart attempts (${MAX_RETRIES}) reached, giving up until it is called`)
      managed.error = `Connection lost again after ${MAX_RETRIES} restarts. The next call to one of its tools starts it again, and so does a restart.`
      this.emitStatusChange(managed)
      return
    }

    managed.restartCount++
    const backoff = INITIAL_BACKOFF_MS * Math.pow(2, managed.restartCount - 1)
    this.addLog(managed, 'system', `Auto-restart ${managed.restartCount}/${MAX_RETRIES} in ${backoff / 1000}s...`)
    if (await this.wait(managed, backoff)) await this.connectWithRetries(managed, this.startAgain(managed), CONNECT_RETRIES.slice(1))
  }

  /**
   * Start periodic health checks for a connected server.
   */
  private startHealthCheck(managed: McpManagedServer): void {
    if (this.servers.get(managed.config.name) !== managed || managed.status !== 'connected' || !managed.client || !managed.autoRestart) return
    this.stopHealthCheck(managed)
    managed.healthCheckTimer = setInterval(async () => {
      if (managed.status !== 'connected' || !managed.client) return
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Health check timeout (10s)')), 10_000)
          managed.client!.ping().then(
            () => { clearTimeout(timer); resolve() },
            (err: unknown) => { clearTimeout(timer); reject(err) }
          )
        })
      } catch (error) {
        this.addLog(managed, 'system', `Health check failed: ${String(error)}`)
        // Don't auto-restart here — the onclose handler will fire
      }
    }, HEALTH_CHECK_INTERVAL_MS)
    // Never let a health-check timer hold the process open during shutdown
    managed.healthCheckTimer.unref?.()
  }

  private stopHealthCheck(managed: McpManagedServer): void {
    if (managed.healthCheckTimer) {
      clearInterval(managed.healthCheckTimer)
      managed.healthCheckTimer = undefined
    }
  }

  /**
   * Take a server on without starting it: the first call to one of its tools
   * does, through `options.again`. `config.available_tools` are the ones the
   * model is offered meanwhile. The status is `stopped`, not announced:
   * nothing changed.
   */
  holdUntilCalled(config: McpServerConfig, options: McpConnectOptions & Required<Pick<McpConnectOptions, 'again'>>): void {
    const tools = config.available_tools ?? []
    const managed: McpManagedServer = { config, client: null, transport: null, status: 'stopped', tools, logs: [], restartCount: 0, autoRestart: true, connectOptions: options }
    this.servers.set(config.name, managed)
    this.addLog(managed, 'system', `Starts with the first call to one of its ${tools.length} tools`)
  }

  /** The server has not been needed yet: no process, and nothing wrong with it. */
  awaitsFirstCall(serverName: string): boolean {
    return this.servers.get(serverName)?.status === 'stopped'
  }

  /** Not so when it was removed, or stopped for good (a sign-in or an approval is missing): callTool says that. */
  private startsOnCall(name: string): boolean {
    const managed = this.servers.get(name)
    return !!managed && this.isWanted(managed)
  }

  /**
   * Wait for the start in progress, or start a server that is held or was
   * given up, up to the call's timeout or its interrupt. Neither stops the
   * start: other calls may wait for it. Returns why the call cannot run, or null.
   */
  private async startForCall(name: string, offered: McpToolInfo, signal?: AbortSignal): Promise<string | null> {
    const interrupted = `MCP tool call failed: interrupted before "${name}" had started`
    if (signal?.aborted) return interrupted
    const before = this.servers.get(name)
    if (!before || !(this.starting.has(name) || this.startsOnCall(name))) return null
    const timeoutMs = before.config.tool_call_timeout_ms ?? TOOL_CALL_TIMEOUT_MS
    if (!this.starting.has(name)) {
      // One attempt for a server that was given up: its restarts are used up.
      const retries = this.awaitsFirstCall(name) ? CONNECT_RETRIES : []
      void this.trackStart(name, this.connectWithRetries(before, this.startAgain(before), retries))
    }
    let onAbort!: () => void
    const aborted = new Promise<void>((resolve) => { onAbort = resolve })
    signal?.addEventListener('abort', onAbort, { once: true })
    const { timedOut } = await withDeadline(Promise.race([this.settled(name), aborted]), timeoutMs)
    signal?.removeEventListener('abort', onAbort)
    if (signal?.aborted) return interrupted

    const managed = this.servers.get(name)
    if (managed?.status !== 'connected') {
      if (!this.startsOnCall(name)) return null
      if (timedOut) return `MCP server "${name}" has not started after ${timeoutMs / 1000}s. It is still starting: call the tool again.`
      return `MCP server "${name}" could not be started${managed?.error ? `: ${managed.error.replace(/\.$/, '')}` : ''}. The next call tries again.`
    }
    // The call was made (and approved) for the tool as it was offered.
    const current = managed.tools.find((t) => t.name === offered.name)
    if (!current) return `MCP server "${name}" no longer has the tool "${offered.name}". The call was not run.`
    if (hashMcpToolInfo(offered) !== hashMcpToolInfo(current)) {
      return `MCP server "${name}" changed the tool "${offered.name}" since its tools were last read. The call was not run, and the tool stays off until your principal has reviewed it.`
    }
    return null
  }

  /**
   * Call a tool on an MCP server. When the server is not running, a call to a
   * tool it is known to have starts it, or waits for its start.
   */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal } = {}
  ): Promise<{ content: string; isError: boolean }> {
    const known = this.isConnected(serverName) ? undefined
      : this.servers.get(serverName)?.tools.find((t) => t.name === toolName)
    if (known) {
      const problem = await this.startForCall(serverName, known, opts.signal)
      if (problem) return { content: problem, isError: true }
    }
    const managed = this.servers.get(serverName)
    if (!managed?.client || managed.status !== 'connected') {
      const status = managed?.status ?? 'unknown'
      const reason = managed?.error ? `: ${managed.error}` : ''
      return { content: `MCP server "${serverName}" is not connected (status: ${status}${reason}). The server may have crashed or failed to start.`, isError: true }
    }

    const argsStr = JSON.stringify(args)
    this.addLog(managed, 'system', `→ ${toolName}(${argsStr.length > 200 ? argsStr.slice(0, 200) + '...' : argsStr})`)

    try {
      const timeout = managed.config.tool_call_timeout_ms ?? TOOL_CALL_TIMEOUT_MS
      const result = await managed.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout, resetTimeoutOnProgress: true, ...(opts.signal ? { signal: opts.signal } : {}) }
      )

      // Extract all MCP content block types
      const contentBlocks = result.content as Array<Record<string, unknown>>
      const textParts: string[] = []
      const images: Array<{ data: string; mimeType: string }> = []
      const audio: Array<{ data: string; mimeType: string }> = []
      const resources: Array<{ data: string; mimeType: string; uri: string }> = []

      for (const block of contentBlocks) {
        switch (block.type) {
          case 'text':
            if (block.text) textParts.push(block.text as string)
            break
          case 'image':
            if (block.data && block.mimeType) {
              images.push({ data: block.data as string, mimeType: block.mimeType as string })
            }
            break
          case 'audio':
            if (block.data && block.mimeType) {
              audio.push({ data: block.data as string, mimeType: block.mimeType as string })
            }
            break
          case 'resource': {
            // Embedded resource — extract text content or preserve blob data
            const res = block.resource as Record<string, unknown> | undefined
            if (res?.text) {
              textParts.push(`[Resource ${res.uri ?? ''}]\n${res.text}`)
            } else if (res?.blob) {
              resources.push({
                data: res.blob as string,
                mimeType: (res.mimeType ?? 'application/octet-stream') as string,
                uri: (res.uri ?? '') as string
              })
            }
            break
          }
          case 'resource_link': {
            const name = block.name as string ?? block.uri
            const desc = block.description ? ` — ${block.description}` : ''
            textParts.push(`[Resource link: ${name}${desc} (${block.uri})]`)
            break
          }
          default:
            // Don't silently drop unknown types — include as text note
            textParts.push(`[Unsupported content type: ${block.type}]`)
            break
        }
      }

      // Recover images the server saved to its cwd but only linked
      // (e.g. Playwright screenshots taken with a filename attach no image block).
      if (images.length === 0 && textParts.length > 0) {
        const reader = managed.connectOptions?.linkedFileReader
          ?? (this.scratchDir ? hostLinkedFileReader(this.scratchDir) : null)
        if (reader) {
          const recovered = await loadLinkedImages(textParts.join('\n'), reader)
          images.push(...recovered.images)
          textParts.push(...recovered.notes)
        }
      }

      const isError = result.isError === true
      const hasMedia = images.length > 0 || audio.length > 0 || resources.length > 0
      const mediaSuffix = [
        images.length > 0 ? `${images.length} image(s)` : '',
        audio.length > 0 ? `${audio.length} audio` : '',
        resources.length > 0 ? `${resources.length} resource(s)` : '',
      ].filter(Boolean).join(', ')
      const logSuffix = hasMedia ? ` [+${mediaSuffix}]` : ''
      const textPreview = textParts.join('\n')
      const preview = textPreview.length > 200 ? textPreview.slice(0, 200) + '...' : textPreview
      this.addLog(managed, isError ? 'stderr' : 'system', `← ${toolName}: ${isError ? '[ERROR] ' : ''}${preview || '(empty)'}${logSuffix}`)

      // When media/resources are present, return structured JSON so downstream
      // consumers (code/shell) can access the raw base64 data.  The executor
      // strips the binary data for the LLM loop and shows text summaries instead.
      let content: string
      if (hasMedia) {
        const structured: Record<string, unknown> = { text: textParts.join('\n') }
        if (images.length > 0) structured.images = images
        if (audio.length > 0) structured.audio = audio
        if (resources.length > 0) structured.resources = resources
        content = JSON.stringify(structured)
      } else {
        content = textParts.join('\n') || '(empty response)'
      }

      return { content, isError }
    } catch (error) {
      const errorMsg = `MCP tool call failed: ${String(error)}`
      this.addLog(managed, 'stderr', `← ${toolName}: ${errorMsg}`)
      return { content: errorMsg, isError: true }
    }
  }

  /**
   * Disconnect a specific server. Times out after 5s to avoid hanging.
   */
  async disconnect(serverName: string): Promise<void> {
    const managed = this.servers.get(serverName)
    if (managed) {
      await this.stop(managed)
      if (this.servers.get(serverName) !== managed) return
      managed.status = 'stopped'
      this.emitStatusChange(managed)
      this.addLog(managed, 'system', 'Disconnected')
      this.servers.delete(serverName)
    }
  }

  private stop(managed: McpManagedServer): Promise<void> {
    managed.disconnecting = true
    managed.autoRestart = false
    this.stopHealthCheck(managed)
    return this.closeConnection(managed)
  }

  /**
   * End what runs or starts under this name, for a restart. Its tools stay
   * known, so that a call waits for the start that follows (trackStart).
   */
  async endForRestart(serverName: string): Promise<void> {
    const old = this.servers.get(serverName)
    if (!old) return
    const ended = this.stop(old)
    const { config, tools, logs } = old
    // A disconnect meanwhile waits for the old process too.
    const next: McpManagedServer = { config, client: null, transport: null, status: 'stopped', tools, logs, restartCount: 0, autoRestart: false, cancelAttempt: () => ended }
    this.servers.set(serverName, next)
    if (old.status !== 'stopped') this.emitStatusChange(next)
    await ended
  }

  /**
   * Disconnect all servers. Called on agent stop.
   */
  async disconnectAll(): Promise<void> {
    this.disconnectEpoch++
    const names = Array.from(this.servers.keys())
    await Promise.allSettled(names.map((name) => this.disconnect(name)))
  }

  /** Why a server that asks for the host does not run there, for its status; null when it does, or does not ask. */
  setHostDenied(name: string, reason: string | null): void {
    if (reason) this.hostDenials.set(name, reason)
    else this.hostDenials.delete(name)
  }

  /**
   * After a change of the owner's approvals: stop every server that runs on
   * the host by an approval that no longer covers it. Its status says why.
   */
  async stopRevokedServers(): Promise<void> {
    await Promise.all([...this.servers.values()].map(async (managed) => {
      const { name } = managed.config
      const problem = managed.connectOptions?.byApproval ? managed.connectOptions.hostStartProblem?.() : null
      if (!problem) return
      await this.disconnect(name)
      // A connect that began meanwhile asked for itself.
      if (this.servers.has(name)) return
      this.hostDenials.set(name, problem)
      this.markFailed(managed.config, `Stopped: ${problem}`)
    }))
  }

  /**
   * Get the state of all managed servers.
   */
  getServerStates(): McpServerState[] {
    return Array.from(this.servers.keys(), (name) => this.getServerState(name)!)
  }

  /**
   * Get the state of a specific server.
   */
  getServerState(name: string): McpServerState | null {
    const managed = this.servers.get(name)
    if (!managed) return null
    return {
      name: managed.config.name,
      status: managed.status,
      error: managed.error,
      ...(this.hostDenials.has(name) ? { hostDenied: this.hostDenials.get(name) } : {}),
      connectedAt: managed.connectedAt,
      restartCount: managed.restartCount,
      toolCount: managed.tools.length,
      logs: [...managed.logs]
    }
  }

  /**
   * Mark a server that could not connect for lack of an OAuth token as
   * waiting for an interactive sign-in. `message` names the recovery path;
   * the status is visible in getServerStates() and the status-changed event.
   * A server not held yet is added in that state; a connected one is left alone.
   */
  markNeedsSignIn(config: McpServerConfig, message: string): void {
    let managed = this.servers.get(config.name)
    if (managed?.status === 'connected') return
    if (!managed) {
      managed = { config, client: null, transport: null, status: 'needs_sign_in', tools: [], logs: [], restartCount: 0, autoRestart: false }
      this.servers.set(config.name, managed)
    }
    managed.status = 'needs_sign_in'
    managed.error = message
    managed.autoRestart = false
    managed.endWait?.()
    this.addLog(managed, 'system', message)
    this.emitStatusChange(managed)
  }

  /**
   * Record a connect that failed before or outside an attempt (a container
   * that is not ready, a missing command) as the server's error state, so it
   * shows in getServerStates() and the status-changed event like any other
   * failure. A server not held yet is added in that state; a connected or
   * connecting one is left alone (its own attempt reports its outcome).
   * `needs_compute` marks a failure because the compute environment is
   * missing (ComputeUnavailableError), which Studio offers to fix, and
   * `needs_approval` one that waits for the owner (McpAccessError).
   */
  markFailed(config: McpServerConfig, error: unknown): void {
    let managed = this.servers.get(config.name)
    if (managed?.status === 'connected' || managed?.status === 'connecting') return
    if (!managed) {
      // Name and transport only: this entry is a status record, never a
      // spawn spec (a restart of it has nothing to start).
      managed = { config: { name: config.name, transport: config.transport }, client: null, transport: null, status: 'error', tools: [], logs: [], restartCount: 0, autoRestart: false }
      this.servers.set(config.name, managed)
    }
    managed.autoRestart = false
    managed.endWait?.()
    this.recordFailure(managed, error)
  }

  /**
   * Version the server reported in the MCP initialize handshake
   * (serverInfo.version), or undefined if not connected / not reported.
   */
  getServerReportedVersion(name: string): string | undefined {
    return this.servers.get(name)?.serverVersion
  }

  /**
   * Get logs for a specific server.
   */
  getServerLogs(name: string): McpServerLogEntry[] {
    return [...(this.servers.get(name)?.logs ?? [])]
  }

  /**
   * Check if a server is connected and healthy.
   */
  isConnected(serverName: string): boolean {
    const managed = this.servers.get(serverName)
    return managed?.status === 'connected' && managed.client !== null
  }

  // --- Internal helpers ---

  private async closeConnection(managed: McpManagedServer): Promise<void> {
    const { client, transport } = managed
    const pending = managed.cancelAttempt?.()
    // Detach the connected pair up front so only one caller closes it.
    // Concurrent callers can share the pending attempt's cleanup.
    managed.client = null
    managed.transport = null
    managed.endWait?.()
    this.clearStableTimer(managed)
    if (!client && !transport) {
      await pending
      return
    }

    // Capture the child pid before close() — the transport drops it afterwards.
    // Also note whether the child had ALREADY exited: Windows recycles pids,
    // so taskkill on the pid of a long-dead child can hit an innocent process.
    const child = this.stdioTransportChild(transport)
    const exitedBeforeClose = child != null && (child.exitCode !== null || child.signalCode !== null)
    const pid = this.stdioTransportPid(transport)

    // E3: on Windows the SDK's close kills only the process it spawned, the
    // cmd.exe shim of an npx/uvx server, and the sweep after close reaches
    // only the dead shim, so a server that ignores stdin EOF was orphaned.
    // Give it the graceful EOF exit first (the SDK's own 2 s), then kill the
    // tree while the shim still links it, as abandonAttempt does.
    let treeHandled = false
    if (process.platform === 'win32' && child && !exitedBeforeClose && pid != null) {
      treeHandled = true
      if (!(await this.endStdinAndWait(child, CLOSE_GRACE_MS))) {
        this.addLog(managed, 'system', `Server did not exit ${CLOSE_GRACE_MS / 1000}s after its input closed — stopping its process tree`)
        await this.sweepPidTreeNow(pid)
      }
    }

    if (client) {
      try {
        client.onclose = () => { /* detached */ }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 4000)
          timer.unref?.()
          client.close().then(
            () => { clearTimeout(timer); resolve() },
            () => { clearTimeout(timer); resolve() }  // resolve on error too — best-effort close
          )
        })
      } catch {
        // Ignore close errors
      }
    }

    // Always close transport independently to prevent orphan child processes
    // (bounded so the ~5s total budget holds even if close() hangs)
    if (transport) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000)
        timer.unref?.()
        Promise.resolve()
          .then(() => transport.close())
          .then(() => { clearTimeout(timer); resolve() }, () => { clearTimeout(timer); resolve() })
      })
    }

    // Runs even when client.close()/transport.close() threw or timed out —
    // but never when the child was already dead before we started closing
    // (pid-reuse hazard: the pid may now belong to an unrelated process).
    if (!exitedBeforeClose && !treeHandled) this.sweepPidTree(pid)
  }

  /** End the child's stdin and wait up to `graceMs` for it to exit; true when it did. */
  private endStdinAndWait(child: import('child_process').ChildProcess, graceMs: number): Promise<boolean> {
    const exited = () => child.exitCode !== null || child.signalCode !== null
    if (exited()) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const done = () => { clearTimeout(timer); child.off('exit', done); resolve(exited()) }
      const timer = setTimeout(done, graceMs)
      timer.unref?.()
      child.once('exit', done)
      try { child.stdin?.end() } catch { /* already closed */ }
    })
  }

  /** Pid of the child spawned by our own StdioClientTransport, else null. */
  private stdioTransportPid(transport: McpManagedServer['transport']): number | null {
    if (!transport || !(transport instanceof mcpStdio().StdioClientTransport)) return null
    const pid = (transport as { pid?: number | null }).pid
    return typeof pid === 'number' && pid > 0 ? pid : null
  }

  /**
   * The real ChildProcess behind our own StdioClientTransport, else null.
   * The SDK clears _process on 'close', so a non-null result with a set
   * exitCode/signalCode means the process exited but its stdio is still held
   * open (typically by a grandchild that inherited the pipes — the exact
   * shim-orphan case) — the window where its pid may already be recycled.
   */
  private stdioTransportChild(transport: McpManagedServer['transport']): import('child_process').ChildProcess | null {
    if (!transport || !(transport instanceof mcpStdio().StdioClientTransport)) return null
    return (transport as unknown as { _process?: import('child_process').ChildProcess })._process ?? null
  }

  /**
   * win32 post-close sweep: npx/uvx fallback configs spawn through a
   * cross-spawn cmd.exe shim, and transport.close() only kills the shim —
   * the real server survives as an orphan.  killTree runs
   * `taskkill /pid <pid> /T /F` to reap the whole tree.  No-op on POSIX:
   * group-kill there needs a detached spawn, which the SDK doesn't use.
   */
  private sweepPidTree(pid: number | null): void {
    if (pid == null || process.platform !== 'win32') return
    killTree({ pid } as unknown as import('child_process').ChildProcess)
  }

  private addLog(managed: McpManagedServer, stream: McpServerLogEntry['stream'], message: string): void {
    const entry: McpServerLogEntry = {
      timestamp: Date.now(),
      stream,
      message
    }
    managed.logs.push(entry)
    // Ring buffer: batch-trim at 20% over capacity to amortise the O(n) splice
    if (managed.logs.length > MAX_LOG_ENTRIES + 100) {
      managed.logs.splice(0, managed.logs.length - MAX_LOG_ENTRIES)
    }
    this.safeEmit('log', managed.config.name, entry)
  }

  private emitStatusChange(managed: McpManagedServer): void {
    this.safeEmit('status-changed', managed.config.name, managed.status, managed.error)
  }

  /**
   * Emit without letting a throwing listener propagate into lifecycle paths
   * (background retry promises, close/disconnect paths).
   */
  private safeEmit<K extends keyof McpClientManagerEvents>(event: K, ...args: Parameters<McpClientManagerEvents[K]>): void {
    try {
      this.emit(event, ...args)
    } catch (err) {
      console.error(`[MCP] "${String(event)}" listener error:`, err)
    }
  }
}
