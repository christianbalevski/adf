import { createHmac, randomBytes } from 'node:crypto'
import net from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { nanoid } from 'nanoid'
import { AgentNetworks } from '../services/agent-network'
import type {
  BindingSummary,
  BindOptions,
  EndpointSummary,
  StreamBindEndpoint,
  StreamBindConfig,
  StreamBindingDeclaration,
  UmbilicalFilter,
} from '../../shared/types/adf-v02.types'
import type { WsConnectionManager, WsRawBindingHandle } from '../services/ws-connection-manager'
import { containerWorkspacePath, type PodmanService } from '../services/podman.service'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { emitUmbilicalEvent } from './emit-umbilical'
import { hostProgramRefusals } from './owner-refusals'
import { getUmbilicalBus } from './umbilical-bus'
import { compileUmbilicalFilter, compileWhenExpression } from './umbilical-filter'
import type { ProtectionDenial } from '../../shared/types/tool.types'
import {
  commandText,
  describeHostBinding,
  declaredRequest,
  isHostProcess,
  pinHostBinding,
  readStreamBindings,
  requestProblem,
  resolveStreamWs,
  STREAM_BIND_DEFAULTS as DEFAULT_OPTIONS,
  usesHostProcess,
  type HostBindingContext,
  type HostStart,
  type StreamBindRequest,
} from '../../shared/utils/host-stream-bindings'
import { cleanText } from '../../shared/utils/review-text'
import { hostBindingContext } from '../services/host-binding-files'
import type { HostBindingGate } from '../services/host-binding-grants'
import { stopTree, trackChild } from '../utils/child-registry'

interface StreamEndpointRuntime {
  summary: EndpointSummary
  readable: boolean
  writable: boolean
  onData(listener: (data: Buffer) => void | Promise<void>): void
  onClose(listener: (reason: string) => void | Promise<void>): void
  onError(listener: (error: Error) => void | Promise<void>): void
  write(data: Buffer): Promise<void>
  close(reason?: string): void
  dispose(): void
  /**
   * Stop the source producing data. Present only on endpoints that can exert
   * real backpressure; a source without `pause` forces the pump to drop frames
   * once its queue is over the high-water mark rather than buffer without limit.
   */
  pause?(): void
  resume?(): void
}

/**
 * One direction of the pump. Chunks land in `queue` as they arrive and are
 * written serially by a single drain loop, so ordering is preserved while
 * `queuedBytes` stays a hard, observable bound on memory held per direction.
 */
interface PumpQueue {
  queue: Buffer[]
  queuedBytes: number
  paused: boolean
  draining: boolean
  /** Resolves when the current drain loop finishes; awaited on terminate. */
  chain: Promise<void>
}

function createPumpQueue(): PumpQueue {
  return { queue: [], queuedBytes: 0, paused: false, draining: false, chain: Promise.resolve() }
}

/** Shared drop counter — endpoints increment it without knowing the binding. */
interface DropCounter {
  count: number
}

interface EndpointContext {
  binding_id: string
  drops: DropCounter
  /** Throws when this bind may no longer open. Call it before starting anything that has to be stopped again. */
  assertMayOpen: () => void
}

interface ActiveBinding {
  binding_id: string
  aConfig: StreamBindEndpoint
  bConfig: StreamBindEndpoint
  a: StreamEndpointRuntime
  b: StreamEndpointRuntime
  bidirectional: boolean
  origin: 'imperative' | 'declarative'
  declaration_id?: string
  status: 'pending' | 'active' | 'draining'
  created_at: number
  bytes_a_to_b: number
  bytes_b_to_a: number
  drops: DropCounter
  last_flow_at: number
  /** Counters as of the last flow_summary, so an idle tick emits nothing. */
  last_summary?: { bytes_a_to_b: number; bytes_b_to_a: number; frames_dropped: number; status: string }
  options: Required<BindOptions>
  summaryTimer?: ReturnType<typeof setInterval>
  terminating: boolean
  aToB: PumpQueue
  bToA: PumpQueue
}

/** A bind in progress; `a` is set once that endpoint is open. */
interface OpeningBinding {
  aConfig: StreamBindEndpoint
  bConfig: StreamBindEndpoint
  a?: StreamEndpointRuntime
  declaration_id?: string
  /** The version being opened. */
  declaration?: StreamBindingDeclaration
  /** `a` was closed again: this bind must fail, whatever the config says by then. */
  closed?: boolean
}

interface PendingDeclarativeBinding {
  declaration: StreamBindingDeclaration
  created_at: number
  last_error?: string
  attempts: number
  retryTimer?: ReturnType<typeof setTimeout>
  connecting?: boolean
  pendingEmitted: boolean
  /** The wait for the owner's switch was logged (once per record). */
  waitLogged?: boolean
}

/** Per process. Marks what a question was about, so that the same request is known after the agent restarted; the content can hold secrets. */
const REFUSAL_KEY = randomBytes(32)

/** What a bind with a host process was asked to open, and what allows it. */
interface HostRequest {
  request: StreamBindRequest
  /** Declared: the owner's switch decides. */
  declarationId?: string
  /** From the agent: the content the owner approved for this one start. */
  approvedContent?: string
}

/** A stream_bind call that starts a program on the owner's computer; the owner must approve this exact request. */
export class HostApprovalRequiredError extends Error {
  constructor(readonly protection: ProtectionDenial) {
    super('This starts a program on the owner\'s computer. The owner must approve this exact request; nothing was started.')
  }
}

/** Unanswered and denied approvals kept; past this the oldest must be asked again. */
const MAX_OPEN_APPROVALS = 200

/** After this many refusals nothing more is asked until the owner writes to the agent. */
const MAX_REFUSALS = 3

/** How the owner sees an environment value that the question hides or shortens. */
const QUESTION_REVEAL = 'shown by adf task AGENT TASK --json'

/** Declarative retry backoff: 1s, 2s, 4s … capped. */
const MATERIALIZE_BASE_RETRY_MS = 1000
const MATERIALIZE_MAX_RETRY_MS = 60_000

/** Declarations that cannot be used, named in one log entry. */
const MAX_PROBLEMS_LOGGED = 20

/** Process stderr is drained into agent logs, bounded by these. */
const STDERR_MAX_LINE_CHARS = 1000
const STDERR_MAX_BUFFERED_LINES = 50
const STDERR_FLUSH_INTERVAL_MS = 1000

export class StreamBindingManager {
  private bindings = new Map<string, ActiveBinding>()
  private opening = new Set<OpeningBinding>()
  private pendingDeclarations = new Map<string, PendingDeclarativeBinding>()
  private declarations = new Map<string, StreamBindingDeclaration>()
  private stopped = false
  private problemsSaid = ''
  /** By endpoint object: each bind and each pending declaration has its own. */
  private readonly hostRequests = new WeakMap<StreamBindEndpoint, HostRequest>()
  /** ProtectionDenial.request → the exact content the owner is asked about. Used once; gone after a restart. */
  private readonly openApprovals = new Map<string, string>()
  private readonly hostContext: HostBindingContext
  private readonly detachGate: (() => void) | undefined

  constructor(
    private readonly agentId: string,
    private readonly agentName: string,
    private readonly agentFilePath: string,
    private config: StreamBindConfig | undefined,
    private readonly wsConnectionManager: WsConnectionManager | null,
    private readonly podmanService: PodmanService | null = null,
    private readonly workspace: AdfWorkspace | null = null,
    /** The owner's switches; without them no declared host process starts. */
    private readonly hostGate: HostBindingGate | null = null,
    private readonly networks: AgentNetworks,
  ) {
    this.hostContext = hostBindingContext({ agentId, filePath: agentFilePath }, id => {
      // A pending grant check can race workspace shutdown. An unreadable
      // WebSocket destination cannot authorize a host process.
      let configured
      try { configured = workspace?.getAgentConfig().ws_connections } catch { return null }
      return resolveStreamWs(id, wsConnectionManager?.describeConnection(agentFilePath, id), configured)
    })
    this.detachGate = hostGate?.attach({
      switched: (bindingId, on) => this.hostSwitched(bindingId, on),
      bindings: () => this.bindingsSummary(),
      context: this.hostContext,
    })
  }

  async bind(input: {
    a: StreamBindEndpoint
    b: StreamBindEndpoint
    bidirectional?: boolean
    options?: BindOptions
    origin?: 'imperative' | 'declarative'
    declaration_id?: string
    binding_id?: string
    /** The question this approved stream_bind call answers (ProtectionDenial.request). */
    approval?: string
  }): Promise<{ binding_id: string }> {
    // Its own copy: what is checked is what is opened.
    input = { ...input, a: structuredClone(input.a), b: structuredClone(input.b), options: { ...input.options } }
    const problem = requestProblem({ a: input.a, b: input.b, options: input.options })
    if (problem) throw new Error(`This stream binding cannot be opened. ${problem}`)
    const networkError = this.networkRefusal()
    if (networkError) throw new Error(networkError)
    if (usesHostProcess(input)) this.checkHostRequest(input)
    if (input.b.kind === 'umbilical') {
      throw new Error('umbilical endpoints are read-only and cannot appear as b')
    }

    const binding_id = input.binding_id ?? nanoid(12)
    if (this.bindings.has(binding_id)) throw new Error(`Binding already exists: ${binding_id}`)
    const bidirectional = input.a.kind === 'umbilical' ? false : input.bidirectional === true
    const options = { ...DEFAULT_OPTIONS, ...(input.options ?? {}) }
    options.flow_summary_interval_ms = Math.max(100, options.flow_summary_interval_ms)
    options.queue_high_water_bytes = Math.max(1, options.queue_high_water_bytes)
    options.drain_timeout_ms = Math.max(0, options.drain_timeout_ms)

    const drops: DropCounter = { count: 0 }
    const declaration = input.declaration_id ? this.declarations.get(input.declaration_id) : undefined
    const opening: OpeningBinding = { aConfig: input.a, bConfig: input.b, declaration_id: input.declaration_id, declaration }
    const context: EndpointContext = { binding_id, drops, assertMayOpen: () => this.assertMayOpen(opening) }

    const a = opening.a = await this.createEndpoint(input.a, 'a', context)
    let b: StreamEndpointRuntime | null = null
    this.opening.add(opening)
    try {
      b = await this.createEndpoint(input.b, 'b', context)
      if (!a.readable) throw new Error('endpoint a is not readable')
      if (!b.writable) throw new Error('endpoint b is not writable')
      if (bidirectional && (!b.readable || !a.writable)) {
        throw new Error('bidirectional bindings require both endpoints to be readable and writable')
      }
      // Opening is async: a config save or stopAll may have landed meanwhile.
      this.assertMayOpen(opening)

      const binding: ActiveBinding = {
        binding_id,
        aConfig: input.a,
        bConfig: input.b,
        a,
        b,
        bidirectional,
        origin: input.origin ?? 'imperative',
        declaration_id: input.declaration_id,
        status: 'active',
        created_at: Date.now(),
        bytes_a_to_b: 0,
        bytes_b_to_a: 0,
        drops,
        last_flow_at: Date.now(),
        options,
        terminating: false,
        aToB: createPumpQueue(),
        bToA: createPumpQueue(),
      }

      this.bindPump(binding, 'a_to_b')
      if (bidirectional) this.bindPump(binding, 'b_to_a')
      this.bindLifecycle(binding)
      binding.summaryTimer = setInterval(() => this.emitSummaryAndCheckThresholds(binding), options.flow_summary_interval_ms)
      this.bindings.set(binding_id, binding)
      this.pendingDeclarations.delete(binding.declaration_id ?? binding_id)

      this.emit('binding.created', {
        binding_id,
        a: a.summary,
        b: b.summary,
        bidirectional,
        origin: binding.origin,
        declaration_id: binding.declaration_id,
        options: summarizeOptions(options),
      })
      if (binding.origin === 'declarative') {
        this.emit('binding.materialized', { binding_id, declaration_id: binding.declaration_id })
      }

      return { binding_id }
    } catch (err) {
      a.dispose()
      b?.dispose()
      throw err
    } finally {
      this.opening.delete(opening)
    }
  }

  /**
   * Before a host process: tie the request to what allows it. A declared one
   * waits for the owner's switch (permissionError). One from the agent needs
   * an approval of exactly this content, used up here whatever comes of it;
   * without one the owner is asked.
   */
  private checkHostRequest(input: Parameters<StreamBindingManager['bind']>[0]): void {
    const { a, b, bidirectional, options, declaration_id: declarationId } = input
    const reconnect = declarationId ? this.declarations.get(declarationId)?.reconnect : undefined
    const request: StreamBindRequest = { a, b, bidirectional, reconnect, options }
    const approvedContent = input.approval ? this.openApprovals.get(input.approval) : undefined
    if (input.approval) this.openApprovals.delete(input.approval)
    this.trackHostRequest({ request, declarationId, approvedContent })
    if (declarationId !== undefined) return
    if (b.kind === 'umbilical') return // refused by bind
    const denied = [a, b].map(e => isHostProcess(e) ? this.hostFlagError() : this.permissionError(e)).find(Boolean)
    if (denied) throw new Error(denied)
    const pinned = pinHostBinding(request, this.hostContext)
    if ('error' in pinned) throw new Error(pinned.error)
    if (approvedContent === pinned.content) return
    const refusals = hostProgramRefusals(this.agentId)
    if (refusals.counted >= MAX_REFUSALS) {
      throw new Error(`The owner refused ${refusals.counted} requests to start a program on their computer. No further one is asked before the owner sends the agent a new message. Do not retry. The owner can add the binding in the agent's settings (Stream Bindings) and allow it there.`)
    }
    const mark = createHmac('sha256', REFUSAL_KEY).update(pinned.content).digest('hex')
    if (refusals.requests.some(question => question.endsWith(`.${mark}`))) {
      throw new Error('The owner refused this exact request. It is not asked again before the owner sends the agent a new message. Do not retry.')
    }

    const question = `${nanoid(24)}.${mark}`
    this.openApprovals.set(question, pinned.content)
    if (this.openApprovals.size > MAX_OPEN_APPROVALS) this.openApprovals.delete(this.openApprovals.keys().next().value!)
    throw new HostApprovalRequiredError({
      kind: 'host_process',
      target: [a, b].filter(isHostProcess).map(e => commandText(e.command)).join(' | '),
      level: 'not allowed on this computer',
      description: ['Start a program on this computer', ...describeHostBinding(request, this.hostContext, QUESTION_REVEAL).map(d => `${d.label}: ${d.value}`)].join('\n'),
      request: question,
    })
  }

  private trackHostRequest(tracked: HostRequest): void {
    this.hostRequests.set(tracked.request.a, tracked)
    this.hostRequests.set(tracked.request.b, tracked)
  }

  /** The owner switched a declared host binding on or off. */
  private hostSwitched(bindingId: string, on: boolean): void {
    if (this.stopped) return
    this.closeDeniedOpenings()
    for (const binding of Array.from(this.bindings.values())) {
      if (binding.declaration_id !== bindingId || !this.refusal(binding.aConfig, binding.bConfig)) continue
      this.terminate(binding, 'permission_revoked')
    }
    const declaration = this.declarations.get(bindingId)
    if (!declaration || !usesHostProcess(declaration) || this.bindings.has(bindingId)) return
    const pending = this.pendingDeclarations.get(bindingId)
    if (pending?.retryTimer) {
      clearTimeout(pending.retryTimer)
      pending.retryTimer = undefined
    }
    if (pending) {
      pending.waitLogged = !on
      // Why it waited until now is not why it waits after this.
      pending.last_error = undefined
    }
    this.scheduleMaterialization(declaration, 0, false)
  }

  /** Throws when a save or stopAll since the bind began no longer allows it. */
  private assertMayOpen(opening: OpeningBinding): void {
    const denied = this.refusal(opening.aConfig, opening.bConfig)
    if (denied) throw new Error(denied)
    const superseded = opening.declaration_id !== undefined && this.declarations.get(opening.declaration_id) !== opening.declaration
    if (this.stopped || superseded || opening.closed) throw new Error('Stream binding was closed while connecting')
  }

  /**
   * Close endpoint `a` of each bind that may no longer open. Its `b` can take
   * long to settle, and a host process must not run on until then.
   */
  private closeDeniedOpenings(): void {
    for (const opening of this.opening) {
      if (opening.closed) continue
      try {
        this.assertMayOpen(opening)
      } catch {
        opening.closed = true
        try {
          opening.a?.dispose()
        } catch (err) {
          this.logEvent('binding.dispose_failed', { error: String(err instanceof Error ? err.message : err) }, 'warn')
        }
      }
    }
  }

  async unbind(bindingId: string): Promise<{ ok: true }> {
    const binding = this.bindings.get(bindingId)
    if (!binding) throw new Error(`Binding not found: ${bindingId}`)
    this.terminate(binding, 'manual')
    return { ok: true }
  }

  bindingsSummary(): BindingSummary[] {
    const active = Array.from(this.bindings.values()).map(binding => ({
      binding_id: binding.binding_id,
      a: binding.a.summary,
      b: binding.b.summary,
      bidirectional: binding.bidirectional,
      origin: binding.origin,
      declaration_id: binding.declaration_id,
      status: binding.status,
      created_at: binding.created_at,
      bytes_a_to_b: binding.bytes_a_to_b,
      bytes_b_to_a: binding.bytes_b_to_a,
      frames_dropped: binding.drops.count,
    }))
    const pending = Array.from(this.pendingDeclarations.values()).map(pendingBinding => ({
      binding_id: pendingBinding.declaration.id,
      a: summarizeEndpoint(pendingBinding.declaration.a),
      b: summarizeEndpoint(pendingBinding.declaration.b),
      bidirectional: pendingBinding.declaration.a.kind === 'umbilical' ? false : pendingBinding.declaration.bidirectional === true,
      origin: 'declarative' as const,
      declaration_id: pendingBinding.declaration.id,
      status: 'pending' as const,
      created_at: pendingBinding.created_at,
      bytes_a_to_b: 0,
      bytes_b_to_a: 0,
      frames_dropped: 0,
      attempts: pendingBinding.attempts,
      last_error: pendingBinding.last_error,
    }))
    return [...active, ...pending]
  }

  loadDeclarations(declared: unknown): void {
    this.load(this.readDeclarations(declared))
  }

  /** The declarations that can be used. The others are not opened, and the agent's log says why, once. */
  private readDeclarations(declared: unknown): StreamBindingDeclaration[] {
    const { usable: readable, damaged, refused } = readStreamBindings(declared)
    const unusable: Array<{ name: string; problem: string }> = [...damaged]
    const usable = readable.filter((declaration) => {
      const problem = whenProblem(declaration.a)
      if (problem) unusable.push({ name: declaration.id, problem: `Side a: ${problem}` })
      return !problem
    })
    const problems = refused ? [refused] : unusable.map(({ name, problem }) => `"${cleanText(name)}": ${problem}`)
    const said = problems.join('\n')
    if (said !== this.problemsSaid) {
      this.problemsSaid = said
      if (problems.length > 0) {
        const more = problems.length > MAX_PROBLEMS_LOGGED ? `\n${problems.length - MAX_PROBLEMS_LOGGED} more` : ''
        this.logEvent('binding.not_readable', { count: problems.length }, 'warn', `Stream bindings that cannot be used:\n${problems.slice(0, MAX_PROBLEMS_LOGGED).join('\n')}${more}`)
      }
    }
    return usable
  }

  private load(declarations: StreamBindingDeclaration[]): void {
    this.hostGate?.keepOnly(declarations.filter(usesHostProcess).map(d => d.id))
    const nextIds = new Set(declarations.map(declaration => declaration.id))
    for (const [id, pending] of this.pendingDeclarations) {
      if (!nextIds.has(id)) {
        if (pending.retryTimer) clearTimeout(pending.retryTimer)
        this.pendingDeclarations.delete(id)
      }
    }

    // A declaration that disappeared from config must not keep pumping bytes.
    // Dropping only the pending record left already-materialized bindings alive
    // with no config backing them.
    for (const [id] of this.declarations) {
      if (!nextIds.has(id)) this.declarations.delete(id)
    }
    for (const binding of Array.from(this.bindings.values())) {
      if (binding.origin !== 'declarative') continue
      if (!binding.declaration_id || nextIds.has(binding.declaration_id)) continue
      this.terminate(binding, 'declaration_removed')
    }

    for (const declaration of declarations) {
      // The version already held is open, pending, or has ended: a save leaves it.
      if (this.declarations.get(declaration.id) === declaration) continue
      this.declarations.set(declaration.id, declaration)
      if (this.bindings.has(declaration.id)) continue
      this.ensurePending(declaration)
      this.scheduleMaterialization(declaration, 0, false)
    }
  }

  /**
   * Apply a saved config. A stream stays open only while the new config would
   * let it be opened again; a declaration equal in meaning is left untouched.
   */
  applyConfig(streamBind: StreamBindConfig | undefined, declared: unknown): void {
    if (this.stopped) return
    const declarations = this.readDeclarations(declared)
    const refusedBefore = new Set(Array.from(this.pendingDeclarations.values())
      .filter(p => this.refusal(p.declaration.a, p.declaration.b))
      .map(p => p.declaration.id))
    this.config = streamBind
    // Keep the current object for a declaration equal in meaning: identity is
    // what marks a stream or a pending attempt as belonging to this version.
    const next = declarations.map(d => {
      const current = this.declarations.get(d.id)
      return current && isDeepStrictEqual(normalizeDeclaration(current), normalizeDeclaration(d)) ? current : d
    })
    const edited = (id: string): boolean => {
      const declared = next.find(d => d.id === id)
      return declared !== undefined && declared !== this.declarations.get(id)
    }

    // A pending record belongs to one version of its declaration: an edit
    // drops it; a change in whether its own permission refuses it retries it
    // now. scheduleMaterialization leaves an attempt in flight alone, so a save
    // never starts a second copy.
    for (const [id, pending] of this.pendingDeclarations) {
      const refused = !!this.refusal(pending.declaration.a, pending.declaration.b)
      if (!edited(id) && refused === refusedBefore.has(id)) continue
      if (pending.retryTimer) clearTimeout(pending.retryTimer)
      pending.retryTimer = undefined
      if (edited(id)) this.pendingDeclarations.delete(id)
      else this.scheduleMaterialization(pending.declaration, 0, false)
    }

    for (const binding of Array.from(this.bindings.values())) {
      if (this.refusal(binding.aConfig, binding.bConfig)) {
        this.terminate(binding, 'permission_revoked')
        // Still declared: pending with the reason until the permission is back.
        const declared = next.find(d => d.id === binding.declaration_id)
        if (declared) this.scheduleMaterialization(declared, 0, false)
        if ([binding.aConfig, binding.bConfig].some(e => e.kind === 'process' && e.isolation !== 'host')) {
          this.logEvent('binding.permission_revoked', { binding_id: binding.binding_id }, 'warn',
            'Stream closed because its permission was removed; the process inside the container may still be running.')
        }
      } else if (binding.declaration_id && edited(binding.declaration_id)) {
        this.terminate(binding, 'declaration_changed')
      }
    }

    this.load(next)
    this.closeDeniedOpenings()
    // Every save is compared, also one that is taken back before anything opens.
    for (const declaration of this.declarations.values()) if (usesHostProcess(declaration)) this.waitsForOwner(declaration)
  }

  stopAll(reason = 'agent_stopped'): void {
    this.stopped = true
    this.detachGate?.()
    for (const pending of this.pendingDeclarations.values()) {
      if (pending.retryTimer) clearTimeout(pending.retryTimer)
    }
    this.pendingDeclarations.clear()
    this.closeDeniedOpenings()
    for (const binding of Array.from(this.bindings.values())) {
      this.terminate(binding, reason)
    }
  }

  /**
   * Wire one direction of the pump with a bounded queue.
   *
   * A fast source feeding a slow sink used to accumulate every unwritten chunk
   * in an unbounded promise chain — the process would OOM long before anything
   * noticed. Now chunks are queued with a byte budget: crossing the high-water
   * mark pauses the source, and draining back under half of it resumes. Sources
   * that cannot be paused (the umbilical bus fans out synchronously) drop the
   * frame instead and increment `frames_dropped`, which is never silent — it
   * rides along on every `binding.flow_summary`.
   */
  private bindPump(binding: ActiveBinding, direction: 'a_to_b' | 'b_to_a'): void {
    const source = direction === 'a_to_b' ? binding.a : binding.b
    const pump = direction === 'a_to_b' ? binding.aToB : binding.bToA
    const highWater = binding.options.queue_high_water_bytes
    const canPause = typeof source.pause === 'function'

    source.onData((data) => {
      if (binding.terminating || binding.status !== 'active') return
      if (pump.queuedBytes + data.byteLength > highWater && !canPause) {
        // Unpausable source over budget — shed load rather than grow forever.
        binding.drops.count += 1
        return
      }

      // Endpoints hand over fresh chunks they never reuse: queued as is, uncopied.
      pump.queue.push(data)
      pump.queuedBytes += data.byteLength
      if (canPause && !pump.paused && pump.queuedBytes >= highWater) {
        pump.paused = true
        try { source.pause?.() } catch { /* pausing is best effort */ }
      }
      void this.drainPump(binding, direction)
    })
  }

  /** Start (or join) the single-flight drain loop for one direction. */
  private drainPump(binding: ActiveBinding, direction: 'a_to_b' | 'b_to_a'): Promise<void> {
    const pump = direction === 'a_to_b' ? binding.aToB : binding.bToA
    if (pump.draining) return pump.chain
    pump.draining = true
    pump.chain = this.runPumpDrain(binding, direction).finally(() => { pump.draining = false })
    return pump.chain
  }

  private async runPumpDrain(binding: ActiveBinding, direction: 'a_to_b' | 'b_to_a'): Promise<void> {
    const source = direction === 'a_to_b' ? binding.a : binding.b
    const target = direction === 'a_to_b' ? binding.b : binding.a
    const pump = direction === 'a_to_b' ? binding.aToB : binding.bToA
    const lowWater = Math.floor(binding.options.queue_high_water_bytes / 2)

    try {
      while (pump.queue.length > 0 && !binding.terminating) {
        const chunk = pump.queue.shift()!
        await target.write(chunk)
        pump.queuedBytes -= chunk.byteLength
        if (direction === 'a_to_b') binding.bytes_a_to_b += chunk.byteLength
        else binding.bytes_b_to_a += chunk.byteLength
        binding.last_flow_at = Date.now()
        if (pump.paused && pump.queuedBytes <= lowWater) {
          pump.paused = false
          try { source.resume?.() } catch { /* resuming is best effort */ }
        }
      }
    } catch (err) {
      // The failing endpoint is the write target of this direction.
      this.emit('binding.error', {
        binding_id: binding.binding_id,
        endpoint: direction === 'a_to_b' ? 'b' : 'a',
        direction,
        error: String(err instanceof Error ? err.message : err),
      })
      this.terminate(binding, 'write_error')
    }
  }

  private bindLifecycle(binding: ActiveBinding): void {
    binding.a.onClose((reason) => {
      if (binding.terminating) return
      void this.drainAndTerminate(binding, reason === 'process_exit' ? 'source_process_exit' : 'source_closed')
    })
    binding.b.onClose((reason) => {
      if (binding.terminating) return
      void this.drainAndTerminate(binding, reason === 'process_exit' ? 'target_process_exit' : 'target_closed')
    })
    binding.a.onError((error) => {
      this.emit('binding.error', { binding_id: binding.binding_id, endpoint: 'a', error: error.message })
      this.terminate(binding, 'source_error')
    })
    binding.b.onError((error) => {
      this.emit('binding.error', { binding_id: binding.binding_id, endpoint: 'b', error: error.message })
      this.terminate(binding, 'target_error')
    })
  }

  private emitSummaryAndCheckThresholds(binding: ActiveBinding): void {
    if (binding.terminating) return

    this.emitFlowSummary(binding)

    const now = Date.now()
    const totalBytes = binding.bytes_a_to_b + binding.bytes_b_to_a
    if (binding.options.max_bytes > 0 && totalBytes >= binding.options.max_bytes) {
      this.threshold(binding, 'max_bytes', totalBytes, binding.options.max_bytes)
      return
    }
    if (binding.options.max_duration_ms > 0 && now - binding.created_at >= binding.options.max_duration_ms) {
      this.threshold(binding, 'max_duration_ms', now - binding.created_at, binding.options.max_duration_ms)
      return
    }
    if (binding.options.idle_timeout_ms > 0 && now - binding.last_flow_at >= binding.options.idle_timeout_ms) {
      this.threshold(binding, 'idle_timeout_ms', now - binding.last_flow_at, binding.options.idle_timeout_ms)
    }
  }

  private threshold(binding: ActiveBinding, threshold: string, observed: number, limit: number): void {
    this.emit('binding.threshold_exceeded', {
      binding_id: binding.binding_id,
      threshold,
      observed,
      limit,
    })
    this.terminate(binding, `threshold_exceeded:${threshold}`)
  }

  private async drainAndTerminate(binding: ActiveBinding, reason: string): Promise<void> {
    if (binding.terminating) return
    binding.status = 'draining'
    await Promise.race([
      Promise.allSettled([binding.aToB.chain, binding.bToA.chain]),
      new Promise(resolve => setTimeout(resolve, binding.options.drain_timeout_ms)),
    ])
    this.terminate(binding, reason)
  }

  private terminate(binding: ActiveBinding, reason: string): void {
    if (binding.terminating) return
    binding.terminating = true
    binding.status = 'draining'
    if (binding.summaryTimer) clearInterval(binding.summaryTimer)
    if (reason.startsWith('source_') && binding.options.close_b_on_a_close) binding.b.close('peer_closed')
    if (reason.startsWith('target_') && binding.options.close_a_on_b_close) binding.a.close('peer_closed')
    this.emitFlowSummary(binding, true)
    // A source that backpressure paused must be un-paused before we let go of
    // it. dispose() for a `ws` endpoint only detaches listeners — the underlying
    // net.Socket stays OPEN for reuse/reconnect, and reasons like 'manual',
    // 'agent_stopped', 'declaration_removed', and 'threshold_exceeded:*' never
    // close it. Left paused, that socket goes permanently silent (no further
    // message/data events) while getConnections() still reports it healthy.
    this.resumePausedSources(binding)
    // Each endpoint on its own: one that fails to let go must not leave the
    // binding half-closed, nor stop a config save from handling the rest.
    for (const endpoint of [binding.a, binding.b]) {
      try {
        endpoint.dispose()
      } catch (err) {
        this.logEvent('binding.dispose_failed', { binding_id: binding.binding_id, error: String(err instanceof Error ? err.message : err) }, 'warn')
      }
    }
    this.bindings.delete(binding.binding_id)
    this.emit('binding.terminated', {
      binding_id: binding.binding_id,
      reason,
      origin: binding.origin,
      declaration_id: binding.declaration_id,
      bytes_a_to_b: binding.bytes_a_to_b,
      bytes_b_to_a: binding.bytes_b_to_a,
      frames_dropped: binding.drops.count,
      duration_ms: Date.now() - binding.created_at,
    })
    if (
      binding.origin === 'declarative'
      && binding.declaration_id
      && reason !== 'manual'
      && reason !== 'agent_stopped'
      && reason !== 'declaration_removed'
      && reason !== 'declaration_changed'
      && reason !== 'permission_revoked'
    ) {
      const declaration = this.declarations.get(binding.declaration_id)
      if (declaration?.reconnect) {
        this.emit('binding.reconnecting', {
          binding_id: binding.binding_id,
          declaration_id: binding.declaration_id,
          reason,
        })
        this.ensurePending(declaration, false)
        this.scheduleMaterialization(declaration, 1000, true)
      }
    }
  }

  /**
   * Un-pause any source that backpressure paused while its endpoint outlives the
   * binding. Both directions are checked independently: `aToB.paused` means the
   * `a` source is paused, `bToA.paused` means `b` is — a bidirectional binding
   * can have paused both. Called from `terminate`, the single funnel for
   * unbind/stopAll/threshold/declaration_removed/drainAndTerminate.
   */
  private resumePausedSources(binding: ActiveBinding): void {
    this.resumePausedDirection(binding, 'a_to_b')
    this.resumePausedDirection(binding, 'b_to_a')
  }

  private resumePausedDirection(binding: ActiveBinding, direction: 'a_to_b' | 'b_to_a'): void {
    const pump = direction === 'a_to_b' ? binding.aToB : binding.bToA
    if (!pump.paused) return
    const source = direction === 'a_to_b' ? binding.a : binding.b
    pump.paused = false
    try {
      source.resume?.()
    } catch (err) {
      // A resume that throws means the socket is already dead — the only case
      // where leaving it paused no longer matters. Never fully silent: log it so
      // a genuinely-stuck socket would still leave a trace.
      this.logEvent('binding.resume_failed', {
        binding_id: binding.binding_id,
        direction,
        error: String(err instanceof Error ? err.message : err),
      })
    }
  }

  private ensurePending(declaration: StreamBindingDeclaration, emitPending = true): PendingDeclarativeBinding {
    let pending = this.pendingDeclarations.get(declaration.id)
    if (!pending) {
      pending = {
        declaration,
        created_at: Date.now(),
        attempts: 0,
        pendingEmitted: false,
      }
      this.pendingDeclarations.set(declaration.id, pending)
    } else {
      pending.declaration = declaration
    }
    if (usesHostProcess(declaration)) {
      this.trackHostRequest({ request: declaredRequest(declaration), declarationId: declaration.id })
    }
    if (emitPending && !pending.pendingEmitted) {
      pending.pendingEmitted = true
      this.emit('binding.pending', {
        binding_id: declaration.id,
        declaration_id: declaration.id,
        a: summarizeEndpoint(declaration.a),
        b: summarizeEndpoint(declaration.b),
      })
    }
    return pending
  }

  private scheduleMaterialization(declaration: StreamBindingDeclaration, delayMs: number, reconnecting: boolean): void {
    const pending = this.ensurePending(declaration, !reconnecting)
    if (pending.retryTimer || pending.connecting) return
    const blocked = this.networkRefusal()
    if (blocked) {
      // Still invalidate stale grants. A network limit lasts until restart,
      // so neither owner approval nor a retry can open this declaration.
      if (usesHostProcess(declaration)) this.waitsForOwner(declaration)
      pending.last_error = blocked
      return
    }
    pending.retryTimer = setTimeout(() => {
      pending.retryTimer = undefined
      if (this.bindings.has(declaration.id)) {
        this.pendingDeclarations.delete(declaration.id)
        return
      }
      pending.connecting = true
      this.bind({
        a: declaration.a,
        b: declaration.b,
        bidirectional: declaration.bidirectional,
        options: declaration.options,
        origin: 'declarative',
        declaration_id: declaration.id,
        binding_id: declaration.id,
      }).finally(() => { pending.connecting = false }).catch((err) => {
        // Exponential backoff — a permanently unreachable target (bad host,
        // podman down) used to be retried once a second for the agent's whole
        // lifetime, logging an error every time.
        // A save that edited or removed the declaration, or stopAll, dropped this record.
        if (this.pendingDeclarations.get(declaration.id) !== pending) return
        const next = this.ensurePending(declaration, !reconnecting)
        next.attempts += 1
        next.last_error = String(err instanceof Error ? err.message : err)
        if (!next.waitLogged && this.waitsForOwner(declaration)) {
          next.waitLogged = true
          this.logEvent('binding.waiting_for_owner', { binding_id: declaration.id }, 'warn', next.last_error)
          console.warn(`[StreamBinding] ${this.agentName}: ${next.last_error}`)
        }
        this.scheduleMaterialization(declaration, backoffDelayMs(next.attempts), reconnecting)
      })
    }, delayMs)
  }

  private async createEndpoint(
    endpoint: StreamBindEndpoint,
    label: 'a' | 'b',
    context: EndpointContext,
  ): Promise<StreamEndpointRuntime> {
    context.assertMayOpen()
    switch (endpoint.kind) {
      case 'ws':
        return this.createWsEndpoint(endpoint.connection_id)
      case 'tcp':
        return this.createTcpEndpoint(endpoint.host, endpoint.port)
      case 'process':
        return this.createProcessEndpoint(endpoint, context)
      case 'umbilical':
        if (label !== 'a') throw new Error('umbilical endpoints can only appear as a')
        return this.createUmbilicalEndpoint(endpoint.filter, context)
      default:
        return assertNever(endpoint)
    }
  }

  private createWsEndpoint(connectionId: string): StreamEndpointRuntime {
    if (!this.wsConnectionManager) throw new Error('WebSocket binding is unavailable in this runtime')
    let dataListener: ((data: Buffer) => void | Promise<void>) | null = null
    let closeListener: ((reason: string) => void | Promise<void>) | null = null
    let errorListener: ((error: Error) => void | Promise<void>) | null = null
    const result = this.wsConnectionManager.bindRawConnection(connectionId, {
      onData: data => dataListener?.(data),
      onClose: reason => closeListener?.(reason),
      onError: error => errorListener?.(error),
    })
    if (!result.handle) throw new Error(result.error ?? 'Failed to bind WebSocket connection')
    const handle: WsRawBindingHandle = result.handle
    if (handle.agentFilePath !== this.agentFilePath) {
      handle.detach()
      throw new Error('WebSocket connection does not belong to this agent')
    }
    return {
      summary: wsEndpointSummary(handle.connectionId, handle.direction, handle.remoteDid),
      readable: true,
      writable: true,
      onData: listener => { dataListener = listener },
      onClose: listener => { closeListener = listener },
      onError: listener => { errorListener = listener },
      write: data => handle.write(data),
      close: reason => handle.close(1000, reason ?? 'Stream binding closed'),
      dispose: () => handle.detach(),
      // `ws` has no pause API of its own; the manager pauses the underlying
      // net.Socket, which stops the TCP read side and lets the kernel window
      // close on the peer.
      pause: () => handle.pause(),
      resume: () => handle.resume(),
    }
  }

  private async createTcpEndpoint(host: string, port: number): Promise<StreamEndpointRuntime> {
    const socket = net.createConnection({ host, port })
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => { cleanup(); resolve() }
      const onError = (err: Error) => { cleanup(); reject(err) }
      const cleanup = () => {
        socket.removeListener('connect', onConnect)
        socket.removeListener('error', onError)
      }
      socket.once('connect', onConnect)
      socket.once('error', onError)
    })

    let dataListener: ((data: Buffer) => void | Promise<void>) | null = null
    let closeListener: ((reason: string) => void | Promise<void>) | null = null
    let errorListener: ((error: Error) => void | Promise<void>) | null = null
    // No encoding is set, so chunks arrive as Buffers.
    socket.on('data', data => void dataListener?.(data as Buffer))
    socket.on('close', () => void closeListener?.('tcp_closed'))
    socket.on('error', err => void errorListener?.(err))

    return {
      summary: { kind: 'tcp', host, port },
      readable: true,
      writable: true,
      onData: listener => { dataListener = listener },
      onClose: listener => { closeListener = listener },
      onError: listener => { errorListener = listener },
      write: data => writeToNodeStream(socket, data),
      close: () => socket.destroy(),
      dispose: () => socket.destroy(),
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    }
  }

  private async createProcessEndpoint(
    endpoint: Extract<StreamBindEndpoint, { kind: 'process' }>,
    context: EndpointContext,
  ): Promise<StreamEndpointRuntime> {
    if (endpoint.command.length === 0) throw new Error('Process command cannot be empty')

    let child: ChildProcess | ChildProcessWithoutNullStreams
    let summaryCwd = endpoint.cwd
    if (endpoint.isolation === 'host') {
      // Exactly the real paths that were just compared with what the owner
      // allowed: a link swapped since then is not followed. In its own process
      // group, so that stopping reaches what it starts.
      const start = this.hostConsent(endpoint)
      if ('error' in start) throw new Error(start.error)
      child = trackChild(spawn(start.program, endpoint.command.slice(1), {
        argv0: endpoint.command[0],
        cwd: start.folder,
        env: { ...process.env, ADF_DAEMON_TOKEN: undefined, ...endpoint.env },
        stdio: 'pipe',
        windowsHide: true,
        detached: process.platform !== 'win32',
      }))
    } else if (endpoint.isolation === 'container_shared') {
      if (!this.podmanService) throw new Error('Podman is unavailable in this runtime')
      await this.podmanService.ensureRunning()
      context.assertMayOpen()
      await this.podmanService.registerAgent(this.agentId)
      context.assertMayOpen()
      summaryCwd = endpoint.cwd ?? containerWorkspacePath(false, this.agentId)
      child = this.podmanService.spawnExec(
        this.agentId,
        endpoint.command[0],
        endpoint.command.slice(1),
        endpoint.env,
        summaryCwd,
      )
    } else {
      if (!endpoint.image) throw new Error('container_isolated process bindings require image')
      if (!this.podmanService) throw new Error('Podman is unavailable in this runtime')
      summaryCwd = endpoint.cwd ?? '/workspace'
      child = await this.podmanService.spawnImageProcess(
        endpoint.image,
        endpoint.command[0],
        endpoint.command.slice(1),
        endpoint.env,
        summaryCwd,
      )
    }

    let dataListener: ((data: Buffer) => void | Promise<void>) | null = null
    let closeListener: ((reason: string) => void | Promise<void>) | null = null
    let errorListener: ((error: Error) => void | Promise<void>) | null = null
    if (!child.stdout || !child.stdin) throw new Error('Process endpoint did not expose stdio pipes')
    const stdout = child.stdout
    const stdin = child.stdin
    stdout.on('data', data => void dataListener?.(data))
    // stdio:'pipe' opens a stderr pipe whether or not anyone reads it. Leaving
    // it unread lets the OS pipe buffer fill (~64 KiB) and blocks the child on
    // its next stderr write — a chatty process would deadlock mid-stream.
    const stopStderr = this.consumeProcessStderr(child, context.binding_id)
    child.on('exit', () => {
      stopStderr()
      void closeListener?.('process_exit')
    })
    child.on('error', err => void errorListener?.(err))

    const host = isHostProcess(endpoint)
    if (host) stdin.on('error', () => { /* the process is going away; its exit ends the binding */ })
    let tornDown = false
    const teardown = () => {
      if (tornDown) return
      tornDown = true
      stopStderr()
      // On Windows the end of its input could let a host process exit before its
      // tree is stopped, and what it started would then stay.
      if (!host || process.platform !== 'win32') try { stdin.destroy() } catch { /* best effort */ }
      try { if (host) stopTree(child); else child.kill() } catch { /* best effort */ }
    }

    return {
      summary: {
        kind: 'process',
        isolation: endpoint.isolation,
        command: endpoint.command.slice(),
        cwd: summaryCwd,
      },
      readable: true,
      writable: true,
      onData: listener => { dataListener = listener },
      onClose: listener => { closeListener = listener },
      onError: listener => { errorListener = listener },
      write: data => writeToNodeStream(stdin, data),
      close: teardown,
      dispose: teardown,
      // Pausing stdout stops reading the child's pipe, which propagates
      // backpressure to the child the moment its own pipe buffer fills.
      pause: () => stdout.pause(),
      resume: () => stdout.resume(),
    }
  }

  /**
   * Drain a child's stderr into the agent log. Always consumes the stream even
   * when there is no workspace to log to — the point is to keep the pipe from
   * filling. Output is truncated per line, capped to the most recent lines, and
   * flushed at most once per interval so a screaming process cannot flood
   * adf_logs.
   */
  private consumeProcessStderr(child: ChildProcess | ChildProcessWithoutNullStreams, bindingId: string): () => void {
    const stderr = child.stderr
    if (!stderr) return () => {}

    let partial = ''
    let recent: string[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    let stopped = false

    const flush = () => {
      flushTimer = null
      if (recent.length === 0) return
      const lines = recent
      recent = []
      if (!this.workspace) return
      try {
        this.workspace.insertLog(
          'warn',
          'stream_bind',
          'process_stderr',
          bindingId,
          lines.join('\n'),
          { binding_id: bindingId, lines },
        )
      } catch {
        // Stream binding observability must not affect the data path.
      }
    }

    const record = (line: string) => {
      if (line.length === 0) return
      recent.push(line.length > STDERR_MAX_LINE_CHARS ? `${line.slice(0, STDERR_MAX_LINE_CHARS)}…` : line)
      if (recent.length > STDERR_MAX_BUFFERED_LINES) recent = recent.slice(-STDERR_MAX_BUFFERED_LINES)
      if (!flushTimer) flushTimer = setTimeout(flush, STDERR_FLUSH_INTERVAL_MS)
    }

    stderr.on('data', (chunk: Buffer | string) => {
      if (stopped) return
      partial += typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      const lines = partial.split('\n')
      partial = lines.pop() ?? ''
      for (const line of lines) record(line.replace(/\r$/, ''))
    })
    stderr.on('error', () => { /* the child is going away; nothing to do */ })

    return () => {
      if (stopped) return
      stopped = true
      if (partial.length > 0) {
        record(partial)
        partial = ''
      }
      if (flushTimer) clearTimeout(flushTimer)
      flush()
      try { stderr.destroy() } catch { /* best effort */ }
    }
  }

  private createUmbilicalEndpoint(filter: UmbilicalFilter | undefined, context: EndpointContext): StreamEndpointRuntime {
    const bus = getUmbilicalBus(this.agentId)
    if (!bus) throw new Error('Umbilical bus is not available for this agent')

    const compiled = compileUmbilicalFilter({
      event_types: filter?.event_types,
      when: filter?.when,
      max_rate_per_sec: filter?.max_rate_per_sec,
      exclude_source: filter?.exclude_source,
    }, {
      // A rate-limited frame is a dropped frame; report it like any other drop.
      onRateLimited: () => { context.drops.count += 1 },
      // Feedback-loop guard, unconditional and not overridable by config: this
      // binding's own binding.* events (flow_summary in particular, which is
      // emitted on a timer) would otherwise be pumped into the binding, whose
      // byte counters move, which emits another flow_summary, forever.
      suppress: event => event.payload?.binding_id === context.binding_id,
    })

    let dataListener: ((data: Buffer) => void | Promise<void>) | null = null
    const unsubscribe = bus.subscribe((event) => {
      if (!compiled.test(event)) return
      const frame = Buffer.from(`${JSON.stringify(event)}\n`, 'utf-8')
      void dataListener?.(frame)
    })
    return {
      summary: { kind: 'umbilical', filter: filter ? { ...filter } : undefined },
      readable: true,
      writable: false,
      onData: listener => { dataListener = listener },
      onClose: () => {},
      onError: () => {},
      write: async () => { throw new Error('Umbilical endpoint is read-only') },
      close: () => {},
      dispose: () => unsubscribe(),
      // Deliberately no pause/resume: the bus fans out synchronously to every
      // subscriber and has no queue to stall. Over-budget frames are dropped by
      // the pump instead of buffered.
    }
  }

  /** host_process_bind only says that the agent wants host processes; the owner allows each one. */
  private hostFlagError(): string | null {
    return this.config?.host_process_bind ? null : 'Host process stream binding is not enabled for this agent'
  }

  /** The program and folder the owner allowed for this endpoint, as they are now, or why there is none. */
  private hostConsent(endpoint: StreamBindEndpoint): HostStart | { error: string } {
    const tracked = this.hostRequests.get(endpoint)
    if (!tracked) return { error: 'This host process was not allowed by the owner' }
    const pinned = pinHostBinding(tracked.request, this.hostContext)
    if ('error' in pinned) return pinned
    if (tracked.declarationId === undefined) {
      if (tracked.approvedContent !== pinned.content) return { error: 'This host process is not what the owner approved' }
    } else if (!this.hostGate?.allowed(tracked.declarationId, pinned.content)) {
      return { error: `Waiting for the owner: host binding "${cleanText(tracked.declarationId)}" is not allowed on this computer. It starts when the owner switches it on (Stream Bindings in Studio, or adf host-bindings).` }
    }
    return pinned.programs.get(endpoint) ?? { error: 'This host process was not looked up' }
  }

  private hostConsentError(endpoint: StreamBindEndpoint): string | null {
    const consent = this.hostConsent(endpoint)
    return 'error' in consent ? consent.error : null
  }

  private waitsForOwner(declaration: StreamBindingDeclaration): boolean {
    return [declaration.a, declaration.b].some(e => isHostProcess(e) && !this.hostFlagError() && this.hostConsentError(e) !== null)
  }

  /**
   * Fail closed. `allow_tcp_bind` used to imply "any host, any port" when no
   * allowlist was configured, which made the flag itself the whole policy.
   * An explicit allowlist is now mandatory; `host: '*'` still expresses
   * allow-all, but you have to write it down.
   */
  private permissionError(endpoint: StreamBindEndpoint): string | null {
    if (endpoint.kind === 'process') {
      if (isHostProcess(endpoint)) return this.hostFlagError() ?? this.hostConsentError(endpoint)
      if (endpoint.isolation === 'container_shared') return this.config?.container_shared_bind ? null : 'Shared-container process stream binding is not enabled for this agent'
      return this.config?.container_isolated_bind ? null : 'Isolated-container process stream binding is not enabled for this agent'
    }
    if (endpoint.kind !== 'tcp') return null
    const { host, port } = endpoint
    if (!this.config?.allow_tcp_bind) return 'TCP stream binding is not enabled for this agent'
    const rules = this.config.tcp_allowlist
    if (!rules || rules.length === 0) {
      return 'TCP stream binding requires an explicit stream_bind.tcp_allowlist; '
        + 'allow_tcp_bind on its own denies every target. '
        + `Add a rule for ${host}:${port} (use host "*" to allow every host).`
    }
    const allowed = rules.some(rule => {
      if (rule.host !== host && rule.host !== '*') return false
      if (typeof rule.port === 'number') return rule.port === port
      if (Array.isArray(rule.ports)) return rule.ports.includes(port)
      if (typeof rule.min_port === 'number' || typeof rule.max_port === 'number') {
        const min = rule.min_port ?? 0
        const max = rule.max_port ?? 65535
        return port >= min && port <= max
      }
      return true
    })
    return allowed ? null : `TCP binding target is not allow-listed: ${host}:${port}`
  }

  private emit(event_type: string, payload: Record<string, unknown>): void {
    this.logEvent(event_type, payload)
    try {
      emitUmbilicalEvent({
        event_type,
        agentId: this.agentId,
        source: 'system:stream_bind',
        payload,
      })
    } catch {
      // A listener that throws must not affect the data path either.
    }
  }

  private networkRefusal(): string | null {
    return this.networks.refusal(this.agentId, 'streamBindings')
  }

  private refusal(a: StreamBindEndpoint, b: StreamBindEndpoint): string | null {
    return this.networkRefusal() ?? this.permissionError(a) ?? this.permissionError(b)
  }

  /**
   * Flow summary for one tick. On the timer an unchanged binding emits nothing:
   * a summary identical to the previous one carries no information, and an idle
   * binding otherwise pushed one event per second per binding through the whole
   * bus (taps, stream binds, replay) forever. `force` is the termination
   * summary, which always fires.
   */
  private emitFlowSummary(binding: ActiveBinding, force = false): void {
    const summary = {
      bytes_a_to_b: binding.bytes_a_to_b,
      bytes_b_to_a: binding.bytes_b_to_a,
      frames_dropped: binding.drops.count,
      status: binding.status,
    }
    if (!force) {
      const previous = binding.last_summary
      if (
        previous &&
        previous.bytes_a_to_b === summary.bytes_a_to_b &&
        previous.bytes_b_to_a === summary.bytes_b_to_a &&
        previous.frames_dropped === summary.frames_dropped &&
        previous.status === summary.status
      ) return
    }
    binding.last_summary = summary
    this.emit('binding.flow_summary', {
      binding_id: binding.binding_id,
      bytes_a_to_b: summary.bytes_a_to_b,
      bytes_b_to_a: summary.bytes_b_to_a,
      frames_dropped: summary.frames_dropped,
      interval_ms: binding.options.flow_summary_interval_ms,
      status: summary.status,
    })
  }

  private logEvent(eventType: string, payload: Record<string, unknown>, level: 'info' | 'warn' = 'info', message?: string): void {
    if (!this.workspace) return
    const bindingId = typeof payload.binding_id === 'string' ? payload.binding_id : null
    const reason = typeof payload.reason === 'string' ? ` (${payload.reason})` : ''
    try {
      this.workspace.insertLog(level, 'stream_bind', eventType, bindingId, message ?? `${eventType}${reason}`, payload)
    } catch {
      // Stream binding observability must not affect the data path.
    }
  }
}

/** Why the `when` of an umbilical endpoint cannot be used, or null. */
function whenProblem(endpoint: StreamBindEndpoint): string | null {
  if (endpoint.kind !== 'umbilical' || !endpoint.filter?.when) return null
  try {
    compileWhenExpression(endpoint.filter.when)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function writeToNodeStream(stream: NodeJS.WritableStream, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const cleanup = () => {
      stream.removeListener('error', onError)
      stream.removeListener('drain', onDrain)
    }
    stream.once('error', onError)
    const ok = stream.write(data, (err?: Error | null) => {
      if (err) onError(err)
    })
    if (ok) {
      cleanup()
      resolve()
    } else {
      stream.once('drain', onDrain)
    }
  })
}

/** Meaning, not spelling: defaults written out compare equal to absent ones. */
function normalizeDeclaration(d: StreamBindingDeclaration): unknown {
  return { ...d, bidirectional: d.bidirectional === true, reconnect: d.reconnect === true, options: { ...DEFAULT_OPTIONS, ...d.options } }
}

function backoffDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(MATERIALIZE_MAX_RETRY_MS, MATERIALIZE_BASE_RETRY_MS * 2 ** exponent)
}

function summarizeOptions(options: Required<BindOptions>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== 0),
  )
}

/**
 * Single source of the `ws` endpoint summary shape so live and pending
 * bindings agree on their keys — they used to disagree under one type, with
 * pending summaries silently missing direction/remote_did.
 */
function wsEndpointSummary(
  connectionId: string,
  direction?: 'inbound' | 'outbound',
  remoteDid?: string,
): EndpointSummary {
  return { kind: 'ws', connection_id: connectionId, direction, remote_did: remoteDid }
}

function summarizeEndpoint(endpoint: StreamBindEndpoint): EndpointSummary {
  switch (endpoint.kind) {
    case 'ws':
      return wsEndpointSummary(endpoint.connection_id)
    case 'tcp':
      return { kind: 'tcp', host: endpoint.host, port: endpoint.port }
    case 'process':
      return {
        kind: 'process',
        isolation: endpoint.isolation,
        command: endpoint.command.slice(),
        cwd: endpoint.cwd,
      }
    case 'umbilical':
      return { kind: 'umbilical', filter: endpoint.filter ? { ...endpoint.filter } : undefined }
    default:
      return assertNever(endpoint)
  }
}

function assertNever(value: never): never {
  throw new Error(`Unsupported endpoint: ${JSON.stringify(value)}`)
}
