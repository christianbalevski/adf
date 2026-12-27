/**
 * The runtime side of agent loops: one `LoopRuntime` per enabled side loop,
 * hanging off `AssembledAgent` (docs/design/agent-loops-mvp.md §6.1).
 *
 * A loop is a *facet* of the agent, not a mount: it shares the .adf file, the
 * identity, the credentials, the mesh registration and the tool instances. What
 * it does NOT share is the cognition stream, the config it runs under, or the
 * authority that config carries. Three things make that real:
 *
 *   - `workspace.forLoop(name)` — every read/write the loop makes lands in its
 *     own `adf_loop` stream and is stamped with its name.
 *   - `deriveLoopConfig(host, loop)` — the derived config: allow-listed
 *     tools, the agent's `code_execution`, only the triggers that name this
 *     loop, no nested loops.
 *   - a per-loop `AdfCallHandler` built from BOTH of the above. Handing a loop
 *     the host's handler would undo the other two in one line (review D2).
 *
 * Everything else — the trigger evaluator, MCP, adapters, taps, stream
 * bindings, the `SystemScopeHandler` — stays main's, because side loops make no
 * system lambdas (§2.3) and the agent has exactly one face to the mesh.
 */

import type { AgentExecutionEvent, AgentState } from '../../shared/types/ipc.types'
import type { AgentConfig, LoopConfig, TaskEntry } from '../../shared/types/adf-v02.types'
import type { AgentNetworks } from '../services/agent-network'
import { hasLoopGoal } from '../../shared/types/adf-v02.types'
import type { ContentBlock } from '../../shared/types/provider.types'
import {
  createDispatch,
  createEvent,
  type AdfBatchDispatch,
  type AdfEvent,
  type AdfEventDispatch,
  type ChatEventData,
} from '../../shared/types/adf-event.types'
import type { LLMProvider } from '../providers/provider.interface'
import { modelNotInEffect, providerSelectionChanged } from '../providers/provider-selection'
import type { ModelNotInEffect } from '../../shared/utils/model-not-in-effect'
import { emitAgentConfigChanged } from './agent-runtime-signals'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { ToolRegistry } from '../tools/tool-registry'
import type { McpClientManager } from '../services/mcp-client-manager'
import type { CodeSandboxService } from './code-sandbox'
import { sandboxIdFor } from './sandbox-id'
import { AgentExecutor } from './agent-executor'
import { toDisplayState } from '../../shared/utils/display-state'
import { AgentSession } from './agent-session'
import type { AdfCallHandler } from './adf-call-handler'
import { PreLlmHookRunner } from './pre-llm-hook'
import {
  MAIN_LOOP,
  deriveLoopConfig,
  validateLoopToolList,
  listAvailableLoopTools,
} from '../adf/derive-loop-config'
import { MAX_SIDE_LOOPS } from '../adf/adf-schema'
import type {
  LoopCreateResult,
  LoopDeleteResult,
  LoopInfo,
  LoopNotRunning,
  LoopPoolApi,
  LoopSendResult,
  LoopStatus,
} from '../adf/loop-pool.types'
import { LOOP_AUTOSTART_MESSAGE } from '../adf/loop-pool.types'
import { dropTimersForLoop } from '../adf/loop-teardown'
import { LoopSendTool, LoopListTool, LoopManageTool, ShellTool, SysCodeTool, SysLambdaTool } from '../tools/built-in'

/** What a stopped loop's approval callbacks answer. */
const LOOP_STOPPED_DENIAL = { approved: false, feedback: 'The loop stopped.' } as const

export { MAIN_LOOP }

/** Provenance stamp on every inter-loop message. Audit-only — see §2.4. */
function stampContent(fromLoop: string, content: string): ContentBlock[] {
  return [{ type: 'text', text: `[from loop:${fromLoop}] ${content}` }]
}

/**
 * `metadata.loop_name` is a derived-config-only marker. An imported or
 * hand-edited .adf can carry one, which would bind MAIN's executor to a side
 * loop's stream and hand it the side-loop guards. Strip it at load.
 */
export function stripLoopNameMarker(config: AgentConfig): void {
  if (config.metadata && 'loop_name' in config.metadata) {
    delete (config.metadata as { loop_name?: string }).loop_name
  }
}

/** Everything the pool needs from its host. Shared subsystems, not copies. */
export interface LoopPoolDeps {
  /** Root workspace. Every loop gets `workspace.forLoop(name)` off it. */
  workspace: AdfWorkspace
  /** Main's registry. Per-loop registries copy it and rebind what is bound. */
  registry: ToolRegistry
  /**
   * Main's provider, read LIVE. A loop with no model override shares whatever
   * main is running right now, so this must be an accessor: a reference
   * captured at assembly keeps every loop on the old model after the owner
   * changes the agent's (review M4d). A loop's own `model` override goes
   * through the call handler's provider factory when the host wired one.
   */
  getProvider: () => LLMProvider
  /**
   * The config main's provider was built for. It differs from `getHostConfig()`
   * while a saved model change could not be built. Absent: the host config.
   */
  getProviderConfig?: () => AgentConfig
  basePrompt: string
  /** Main's live app system prompt source: loops follow an edit as main does. */
  basePromptSource?: () => unknown
  toolPrompts: Record<string, string>
  networks: AgentNetworks
  compactionPrompt?: string
  /** Main's call handler — the template every loop handler is forked from. */
  adfCallHandler: AdfCallHandler | null
  codeSandboxService: CodeSandboxService | null
  mcpManager: McpClientManager | null
  /** The live RAW host config (never a derived one). */
  getHostConfig: () => AgentConfig
  /** Persist a changed host config through the host's own save path, so Studio
   *  and every other config consumer see loop changes like any other edit. */
  saveConfig: (config: AgentConfig) => void
  /** Executor events from a loop, already stamped with `loop`. */
  onLoopEvent: (event: AgentExecutionEvent) => void
  /** The agent's task-create hook (main's on_task_create trigger fabric), so a
   *  remote-approval lambda sees a loop's pending_approval rows as it sees main's. */
  onTaskCreated?: (task: TaskEntry) => void
  /**
   * The agent-level HIL resolver: finds whichever executor (main or any loop)
   * holds the task and resumes it. A loop's `task_resolve` may answer main's
   * request or another loop's, just as main's may answer a loop's. Returns true
   * when one held it (AgentExecutor.resolveHilTask).
   */
  resolveHilTask: (taskId: string, approved: boolean, modifiedArgs?: Record<string, unknown>, feedback?: string, byOwner?: boolean) => boolean
  /**
   * Main, as the pool sees it. Main is a peer in `loop_send` — any loop may
   * address any other and main is not a bus (§7.2) — but its executor belongs
   * to the assembled lifecycle, so the pool reaches it through these rather
   * than owning a runtime for it.
   */
  main: {
    session: AgentSession
    isBusy: () => boolean
    dispatch: (value: AdfEventDispatch | AdfBatchDispatch) => Promise<void>
    /** Main's lifecycle state. `suspended`/`off`/`stopped` cascade to every
     *  loop (§6.3): a suspended agent is a suspended organism, not a quiet
     *  face with minds still turning behind it. */
    getState: () => string
    /** Main executor's getModelSeenSeq: the newest row the model has seen. */
    modelSeenSeq: () => number
  }
}

/**
 * A kick queued at send time for a wake:true delivery that arrived mid-turn.
 * `injected` records whether the mid-turn context injection was actually made
 * (false in the rare empty-but-busy race). `event` carries `skip_loop_append`
 * and `loop_seq`, so the kick inlines an un-injected row without a second copy.
 */
type PendingWake = { event: AdfEvent; seq: number; injected: boolean }

/** Bound on queued kicks per target. A kick is owed per target, not per
 *  message, so anything past a handful is wake-spam (review C3/P2). */
const PENDING_WAKE_CAP = 16

/** Queue a kick, deduplicating: an injected entry is redundant once ANY entry
 *  is queued (one boundary turn drains every pending injection), so only an
 *  un-injected entry, whose row the kick must inline, always queues. */
function enqueueKick(queue: PendingWake[], entry: PendingWake): void {
  if (entry.injected && queue.length > 0) return
  if (queue.length >= PENDING_WAKE_CAP) return
  queue.push(entry)
}

/** How long a stop waits for an aborted turn to settle before proceeding. */
const STOP_SETTLE_TIMEOUT_MS = 30_000
const STOP_POLL_MS = 25

/**
 * Which queued kick, if any, must fire at a turn boundary: the first entry
 * whose row the model has not seen (`seenSeq`, AgentExecutor.getModelSeenSeq).
 * - A row the running turn already sent to the model owes nothing, whether it
 *   was injected and drained or rehydrated with the stream (several timers
 *   firing into an empty session in one tick): kicking would call the model
 *   with no new input, its prompt ending in its own reply.
 * - A row the model has not been sent gets one turn, whether its injection
 *   was dropped because a reload restored the row (H2, a compaction with no
 *   model call after it) or it was never injected. So does a row whose
 *   injection is still pending, even below the mark. The kick adds no
 *   second copy: the executor skips a row already in the session or queued.
 */
function pickKickRepresentative(entries: PendingWake[], seenSeq: number, session: AgentSession): PendingWake | null {
  // A row can sit below the mark and still be unread: its injection is
  // pending while a row written after it (a failed compaction's notice) was sent.
  return entries.find(e => e.seq > seenSeq)
    ?? (session.hasPendingWakeInjection() ? entries[0] ?? null : null)
}

/** The sys_code sandbox of one side loop. */
function loopSandboxId(filePath: string, loopName: string): string {
  return sandboxIdFor(filePath, 'loop', loopName)
}

/** One side loop: its own mind, on the agent's body. */
export class LoopRuntime {
  readonly name: string
  config: LoopConfig
  derived: AgentConfig
  /** The derived config this loop's provider was built for (a model override
   *  only). Null: it runs main's provider, or its own is still to be built. */
  providerBuiltFor: AgentConfig | null = null
  readonly workspace: AdfWorkspace
  readonly session: AgentSession
  readonly executor: AgentExecutor
  readonly registry: ToolRegistry
  readonly callHandler: AdfCallHandler | null

  /** Kicks queued at send time for a wake:true delivery that arrived mid-turn.
   *  `injected` records whether the mid-turn context injection was actually made
   *  (false in the rare empty-but-busy race); the pool uses it to decide whether
   *  a boundary kick is still needed. */
  private pendingWakes: PendingWake[] = []
  private inFlight = new Set<Promise<void>>()
  private disposed = false
  /** `stop()` already aborted the executor; `dispose()` must not abort twice. */
  private aborted = false
  /**
   * Set the moment main decides this loop stops (delete, disable, config-edit
   * removal). New dispatches are refused from then on — the router and
   * `dispatch()` both check it — and the value is the reason they are told.
   * Set BEFORE the abort and BEFORE any archive: `clearLoop` is multi-second
   * and a turn started inside it would have its writes wiped by the archive it
   * raced.
   */
  condemned: string | null = null

  /**
   * Condemned or disposed. A shell command or sandbox call already running
   * when the loop stopped keeps its approval callbacks, so each one checks
   * this when it is called and denies instead of parking a request on a
   * stopped executor that a later approval would resume.
   */
  get closed(): boolean {
    return this.condemned !== null || this.disposed
  }
  /**
   * Turn-boundary hook, from the pool. Two paths call it, deliberately: the
   * executor's own `onTurnSettled` (which sees re-entrant successor turns the
   * pool never dispatched) and this runtime's dispatch settling (which sees a
   * turn that ended without the executor's counter, e.g. a rejected dispatch).
   * Draining is idempotent — it takes at most one pending wake and re-checks
   * busy — so the overlap is redundancy, not double delivery.
   */
  onTurnBoundary?: () => void

  constructor(params: {
    name: string
    config: LoopConfig
    derived: AgentConfig
    workspace: AdfWorkspace
    session: AgentSession
    executor: AgentExecutor
    registry: ToolRegistry
    callHandler: AdfCallHandler | null
  }) {
    this.name = params.name
    this.config = params.config
    this.derived = params.derived
    this.workspace = params.workspace
    this.session = params.session
    this.executor = params.executor
    this.registry = params.registry
    this.callHandler = params.callHandler
  }

  get enabled(): boolean {
    return this.config.enabled !== false
  }

  /** Running = a turn is executing, or an accepted dispatch has not settled.
   *  Both halves matter: the executor reports 'idle' through the pre-thinking
   *  awaits inside an accepted dispatch. */
  isBusy(): boolean {
    return this.executor.isTurnActive() || this.inFlight.size > 0
  }

  status(): LoopStatus {
    return this.isBusy() ? 'running' : 'idle'
  }

  /** Rehydrate + run a turn on this loop. Mirrors the lifecycle dispatch choke
   *  point in assembleAgent: an idle-swept session must never start a turn with
   *  an empty history while the stream holds the real one. */
  dispatch(value: AdfEventDispatch | AdfBatchDispatch): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(`Loop "${this.name}" is no longer running`))
    if (this.condemned) return Promise.reject(new Error(`Loop "${this.name}" is ${this.condemned}`))
    const operation = (async () => {
      if (value.scope !== 'system' && this.session.getMessages().length === 0) this.session.restoreFromLoop()
      await this.executor.executeTurn(value)
    })()
    this.inFlight.add(operation)
    const settle = (): void => {
      this.inFlight.delete(operation)
      if (this.inFlight.size === 0 && !this.executor.isTurnActive()) {
        try { this.onTurnBoundary?.() } catch (error) {
          console.error(`[LoopPool] Turn-boundary hook for loop "${this.name}" threw:`, error)
        }
      }
    }
    void operation.then(settle, settle)
    return operation
  }

  queueWake(event: AdfEvent, seq: number, injected: boolean): void {
    enqueueKick(this.pendingWakes, { event, seq, injected })
  }

  hasPendingWake(): boolean {
    return this.pendingWakes.length > 0
  }

  /** Take EVERY queued kick and clear the queue. The pool drains the whole
   *  queue at each boundary — a kick is owed per target, not per message, and
   *  a stale entry left behind pinned the session against the idle sweep and
   *  blocked later genuine wakes behind it (review C3/P1/S3). */
  takeAllPendingWakes(): PendingWake[] {
    return this.pendingWakes.splice(0)
  }

  /** Put a taken wake back at the FRONT — the router refused it (host suspended
   *  between the turn boundary and the drain), and a discarded wake is a lost
   *  message even though the row is durable: nothing else would ever wake the
   *  loop on it. */
  returnPendingWake(pending: PendingWake): void {
    if (this.disposed) return
    this.pendingWakes.unshift(pending)
  }

  /** True while this loop holds state a session release would destroy. */
  holdsUnflushedState(): boolean {
    return this.session.hasPendingWrites() || this.session.hasPendingContextInjections()
  }

  /**
   * Stop this loop NOW, on main's authority. Condemns it (no new turns), aborts
   * whatever turn is in flight, and waits for that turn to settle so its
   * finally-block bookkeeping — the loop flush above all — has run before the
   * caller archives or drops anything. Nothing the loop wrote is lost: the
   * session writes through to the stream on every step, the abort flushes the
   * retry buffer, and the settled turn flushes it again.
   *
   * Returns whether a turn was interrupted, and whether it settled inside
   * `timeoutMs`. A tool that ignores its abort signal can hold the turn open;
   * the executor is already `stopped` by then, so the caller proceeds — a
   * late tool-result row lands in the stream, which the archive may miss but
   * the DB keeps.
   */
  async stop(reason: string, timeoutMs = STOP_SETTLE_TIMEOUT_MS): Promise<{ interrupted: boolean; settled: boolean }> {
    if (!this.condemned) this.condemned = reason
    if (this.disposed) return { interrupted: false, settled: true }
    if (!this.isBusy()) return { interrupted: false, settled: true }
    this.aborted = true
    try { this.executor.abort() } catch (error) {
      console.error(`[LoopPool] abort() threw while stopping loop "${this.name}":`, error)
    }
    const deadline = Date.now() + timeoutMs
    // The tracked dispatches first (they settle when executeTurn returns), then
    // any re-entrant successor the executor claimed itself — abort() emptied
    // its trigger queue, so this only waits for the one already running.
    await Promise.race([
      Promise.allSettled(Array.from(this.inFlight)),
      new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
    ])
    while (this.isBusy() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS))
    }
    return { interrupted: true, settled: !this.isBusy() }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingWakes = []
    this.onTurnBoundary = undefined
    try { this.session.flushToLoop() } catch { /* best-effort durability */ }
    if (!this.aborted) {
      this.aborted = true
      try { this.executor.abort() } catch { /* continue teardown */ }
    }
    this.executor.onTurnSettled = undefined
    this.executor.onTaskCreated = undefined
    this.executor.onTaskCompleted = undefined
    try { this.executor.removeAllListeners() } catch { /* continue teardown */ }
    if (this.callHandler) {
      this.callHandler.onTaskCompleted = undefined
      this.callHandler.onLambdaToolEndTurn = undefined
      this.callHandler.onTaskCreated = undefined
      this.callHandler.onContextInjected = undefined
      this.callHandler.onHilApproved = undefined
      this.callHandler.requestProtectionApproval = undefined
    }
  }
}

/**
 * Wrap an internal failure in a sentence that is safe to hand a model.
 *
 * The loop tools surface `error.message` verbatim as an `isError` result, so a
 * raw better-sqlite3 / driver message would put SQL text, file paths and stack
 * frames straight into the context window. Every public method funnels through
 * here (LoopPoolApi: "Errors are wrapped").
 */
function poolError(action: string, error: unknown): Error {
  if (error instanceof LoopPoolError) return error
  console.error(`[LoopPool] ${action} failed:`, error)
  return new Error(`${action} failed for an internal reason. The agent file may be busy — try again, or check the agent's logs.`)
}

/** A deliberate, model-facing failure — passes through poolError untouched. */
/** A deliberate, caller-safe refusal (duplicate, locked, cap, unknown loop). */
export class LoopPoolError extends Error {}

function refuse(message: string): never {
  throw new LoopPoolError(message)
}

/** Main's goal as a roster entry: the first ~200 chars, flattened. */
const MAIN_GOAL_SUMMARY_CHARS = 200
function summarizeMainGoal(instructions: string): string {
  const flat = instructions.replace(/\s+/g, ' ').trim()
  if (flat.length <= MAIN_GOAL_SUMMARY_CHARS) return flat
  return `${flat.slice(0, MAIN_GOAL_SUMMARY_CHARS - 1).trimEnd()}…`
}

/** `stopped` resolves once the loop's turn has settled and its runtime is gone. */
interface LoopStop {
  reason: 'being deleted' | 'being removed' | 'being disabled'
  stopped: Promise<{ interrupted: boolean }>
}

export class LoopPool implements LoopPoolApi {
  private runtimes = new Map<string, LoopRuntime>()
  private deps: LoopPoolDeps
  private disposed = false
  /** The enabled loops that do not run their own saved model, by name; those that could not start for it included. */
  private readonly notInEffect = new Map<string, ModelNotInEffect>()
  /**
   * The loop names the LAST reconcile saw declared. A loop dropped from the
   * config must have its timers dropped too, and a loop that was disabled (so
   * has no runtime) is invisible to the runtime map — this is what makes the
   * removal detectable in both cases.
   */
  private declaredNames = new Set<string>()
  /**
   * Loops mid-stop (delete / disable / config-edit removal), by name.
   * Set the tick the decision is made, lifted by `finishStop` once the stop
   * (and, for a removal, the archive) is over. The router refuses these by
   * reason, and reconcile does not rebuild one until it is lifted. A later
   * stop of the same loop replaces the entry, and only the current one lifts it.
   */
  private stopping = new Map<string, LoopStop>()

  /**
   * Main's equivalent of a LoopRuntime's `pendingWakes`. A `loop_send` to main
   * with `wake: true` that arrives while main is mid-turn queues here and is
   * drained at main's turn boundary — symmetric with a busy side loop, which
   * self-schedules a successor turn rather than only injecting mid-turn. Main
   * has no LoopRuntime, so the queue lives on the pool and is consumed through
   * `consumeMainWake`, wired to main's `executor.onTurnSettled` in assemble.
   */
  private mainPendingWakes: PendingWake[] = []

  /** A8: max stream rows a loop that does not run may accumulate before
   *  sendToLoop refuses. Bounds the invisible dead-drop a sender can pile into
   *  an unwatched, session-less loop; its next run drains it. */
  private static readonly IDLE_STREAM_ROW_CAP = 100

  constructor(deps: LoopPoolDeps) {
    this.deps = deps
    this.reconcile(deps.getHostConfig())
  }

  // ===========================================================================
  // Read
  // ===========================================================================

  private declaredLoops(): LoopConfig[] {
    return this.deps.getHostConfig().loops ?? []
  }

  listLoops(): LoopInfo[] {
    const host = this.deps.getHostConfig()
    const main: LoopInfo = {
      name: MAIN_LOOP,
      // A summary, not the charter: any loop granted loop_list reads this, and
      // main's full instructions are otherwise absent from a loop's context
      // (its derived config replaces them). Keep it a map entry (review S10).
      goal: summarizeMainGoal(host.instructions ?? ''),
      status: this.deps.main.isBusy() ? 'running' : 'idle',
      enabled: true,
      isMain: true,
    }
    const side = (host.loops ?? []).map<LoopInfo>(loop => ({
      name: loop.name,
      goal: loop.goal ?? '',
      status: this.runtimes.get(loop.name)?.status() ?? 'idle',
      enabled: loop.enabled !== false,
      isMain: false,
    }))
    return [main, ...side]
  }

  hasLoop(name: string): boolean {
    if (name === MAIN_LOOP) return true
    return this.declaredLoops().some(l => l.name === name)
  }

  getLoop(name: string): LoopConfig | undefined {
    if (name === MAIN_LOOP) return undefined
    return this.declaredLoops().find(l => l.name === name)
  }

  notRunning(name: string): LoopNotRunning | undefined {
    if (name === MAIN_LOOP) return undefined
    const runtime = this.runtimes.get(name)
    const loop = runtime?.config ?? this.getLoop(name)
    const stopping = this.stopping.get(name)?.reason ?? runtime?.condemned
    if (this.isBeingRemoved(name)) {
      return { reason: `loop "${name}" is ${stopping}`, fix: stopping === 'being deleted' ? 'It takes no more work.' : 'Try again in a moment.' }
    }
    if (loop?.enabled === false) return { reason: `loop "${name}" is disabled`, fix: 'It has to be enabled first.' }
    // Enabled again before the stop was over: finishStop starts it.
    if (stopping) return { reason: `loop "${name}" is ${stopping}`, fix: 'It starts again in a moment.' }
    if (!loop) return { reason: `no loop named "${name}" on this agent`, fix: 'Create it first.' }
    if (runtime) {
      // An owner's hard abort, or the loop's own switch to `off`: this executor runs nothing any more.
      if (runtime.executor.getState() !== 'stopped') return undefined
      return { reason: `loop "${name}" was stopped`, fix: 'Disable and enable it, or stop the agent and start it again.' }
    }
    if (this.disposed) return { reason: 'the agent is stopped', fix: 'Start it first.' }
    const model = this.notInEffect.get(name)
    if (model) {
      return {
        reason: model.text.replace(/\.$/, ''),
        // No `fix`: this host cannot build a model for a loop (providerFor).
        fix: model.fix ? 'It needs another model, or its provider fixed and the config saved again.' : 'Remove its own model, and it runs on the agent\'s.',
      }
    }
    return { reason: `loop "${name}" could not start (the agent's log says why)`, fix: 'Restart the agent to try again.' }
  }

  /** `notRunning` as sentences, for an error message. */
  notRunningText(name: string): string {
    const state = this.notRunning(name)
    return state ? `${state.reason[0].toUpperCase()}${state.reason.slice(1)}. ${state.fix}` : `Loop "${name}" is running.`
  }

  isBeingRemoved(name: string): boolean {
    const reason = this.stopping.get(name)?.reason
    return reason === 'being deleted' || reason === 'being removed'
  }

  /** Live runtimes. */
  getRuntimes(): LoopRuntime[] {
    return Array.from(this.runtimes.values())
  }

  getRuntime(name: string): LoopRuntime | undefined {
    return this.runtimes.get(name)
  }

  /**
   * Every live side loop's display state, for a client that starts watching
   * mid-stream and would otherwise know nothing until each loop's next
   * `state_changed`. A loop the
   * executor reports idle inside an accepted dispatch is busy (see isBusy).
   */
  sideLoopStates(): Record<string, AgentState> {
    const states: Record<string, AgentState> = {}
    for (const runtime of this.runtimes.values()) {
      const state = toDisplayState(runtime.executor.getState())
      states[runtime.name] = state === 'idle' && runtime.isBusy() ? 'active' : state
    }
    return states
  }

  /** True when ANY side loop is mid-turn — the derived rollup of §6.3. Never
   *  the agent's state: `idle` means MAIN is idle, not that the organism is. */
  anyLoopRunning(): boolean {
    for (const runtime of this.runtimes.values()) if (runtime.isBusy()) return true
    return false
  }

  // ===========================================================================
  // Dispatch routing (§6.2 — the uniform router lives in front of dispatch)
  // ===========================================================================

  /**
   * Route an agent-scope dispatch to a loop's executor.
   *
   * Returns a reason string when the dispatch could NOT be delivered, so the
   * caller decides: an interactive invoke surfaces it as an error, a trigger or
   * timer drops it and logs. Never falls back to main — an orphaned dispatch
   * running with main's authority is exactly the escalation §2.3 exists to
   * prevent.
   */
  dispatchToLoop(name: string, value: AdfEventDispatch | AdfBatchDispatch): { ok: true; done: Promise<void> } | { ok: false; reason: string } {
    // suspend/off cascade (§6.3). Trigger-borne dispatches are already gated by
    // the evaluator's shouldFire (which reads main's display state), but a
    // loop_send wake and a direct invoke are not — and a suspended agent whose
    // side loops keep thinking is not suspended.
    const runtime = this.runtimes.get(name)
    const mainState = this.deps.main.getState()
    if (runtime && (mainState === 'suspended' || mainState === 'off' || mainState === 'stopped')) {
      return { ok: false, reason: `the agent is ${mainState}` }
    }
    // Stopping counts as not running: a turn started now would have its writes
    // wiped by the archive of a delete.
    const blocked = this.notRunning(name)
    if (blocked) return { ok: false, reason: blocked.reason }
    if (!runtime) return { ok: false, reason: `"${name}" is not an inner loop` }
    return { ok: true, done: runtime.dispatch(value) }
  }

  // ===========================================================================
  // Delivery (RT-F6)
  // ===========================================================================

  async sendToLoop(fromLoop: string, toLoop: string, content: string, wake: boolean): Promise<LoopSendResult> {
    try {
      // `fromLoop` ends up in the provenance stamp, so it is validated against
      // the live loop set rather than trusted — the tools derive it from
      // workspace.getLoopName(), but the pool is reachable from elsewhere.
      if (!this.hasLoop(fromLoop)) refuse(`Unknown sender loop "${fromLoop}".`)
      if (!this.hasLoop(toLoop)) refuse(`No loop named "${toLoop}" on this agent.`)
      if (fromLoop === toLoop) refuse(`Cannot send to "${toLoop}" — that is the sending loop.`)

      const blocks = stampContent(fromLoop, content)
      const target = this.deps.workspace.forLoop(toLoop)

      if (this.isBeingRemoved(toLoop)) refuse(this.notRunningText(toLoop))

      const blocked = this.notRunning(toLoop)
      if (blocked) {
        // A8: this loop has no live session, so an appended row is an
        // invisible dead-drop that surfaces only once the loop runs again.
        // Hard-cap the stream length BEFORE appending so sys_code can't drive
        // thousands of 48KB rows into an unwatched tab. Existing rows (real
        // history from when it was enabled) count toward the cap; past it we
        // refuse the send rather than append.
        const buffered = target.getLoopCount()
        if (buffered >= LoopPool.IDLE_STREAM_ROW_CAP) {
          refuse(`${this.notRunningText(toLoop)} Its buffer is full (${buffered} rows), so it takes no more messages until it runs.`)
        }
        target.appendToLoop('user', blocks)
        return { delivered: true, woke: false, reason: blocked.reason }
      }

      // Append-at-send (RT-F6): the row exists whether or not a wake runs, so
      // "it will read this on its next run" is literally true, and the wake
      // carries this seq instead of a second copy of the content.
      const seq = target.appendToLoop('user', blocks)

      if (!wake) {
        // No wake, but the row must still reach the target's CONTEXT, not just
        // its table: a live session does not re-read the stream, so without
        // this the message would be invisible until the session was released
        // and rehydrated. skipLoop at drain time keeps it a single row.
        //
        // The injection then pins the session against the idle sweep until it
        // is delivered (hasPendingContextInjections). That is bounded rather
        // than unbounded: because the row was appended above, THIS injection
        // does not stop a release (see pendingInjectionsAreReplayable).
        this.injectWithoutWake(toLoop, `loop:${fromLoop}`, blocks, seq)
        return { delivered: true, woke: false }
      }

      const woken = this.deliverAppended(toLoop, this.wakeEvent(blocks, seq, fromLoop), blocks, seq, `loop:${fromLoop}`)
      return { delivered: true, ...woken }
    } catch (error) {
      throw poolError('loop_send', error)
    }
  }

  /**
   * Wake a loop on a row that is ALREADY in its stream (loop_send, a timer the
   * tick appended). `event` carries `skip_loop_append` + `loop_seq`, so the
   * executor inlines the row instead of writing it again; its type is kept on
   * the kick, so a timer stays a timer (auth parking and the recovery budget
   * apply to it). Busy: inject for mid-turn pickup (read at the next model
   * boundary) and queue a kick for the case where the turn ends first. Idle:
   * dispatch, or inject if the router refuses.
   */
  deliverAppended(
    toLoop: string, event: AdfEvent, blocks: ContentBlock[], seq: number, origin: string,
    onError?: (error: unknown, dispatch: AdfEventDispatch) => void,
  ): { woke: boolean; reason?: string } {
    if (toLoop === MAIN_LOOP) {
      if (this.deps.main.isBusy()) {
        const injected = this.injectWithoutWake(MAIN_LOOP, origin, blocks, seq, true)
        enqueueKick(this.mainPendingWakes, { event, seq, injected })
        return { woke: false, reason: 'main is mid-turn; it reads this at its next step, or on a kick turn if the turn ends first' }
      }
      const value = createDispatch(event, { scope: 'agent', loop: MAIN_LOOP })
      void this.deps.main.dispatch(value).catch(error => {
        console.error('[LoopPool] Wake turn on main failed:', error)
        onError?.(error, value)
      })
      return { woke: true }
    }
    const runtime = this.runtimes.get(toLoop)
    if (!runtime) return { woke: false, reason: this.notRunning(toLoop)?.reason }
    if (runtime.isBusy()) {
      // NOT a "skip if running" check: the executor self-schedules successor
      // turns, so reading busy at send time races the boundary and drops the kick.
      const injected = this.injectWithoutWake(toLoop, origin, blocks, seq, true)
      runtime.queueWake(event, seq, injected)
      return { woke: false, reason: 'that loop is mid-turn; it reads this at its next step, or on a kick turn if the turn ends first' }
    }
    const woken = this.wakeWith(runtime, event, onError)
    if (!woken.woke) {
      this.logLoop('warn', 'loop_dispatch_dropped', toLoop, `Wake for an appended row (${origin}) was refused: ${woken.reason}. The row is in the stream and queued as context.`)
      this.injectWithoutWake(toLoop, origin, blocks, seq)
    }
    return woken
  }

  /**
   * Liveness only: an inner loop is running, enabled, not being stopped, and
   * its executor is not stopped. Its error state and recovery_at are the
   * shared rule's (timerFireTime over loopFacts). Main always can.
   */
  canReceive(name: string): boolean {
    if (name === MAIN_LOOP) return true
    return !this.notRunning(name)
  }

  /** An inner loop's published gate facts (the same ones the UI's store holds). */
  loopFacts(name: string): { state: string; recoveryAt: number | null } {
    const executor = this.runtimes.get(name)?.executor
    return { state: executor?.getState() ?? 'idle', recoveryAt: executor?.getRecoveryAt() ?? null }
  }

  /** Each live inner loop's published recovery fact, for those in error that may recover (start/re-attach snapshot). */
  sideLoopRecoveryAt(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const runtime of this.runtimes.values()) {
      const at = runtime.executor.getRecoveryAt()
      if (at !== null) out[runtime.name] = at
    }
    return out
  }

  /** Put an already-persisted row into a live session without a second row.
   *  `loopName` is the TARGET (which session the row lands in); `fromLoop` is the
   *  SENDER and is what the provenance origin must carry (A9). */
  private injectWithoutWake(loopName: string, origin: string, blocks: ContentBlock[], seq: number, wake = false): boolean {
    const session = loopName === MAIN_LOOP
      ? this.deps.main.session
      : this.runtimes.get(loopName)?.session
    if (!session) return false
    const text = blocks.map(b => (b.type === 'text' ? b.text : '')).join('')
    // Render FIRST, regardless of whether the live session takes the injection.
    // The chat panel renders live from events, not from the stream, so without
    // this a delivery is invisible in the target's tab until a reload — and a
    // kick turn emits no trigger_message of its own, so this is the delivery's
    // only live render. Emitting the SAME stamped text the row holds makes both
    // paths render identically (the renderer reads the `[from loop:…]` stamp
    // off the content in either case). Unconditional so the empty-but-busy
    // race below does not swallow the card (review C5). Best-effort: a host
    // whose render throws must not stop the injection and the kick below.
    try {
      this.deps.onLoopEvent({
        type: 'context_injected',
        // The row is already persisted, so its seq rides along: the entry the
        // chat panel appends live then wears the same `metadata.seq` the
        // rehydrated row does (pagination cursor only; nothing renders it).
        payload: { category: 'loop', origin, content: text, delivery: 'next_boundary', seq },
        timestamp: Date.now(),
        loop: loopName,
      })
    } catch { /* render is best-effort */ }
    // Inject only when the session is live. An empty (released) session
    // rehydrates from the stream on its next dispatch and would then hold BOTH
    // the row and this injection. Returns false so a busy-path caller knows the
    // mid-turn pickup did NOT happen (empty-but-busy race) and must keep a kick
    // that inlines the row itself.
    if (session.getMessages().length === 0) return false
    // `wake` marks a wake:true delivery: read at the next model boundary if the
    // turn continues, else the pool runs one more turn at the boundary to drain
    // it (see consumePendingWake / consumeMainWake).
    session.queueContextInjection({ role: 'user', text, category: 'loop', origin, seq, ...(wake ? { wake: true } : {}) })
    return true
  }

  /**
   * The RT-F6 wake event: `skip_loop_append` + `loop_seq` tell the executor the
   * content is ALREADY a row in this stream, so it inlines it into the session
   * (keeping its [S<seq>] marker) instead of writing a duplicate.
   */
  private wakeEvent(blocks: ContentBlock[], seq: number | undefined, fromLoop: string) {
    return createEvent({
      type: 'chat' as const,
      source: `loop:${fromLoop}`,
      data: {
        message: { seq: seq ?? 0, role: 'user' as const, content_json: blocks, created_at: Date.now() },
        loop_seq: seq,
        skip_loop_append: true,
      } as unknown as ChatEventData,
    })
  }

  /** Dispatch a turn carrying a row that is ALREADY in the target's stream.
   *  Returns false when the router refused (disabled loop, suspended agent) —
   *  the row is already durable either way. */
  private wakeWith(runtime: LoopRuntime, event: AdfEvent, onError?: (error: unknown, dispatch: AdfEventDispatch) => void): { woke: boolean; reason?: string } {
    const value = createDispatch(event, { scope: 'agent', loop: runtime.name })
    const routed = this.dispatchToLoop(runtime.name, value)
    if (!routed.ok) return { woke: false, reason: routed.reason }
    void routed.done.catch(error => {
      onError?.(error, value)
      console.error(`[LoopPool] Wake turn on loop "${runtime.name}" failed:`, error)
      this.logLoop('error', 'loop_wake_failed', runtime.name, `Wake turn failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return { woke: true }
  }

  /** Turn-boundary hook: drain ONE pending wake. The next one rides the next
   *  boundary, so two queued messages never interrupt each other's turn. */
  private consumePendingWake(runtime: LoopRuntime): void {
    if (this.disposed) return
    if (!runtime.hasPendingWake() || !runtime.enabled || runtime.condemned) return
    // Out of the executor's finally block before dispatching: a turn must never
    // start inside the teardown of its predecessor.
    setImmediate(() => {
      if (this.disposed || runtime.isBusy() || !runtime.enabled) return
      // Drain the WHOLE queue at every boundary — a kick is owed per target, not
      // per message, and one turn drains every pending injection. Then fire at
      // most one kick: a skip_loop_append wake whose trigger message is
      // suppressed while the injection is pending (C1), so it adds nothing and
      // the drain delivers exactly once.
      const entries = runtime.takeAllPendingWakes()
      if (entries.length === 0) return
      const rep = pickKickRepresentative(entries, runtime.executor.getModelSeenSeq(), runtime.session)
      if (!rep) return   // every injection already drained mid-turn — nothing left to deliver
      // The router decides AFTER the take (the agent can be suspended between
      // the turn boundary and this tick), so a refusal must put the wake back —
      // dropping it here loses the only thing that would ever wake the loop on
      // that row.
      const woken = this.wakeWith(runtime, rep.event)
      if (!woken.woke) runtime.returnPendingWake(rep)
    })
  }

  /**
   * Main's turn-boundary hook, wired to `executor.onTurnSettled` in assemble.
   * Drains ONE pending wake into a successor turn — the mirror of
   * `consumePendingWake` for the loop that has no LoopRuntime. Idempotent and
   * self-gating: it re-checks busy/lifecycle on the next tick and puts the wake
   * back on refusal, so a suspended agent keeps the wake (the row is durable and
   * main reads it on resume regardless).
   */
  consumeMainWake(): void {
    if (this.disposed) return
    if (this.mainPendingWakes.length === 0) return
    // Out of the executor's finally block before dispatching: a turn must never
    // start inside the teardown of its predecessor.
    setImmediate(() => {
      if (this.disposed || this.deps.main.isBusy()) return
      const state = this.deps.main.getState()
      // Suspended/off cascade (§6.3): don't wake a stilled organism — leave the
      // wake queued for when it runs again.
      if (state === 'suspended' || state === 'off' || state === 'stopped') return
      // Drain the WHOLE queue at every boundary (a kick is owed per target, not
      // per message) and fire at most one kick — a skip_loop_append wake whose
      // trigger message is suppressed while the injection is pending (C1), so
      // it adds nothing and the drain delivers exactly once. Every injection
      // already drained mid-turn ⇒ no kick.
      const entries = this.mainPendingWakes.splice(0)
      if (entries.length === 0) return
      const rep = pickKickRepresentative(entries, this.deps.main.modelSeenSeq(), this.deps.main.session)
      if (!rep) return
      const value = createDispatch(rep.event, { scope: 'agent', loop: MAIN_LOOP })
      void this.deps.main.dispatch(value).catch(error => {
        console.error('[LoopPool] Queued wake turn on main failed:', error)
        this.mainPendingWakes.unshift(rep)
      })
    })
  }

  /**
   * The loop-level counterpart of the agent's `autostart`: every enabled loop
   * with `autostart: true` gets the kickoff message with a wake, so it runs a
   * first turn on its goal without waiting to be addressed. Called once per
   * agent start from `dispatchStartup` (so a hibernating or idle-started agent
   * does not spin its loops up); `loop_manage create` kicks a new loop the
   * same way at create time. One loop's failure does not stop the others.
   *
   * Returns the names actually woken.
   */
  async autostartLoops(): Promise<string[]> {
    if (this.disposed) return []
    const woken: string[] = []
    for (const loop of this.declaredLoops()) {
      if (!loop.autostart || loop.enabled === false) continue
      if (!this.runtimes.has(loop.name)) continue
      // The schema refuses this pair, but a config written past it (the
      // Studio's config save, a hand edit) can still carry one. Kicking a
      // loop "to work on its goal" with no goal would hand it nothing, so the
      // kickoff is refused and the log names the fix.
      if (!hasLoopGoal(loop)) {
        const message = `Autostart of loop "${loop.name}" refused: it has no goal. Add a goal or turn autostart off.`
        console.warn(`[LoopPool] ${message}`)
        this.logLoop('warn', 'loop_autostart_refused', loop.name, message)
        continue
      }
      try {
        const result = await this.sendToLoop(MAIN_LOOP, loop.name, LOOP_AUTOSTART_MESSAGE, true)
        if (result.woke) woken.push(loop.name)
        else console.warn(`[LoopPool] Autostart of loop "${loop.name}" delivered but did not wake: ${result.reason ?? 'unknown'}`)
      } catch (error) {
        console.error(`[LoopPool] Autostart of loop "${loop.name}" failed:`, error)
      }
    }
    return woken
  }

  // ===========================================================================
  // Mutation
  // ===========================================================================

  async createLoop(config: LoopConfig): Promise<LoopCreateResult> {
    try {
      const host = this.deps.getHostConfig()
      this.assertLoopsNotLocked(host)
      if (config.name === MAIN_LOOP) refuse('"main" is the implicit host loop and cannot be created.')
      // The pool decides duplicates, not the tool: the tool's hasLoop() check
      // is TOCTOU by construction.
      // Refused, not awaited: the caller may be the very turn the stop waits for.
      if (this.isBeingRemoved(config.name)) refuse(`The old loop "${config.name}" is still being removed. Try again in a moment.`)
      if (this.hasLoop(config.name)) refuse(`A loop named "${config.name}" already exists.`)
      const existing = host.loops ?? []
      if (existing.length >= MAX_SIDE_LOOPS) {
        refuse(`This agent already has ${existing.length} inner loops, the maximum (${MAX_SIDE_LOOPS}).`)
      }
      this.assertToolsGrantable(host, config.tools ?? [])

      // Config write FIRST, Map second (LoopPoolApi contract): a crash between
      // the two leaves a declared loop with no runtime, which the next assemble
      // reconciles. The reverse order would leave a runtime nothing owns.
      this.writeLoops(host, [...existing, config])

      const runtime = this.runtimes.get(config.name)
      const derived = runtime?.derived ?? deriveLoopConfig(this.deps.getHostConfig(), config)
      return { effectiveTools: derived.tools.filter(t => t.enabled).map(t => t.name) }
    } catch (error) {
      throw poolError('loop create', error)
    }
  }

  async updateLoop(name: string, patch: Partial<LoopConfig>): Promise<void> {
    try {
      if (name === MAIN_LOOP) refuse('main is the implicit host loop and is not managed here.')
      // Re-read live: a caller's stale snapshot must not resurrect a field that
      // changed under it.
      const host = this.deps.getHostConfig()
      this.assertLoopsNotLocked(host)
      const loops = host.loops ?? []
      const index = loops.findIndex(l => l.name === name)
      if (index < 0) refuse(`No inner loop named "${name}".`)
      if (this.stopping.get(name)?.reason === 'being deleted') refuse(this.notRunningText(name))

      const merged: LoopConfig = { ...loops[index], ...patch, name }
      this.assertToolsGrantable(host, merged.tools ?? [])

      const next = loops.slice()
      next[index] = merged
      // Re-derive binds IMMEDIATELY, not at the turn boundary: the executor
      // re-reads its tool snapshot before every model call, so a revocation
      // bites mid-turn — the fail-safe direction, and the one the owner means
      // when they take a tool away. What a running turn keeps is only the
      // config for the model call already in flight. `enabled: false` stops
      // the loop outright — reconcile aborts its in-flight turn.
      this.writeLoops(host, next)
    } catch (error) {
      throw poolError('loop update', error)
    }
  }

  /**
   * Main has full authority over its loops: a delete lands whenever main says
   * so, mid-turn included. A running loop is stopped first (`beginStop`:
   * condemn → abort → wait for the turn to settle and flush), THEN its stream
   * is archived, then the config entry goes. Nothing is refused for being
   * busy, and nothing the loop wrote is lost — the stream is write-through
   * and the settled turn has flushed its retry buffer before the archive
   * reads the rows.
   */
  async deleteLoop(name: string): Promise<LoopDeleteResult> {
    let stop: LoopStop | undefined
    try {
      if (name === MAIN_LOOP) refuse('main is the agent itself and cannot be deleted.')
      this.assertLoopsNotLocked(this.deps.getHostConfig())
      if (!(this.deps.getHostConfig().loops ?? []).some(l => l.name === name)) {
        refuse(`No inner loop named "${name}".`)
      }

      // Stop BEFORE the archive. Condemning happens synchronously inside, so
      // from this line on no timer, wake or invoke can start a turn whose
      // writes the multi-second `clearLoop` below would wipe.
      stop = this.beginStop(name, 'being deleted')
      const { interrupted } = await stop.stopped

      // Archive BEFORE dropping: the loop's stream is history and history is
      // not garbage. forceAudit because this wipe is unrecoverable — an
      // ordinary clear can be reconstructed from the stream's future, a deleted
      // loop has none.
      const archivedEntries = await this.archiveStream(name, 'delete')

      // Re-read the host config AFTER the awaits: the snapshot taken before
      // them is stale by however long the stop and archive took, and writing it
      // back would silently revert every config change made in that window.
      const freshHost = this.deps.getHostConfig()
      // A config edit removed the loop meanwhile: a loop declared under this
      // name now is a new one, and stays.
      if (this.stopping.get(name)?.reason !== 'being removed') {
        // Already torn down here — the reconcile that `writeLoops` triggers must
        // not tear it down a second time.
        this.declaredNames.delete(name)
        this.dropLoopTimers(name)
        this.writeLoops(freshHost, (freshHost.loops ?? []).filter(l => l.name !== name))
      }

      return { archivedEntries, interruptedTurn: interrupted }
    } catch (error) {
      throw poolError('loop delete', error)
    } finally {
      // Config written (or the delete failed): lift the stopping mark. On
      // failure the live config still declares the loop, so this rebuilds its
      // runtime — a failed delete must not leave a loop unable to take work.
      if (stop) this.finishStop(name, stop)
    }
  }

  /**
   * Take a loop out of service on main's authority. Synchronous: out of the
   * Map and into `stopping` in the same tick, so the router answers "is being
   * deleted" (not "is disabled") for the whole stop + archive, and reconcile
   * does not rebuild it until `finishStop`. A loop without a runtime is marked
   * too: its stream is archived all the same, and an earlier stop may still be
   * waiting for its turn, which this one then waits for as well.
   */
  private beginStop(name: string, reason: LoopStop['reason']): LoopStop {
    const runtime = this.runtimes.get(name)
    const stop: LoopStop = { reason, stopped: this.stopping.get(name)?.stopped ?? Promise.resolve({ interrupted: false }) }
    this.runtimes.delete(name)
    this.stopping.set(name, stop)
    if (runtime) stop.stopped = this.stopRuntime(runtime, reason)
    return stop
  }

  /** Abort the in-flight turn, wait for it to settle so every write has flushed, and dispose the runtime. */
  private async stopRuntime(runtime: LoopRuntime, reason: string): Promise<{ interrupted: boolean }> {
    const { name } = runtime
    const { interrupted, settled } = await runtime.stop(reason)
    if (interrupted) {
      this.logLoop(settled ? 'info' : 'warn', settled ? 'loop_turn_aborted' : 'loop_turn_abort_timeout', name,
        settled
          ? `Loop "${name}" was ${reason} mid-turn; its turn was aborted and its writes flushed`
          : `Loop "${name}" was ${reason} mid-turn; its turn did not settle within ${STOP_SETTLE_TIMEOUT_MS / 1000}s of the abort — proceeding, its executor is already stopped`)
    }
    runtime.dispose()
    return { interrupted }
  }

  /**
   * The stop is over: lift the `stopping` mark and, if the live config still
   * (or again) declares the loop enabled with no runtime behind it — the owner
   * re-enabled or re-added it while the stop ran — rebuild it. A delete calls
   * this only after its config write, so it never resurrects the loop it just
   * removed. A no-op when a later stop of the same loop took over.
   */
  private finishStop(name: string, stop: LoopStop): void {
    if (this.stopping.get(name) !== stop) return
    this.stopping.delete(name)
    if (this.disposed || this.runtimes.has(name)) return
    const host = this.deps.getHostConfig()
    const declared = (host.loops ?? []).find(l => l.name === name)
    if (!declared || declared.enabled === false) return
    this.createRuntime(host, declared)
    // The save that switched it on was answered before this.
    if (this.notInEffect.has(name)) emitAgentConfigChanged(this.deps.workspace, host)
  }

  /**
   * Archive a loop's stream into `adf_audit` under `loop:<name>` and clear it.
   * Every teardown crosses this — `loop_manage delete` and a config-edit
   * removal alike — so the history of a loop that no longer exists is never
   * silently dropped and never silently inherited by a later loop of the same
   * name. Forced regardless of the `audit.loop` setting: that flag governs
   * recoverable clears and compactions; a teardown has no future to
   * reconstruct from.
   */
  private async archiveStream(name: string, via: 'delete' | 'config'): Promise<number> {
    const view = this.deps.workspace.forLoop(name)
    const { archivedEntries } = await view.clearLoop({ forceAudit: true })
    this.logLoop('info', 'loop_torn_down', name,
      archivedEntries > 0
        ? `Loop "${name}" removed via ${via}; ${archivedEntries} stream ${archivedEntries === 1 ? 'entry' : 'entries'} archived to adf_audit under "loop:${name}"`
        : `Loop "${name}" removed via ${via}; its stream was empty, nothing to archive`)
    return archivedEntries
  }

  /**
   * A loop removed by a config edit (Studio, hand edit, sys_update_config) gets
   * the same teardown as a `loop_manage delete`: stop, archive, drop timers.
   * Reconcile is synchronous, so the stop's async tail runs here; the runtime
   * is already out of the Map by the time reconcile returns.
   */
  private async teardownRemoved(name: string): Promise<void> {
    const stop = this.beginStop(name, 'being removed')
    try {
      await stop.stopped
      if (this.disposed) return
      await this.archiveStream(name, 'config')
    } catch (error) {
      console.error(`[LoopPool] Teardown of removed loop "${name}" failed:`, error)
      this.logLoop('error', 'loop_teardown_failed', name,
        `Teardown of removed loop "${name}" failed; its stream may still be in adf_loop: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.finishStop(name, stop)
    }
  }

  /** `enabled: false` on a running loop: stop it now, then let a re-enable
   *  that landed meanwhile rebuild it. */
  private async disableRuntime(name: string): Promise<void> {
    const stop = this.beginStop(name, 'being disabled')
    try {
      await stop.stopped
    } catch (error) {
      console.error(`[LoopPool] Disabling loop "${name}" failed:`, error)
    } finally {
      this.finishStop(name, stop)
    }
  }

  /**
   * Timers of a deleted loop are dropped and logged, never re-pointed at main:
   * an orphan that fell back to main would run its schedule with main's
   * unattenuated authority (review B3).
   */
  private dropLoopTimers(name: string): void {
    let dropped = 0
    let kept = 0
    try {
      ({ dropped, kept } = dropTimersForLoop(this.deps.workspace, name))
    } catch (error) {
      console.error(`[LoopPool] Failed to drop timers for loop "${name}":`, error)
    }
    if (dropped > 0) {
      this.logLoop('info', 'loop_timers_dropped', name,
        `Dropped ${dropped} timer(s) belonging to deleted loop "${name}" — orphaned timers are never re-pointed at main`)
    }
    if (kept > 0) {
      this.logLoop('warn', 'loop_timers_locked_kept', name,
        `Kept ${kept} locked timer(s) belonging to deleted loop "${name}" — a lock is human-only and survives the loop; unlock or delete them in Studio`)
    }
  }

  /**
   * The enforcement (deriveTools subtracts silently, which is fail-safe, not
   * enforcement) — and every non-tool caller crosses it too.
   *
   * One bucket refuses and one does not: an UNKNOWN name is a typo worth
   * failing on, but a name the owner merely switched off is a preference. The loop is created carrying it,
   * ungranted, and gains it if the owner ever turns it back on.
   */
  /**
   * `loop_manage` writes `config.loops` without passing through
   * `sys_update_config`, so it must honor the owner's hard lock on that path
   * itself — the same `locked_fields` sentence, or the lock is enforced at one
   * door and silently ignored at the other (review I1).
   */
  private assertLoopsNotLocked(host: AgentConfig): void {
    const locked = host.locked_fields ?? []
    if (locked.includes('loops') || locked.some(f => f.startsWith('loops.'))) {
      refuse("'loops' is locked.")
    }
  }

  private assertToolsGrantable(host: AgentConfig, tools: string[]): void {
    if (tools.length === 0) return
    const { unknown } = validateLoopToolList(host, tools)
    if (unknown.length === 0) return
    refuse(
      `Cannot grant those tools — no such tool on this agent: ${unknown.join(', ')}. ` +
      `Available: ${listAvailableLoopTools(host).join(', ') || '(none)'}.`
    )
  }

  /**
   * Persist `loops` through the host's own save path and fan the change out.
   * `metadata.updated_at` is bumped because it keys the executor's tool
   * snapshot cache — without it a re-derived loop would keep serving the old
   * tool schema.
   */
  private writeLoops(host: AgentConfig, loops: LoopConfig[]): void {
    const next: AgentConfig = {
      ...host,
      loops,
      metadata: { ...host.metadata, updated_at: new Date().toISOString() },
    }
    this.deps.saveConfig(next)
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  /**
   * Bring the Map in line with `config.loops`: build runtimes for enabled
   * loops, re-derive the ones that already exist, and drop the rest. Called at
   * construction and from the single config-change choke point, so a loop
   * declared by a hand-edited .adf, by `loop_manage`, or by Studio all arrive
   * the same way.
   */
  reconcile(host: AgentConfig): void {
    if (this.disposed) return
    const declared = host.loops ?? []
    const names = new Set(declared.map(l => l.name))

    // A loop removed by a config edit gets the same treatment as one removed by
    // loop_manage: its timers are dropped and logged, never left behind. A
    // surviving schedule is not merely litter — it re-points at main the moment
    // the router can't find its loop (review B3), and a loop later recreated
    // under the same name would silently inherit a stranger's wake times.
    // Tracked by NAME, not by runtime: a disabled loop has no runtime but can
    // still own timers from when it ran.
    for (const name of this.declaredNames) {
      if (names.has(name)) continue
      this.dropLoopTimers(name)
      // Same teardown as loop_manage delete: stop now (mid-turn included),
      // archive the stream to adf_audit, and only then forget it.
      void this.teardownRemoved(name)
    }
    this.declaredNames = names

    // A runtime with no declaration at all (never in declaredNames — e.g. a
    // pool built against a config that lost the loop before its first
    // reconcile) is stopped the same way.
    for (const name of Array.from(this.runtimes.keys())) {
      if (names.has(name)) continue
      void this.teardownRemoved(name)
    }

    for (const loop of this.notInEffect.keys()) if (!names.has(loop)) this.notInEffect.delete(loop)
    for (const loop of declared) {
      const runtime = this.runtimes.get(loop.name)
      const enabled = loop.enabled !== false
      if (!enabled) this.notInEffect.delete(loop.name)
      if (!runtime) {
        // A loop mid-stop is rebuilt by finishStop once the stop is over, not
        // here — its old executor may still be settling on the same stream.
        if (enabled && !this.stopping.has(loop.name)) this.createRuntime(host, loop)
        continue
      }
      runtime.config = loop
      if (!enabled) {
        // A disabled loop is a real, addressable loop — its stream still takes
        // appends. It just has no mind running: main said stop, so the
        // in-flight turn (if any) is aborted now, not finished first. The
        // stream keeps everything the turn wrote up to the abort.
        void this.disableRuntime(loop.name)
        continue
      }
      this.rederive(host, runtime)
    }
  }

  private rederive(host: AgentConfig, runtime: LoopRuntime): void {
    try {
      const derived = deriveLoopConfig(host, runtime.config)
      this.syncProvider(runtime, derived)
      runtime.derived = derived
      // The DERIVED config, never the raw host config: handing a loop
      // executor the host config is total attenuation loss (review D6b).
      runtime.executor.updateConfig(derived)
      runtime.callHandler?.updateConfig(derived)
      this.syncLoopRegistry(runtime)
    } catch (error) {
      console.error(`[LoopPool] Failed to re-derive loop "${runtime.name}":`, error)
    }
  }

  /**
   * Put a loop on the provider its derived config selects. One that cannot be
   * built must not hold back the rest of the config (a revoked tool above
   * all): the loop keeps a provider, and the next config change tries again.
   */
  private syncProvider(runtime: LoopRuntime, derived: AgentConfig): void {
    const use = (provider: LLMProvider): void => {
      if (runtime.executor.getProvider() !== provider) runtime.executor.updateProvider(provider)
    }
    // No model override: the loop runs main's provider, whatever it held.
    if (!runtime.config.model) {
      this.notInEffect.delete(runtime.name)
      use(this.deps.getProvider())
      runtime.providerBuiltFor = null
      return
    }
    // An override (even main's own model): a new provider only on main's
    // rule (providerSelectionChanged), so it keeps its instance when main moves.
    if (runtime.providerBuiltFor && !providerSelectionChanged(runtime.providerBuiltFor, derived)) return
    const { provider, settled } = this.providerFor(derived, runtime.name, runtime.executor.getProvider())
    use(provider)
    runtime.providerBuiltFor = settled ? derived : null
  }

  modelsNotInEffect(): ModelNotInEffect[] {
    return [...this.notInEffect.values()]
  }

  modelNotInEffect(name: string): ModelNotInEffect | undefined {
    return this.notInEffect.get(name)
  }

  /**
   * Main's provider was replaced outside a config change (its key was
   * unlocked): inheriting loops take the new one, and a loop with its own
   * provider gets a new one when `stale` says its current one is unusable.
   */
  refreshProviders(stale: (provider: LLMProvider) => boolean): void {
    if (this.disposed) return
    for (const runtime of this.runtimes.values()) {
      const current = runtime.executor.getProvider()
      if (current && stale(current)) runtime.providerBuiltFor = null
      this.syncProvider(runtime, runtime.derived)
    }
  }

  private createRuntime(host: AgentConfig, loop: LoopConfig): LoopRuntime | null {
    try {
      const derived = deriveLoopConfig(host, loop)
      const workspace = this.deps.workspace.forLoop(loop.name)
      const session = new AgentSession(workspace)
      // A1: NO eager stream hydration here. Loading every loop's full transcript
      // at assemble is a ~1.5-4.5s boot freeze + ~500MB at 50x6 and is redundant:
      // dispatch() and injectWithoutWake() both lazily rehydrate a cold session
      // (session.messages.length === 0) from the DB before their first turn. The
      // session starts empty and is filled on first use.

      // A copy of main's registry: the tool INSTANCES are shared (they take the
      // workspace per call, and the shared ones carry host wiring a loop must
      // not lose — sys_fetch's daemon-port guard, the mesh tools' registration).
      // The instances that bind a workspace, a config or the call handler at
      // CONSTRUCTION are rebound below; sharing those would hand the loop
      // main's stream and main's authority.
      const registry = new ToolRegistry()
      registry.initialDiscovery = this.deps.registry.initialDiscovery
      for (const tool of this.deps.registry.getAll()) registry.register(tool)

      const callHandler = this.deps.adfCallHandler?.forLoop(workspace, derived, registry) ?? null

      const { provider, settled } = this.providerFor(derived, loop.name)
      // The root config can gain pre_llm_hook after this side-loop runtime
      // exists. Keep its loop-bound runner available so the next re-derived
      // config applies it without reconstructing the executor.
      const preLlmHookRunner = this.deps.codeSandboxService && callHandler
        ? new PreLlmHookRunner(workspace, this.deps.codeSandboxService, callHandler, derived.id)
        : null
      const executor = new AgentExecutor(
        derived,
        provider,
        registry,
        session,
        this.deps.basePrompt,
        this.deps.toolPrompts,
        this.deps.compactionPrompt,
        preLlmHookRunner,
        this.deps.networks,
      )
      if (this.deps.basePromptSource) executor.setBasePromptSource(this.deps.basePromptSource)
      callHandler?.attachSession(session)
      callHandler?.followProvider(() => executor.getProvider() ?? provider)
      const modelHandler = callHandler ?? this.deps.adfCallHandler
      executor.setModelProviderFactory(modelHandler ? (model) => modelHandler.providerForModel(model) : null)

      const runtime = new LoopRuntime({
        name: loop.name, config: loop, derived, workspace, session, executor, registry, callHandler,
      })
      if (loop.model && settled) runtime.providerBuiltFor = derived

      this.rebindBoundTools(runtime)

      // Events carry their loop so the renderer can key its store by loop; the
      // executor's own emit signature is untouched (contract A1).
      executor.on('event', (event: AgentExecutionEvent) => {
        this.deps.onLoopEvent({ ...event, loop: loop.name })
      })
      executor.onTurnSettled = () => this.consumePendingWake(runtime)
      runtime.onTurnBoundary = () => this.consumePendingWake(runtime)
      // A loop's own end-of-turn state transitions apply to ITS executor. The
      // trigger evaluator's completion and tool-call hooks are deliberately NOT
      // wired: only main feeds setDisplayState (RT-F4). Task creation is: a
      // loop's pending_approval row must reach on_task_create (remote-approval
      // lambdas) exactly as main's does, or nothing but a human could answer it.
      executor.onTaskCreated = this.deps.onTaskCreated
      executor.onTaskCompleted = (_taskId, tool, status, result, _error, sideEffects) => {
        if (!sideEffects?.endTurn || status !== 'completed' || !result) return
        if (tool !== 'sys_set_state' && tool !== 'adf_shell') return
        try {
          const parsed = JSON.parse(result) as { target_state?: string }
          if (parsed.target_state) executor.applyDeferredStateTransition(parsed.target_state)
        } catch { /* invalid tool result; the executor already surfaced it */ }
      }
      if (callHandler) {
        callHandler.onLambdaToolEndTurn = (tool, resultContent) => {
          if (tool !== 'sys_set_state' && tool !== 'adf_shell') return
          try {
            const parsed = JSON.parse(resultContent) as { target_state?: string }
            if (parsed.target_state) executor.applyDeferredStateTransition(parsed.target_state)
          } catch { /* invalid tool result */ }
        }
        callHandler.onTaskCreated = this.deps.onTaskCreated
        callHandler.onContextInjected = (event) => this.deps.onLoopEvent({ ...event, loop: loop.name })
        // task_resolve from this loop's code resumes whichever executor holds
        // the task; a protection denial from its code parks an override on
        // THIS loop's executor, shown in this loop's tab.
        callHandler.onHilApproved = this.deps.resolveHilTask
        callHandler.requestProtectionApproval = async (method, args, protection) =>
          runtime.closed ? LOOP_STOPPED_DENIAL : executor.requestProtectionApproval(method, args, protection)
      }

      this.runtimes.set(loop.name, runtime)
      return runtime
    } catch (error) {
      console.error(`[LoopPool] Failed to build runtime for loop "${loop.name}":`, error)
      this.logLoop('error', 'loop_start_failed', loop.name,
        `Could not start loop "${loop.name}": ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * A loop's `model` override needs a provider for that model config — its
   * own `provider` id when it names one, else the host's, with the loop's
   * model id and params.
   *
   * The host's provider factory rides on the call handler, so a host that wired
   * one (sys_code/sys_lambda enabled) gets per-loop models. A host that did NOT
   * falls back to main's provider — the loop still runs, but on the agent's
   * model while its system prompt claims the override, so the fallback is
   * kept in `notInEffect` and logged (once until its text changes) instead of
   * happening silently (review M4a/M4b).
   *
   * A cross-provider override is honoured: the factory resolves credentials
   * by the override's provider id (app settings or the ADF's own providers
   * list), never by the host's. It is NEVER silently downgraded — a loop that
   * asks for another provider and cannot get it must not run through the
   * host's client with a foreign model id (that produced 400s like "'grok-4.6'
   * is not supported when using Codex with a ChatGPT account"), so a
   * running loop keeps `current` and one without it does not start (throws).
   *
   * `getProvider()` is read on every call, never captured: a host model change
   * must reach every non-overriding loop (review M4d).
   *
   * Compared with what main's provider was BUILT for, not with the saved
   * config: after a model change that could not be built the two differ, and a
   * loop pinned to the new model must not take main's old client for it.
   * `settled` false: main's provider stands in for now, so ask again at the
   * next config change.
   */
  private providerFor(derived: AgentConfig, loopName: string, current?: LLMProvider | null): { provider: LLMProvider; settled: boolean } {
    const before = this.notInEffect.get(loopName)
    this.notInEffect.delete(loopName)
    const hostProvider = this.deps.getProvider()
    const hostConfig = this.deps.getHostConfig()
    const runningConfig = this.deps.getProviderConfig?.() ?? hostConfig
    const running = runningConfig.model
    const model = derived.model
    if (!model) return { provider: hostProvider, settled: true }
    const providerId = model.provider || hostConfig.model?.provider || ''
    const crossProvider = providerId !== (running?.provider || '')
    const modelId = model.model_id
    if (!crossProvider && (!modelId || modelId === running?.model_id)) {
      return { provider: hostProvider, settled: !providerSelectionChanged(runningConfig, hostConfig) }
    }

    let error: unknown
    try {
      const forModel = this.deps.adfCallHandler?.providerForModel({ ...model, provider: providerId })
      if (forModel) return { provider: forModel, settled: true }
    } catch (err) {
      error = err
    }
    const standIn = crossProvider ? current : hostProvider
    const state = modelNotInEffect(loopName, { ...derived, model: { ...model, provider: providerId } }, error ?? 'its own model needs code execution, which is off', standIn)
    // Without code execution a repeat changes nothing.
    this.notInEffect.set(loopName, error ? state : { ...state, fix: undefined })
    if (!standIn) throw new Error(state.text)
    if (before?.text !== state.text) {
      if (crossProvider) this.logLoop('error', 'loop_provider_failed', loopName, state.text)
      else this.logLoop('warn', 'loop_model_override_ignored', loopName, state.text)
    }
    return { provider: standIn, settled: false }
  }

  /**
   * Replace the registry entries that bind a workspace, a config or the call
   * handler at construction. Everything else is shared with main.
   */
  private rebindBoundTools(runtime: LoopRuntime): void {
    const granted = new Set(runtime.derived.tools.filter(t => t.enabled).map(t => t.name))
    const filePath = this.deps.workspace.getFilePath()
    // Read at use: runtime.derived is replaced when the host config changes.
    const timeout = () => runtime.derived.limits?.execution_timeout_ms

    // Inter-loop tools: granted like any other tool now (host-enabled AND in
    // this loop's allow-list), so the registration follows `granted`. The
    // unregister branch is not cosmetic — the copied registry starts out
    // holding MAIN's instances, and a mute loop must not find one there.
    if (granted.has('loop_send')) {
      runtime.registry.register(new LoopSendTool(() => this))
    } else {
      runtime.registry.unregister('loop_send')
    }
    if (granted.has('loop_list')) {
      runtime.registry.register(new LoopListTool(() => this))
    } else {
      runtime.registry.unregister('loop_list')
    }
    // A granted loop_manage manages the agent's flat roster (siblings); the
    // tool itself refuses a loop updating or deleting itself.
    if (granted.has('loop_manage')) {
      runtime.registry.register(new LoopManageTool(() => this, this.deps.networks))
    } else {
      runtime.registry.unregister('loop_manage')
    }

    if (granted.has('adf_shell')) {
      // Main's shell holds MAIN's workspace and gates on MAIN's config — and
      // the shell can call tools by name, so sharing it would hand the loop
      // main's stream and main's toolset in one step.
      const shell = new ShellTool(
        runtime.registry,
        runtime.workspace,
        () => runtime.executor.getConfig(),
        this.deps.mcpManager,
      )
      // Approvals park on THIS loop's executor, so they show in this loop's
      // tab. Interactive shell approvals have no auto-deny, as on main.
      shell.onApprovalRequired = async (toolName, command, input) =>
        !runtime.closed && runtime.executor.requestApproval(toolName, { command, ...input })
      shell.onProtectionBlocked = async (toolName, input, protection) =>
        runtime.closed ? LOOP_STOPPED_DENIAL : runtime.executor.requestProtectionApproval(toolName, input, protection, { timeoutMs: null })
      runtime.registry.register(shell)
    } else {
      runtime.registry.unregister('adf_shell')
    }

    // The fallback is an UNCONDITIONAL unregister, not `else if (!granted)`:
    // the copied registry starts out holding MAIN's instances, which are bound
    // to main's call handler and main's workspace. When the loop is granted the
    // tool but the pool cannot rebuild it (no sandbox, no per-loop handler), an
    // `else if` would leave main's handler-bound instance sitting in the loop's
    // registry — the exact authority leak the rebinding exists to close.
    const sandbox = this.deps.codeSandboxService
    if (granted.has('sys_code') && sandbox) {
      // A sandbox of the loop's own: saved state, and helpers bound to the
      // loop's call handler, must not cross between loops.
      runtime.registry.register(new SysCodeTool(sandbox, filePath, runtime.callHandler ?? undefined, timeout, loopSandboxId(filePath, runtime.name)))
    } else {
      runtime.registry.unregister('sys_code')
    }
    // Normal sys_lambda access remains declaration-dependent. A live-added
    // hook uses its private registry/backend instead of this loop registry.
    if (granted.has('sys_lambda') && sandbox && runtime.callHandler) {
      runtime.registry.register(new SysLambdaTool(sandbox, runtime.callHandler, filePath, timeout))
    } else {
      runtime.registry.unregister('sys_lambda')
    }
  }

  /** Re-apply the bound-tool rebinding after a re-derive changed the toolset. */
  private syncLoopRegistry(runtime: LoopRuntime): void {
    // Pick up instances main gained since this runtime was built (an MCP server
    // connecting registers its mcp_* tools into the host registry at runtime).
    // New names only — the loop's own rebound shell/sys_code/sys_lambda must not
    // be overwritten by main's.
    for (const tool of this.deps.registry.getAll()) {
      if (!runtime.registry.get(tool.name)) runtime.registry.register(tool)
    }
    this.rebindBoundTools(runtime)
  }

  private disposeRuntime(name: string): void {
    const runtime = this.runtimes.get(name)
    if (!runtime) return
    this.runtimes.delete(name)
    runtime.dispose()
    this.deps.codeSandboxService?.destroy(loopSandboxId(this.deps.workspace.getFilePath(), name))
  }

  /**
   * Release the in-memory history of main and of every side loop that has been
   * idle for `idleMs`; the stream keeps it and the next dispatch reads it back.
   * Called by RuntimeService on a timer. Each loop is gated on its OWN state
   * (RT-F9), so a busy one never keeps another in memory. Returns how many
   * sessions were released.
   */
  sweepIdle(idleMs: number, minMessages = 50): number {
    if (this.disposed) return 0
    const { main } = this.deps
    let released = 0
    if (this.releaseIfIdle({
      name: MAIN_LOOP,
      session: main.session,
      state: main.getState(),
      busy: main.isBusy(),
      wakeOwed: this.mainPendingWakes.length > 0,
    }, idleMs, minMessages)) released++
    for (const runtime of this.runtimes.values()) {
      if (this.releaseIfIdle({
        name: runtime.name,
        session: runtime.session,
        state: runtime.executor.getState(),
        busy: runtime.isBusy(),
        wakeOwed: runtime.hasPendingWake(),
      }, idleMs, minMessages)) released++
    }
    return released
  }

  /** `busy` covers what `state` misses: an executor reads 'idle' during the
   *  awaits before its first model call and between queued turns. */
  private releaseIfIdle(
    loop: { name: string; session: AgentSession; state: string; busy: boolean; wakeOwed: boolean },
    idleMs: number,
    minMessages: number,
  ): boolean {
    const { session } = loop
    const idleFor = Date.now() - session.lastUsedAt
    if (idleFor < idleMs) return false
    if (loop.state !== 'idle' && loop.state !== 'stopped' && loop.state !== 'error') return false
    if (loop.busy || loop.wakeOwed) return false
    if (!this.pendingInjectionsAreReplayable(session)) return false
    const count = session.getMessages().length
    if (count <= minMessages) return false
    session.flushToLoop()
    // A failed flush keeps its buffer by contract; a release would drop it and
    // the rows with it.
    if (session.hasPendingWrites()) return false
    session.release()
    // No on_logs trigger: an agent woken by its own release would run a turn,
    // go idle and be released again, for as long as it is loaded.
    try {
      this.deps.workspace.insertLog('info', 'loop', 'session_released', loop.name,
        `Released ${count} in-memory messages of loop "${loop.name}" after ${Math.round(idleFor / 60_000)}m idle; adf_loop keeps the full history and the next turn reads it back`,
        undefined, { trigger: false })
    } catch { /* observability is never fatal */ }
    return true
  }

  /**
   * True when nothing queued needs this session kept in memory.
   *
   * A pending context injection normally pins a session open: an unkeyed
   * `loop_inject` notice exists ONLY in that queue (its loop row is audit-only
   * and deliberately never replayed). release() keeps the queue, but a
   * session with such a notice stays as it is. A row
   * appended to the stream BEFORE it was queued (a `wake: false` loop_send, a
   * timer) is the exception: a rehydrate restores it as an ordinary user
   * message, so it does not pin a quiet loop's session in memory indefinitely
   * (review m11).
   *
   * `loop_inject` accepts any category, 'loop' included, so its
   * `[Context: ` row prefix is checked too: restoreMessages skips those rows.
   *
   * Conservative by construction: one other injection in the queue and the
   * whole session stays.
   */
  private pendingInjectionsAreReplayable(session: AgentSession): boolean {
    // A wake:true injection whose boundary kick is still owed is NOT
    // replayable: releasing would silently downgrade that wake to
    // read-on-next-run. It is pending only briefly (until the next boundary).
    return session.peekPendingContextInjections().every(injection =>
      injection.category === 'loop' && typeof injection.seq === 'number' && injection.wake !== true
      && !injection.text.startsWith('[Context: '))
  }

  /** Stop every loop. The agent's suspend/off cascade and teardown both land here. */
  stopAll(): void {
    for (const name of Array.from(this.runtimes.keys())) this.disposeRuntime(name)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.mainPendingWakes = []
    this.stopping.clear()
    this.stopAll()
  }

  private logLoop(level: string, event: string, target: string | null, message: string): void {
    try { this.deps.workspace.insertLog(level, 'loop', event, target, message) } catch { /* observability is never fatal */ }
  }
}
