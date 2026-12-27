/**
 * Typed umbilical event registry.
 *
 * Single source of truth for the event types the runtime publishes onto the
 * umbilical. Every `emitUmbilicalEvent({ event_type: '<literal>' })` call site
 * in `src/main/**` must use a member of `UMBILICAL_EVENT_TYPES` — enforced by
 * tests/unit/umbilical-event-registry.test.ts.
 *
 * The `custom.*` namespace is deliberately NOT in the array: it is an open
 * namespace reserved for agent-authored events emitted through
 * `adf.emit_event`. The runtime never emits `custom.*` itself.
 *
 * See docs/guides/umbilical-events.md for payload semantics and stability
 * guarantees.
 */

import type { LlmCallEventData } from './adf-event.types'
import type { BindOptions, EndpointSummary } from './adf-v02.types'
import type { ContentBlock } from './provider.types'

export const UMBILICAL_EVENT_TYPES = [
  // --- agent lifecycle ---------------------------------------------------
  'agent.loaded',
  'agent.unloaded',
  'agent.state.changed',
  'agent.error',
  // An auth-bricked loop left `error` because its provider's sign-in
  // completed (no turn is re-run; the next trigger works normally).
  'agent.recovered',
  // Sealed credential envelopes re-checked after the owner identity became
  // ready (or on the periodic re-check): the agent's `degraded` was recomputed.
  'agent.credentials.unlocked',

  // --- turn --------------------------------------------------------------
  'turn.completed',

  // --- owner chats queued behind a running turn ---------------------------
  // delivered → put into a running turn (their ids complete with it);
  // discarded → dropped undelivered by stop/unload/off (never silently).
  'chat.delivered',
  'chat.discarded',

  // --- tools -------------------------------------------------------------
  'tool.started',
  'tool.completed',
  'tool.failed',

  // --- model calls -------------------------------------------------------
  'llm.completed',
  'llm.failed',

  // --- lambdas -----------------------------------------------------------
  'lambda.started',
  'lambda.completed',
  'lambda.failed',

  // --- triggers / timers -------------------------------------------------
  'trigger.fired',
  'timer.fired',

  // --- messaging ---------------------------------------------------------
  'message.received',
  'message.sent',
  'message.delivery_failed',

  // --- filesystem --------------------------------------------------------
  'file.read',
  'file.written',
  'file.deleted',

  // --- database ----------------------------------------------------------
  'db.read',
  'db.write',

  // --- websockets --------------------------------------------------------
  'ws.opened',
  'ws.closed',

  // --- stream bindings ---------------------------------------------------
  'binding.created',
  'binding.materialized',
  'binding.pending',
  'binding.reconnecting',
  'binding.error',
  'binding.threshold_exceeded',
  'binding.flow_summary',
  'binding.terminated',

  // --- channel adapters / MCP -------------------------------------------
  'adapter.status.changed',
  'adapter.log',
  'mcp.status.changed',
  'mcp.tools.discovered',
  'mcp.log',

  // --- daemon ------------------------------------------------------------
  'daemon.started',
  'daemon.autostart.report',

  // --- lifecycle / control-plane -----------------------------------------
  // These are emitted by the runtime (HIL, asks, suspend, config/context,
  // loop lifecycle, mesh queueing, trigger drops, WS reconnect, turn deltas).
  //
  // Exception: `umbilical.checkpoint` is the signed epoch/checkpoint marker
  // from the deferred sealed-epochs design (docs/design/sealed-epochs.md) and
  // is reserved — declared up front so tap filters validate cleanly, but
  // nothing emits it today.
  'umbilical.checkpoint',
  'hil.requested',
  'hil.resolved',
  'ask.requested',
  'ask.resolved',
  'suspend.requested',
  'suspend.resolved',
  'config.changed',
  'context.injected',
  'loop.compacted',
  'loop.compaction_failed',
  'loop.compaction_superseded',
  'loop.cleared',
  'loop.recovered',
  'message.queued',
  'trigger.dropped',
  // Automatic recovery from transient provider errors (config.recovery):
  // scheduled → armed a backoff retry; started → retry turn began;
  // cancelled → disarmed (fresh work, abort, or owner state change).
  'provider.retry_scheduled',
  'provider.retry_started',
  'provider.retry_cancelled',
  // Recovery from the terminal `error` state: an incoming agent-scope trigger
  // may spend itself as a recovery turn (recovery_trigger); once the attempt
  // cap is hit and the cooldown has not elapsed, triggers are dropped and the
  // suppression is announced once per episode (recovery_suppressed).
  'error.recovery_trigger',
  'error.recovery_suppressed',
  'ws.reconnecting',
  'turn.delta',
] as const

export type UmbilicalEventType = typeof UMBILICAL_EVENT_TYPES[number]

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set<string>(UMBILICAL_EVENT_TYPES)

/** Open namespace prefix for agent-authored events (never in the registry). */
export const CUSTOM_EVENT_PREFIX = 'custom.'

/**
 * True for registry members and for any `custom.`-prefixed type.
 *
 * Used for non-fatal forward-compat validation warnings — an unknown type is
 * never an error, only a hint that a filter may be a typo.
 */
export function isKnownUmbilicalEventType(type: string): boolean {
  if (typeof type !== 'string' || type.length === 0) return false
  if (type.startsWith(CUSTOM_EVENT_PREFIX) && type.length > CUSTOM_EVENT_PREFIX.length) return true
  return KNOWN_EVENT_TYPES.has(type)
}

/** Distinct dotted prefixes present in the registry, e.g. `tool`, `binding`. */
export const UMBILICAL_EVENT_PREFIXES: readonly string[] = Array.from(
  new Set(UMBILICAL_EVENT_TYPES.map(type => type.slice(0, type.indexOf('.')))),
).concat('custom')

/** True for `*` and for `<known-prefix>.*` wildcard filter entries. */
export function isUmbilicalEventWildcard(entry: string): boolean {
  if (entry === '*') return true
  if (!entry.endsWith('.*')) return false
  const prefix = entry.slice(0, -2)
  return UMBILICAL_EVENT_PREFIXES.includes(prefix)
}

// ===========================================================================
// Envelope
// ===========================================================================

/**
 * The canonical umbilical event envelope — identical on the per-agent bus,
 * on the daemon bus, and on the wire (`GET /events`).
 *
 * `seq` is the monotonic per-agent sequence number (0 when the event has no
 * owning agent bus). Transport-level resume tokens live outside this envelope
 * (see `DaemonEventEnvelope.cursor`).
 */
export interface UmbilicalEventEnvelope<P = Record<string, unknown>> {
  seq: number
  event_type: string
  timestamp: number
  source: string
  agent_id?: string | null
  /** Inner (side) loop that produced the event. Absent = main, or not loop-scoped. */
  loop?: string
  /** The turn that produced it (the `turnId` POST …/chat or …/trigger answered with, else the runtime's own). Absent outside a turn. */
  turn_id?: string
  payload: P
  /** Reserved: detached signature over the envelope. Unused in Phase 0. */
  sig?: string
}

// ===========================================================================
// Payload shapes for the stable event families
// (docs/guides/umbilical-events.md is the prose counterpart)
// ===========================================================================

export interface ToolEventPayload {
  filePath?: string
  name?: string
  id?: string
  input?: unknown
  /** Absent on tool.started. */
  result?: { content?: string; isError?: boolean }
  isError?: boolean
}

export interface TurnCompletedPayload {
  filePath?: string
  /** The blocks of the turn's last model response; empty for an interrupted turn. */
  content?: ContentBlock[]
  targetState?: string
  /** adf_loop row of that response, or of the saved output of an interrupted turn. */
  seq?: number
  /** A chat or the owner cut the turn short. */
  interrupted?: boolean
  /** The output streamed before the interruption was saved (row `seq`). */
  partial?: boolean
  /** Other chats this turn answered. */
  absorbed_turn_ids?: string[]
}

export interface AgentStateChangedPayload {
  filePath?: string
  state?: string
  /** Only in `error`: earliest time (epoch ms) of a recovery attempt; null while none may start. */
  recovery_at?: number | null
}

export interface AgentErrorPayload {
  filePath?: string
  event?: unknown
  absorbed_turn_ids?: string[]
}

export interface AgentLoadedPayload {
  filePath?: string
  name?: string
  handle?: string
  autostart?: boolean
}

export interface AgentUnloadedPayload {
  filePath?: string
}

export interface LlmEventPayload extends Partial<Omit<LlmCallEventData, 'source'>> {
  call_source?: LlmCallEventData['source']
}

export type LambdaKind = 'ws' | 'sys_lambda' | 'sys_code' | 'middleware' | 'api_route' | 'system_scope' | 'tap' | 'owner_command'

export interface LambdaEventPayload {
  lambda_path?: string
  function_name?: string
  kind?: LambdaKind
  duration_ms?: number
  error?: string
  /** kind === 'ws', on lambda.started */
  connection_id?: string
  /** kind === 'system_scope' */
  trigger?: string
  /** kind === 'system_scope', on lambda.failed: the dispatch was dropped and the lambda did not run. */
  dropped?: boolean
  /** kind === 'tap' */
  tap?: string
  /** kind === 'owner_command': the command name without the slash, its loop, and its authorization. */
  command?: string
  loop?: string
  authorized?: boolean
}

export interface DbReadPayload {
  sql?: string
  params?: unknown[]
  row_count?: number
}

export interface DbWritePayload {
  sql?: string
  params?: unknown[]
  changes?: number
}

export interface FileReadPayload {
  path?: string
  bytes?: number
}

export type FileWrittenPayload = FileReadPayload

export interface FileDeletedPayload {
  path?: string
}

export interface MessageReceivedPayload {
  message_id?: string
  from?: string
  content_type?: string | null
  size?: number
}

export interface MessageDeliveryPayload {
  message_id?: string
  status_code?: number | null
}

/**
 * Provenance for a context injection written to the loop (system prompt refresh,
 * dynamic instructions, or an agent `loop_inject`). The raw injected content is
 * deliberately NOT carried — it can hold the full system prompt or user text —
 * only its byte size and category, mirroring config.changed's no-leak policy.
 */
export interface ContextInjectedPayload {
  filePath?: string
  category?: string
  origin?: string
  key?: string
  delivery?: string
  bytes?: number
}

export interface TriggerFiredPayload {
  trigger_type?: string
  scope?: string
  target_lambda?: string | null
}

export interface TimerFiredPayload {
  timer_id?: number
  scope?: string
  run_count?: number
  scheduled_at?: number
}

export interface WsOpenedPayload {
  connection_id?: string
  direction?: 'inbound' | 'outbound'
  remote_did?: string | null
  url_params?: Record<string, string> | null
}

export interface WsClosedPayload extends Omit<WsOpenedPayload, 'url_params'> {
  code?: number | null
  reason?: string | null
  duration_ms?: number | null
}

// --- binding.* (provisional) ----------------------------------------------

/** binding.created, .materialized, .pending and .reconnecting. */
export interface BindingEventPayload {
  binding_id?: string
  declaration_id?: string
  /** On binding.created and binding.pending. */
  a?: EndpointSummary
  b?: EndpointSummary
  /** On binding.created. */
  bidirectional?: boolean
  origin?: 'imperative' | 'declarative'
  options?: BindOptions
  /** On binding.reconnecting: why the binding ended. */
  reason?: string
}

export interface BindingErrorPayload extends Pick<BindingEventPayload, 'binding_id'> {
  endpoint?: 'a' | 'b'
  direction?: 'a_to_b' | 'b_to_a'
  error?: string
}

export interface BindingThresholdExceededPayload extends Pick<BindingEventPayload, 'binding_id'> {
  threshold?: string
  observed?: number
  limit?: number
}

export interface BindingFlowSummaryPayload extends Pick<BindingEventPayload, 'binding_id'> {
  bytes_a_to_b?: number
  bytes_b_to_a?: number
  /** Frames discarded by backpressure or rate limiting on an unpausable source. */
  frames_dropped?: number
  interval_ms?: number
  status?: string
}

export interface BindingTerminatedPayload extends Pick<BindingEventPayload, 'binding_id' | 'declaration_id' | 'reason' | 'origin'> {
  bytes_a_to_b?: number
  bytes_b_to_a?: number
  frames_dropped?: number
  duration_ms?: number
}
