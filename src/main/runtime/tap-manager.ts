/**
 * TapManager — per-agent subscription to the UmbilicalBus.
 *
 * On agent start, instantiates each tap's warm sandbox and subscribes it to
 * the bus with event-type + when-expression filtering, rate limiting, and
 * exclude_own_origin enforcement. On agent stop, tears down.
 *
 * Loop protection layers:
 *   1. exclude_own_origin — suppress dispatch when event.source matches
 *      "lambda:<tap.lambda>". Catches direct self-trigger.
 *   2. max_rate_per_sec token bucket — backstop for multi-hop loops and
 *      filter mistakes. Overruns are dropped and logged.
 *   3. allow_wildcard gate — validated at config load (adf-schema).
 *
 * Dispatch: one event at a time per tap, with the rest held in a bounded queue.
 * The bus publishes synchronously from hot paths (db writes, tool calls), so an
 * unbounded fire-and-forget dispatch let one burst fan out a sandbox execution
 * per event. Serializing also matches the warm sandbox: every dispatch for a tap
 * shares one context and its module-level state. Overflow is dropped loudly —
 * same policy as SystemDispatchQueue (see system-dispatch-limits.ts).
 */

import type { AdfWorkspace } from '../adf/adf-workspace'
import type { CodeSandboxService } from './code-sandbox'
import type { AdfCallHandler } from './adf-call-handler'
import type { UmbilicalTapConfig } from '../../shared/types/adf-v02.types'
import type { UmbilicalBus, UmbilicalEvent } from './umbilical-bus'
import { withSource, lambdaOrigins, currentSourceOrUnknown } from './execution-context'
import { withAuthorization } from './authorization-context'
import { loadLambdaSource } from './ts-transpiler'
import { emitUmbilicalEvent } from './emit-umbilical'
import { compileUmbilicalFilter, type UmbilicalEventFilter } from './umbilical-filter'
import { MAX_QUEUE_DEPTH } from './system-dispatch-limits'
import { liveExecutionTimeout } from './live-execution-timeout'

interface ActiveTap {
  config: UmbilicalTapConfig
  filePath: string
  fnName: string
  code: string
  /** True while a dispatch is in the sandbox — one at a time per tap. */
  running: boolean
  /** Events waiting for the in-flight dispatch, capped at MAX_QUEUE_DEPTH. */
  queue: UmbilicalEvent[]
  /** Cumulative overflow drops, reported in each drop's log line. */
  dropped: number
  /**
   * Compiled filter — event_types matching, `when` predicate, own-origin
   * exclusion, and the rate-limit token bucket all live here. Shared with
   * umbilical stream-bind endpoints (see runtime/umbilical-filter.ts).
   */
  filter: UmbilicalEventFilter
  unsubscribe: () => void
}

export class TapManager {
  private taps: ActiveTap[] = []
  private disposed = false

  constructor(
    private readonly agentId: string,
    private readonly workspace: AdfWorkspace,
    private readonly bus: UmbilicalBus,
    private readonly codeSandboxService: CodeSandboxService,
    private readonly adfCallHandler: AdfCallHandler,
  ) {}

  /**
   * Defensive log — tap dispatches are async and can resolve after the
   * agent's workspace has been closed. Any raw insertLog against a dead db
   * throws "database connection is not open", which surfaces as an unhandled
   * rejection. Always go through this helper.
   */
  private safeLog(level: 'debug' | 'info' | 'warn' | 'error', event: string, target: string | null, message: string): void {
    if (this.disposed) return
    try {
      this.workspace.insertLog(level, 'umbilical_tap', event, target, message)
    } catch { /* workspace closed mid-flight */ }
  }

  async register(configs: UmbilicalTapConfig[]): Promise<void> {
    for (const cfg of configs) {
      // Skip drafts — the UI allows saving a tap before its lambda ref is
      // filled in. Emitting register_failed on every agent load for these
      // spams adf_logs; a single info line is enough.
      if (!cfg.lambda || cfg.lambda.trim().length === 0) {
        this.safeLog('info', 'skipped_draft', cfg.name,
          `Tap "${cfg.name}" has no lambda configured — skipping registration.`)
        continue
      }
      try {
        await this.registerOne(cfg)
      } catch (err) {
        this.safeLog('error', 'register_failed', cfg.name,
          `Failed to register tap ${cfg.name}: ${err}`)
      }
    }
  }

  private async registerOne(cfg: UmbilicalTapConfig): Promise<void> {
    const colon = cfg.lambda.lastIndexOf(':')
    if (colon <= 0) throw new Error(`Invalid lambda ref: "${cfg.lambda}" (expected "file:fn")`)
    const filePath = cfg.lambda.slice(0, colon)
    const fnName = cfg.lambda.slice(colon + 1)

    const code = await loadLambdaSource(
      (p) => this.workspace.readFile(p),
      filePath
    )
    if (code === null) throw new Error(`Tap lambda file not found: ${filePath}`)

    // Pre-compile the filter. The `when` expression runs in a restricted VM
    // context with `event` as the only useful binding, not in Electron's
    // main-process global.
    const filter = compileUmbilicalFilter({
      event_types: cfg.filter.event_types,
      when: cfg.filter.when,
      max_rate_per_sec: cfg.max_rate_per_sec,
      exclude_source: cfg.exclude_own_origin ? `lambda:${cfg.lambda}` : undefined,
    }, {
      whenFilename: `umbilical-tap:${cfg.name}:when`,
      wrapCompileError: err => new Error(`Invalid when expression for tap "${cfg.name}": ${err}`),
      onRateLimited: () => {
        this.safeLog('warn', 'rate_limited', cfg.name,
          `Tap ${cfg.name} throttled: ${cfg.max_rate_per_sec} events/sec exceeded`)
      },
    })

    const tap: ActiveTap = {
      config: cfg,
      filePath,
      fnName,
      code,
      running: false,
      queue: [],
      dropped: 0,
      filter,
      unsubscribe: () => {},
    }

    tap.unsubscribe = this.bus.subscribe((event) => {
      if (this.disposed) return
      // exclude_own_origin also covers lambdas this tap's lambda called; the
      // bus publishes in the emitter's async context. Only events sent with
      // that context's own source: a socket's events and handler set theirs.
      if (cfg.exclude_own_origin && event.source === currentSourceOrUnknown() && lambdaOrigins().includes(`lambda:${cfg.lambda}`)) return
      const matches = tap.filter.test(event)
      if (process.env.ADF_UMBILICAL_TRACE === '1') {
        console.log(`[Umbilical:tap] agent=${this.agentId} tap=${tap.config.name} type=${event.event_type} matched=${matches}`)
      }
      if (!matches) return
      this.enqueue(tap, event)
    })

    this.taps.push(tap)
    this.safeLog('info', 'registered', cfg.name,
      `Tap ${cfg.name} subscribed (lambda=${cfg.lambda}, event_types=${cfg.filter.event_types.join(',')})`)
    console.log(`[Umbilical] Tap registered: agent=${this.agentId} name=${cfg.name} lambda=${cfg.lambda} types=${cfg.filter.event_types.join(',')}`)
  }

  /**
   * Hand a matched event to the tap's lane. Runs it now when the lane is idle
   * (same synchronous entry as before), otherwise queues it. A full queue drops
   * the arriving event and says so at `error` — an agent with
   * `logging.default_level: 'error'` still needs to hear about a lost dispatch.
   */
  private enqueue(tap: ActiveTap, event: UmbilicalEvent): void {
    if (tap.running) {
      if (tap.queue.length >= MAX_QUEUE_DEPTH) {
        tap.dropped++
        this.safeLog('error', 'dispatch_dropped', tap.config.name,
          `Backpressure: dropped ${event.event_type} for tap ${tap.config.name} — ` +
          `${tap.queue.length} already queued (max_queue_depth=${MAX_QUEUE_DEPTH}, ${tap.dropped} dropped so far)`)
        return
      }
      tap.queue.push(event)
      return
    }
    tap.running = true
    void this.drain(tap, event)
  }

  /** Run `event`, then everything queued behind it, one at a time. */
  private async drain(tap: ActiveTap, event: UmbilicalEvent): Promise<void> {
    let next: UmbilicalEvent | undefined = event
    try {
      while (next) {
        try {
          await this.dispatch(tap, next)
        } catch (err) {
          this.safeLog('warn', 'dispatch_error', tap.config.name,
            `Tap ${tap.config.name} handler threw: ${err}`)
        }
        if (this.disposed) break
        next = tap.queue.shift()
      }
    } finally {
      tap.running = false
    }
  }

  private async dispatch(tap: ActiveTap, event: UmbilicalEvent): Promise<void> {
    if (this.disposed) return
    const sandboxId = `${this.agentId}:tap:${tap.config.name}`
    const lambdaSource = `lambda:${tap.config.lambda}`
    // Authorization is bound to the tap's source file for every call this
    // dispatch makes — without this the tap would inherit whatever auth flag
    // some other entry point happened to leave on the shared handler.
    const fileAuthorized = this.workspace.isFileAuthorized(tap.filePath)
    const onAdfCall = (method: string, args: unknown) =>
      withAuthorization(fileAuthorized, () => this.adfCallHandler.handleCall(method, args))
    const toolConfig = {
      enabledTools: this.adfCallHandler.getEnabledToolNames(),
      hilTools: this.adfCallHandler.getHilToolNames(),
      isAuthorized: fileAuthorized
    }

    const start = performance.now()
    emitTapLifecycle('lambda.started', this.agentId, lambdaSource, tap)
    const result = await withSource(lambdaSource, this.agentId, () =>
      this.codeSandboxService.execute(sandboxId, tap.code, liveExecutionTimeout(this.workspace)(), onAdfCall, toolConfig, {
        handlerAuthorized: fileAuthorized,
        agent: this.agentId,
        call: { fn: tap.fnName, arg: event, missing: `Tap lambda function ${tap.fnName} not found in ${tap.filePath}` },
      })
    )
    const durationMs = +(performance.now() - start).toFixed(2)
    if (result.error) {
      emitTapLifecycle('lambda.failed', this.agentId, lambdaSource, tap, durationMs, result.error)
      throw new Error(result.error)
    }
    emitTapLifecycle('lambda.completed', this.agentId, lambdaSource, tap, durationMs)
    // Do NOT destroy sandbox — warm by default (module-level state persists).
  }

  dispose(): void {
    this.disposed = true
    for (const tap of this.taps) {
      try { tap.unsubscribe() } catch { /* best-effort */ }
      // A queued event must never outlive the agent that matched it.
      tap.queue = []
    }
    this.taps = []
  }
}

function emitTapLifecycle(
  eventType: 'lambda.started' | 'lambda.completed' | 'lambda.failed',
  agentId: string,
  source: string,
  tap: ActiveTap,
  durationMs?: number,
  error?: string,
): void {
  emitUmbilicalEvent({
    event_type: eventType,
    agentId,
    source,
    payload: {
      lambda_path: tap.filePath,
      function_name: tap.fnName,
      kind: 'tap',
      tap: tap.config.name,
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      ...(error ? { error } : {}),
    },
  })
}
