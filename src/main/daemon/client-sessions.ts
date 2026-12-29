// Client sessions and the client event stream (design daemon-backend.md D5).
//
// A client that shows a live agent (Studio, later the terminal app's richer
// chat view) opens a session and reads one SSE stream of domain frames:
//
//   executor  a raw executor event, as Studio's AGENT_EVENT carries it. Text
//             and thinking deltas only for the session's focused agent; every
//             other executor event for every agent.
//   host      a RuntimeService lifecycle event (agent_starting … agent_stopped,
//             agent_state_changed, agent_loops_changed, trigger_error,
//             startup_failed).
//   push      a typed topic for every other Studio push channel (inbox,
//             approvals, mesh, config_changed, install progress, …), see
//             ClientPushPayloads.
//
// Delivery:
//
// - One ring per session (4096 frames, and a character budget), one cursor
//   space per session. A frame is serialized once and shared by every session
//   that takes it.
// - Frames are appended in emission order; one stream per session carries
//   them all, so frames of one agent arrive in executor order.
// - Back-pressure: the stream writes until the socket refuses (`write` returns
//   false), then waits for `drain`. Frames keep landing in the ring meanwhile;
//   memory per session is the ring plus at most one write chunk in the socket.
//   A frame evicted before it was written is never skipped silently: the
//   writer sends `stream.gap` (reason `evicted`, with the count) before the
//   next frame it has. A resume with an evicted cursor, or another session's
//   epoch, gets `stream.gap` too. One frame over MAX_FRAME_CHARS is not kept:
//   the session that would get it sees `stream.gap` reason `oversized`.
// - A session expires CLIENT_SESSION_EXPIRY_MS after its stream disconnects
//   (or after creation, if it never connects). While a document
//   opens the limit is DOCUMENT_OPEN_LIMIT_MS; the clock starts again at the end. Expiry releases its documents
//   through the ClientDocumentHost and tells onSessionEnded listeners. An
//   expired `exitDaemonWhenClosed` session stops a Studio-started daemon when
//   no other session is open; otherwise the shutdown waits for the last
//   session to end, and the others get `daemon_orphan_hold` (§8.3). Every
//   decision is logged with its reason.
//
// Payload size: the session focused on an agent gets its full payloads.
// Every other session gets what BACKGROUND_AGENT_EVENT_BATCH carries: the
// background whitelist in full (UNFOCUSED_FULL_TYPES), `tool_call_result`
// without its content (`resultSize`, `stripped: 'tool_result'`), and any
// other event as a stub (short scalars plus `size`, `stripped: 'stub'`);
// `inter_agent_message` without its content. `inbox` pushes are counts, for
// every session. Clients fetch details on demand, so one agent's large write
// never fills another session's ring.

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { AgentConfig, InboxCounts, InboxMessage, McpServerStatus } from '../../shared/types/adf-v02.types'
import type { AdapterStatus } from '../../shared/types/channel-adapter.types'
import type { BrowserSessionEvent, ContainerPhaseEvent } from '../../shared/types/compute.types'
import type { AgentExecutionEvent, MeshEvent, NotificationsSnapshot } from '../../shared/types/ipc.types'
import type { UmbilicalEvent } from '../runtime/umbilical-bus'
import type { RemoteAccessEvent } from '../../shared/types/remote-access.types'
import type { SubscriptionUsageState } from '../../shared/types/subscription-usage.types'
import type { ModelNotInEffect } from '../../shared/utils/model-not-in-effect'
import type { WorkspaceDataScope } from '../adf/adf-workspace'
import type { MeshInboxUpdate } from '../runtime/mesh-manager'
import { subscribeAgentRuntimeSignals } from '../runtime/agent-runtime-signals'
import { configRevision, type ResourceWriter, type RevisionedWorkspace } from '../runtime/resource-revisions'
import type {
  RuntimeAgentEvent,
  RuntimeAgentFileRenamedEvent,
  RuntimeAgentLoadedEvent,
  RuntimeAgentPathChangedEvent,
  RuntimeAgentUnloadedEvent,
  RuntimeDocumentEvent,
  RuntimeLifecycleEvent,
  RuntimeLifecycleEventType,
  RuntimeService,
} from '../runtime/runtime-service'
import type { TrackedDirWatcher, WatcherAutostartNotice } from './dir-watcher'
import { safeJsonStringify, sseControl, sseFrame, trySafeJsonStringify } from './sse-wire'

export const CLIENT_RING_FRAMES = 4096
/** Ring budget in serialized characters (about bytes for JSON). The newest frame always stays. */
export const CLIENT_RING_CHARS = 32 * 1024 * 1024
export const CLIENT_SESSION_EXPIRY_MS = 60_000
/** How long a session without a stream may wait for a document to open. An open that never ends must not keep it. */
export const DOCUMENT_OPEN_LIMIT_MS = 5 * 60_000
/** Socket writes are cut at about this size, so a slow client holds at most one chunk beyond the socket's own buffer. */
const WRITE_CHUNK_CHARS = 64 * 1024
const HEARTBEAT_MS = 30_000
/** The same rename announced by two producers (RuntimeService and the W1-E file routes) within this window is sent once. */
const RENAME_DEDUPE_MS = 500

/** Executor event types that go only to the session focused on the emitting agent. */
export const DELTA_EVENT_TYPES: ReadonlySet<string> = new Set([
  'text_delta', 'text_delta_batch', 'thinking_delta', 'thinking_delta_batch', 'tool_call_writing',
])

/**
 * Executor events that echo a write: not sent to the session whose request
 * made it (origin dedup: runAsClientWrite stamps the request's own writes).
 * Every other session gets them.
 */
const ECHO_EXECUTOR_TYPES: ReadonlySet<string> = new Set(['file_updated', 'document_updated'])

/**
 * Executor events a session not focused on the agent gets in full: what the
 * background mapping forwards (background-event-mapping.ts FORWARDED_TYPES,
 * `state_changed`, `adf_file_created`). `tool_call_result` is stripped
 * (stripForRenderer). Every other event type reaches it as a stub: its
 * short scalar fields plus `size`, frame field `stripped: 'stub'`.
 */
const UNFOCUSED_FULL_TYPES: ReadonlySet<string> = new Set([
  'state_changed', 'ask_request', 'tool_approval_request', 'response_metadata', 'error', 'turn_complete', 'adf_file_created',
])

/**
 * `tool_call_start` reaches unfocused sessions too (the mesh graph shows the
 * call's arguments and draws the `msg_send` pulse from `input`), with each
 * top-level input field cut to this many characters; a cut input says
 * `inputTruncated: true` and the frame `stripped: 'tool_input'`.
 */
const TOOL_INPUT_CHARS = 2048

/** One frame larger than this (serialized characters) is not stored: the session gets `stream.gap` reason `oversized`. */
export const MAX_FRAME_CHARS = 4 * 1024 * 1024

/** Strings up to this length survive in a stub. */
const STUB_STRING_CHARS = 200

/**
 * The client session whose write is running now, set only for the
 * synchronous part of that request's route handler (runAsClientWrite). A
 * config, document or file write the handler performs raises its change
 * event synchronously, inside that window, and the event is stamped with the
 * session. Work the request queues (a turn on process.nextTick, a timer, a
 * startup turn after POST /start) runs after the window closed: its events
 * reach every session, the requester included. No async context is used, so
 * nothing queued inherits the tag.
 */
let syncWriteOrigin: string | null = null

/** Run `fn` (synchronously) as client session `sessionId`'s write: echo frames raised inside skip that session. */
export function runAsClientWrite<T>(sessionId: string, fn: () => T): T {
  const previous = syncWriteOrigin
  syncWriteOrigin = sessionId
  try {
    return fn()
  } finally {
    syncWriteOrigin = previous
  }
}

/** The session whose write is running synchronously now; null otherwise. */
function currentOriginSession(): string | null {
  return syncWriteOrigin
}

// --- Frames -------------------------------------------------------------------

export interface ClientExecutorFrame {
  kind: 'executor'
  cursor: number
  agentId: string
  filePath: string | null
  /** `event.loop`, copied for routing; absent = main. */
  loop?: string
  event: AgentExecutionEvent
  /**
   * Set when the payload was reduced for a session not focused on this agent:
   * `tool_result` (result content dropped, `resultSize` added),
   * `tool_input` (`tool_call_start` with each input field cut to 2048
   * characters, `inputTruncated: true`) or `stub` (only short scalar
   * fields, plus `size`; fetch details on demand).
   */
  stripped?: 'tool_result' | 'tool_input' | 'stub'
  /** The payload could not be serialized: `event.payload` is `{unserializable: reason}`. */
  unserializable?: true
  /**
   * Turn bookkeeping (D5): the turn the event belongs to, the `turnId` of
   * the chat that started it (POST /agents/:id/chat answers it). Absent
   * outside a turn.
   */
  turnId?: string
  /** On `error` and a `turn_complete` that was not interrupted: the other chats the turn answered (they end with it). */
  absorbedTurnIds?: string[]
}

/**
 * A stop or `off` dropped queued chats (`turnIds`, never delivered) and cut
 * off the turn that was answering `unansweredTurnIds` (the executor's
 * `chat.discarded`). Sent to every session: a client waiting for one of
 * those turns settles here (D5).
 */
export interface ClientTurnFrame {
  kind: 'turn'
  cursor: number
  agentId: string
  filePath: string | null
  /** The loop the chats were sent to; absent = main. */
  loop?: string
  outcome: 'discarded'
  turnIds: string[]
  unansweredTurnIds: string[]
}

export interface ClientHostFrame {
  kind: 'host'
  cursor: number
  agentId: string | null
  filePath: string | null
  type: RuntimeLifecycleEventType
  /** RuntimeLifecycleEvent payload (always carries `filePath`). */
  payload: Record<string, unknown>
  timestamp: number
  unserializable?: true
}

/** Progress of an MCP, adapter or sandbox package install: Studio's *_INSTALL_PROGRESS payload. */
export interface ClientInstallProgress {
  package: string
  status: 'installing' | 'installed' | 'error'
  progress?: string
  error?: string
}

/**
 * Push topics and their payloads. Each payload is the IPC payload of the
 * Studio push channel named beside it, so the event bridge (W2-C) sends it
 * as is; `agentId` / `filePath` on the frame say which agent it concerns
 * (null for daemon-wide topics). Every agent's pushes are sent; the client
 * filters what it shows only for the open file.
 */
export interface ClientPushPayloads {
  /**
   * DOC_AGENT_CONFIG_CHANGED. Runtime-originated changes; a session's own PUT /agents/:id/config is not echoed to it (header X-ADF-Client-Session).
   * W3-F: `revision` is the config's revision after the change and `writer` who made it (absent on the mesh's persisted defaults,
   * which do not say either whether the saved models are in effect: `modelNotInEffect` counts only with a revision).
   */
  config_changed: { filePath: string | null; config: AgentConfig; revision?: number; writer?: ResourceWriter | null; modelNotInEffect?: ModelNotInEffect[] }
  /**
   * Mesh delivery, adapter inbound, DELETE /agents/:id/inbox (empty). Every
   * session gets the counts (frame `stripped: 'stub'`) and reads messages
   * from GET /agents/:id/inbox; Studio rereads on `workspace_data`. The
   * `inbox` variant is the empty inbox of DELETE.
   */
  inbox: { inbox: { version: 1; messages: InboxMessage[] } } | { counts: InboxCounts }
  /** WORKSPACE_DATA_CHANGED, coalesced per agent and scope (250 ms, as Studio). */
  workspace_data: { scope: WorkspaceDataScope }
  /** APPROVALS_CHANGED: the hub's full snapshot (not a delta; the hub coalesces). */
  approvals: NotificationsSnapshot
  /** MESH_EVENT, including the `station:<adapter>` message_routed pulse on adapter inbound. */
  mesh: MeshEvent
  /**
   * AGENT_EVENT `inter_agent_message` payload (a message delivered to a
   * loaded agent), for the client to synthesize on its focused agent; the
   * mesh-graph pulse for the others. Sessions not focused on the recipient
   * get it without `content` (frame `stripped: 'stub'`, `size`).
   */
  inter_agent_message: { fromAgent: string; toAgent: string; channel?: string; content?: string; size?: number; direction: 'incoming' }
  /**
   * The Studio session that owned this daemon run expired (§8.3) while other
   * sessions are open: the daemon stays up while they are and stops when the
   * last one ends. `holding: false` once a new owning session cleared it.
   */
  daemon_orphan_hold: { holding: boolean; reason: string; sessions: number }
  /** TEMPLATES_CHANGED (no payload). */
  templates: Record<string, never>
  /** TRACKED_DIRS_CHANGED. */
  tracked_dirs: { dirPath: string }
  /** FILE_RENAMED. */
  file_renamed: { oldPath: string; newPath: string }
  /** A loaded agent's file moved (RuntimeService rekeyAgentPath); no Studio push of its own. */
  agent_path_changed: { oldFilePath: string; filePath: string }
  /** The tracked-folder watcher's autostart of a new file (every outcome, including leased_elsewhere); no Studio push of its own. */
  autostart: WatcherAutostartNotice
  /** The watcher's autostart queue was full: these new files were not started (logged by the watcher too). */
  autostart_overflow: { dropped: number; queueLimit: number }
  /** A file was created for the user (registry bring-home): Studio's notifyAdfFileCreated. */
  adf_file_created: { filePath: string }
  /** MCP_INSTALL_PROGRESS (npm and Python packages). */
  mcp_install: ClientInstallProgress
  /** ADAPTER_INSTALL_PROGRESS. */
  adapter_install: ClientInstallProgress
  /** SANDBOX_INSTALL_PROGRESS. */
  sandbox_install: ClientInstallProgress
  /** MCP_SERVER_STATUS_CHANGED. */
  mcp_status: { name: string; status: McpServerStatus; error?: string; hostDenied?: string; toolCount?: number }
  /** ADAPTER_STATUS_CHANGED. */
  adapter_status: { type: string; status: AdapterStatus; error?: string }
  /** COMPUTE_CONTAINER_PHASE. */
  compute_phase: ContainerPhaseEvent
  /** COMPUTE_BROWSER_SESSION. */
  browser_session: BrowserSessionEvent
  /** Remote access changed (remote-access.md §8): re-read GET /remote-access. No token, no code. */
  remote_access: RemoteAccessEvent
  /** SUBSCRIPTION_USAGE_CHANGED: the full state after every change (coalesced). */
  subscription_usage: SubscriptionUsageState
}

export type ClientPushTopic = keyof ClientPushPayloads

/**
 * Topics only this computer's own clients get: never a session opened with a
 * device token (another computer, remote-access.md §10). Remote access is
 * managed from this machine only, and its events name devices and pairing.
 */
export const LOCAL_ONLY_PUSH_TOPICS: ReadonlySet<ClientPushTopic> = new Set<ClientPushTopic>(['remote_access'])

export const CLIENT_PUSH_TOPICS: readonly ClientPushTopic[] = [
  'config_changed', 'inbox', 'workspace_data', 'approvals', 'mesh', 'inter_agent_message', 'templates',
  'tracked_dirs', 'file_renamed', 'agent_path_changed', 'autostart', 'autostart_overflow', 'adf_file_created', 'mcp_install', 'adapter_install',
  'sandbox_install', 'mcp_status', 'adapter_status', 'compute_phase', 'browser_session', 'daemon_orphan_hold',
  'remote_access', 'subscription_usage',
]

export type ClientPushFrame = {
  [T in ClientPushTopic]: {
    kind: 'push'
    cursor: number
    topic: T
    agentId: string | null
    filePath: string | null
    payload: ClientPushPayloads[T]
    stripped?: 'stub'
    unserializable?: true
  }
}[ClientPushTopic]

/**
 * An umbilical envelope, as GET /events carries it, for a session opened
 * with `umbilical: true` (the terminal app, whose state model is built on
 * them). `turn.delta` is never sent: the focused agent's deltas arrive as
 * executor frames whatever `umbilical.stream_deltas` says.
 */
export interface ClientUmbilicalFrame {
  kind: 'umbilical'
  cursor: number
  agentId: string | null
  event: UmbilicalEvent
  unserializable?: true
}

export type ClientFrame = ClientExecutorFrame | ClientHostFrame | ClientPushFrame | ClientUmbilicalFrame | ClientTurnFrame

/**
 * `stream.gap` data. `epoch_changed`: the cursor came from another session;
 * `evicted`: frames after it were dropped before they were written;
 * `oversized`: one frame was larger than MAX_FRAME_CHARS and was not kept.
 */
export interface ClientStreamGap {
  reason: 'evicted' | 'epoch_changed' | 'oversized'
  epoch: string
  /** The last cursor the client had. */
  requestedCursor: number | null
  oldestCursor: number | null
  latestCursor: number
  /** Frames lost (evicted, oversized). */
  dropped?: number
  /** Serialized size of the oversized frame. */
  size?: number
  /** The agent the oversized frame was about, when it was about one. */
  agentId?: string
}

// --- Documents (W2-A) -----------------------------------------------------------

export interface ClientDocumentHoldRequest {
  filePath?: string
  agentId?: string
}

export interface ClientHeldDocument {
  agentId: string
  filePath: string | null
  [key: string]: unknown
}

/**
 * Open documents (D4, W2-A) behind POST/DELETE /client/sessions/:id/documents.
 * The holder is always the session id, never a request body. `hold` MUST be
 * idempotent per session and agent. When a session ends (DELETE or expiry)
 * the registry calls `releaseHolder` when the host has it, else `release`
 * for every document the session held.
 */
export interface ClientDocumentHost {
  hold(sessionId: string, request: ClientDocumentHoldRequest): Promise<ClientHeldDocument>
  release(sessionId: string, agentId: string): Promise<void> | void
  releaseHolder?(sessionId: string): Promise<unknown> | void
}

/** `revoked`: its device token was revoked (remote-access.md §4.7). */
export type ClientSessionEndReason = 'ended' | 'expired' | 'shutdown' | 'revoked'

export interface ClientSessionEnded {
  sessionId: string
  client: string
  reason: ClientSessionEndReason
  /** Agent ids of the documents it held (already released). */
  documents: string[]
}

/** A refusal with an HTTP status and a stable code. */
export class ClientSessionError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message)
    this.name = 'ClientSessionError'
  }
}

// --- Stream sink ----------------------------------------------------------------

/** Where a session's SSE text goes: the hijacked HTTP response (a fake in tests). */
export interface ClientStreamSink {
  write(chunk: string): boolean
  once(event: 'drain', listener: () => void): unknown
  destroy(): void
  readonly destroyed?: boolean
  /** Write a last chunk and end the stream gracefully (revocation's `session.ended`). */
  end?(chunk: string, cb: () => void): void
}

export interface ClientSessionStats {
  frames: number
  chars: number
  oldestCursor: number | null
  latestCursor: number
  deliveredCursor: number | null
  connected: boolean
  paused: boolean
  /** Frames dropped before they were written, over the session's life. */
  dropped: number
  focus: string | null
  documents: string[]
}

interface RingEntry {
  cursor: number
  name: string
  /** Null: the frame was larger than MAX_FRAME_CHARS and was not kept (the writer sends a gap). */
  body: string | null
  /** An oversized frame's serialized size and agent, for its gap. */
  size?: number
  agentId?: string | null
}

/** Fixed-capacity FIFO of frames with contiguous cursors. */
class FrameRing {
  private readonly slots: Array<RingEntry | undefined>
  private start = 0
  private count = 0
  chars = 0

  constructor(private readonly capacity: number, private readonly maxChars: number) {
    this.slots = new Array(capacity)
  }

  get size(): number {
    return this.count
  }

  get oldest(): number | null {
    return this.count === 0 ? null : this.slots[this.start]!.cursor
  }

  push(entry: RingEntry): void {
    if (this.count === this.capacity) this.shift()
    this.slots[(this.start + this.count) % this.capacity] = entry
    this.count++
    this.chars += entry.body?.length ?? 0
    while (this.chars > this.maxChars && this.count > 1) this.shift()
  }

  at(cursor: number): RingEntry | undefined {
    const oldest = this.oldest
    if (oldest === null || cursor < oldest || cursor >= oldest + this.count) return undefined
    return this.slots[(this.start + (cursor - oldest)) % this.capacity]
  }

  private shift(): void {
    const entry = this.slots[this.start]
    this.slots[this.start] = undefined
    this.start = (this.start + 1) % this.capacity
    this.count--
    if (entry) this.chars -= entry.body?.length ?? 0
  }
}

interface SessionConnection {
  sink: ClientStreamSink
  delivered: number
  paused: boolean
  heartbeat: ReturnType<typeof setInterval>
}

class ClientSession {
  readonly epoch = randomUUID()
  readonly createdAt = Date.now()
  focus: string | null = null
  /** False while the client keeps the focused agent open without showing it (Home, a closed window). */
  focusVisible = true
  readonly documents = new Map<string, ClientHeldDocument>()
  readonly ring: FrameRing
  nextCursor = 1
  connection: SessionConnection | null = null
  expiryTimer: ReturnType<typeof setTimeout> | null = null
  /** Documents that are being opened for this session now. */
  opening = 0
  dropped = 0
  flushQueued = false
  /** Also carries umbilical frames (ClientUmbilicalFrame). */
  umbilical = false
  /** The client's process on this machine, when a local client gave it (POST /client/sessions `pid`). */
  pid: number | null = null
  /** Opened with a device token (another computer, remote-access.md §4): never holds a Studio-requested stop. */
  deviceId: string | null = null

  constructor(
    readonly id: string,
    readonly client: string,
    readonly version: string,
    /** Changed by its client when its quit behaviour changes (PUT …/exit-when-closed). */
    public exitDaemonWhenClosed: boolean,
    ringFrames: number,
    ringChars: number,
  ) {
    this.ring = new FrameRing(ringFrames, ringChars)
  }

  get latest(): number {
    return this.nextCursor - 1
  }

  append(name: string, body: string | null, oversized?: { size: number; agentId: string | null }): void {
    this.ring.push({ cursor: this.nextCursor++, name, body, ...oversized })
  }
}

export interface ClientSessionRegistryOptions {
  ringFrames?: number
  ringChars?: number
  /** Largest frame kept (serialized characters). Default MAX_FRAME_CHARS. */
  maxFrameChars?: number
  expiryMs?: number
  /** Who launched this daemon run (GET /version `startedBy`). The orphan rule only stops a daemon Studio started. */
  startedBy?: string
  /** The daemon's bounded graceful shutdown (POST /daemon/shutdown). */
  requestShutdown?: () => void
  /** Open documents (W2-A, runtimeDocumentHost). Absent: holding answers 405. */
  documents?: ClientDocumentHost | null
  /** An agent id, handle or name → the loaded agent's id; null when not loaded. */
  resolveAgentId?: (identifier: string) => string | null
  log?: (message: string) => void
  /** Is a client's pid (on this machine) still running? Default: signal 0 (EPERM counts as running). */
  pidAlive?: (pid: number) => boolean
}

function signalZeroAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** A frame for every session, and optionally a reduced one for sessions not focused on its agent. */
interface FrameBodies {
  name: string
  full: () => string
  /** Absent: unfocused sessions get `full` too. Null from the function: they get nothing. */
  unfocused?: () => string | null
}

/**
 * Every client session of this daemon and the fan-out of frames into their
 * rings. Producers call publishExecutor / publishHost / publishPush (or are
 * wired with the wire* functions below); routes/client-routes.ts serves the
 * HTTP side.
 */
export class ClientSessionRegistry {
  private readonly sessions = new Map<string, ClientSession>()
  private readonly ringFrames: number
  private readonly ringChars: number
  private readonly maxFrameChars: number
  private readonly expiryMs: number
  private readonly log: (message: string) => void
  private readonly pidAlive: (pid: number) => boolean
  private readonly endedListeners = new Set<(ended: ClientSessionEnded) => void>()
  /** Loaded agents by path key, for producers that only know the path (mesh). */
  private readonly agentsByPath = new Map<string, string>()
  private readonly pathsByAgent = new Map<string, string>()
  private readonly recentRenames = new Map<string, number>()
  private documentHost: ClientDocumentHost | null
  /** §8.3: the owning Studio session expired while others were open; the daemon stops when the last one ends. */
  private orphanPending: string | null = null
  private disposed = false
  /** A quit decided to stop the daemon: no new session opens before it stops (W4-A). */
  private closing = false

  constructor(private readonly options: ClientSessionRegistryOptions = {}) {
    this.ringFrames = options.ringFrames ?? CLIENT_RING_FRAMES
    this.ringChars = options.ringChars ?? CLIENT_RING_CHARS
    this.maxFrameChars = options.maxFrameChars ?? MAX_FRAME_CHARS
    this.expiryMs = options.expiryMs ?? CLIENT_SESSION_EXPIRY_MS
    this.log = options.log ?? ((message) => console.log(`[ADF Daemon] ${message}`))
    this.pidAlive = options.pidAlive ?? signalZeroAlive
    this.documentHost = options.documents ?? null
  }

  // --- sessions ---------------------------------------------------------------

  create(input: { client: string; version: string; exitDaemonWhenClosed?: boolean; umbilical?: boolean; pid?: number; deviceId?: string | null }): { sessionId: string; epoch: string } {
    if (this.disposed || this.closing) throw new ClientSessionError('The daemon is shutting down.', 503, 'unavailable')
    const session = new ClientSession(randomUUID(), input.client, input.version, input.exitDaemonWhenClosed === true, this.ringFrames, this.ringChars)
    session.umbilical = input.umbilical === true
    session.pid = typeof input.pid === 'number' && Number.isInteger(input.pid) && input.pid > 0 ? input.pid : null
    session.deviceId = input.deviceId ?? null
    this.sessions.set(session.id, session)
    this.armExpiry(session)
    this.log(`Client session ${session.id} opened by ${input.client} ${input.version}${session.deviceId ? ` from device ${session.deviceId}` : ''}${session.exitDaemonWhenClosed ? ' (stops the daemon when it expires)' : ''}`)
    this.endDeadPredecessors(session)
    if (session.exitDaemonWhenClosed && this.orphanPending) {
      // A new owner (Studio came back): its own expiry decides from now on.
      this.log(`The pending daemon shutdown is cleared: ${input.client} opened a session that owns this daemon run`)
      this.orphanPending = null
      this.publishPush('daemon_orphan_hold', { holding: false, reason: `${input.client} reconnected`, sessions: this.sessions.size })
    }
    return { sessionId: session.id, epoch: session.epoch }
  }

  /**
   * A client relaunched after a crash (same client name, on this machine):
   * the sessions of its earlier process, whose pid is gone and whose stream
   * is closed, are waiting out their expiry. They end now, as expired but
   * without the orphan rule: the new session is their successor, so they
   * neither stop the daemon nor count as "other clients" (a relaunched
   * Studio was told the daemon keeps running for one other client: itself).
   */
  private endDeadPredecessors(successor: ClientSession): void {
    if (successor.pid === null) return
    for (const old of [...this.sessions.values()]) {
      if (old === successor || old.client !== successor.client || old.pid === null || old.pid === successor.pid || old.connection) continue
      if (this.pidAlive(old.pid)) continue
      this.log(`Client session ${old.id} (${old.client}, pid ${old.pid}) ends now: its process is gone and ${old.client} opened ${successor.id} (pid ${successor.pid})`)
      void this.finish(old, 'expired', { replacedBy: successor.id })
    }
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  get size(): number {
    return this.sessions.size
  }

  /**
   * Sessions of this computer's clients (not opened with a device token).
   * Only these hold a Studio-requested stop (remote-access.md §3.6, owner
   * decision O3: Studio asks before it stops a daemon devices use).
   */
  get localSize(): number {
    let n = 0
    for (const session of this.sessions.values()) if (!session.deviceId) n++
    return n
  }

  /** Open sessions opened with this device's token. */
  sessionsOfDevice(deviceId: string): number {
    let n = 0
    for (const session of this.sessions.values()) if (session.deviceId === deviceId) n++
    return n
  }

  /** True while the device's session has an open stream. */
  deviceStreaming(deviceId: string): boolean {
    for (const session of this.sessions.values()) if (session.deviceId === deviceId && session.connection) return true
    return false
  }

  /**
   * The device's token was revoked (or remote access turned off; `deviceId`
   * null = every device): each of its sessions gets `session.ended` on its
   * stream, then ends now (documents released). Returns how many ended.
   */
  async endDeviceSessions(deviceId: string | null, reason: string): Promise<number> {
    const ending = [...this.sessions.values()].filter(s => s.deviceId !== null && (deviceId === null || s.deviceId === deviceId))
    for (const session of ending) {
      const sink = session.connection?.sink
      if (sink && !sink.destroyed) {
        // Let the frame leave before the stream is destroyed (an HTTP response ends gracefully; at most 1 s).
        const frame = sseControl('session.ended', { reason })
        try {
          if (sink.end) {
            const end = sink.end.bind(sink)
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 1_000)
              end(frame, () => { clearTimeout(timer); resolve() })
            })
          } else {
            sink.write(frame)
          }
        } catch { /* closing anyway */ }
      }
      await this.finish(session, 'revoked')
    }
    return ending.length
  }

  /** Every open session, for clients deciding whether others are connected (no ids of other sessions). */
  list(): Array<{ client: string; version: string; exitDaemonWhenClosed: boolean }> {
    return [...this.sessions.values()].map((s) => ({ client: s.client, version: s.version, exitDaemonWhenClosed: s.exitDaemonWhenClosed }))
  }

  /** Its client's quit behaviour changed (Studio's keepDaemonRunning). */
  setExitDaemonWhenClosed(sessionId: string, value: boolean): void {
    const session = this.require(sessionId)
    if (session.exitDaemonWhenClosed === value) return
    session.exitDaemonWhenClosed = value
    this.log(`Client session ${sessionId} (${session.client}) ${value ? 'now stops the daemon when it expires' : 'no longer stops the daemon when it expires'}`)
  }

  /**
   * A quit asked to stop a Studio-started daemon while other sessions are
   * open (§8.3): stop once the last one ends, as the orphan rule does after
   * a crash; they get `daemon_orphan_hold`.
   */
  holdForQuit(why: string): void {
    this.orphanPending = why
    const clients = [...this.sessions.values()].filter((s) => !s.deviceId).map((s) => s.client).join(', ')
    this.log(`Not stopping the daemon yet: ${why}, but ${this.localSize} other client session(s) are open (${clients}); it stops when the last one ends`)
    this.publishPush('daemon_orphan_hold', {
      holding: true,
      reason: 'Studio quit; the daemon it started keeps running while you are connected and stops when the last client disconnects',
      sessions: this.localSize,
    })
  }

  /** The daemon is about to stop (a quit decided it): refuse new sessions from now on. */
  markClosing(): void {
    this.closing = true
  }

  /** The agent a session follows, or undefined for an unknown session. */
  focusOf(sessionId: string): string | null | undefined {
    return this.sessions.get(sessionId)?.focus
  }

  /** Whether a connected session shows `agentId`: it follows it and has it on screen. */
  showing(agentId: string): boolean {
    for (const session of this.sessions.values()) if (session.connection && session.focusVisible && session.focus === agentId) return true
    return false
  }

  /** The client name a session was created with (`studio`, `tui`, …), or undefined for an unknown session. */
  clientOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.client
  }

  /** End a session now (DELETE /client/sessions/:id): its documents are released; a pending orphan shutdown is re-checked. */
  async end(sessionId: string): Promise<void> {
    const session = this.require(sessionId)
    await this.finish(session, 'ended')
  }

  /**
   * Called with every ended session (DELETE, expiry, shutdown), after its
   * documents were released. The listener set is the session-expiry hook.
   */
  onSessionEnded(listener: (ended: ClientSessionEnded) => void): () => void {
    this.endedListeners.add(listener)
    return () => { this.endedListeners.delete(listener) }
  }

  /** W2-A's open-document host; replaces the default. */
  setDocumentHost(host: ClientDocumentHost | null): void {
    this.documentHost = host
  }

  setFocus(sessionId: string, identifier: string | null, visible = true): string | null {
    const session = this.require(sessionId)
    const focus = identifier === null ? null : this.options.resolveAgentId?.(identifier) ?? identifier
    session.focus = focus
    session.focusVisible = visible
    return focus
  }

  async holdDocument(sessionId: string, request: ClientDocumentHoldRequest): Promise<ClientHeldDocument> {
    const session = this.require(sessionId)
    if (!this.documentHost) throw new ClientSessionError('Open documents are not available on this daemon.', 405, 'not_supported')
    // A session without a stream (one CLI command) is in use while its file
    // opens: a slow open must not leave it no time for the request that follows.
    const arm = () => { if (this.sessions.get(session.id) === session && !session.connection) this.armExpiry(session) }
    let held: ClientHeldDocument
    session.opening++
    arm()
    try {
      held = await this.documentHost.hold(session.id, request)
    } finally {
      session.opening--
      arm()
    }
    // The session may have ended while the host opened the file.
    if (!this.sessions.has(session.id)) {
      await this.releaseQuietly(session.id, held.agentId)
      throw new ClientSessionError(`Client session ${session.id} ended while the document opened.`, 404, 'session_not_found')
    }
    session.documents.set(held.agentId, held)
    return held
  }

  async releaseDocument(sessionId: string, agentId: string): Promise<void> {
    const session = this.require(sessionId)
    if (!session.documents.has(agentId)) throw new ClientSessionError(`Client session ${sessionId} does not hold ${agentId}.`, 404, 'document_not_held')
    session.documents.delete(agentId)
    await this.documentHost?.release(session.id, agentId)
  }

  stats(sessionId: string): ClientSessionStats {
    const session = this.require(sessionId)
    return {
      frames: session.ring.size,
      chars: session.ring.chars,
      oldestCursor: session.ring.oldest,
      latestCursor: session.latest,
      deliveredCursor: session.connection?.delivered ?? null,
      connected: !!session.connection,
      paused: session.connection?.paused ?? false,
      dropped: session.dropped,
      focus: session.focus,
      documents: [...session.documents.keys()],
    }
  }

  /** Daemon shutdown: close every stream and drop every session. Documents are left to the runtime teardown. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const session of [...this.sessions.values()]) {
      this.closeConnection(session)
      if (session.expiryTimer) clearTimeout(session.expiryTimer)
      this.sessions.delete(session.id)
      this.notifyEnded(session, 'shutdown')
    }
  }

  // --- stream -----------------------------------------------------------------

  /**
   * Attach the session's one stream (a second attach replaces the first).
   * `since`: the last cursor the client has (absent: from the session's
   * start); `epoch`: the epoch it came from. A sink already closed is not
   * attached: the session's expiry clock runs as for any closed stream.
   */
  attach(sessionId: string, sink: ClientStreamSink, resume: { since?: number; epoch?: string } = {}): void {
    const session = this.require(sessionId)
    if (sink.destroyed) {
      this.log(`Client session ${session.id} (${session.client}): the stream closed before it was attached`)
      if (!session.connection) this.armExpiry(session)
      return
    }
    if (session.connection) {
      this.log(`Client session ${session.id}: a new stream replaces the open one`)
      this.closeConnection(session)
    }
    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer)
      session.expiryTimer = null
    }
    const oldest = session.ring.oldest
    const latest = session.latest
    let chunk = sseControl('stream.hello', { epoch: session.epoch, oldestCursor: oldest, latestCursor: latest })
    let delivered = Math.min(resume.since ?? 0, latest)
    if (resume.epoch !== undefined && resume.epoch !== session.epoch) {
      chunk += sseControl('stream.gap', {
        reason: 'epoch_changed', epoch: session.epoch, requestedCursor: resume.since ?? null, oldestCursor: oldest, latestCursor: latest,
      } satisfies ClientStreamGap)
      delivered = (oldest ?? session.nextCursor) - 1
    }
    const connection: SessionConnection = {
      sink,
      delivered,
      paused: false,
      heartbeat: setInterval(() => {
        if (!connection.paused && !sink.destroyed) this.write(session, connection, `: heartbeat ${Date.now()}\n\n`)
      }, HEARTBEAT_MS),
    }
    connection.heartbeat.unref?.()
    session.connection = connection
    if (this.write(session, connection, chunk)) this.flush(session)
  }

  /** Close the session's stream; the session stays, and its client reconnects with `since=`. */
  disconnect(sessionId: string): void {
    const session = this.require(sessionId)
    if (!session.connection) return
    this.log(`Client session ${session.id} (${session.client}): stream closed by the daemon`)
    this.closeConnection(session)
    this.armExpiry(session)
  }

  /** The stream closed (client gone): the expiry clock starts. */
  detach(sessionId: string, sink: ClientStreamSink): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.connection?.sink !== sink) return
    clearInterval(session.connection.heartbeat)
    session.connection = null
    this.armExpiry(session)
  }

  // --- publishing -------------------------------------------------------------

  /**
   * A raw executor event. Deltas only to sessions focused on the agent;
   * echoes of a session's own write (ECHO_EXECUTOR_TYPES under its write
   * source, or `origin`) not to that session; sessions not focused on the
   * agent get the background whitelist (UNFOCUSED_FULL_TYPES), a stripped
   * tool result, or a stub.
   */
  publishExecutor(event: RuntimeAgentEvent, origin?: string | null): void {
    if (this.sessions.size === 0) return
    const type = event.event.type
    // A chat's trigger_message is not sent back to the session that sent the chat and shows it already (RuntimeAgentEvent.echoOrigin).
    const echoFrom = (ECHO_EXECUTOR_TYPES.has(type) ? origin ?? currentOriginSession() : null) ?? event.echoOrigin ?? null
    const unfocused = DELTA_EVENT_TYPES.has(type)
      ? () => null
      : type === 'tool_call_result'
        ? () => frameJson(executorFrame(event, 'tool_result'), 'event')
        : type === 'tool_call_start'
          ? () => frameJson(executorFrame(event, 'tool_input'), 'event')
          : UNFOCUSED_FULL_TYPES.has(type)
            ? undefined
            : () => frameJson(executorFrame(event, 'stub'), 'event')
    this.fanOut(event.agentId, {
      name: 'executor',
      full: () => frameJson(executorFrame(event, null), 'event'),
      ...(unfocused ? { unfocused } : {}),
    }, echoFrom)
  }

  /**
   * An umbilical envelope, for the sessions that asked for them. `turn.delta`
   * (only with `umbilical.stream_deltas`) goes to the ones not focused on the
   * agent: the focused one streams that agent's executor deltas instead.
   */
  publishUmbilical(event: UmbilicalEvent): void {
    if (this.sessions.size === 0) return
    const delta = event.event_type === 'turn.delta'
    let body: string | undefined
    for (const session of this.sessions.values()) {
      if (!session.umbilical) continue
      if (delta && session.focus !== null && session.focus === event.agent_id) continue
      body ??= frameJson({ kind: 'umbilical', agentId: event.agent_id ?? null, event }, 'event')
      this.append(session, 'umbilical', body, event.agent_id ?? null)
    }
    if (event.event_type === 'chat.discarded') this.publishTurnsDiscarded(event)
  }

  /** The executor's `chat.discarded` as a `turn` frame, for every session (D5 turn bookkeeping). */
  private publishTurnsDiscarded(event: UmbilicalEvent): void {
    const agentId = event.agent_id
    if (!agentId) return
    const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
    const payload = (event.payload ?? {}) as Record<string, unknown>
    const turnIds = ids(payload.turn_ids)
    const unansweredTurnIds = ids(payload.unanswered_turn_ids)
    if (turnIds.length === 0 && unansweredTurnIds.length === 0) return
    const frame: Omit<ClientTurnFrame, 'cursor'> = {
      kind: 'turn',
      agentId,
      filePath: this.pathsByAgent.get(agentId) ?? null,
      ...(event.loop ? { loop: event.loop } : {}),
      outcome: 'discarded',
      turnIds,
      unansweredTurnIds,
    }
    this.fanOut(agentId, { name: 'turn', full: () => frameJson(frame, 'payload') })
  }

  publishHost(event: RuntimeLifecycleEvent): void {
    if (this.sessions.size === 0) return
    this.fanOut(event.agentId, {
      name: 'host',
      full: () => frameJson({ kind: 'host', agentId: event.agentId, filePath: event.filePath, type: event.type, payload: event.payload, timestamp: event.timestamp }, 'payload'),
    })
  }

  /**
   * A push topic. `opts.unfocused`: the payload for sessions not focused on
   * the agent (frame `stripped: 'stub'`). `config_changed` from a session's
   * own write is not sent to that session.
   */
  publishPush<T extends ClientPushTopic>(
    topic: T,
    payload: ClientPushPayloads[T],
    target: { agentId?: string | null; filePath?: string | null } = {},
    opts: { unfocused?: () => ClientPushPayloads[T] } = {},
  ): void {
    if (this.sessions.size === 0) return
    const agentId = target.agentId ?? (target.filePath ? this.agentIdForPath(target.filePath) : null)
    const filePath = target.filePath ?? null
    if (topic === 'file_renamed' && this.isRepeatedRename(payload as ClientPushPayloads['file_renamed'])) return
    const echoFrom = topic === 'config_changed' ? currentOriginSession() : null
    const stub = opts.unfocused
    this.fanOut(agentId, {
      name: 'push',
      full: () => frameJson({ kind: 'push', topic, agentId, filePath, payload }, 'payload'),
      ...(stub ? { unfocused: () => frameJson({ kind: 'push', topic, agentId, filePath, payload: stub(), stripped: 'stub' }, 'payload') } : {}),
    }, echoFrom, LOCAL_ONLY_PUSH_TOPICS.has(topic))
  }

  /**
   * The `inbox` push: the agent's counts, never its messages. It stays marked
   * `stripped: 'stub'`: an older Studio forwards an unstripped `inbox` frame as
   * its whole inbox and would empty it.
   */
  publishInbox(workspace: MeshInboxUpdate['workspace'], target: { agentId?: string; filePath: string | null }): void {
    if (this.sessions.size === 0) return
    const { filePath } = target
    const agentId = target.agentId ?? (filePath ? this.agentIdForPath(filePath) : null)
    this.fanOut(agentId, {
      name: 'push',
      full: () => {
        const { unread, read, archived } = workspace.getInboxCounts()
        return frameJson({ kind: 'push', topic: 'inbox', agentId, filePath, payload: { counts: { unread, read, archived } }, stripped: 'stub' }, 'payload')
      },
    })
  }

  // --- agent index ------------------------------------------------------------

  indexAgent(filePath: string | null, agentId: string): void {
    if (!filePath) return
    this.agentsByPath.set(pathKey(filePath), agentId)
    this.pathsByAgent.set(agentId, filePath)
  }

  unindexAgent(filePath: string | null, agentId: string): void {
    if (!filePath) return
    if (this.agentsByPath.get(pathKey(filePath)) === agentId) this.agentsByPath.delete(pathKey(filePath))
    if (this.pathsByAgent.get(agentId) === filePath) this.pathsByAgent.delete(agentId)
  }

  agentIdForPath(filePath: string): string | null {
    return this.agentsByPath.get(pathKey(filePath)) ?? null
  }

  /** The loaded agent's current file path (it follows renames). */
  pathForAgent(agentId: string): string | null {
    return this.pathsByAgent.get(agentId) ?? null
  }

  // --- internals --------------------------------------------------------------

  /** Serialize lazily, once per variant, and append to every session that takes the frame. */
  private fanOut(agentId: string | null, bodies: FrameBodies, skipSession: string | null = null, localOnly = false): void {
    let full: string | undefined
    let unfocused: string | null | undefined
    for (const session of this.sessions.values()) {
      if (skipSession !== null && session.id === skipSession) continue
      if (localOnly && session.deviceId !== null) continue
      const focused = agentId !== null && session.focus === agentId
      let body: string | null
      if (!bodies.unfocused || focused) body = full ??= bodies.full()
      else {
        if (unfocused === undefined) unfocused = bodies.unfocused()
        body = unfocused
      }
      if (body !== null) this.append(session, bodies.name, body, agentId)
    }
  }

  private require(sessionId: string): ClientSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw new ClientSessionError(`No client session ${sessionId} (it ended or expired, or the daemon restarted).`, 404, 'session_not_found')
    return session
  }

  private append(session: ClientSession, name: string, body: string, agentId: string | null): void {
    if (body.length > this.maxFrameChars) {
      // Kept as a hole: this session's reader gets a visible gap, no other session is touched.
      this.log(`Client session ${session.id} (${session.client}): a ${name} frame of ${body.length} characters is over the ${this.maxFrameChars} limit; sending stream.gap`)
      session.append(name, null, { size: body.length, agentId })
    } else {
      session.append(name, body)
    }
    if (session.connection && !session.connection.paused) this.queueFlush(session)
  }

  /** One flush per session per turn of the event loop: a burst becomes one socket write. */
  private queueFlush(session: ClientSession): void {
    if (session.flushQueued) return
    session.flushQueued = true
    setImmediate(() => {
      session.flushQueued = false
      this.flush(session)
    })
  }

  private flush(session: ClientSession): void {
    const connection = session.connection
    if (!connection || connection.paused || connection.sink.destroyed) return
    let chunk = ''
    while (connection.delivered < session.latest) {
      const next = connection.delivered + 1
      const entry = session.ring.at(next)
      if (!entry) {
        // Evicted before it was written: say so, then go on with what is left.
        const oldest = session.ring.oldest
        const resumeAt = oldest ?? session.nextCursor
        const dropped = resumeAt - next
        session.dropped += dropped
        this.log(`Client session ${session.id} (${session.client}): ${dropped} frame(s) dropped for a slow or absent reader; sending stream.gap`)
        chunk += sseControl('stream.gap', {
          reason: 'evicted', epoch: session.epoch, requestedCursor: connection.delivered, oldestCursor: oldest, latestCursor: session.latest, dropped,
        } satisfies ClientStreamGap)
        connection.delivered = resumeAt - 1
        continue
      }
      if (entry.body === null) {
        session.dropped += 1
        chunk += sseControl('stream.gap', {
          reason: 'oversized', epoch: session.epoch, requestedCursor: connection.delivered, oldestCursor: session.ring.oldest, latestCursor: session.latest, dropped: 1, ...(entry.size !== undefined ? { size: entry.size } : {}), ...(entry.agentId ? { agentId: entry.agentId } : {}),
        } satisfies ClientStreamGap)
        connection.delivered = next
        continue
      }
      chunk += sseFrame(entry.cursor, entry.name, entry.body)
      connection.delivered = next
      if (chunk.length >= WRITE_CHUNK_CHARS) {
        if (!this.write(session, connection, chunk)) return
        chunk = ''
      }
    }
    if (chunk) this.write(session, connection, chunk)
  }

  /** False when the socket refused more: the stream pauses until `drain`. */
  private write(session: ClientSession, connection: SessionConnection, chunk: string): boolean {
    if (connection.sink.destroyed) return false
    let ok: boolean
    try {
      ok = connection.sink.write(chunk)
    } catch {
      return false
    }
    if (!ok && !connection.paused) {
      connection.paused = true
      connection.sink.once('drain', () => {
        if (session.connection !== connection) return
        connection.paused = false
        this.flush(session)
      })
    }
    return ok
  }

  private closeConnection(session: ClientSession): void {
    const connection = session.connection
    if (!connection) return
    clearInterval(connection.heartbeat)
    session.connection = null
    try { connection.sink.destroy() } catch { /* already gone */ }
  }

  private armExpiry(session: ClientSession): void {
    if (session.expiryTimer) clearTimeout(session.expiryTimer)
    session.expiryTimer = setTimeout(() => {
      session.expiryTimer = null
      if (this.sessions.get(session.id) !== session || session.connection) return
      void this.finish(session, 'expired')
    }, session.opening > 0 ? Math.max(this.expiryMs, DOCUMENT_OPEN_LIMIT_MS) : this.expiryMs)
    session.expiryTimer.unref?.()
  }

  private async finish(session: ClientSession, reason: ClientSessionEndReason, opts: { replacedBy?: string } = {}): Promise<void> {
    if (this.sessions.get(session.id) !== session) return
    this.sessions.delete(session.id)
    if (session.expiryTimer) clearTimeout(session.expiryTimer)
    this.closeConnection(session)
    const documents = [...session.documents.keys()]
    session.documents.clear()
    if (this.documentHost?.releaseHolder) {
      try { await this.documentHost.releaseHolder(session.id) } catch (err) { console.error(`[ADF Daemon] Releasing the documents of client session ${session.id} failed:`, err) }
    } else {
      for (const agentId of documents) await this.releaseQuietly(session.id, agentId)
    }
    this.log(`Client session ${session.id} (${session.client}) ${opts.replacedBy ? `ended: replaced by ${opts.replacedBy}` : reason === 'expired' ? `expired ${Math.round(this.expiryMs / 1000)} s after its stream closed` : reason === 'revoked' ? `ended: device ${session.deviceId} lost access` : 'ended'}${documents.length ? `; released ${documents.length} document(s)` : ''}`)
    this.notifyEnded(session, reason, documents)
    if (reason === 'expired' && session.exitDaemonWhenClosed && !opts.replacedBy) this.applyOrphanRule(session)
    else if (this.orphanPending) this.recheckOrphan(reason !== 'expired', `${session.client} session ${session.id} ${reason}`)
  }

  /** §8.3: an expired exitDaemonWhenClosed session stops a Studio-started daemon when nobody else is connected. */
  private applyOrphanRule(session: ClientSession): void {
    const why = `client session ${session.id} (${session.client}) expired and asked to stop the daemon when closed`
    if (this.options.startedBy !== 'studio') {
      this.log(`Not stopping the daemon: ${why}, but this daemon run was started by ${this.options.startedBy ?? 'an unknown launcher'}, not Studio`)
      return
    }
    if (this.localSize > 0) {
      // Re-checked whenever another session ends (recheckOrphan). Device sessions do not hold it (remote-access.md §3.6).
      this.orphanPending = why
      const clients = [...this.sessions.values()].filter(s => !s.deviceId).map(s => s.client).join(', ')
      this.log(`Not stopping the daemon yet: ${why}, but ${this.localSize} other client session(s) are open (${clients}); it stops when the last one ends`)
      this.publishPush('daemon_orphan_hold', {
        holding: true,
        reason: `${session.client} closed; the daemon it started keeps running while you are connected and stops when the last client disconnects`,
        sessions: this.localSize,
      })
      return
    }
    this.shutDown(why)
  }

  /** `deferred`: a request ended the session; it is answered before the shutdown closes the server. */
  private recheckOrphan(deferred: boolean, trigger: string): void {
    if (!this.orphanPending || this.localSize > 0) return
    const why = `${this.orphanPending}; the last other client session ended (${trigger})`
    this.orphanPending = null
    this.shutDown(why, deferred)
  }

  private shutDown(why: string, deferred = false): void {
    if (!this.options.requestShutdown) {
      this.log(`Not stopping the daemon: ${why}, but shutdown is not available`)
      return
    }
    this.log(`Stopping the daemon: ${why}, and no other client session is open`)
    this.closing = true
    if (!deferred) {
      this.options.requestShutdown()
      return
    }
    // As the quit route does: the request that ended the last session (a DELETE) gets its answer first.
    const requestShutdown = this.options.requestShutdown
    setTimeout(() => requestShutdown(), 50)
  }

  private notifyEnded(session: ClientSession, reason: ClientSessionEndReason, documents: string[] = []): void {
    const ended: ClientSessionEnded = { sessionId: session.id, client: session.client, reason, documents }
    for (const listener of [...this.endedListeners]) {
      try { listener(ended) } catch (err) { console.error('[ADF Daemon] A client session listener failed:', err) }
    }
  }

  private async releaseQuietly(sessionId: string, agentId: string): Promise<void> {
    try {
      await this.documentHost?.release(sessionId, agentId)
    } catch (err) {
      console.error(`[ADF Daemon] Releasing ${agentId} for client session ${sessionId} failed:`, err)
    }
  }

  private isRepeatedRename(payload: { oldPath: string; newPath: string }): boolean {
    const now = Date.now()
    for (const [key, at] of this.recentRenames) if (now - at > RENAME_DEDUPE_MS) this.recentRenames.delete(key)
    const key = `${pathKey(payload.oldPath)}\u0000${pathKey(payload.newPath)}`
    if (this.recentRenames.has(key)) return true
    this.recentRenames.set(key, now)
    return false
  }
}

let daemonRegistry: ClientSessionRegistry | null = null

/**
 * The daemon process's registry (daemon/index.ts), served by the /client/*
 * routes when DaemonRouteDeps.clientSessions is not given; the same pattern
 * as registerDaemonEventBus.
 */
export function registerDaemonClientSessions(registry: ClientSessionRegistry | null): void {
  daemonRegistry = registry
}

export function daemonClientSessions(): ClientSessionRegistry | null {
  return daemonRegistry
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

/**
 * Lookup key of an agent path. No filesystem access (it runs per frame):
 * RuntimeService and the mesh hold canonical paths already, so resolving and
 * case-folding where the filesystem is case-insensitive is enough.
 */
function pathKey(filePath: string): string {
  const abs = resolve(filePath)
  return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs
}

function executorFrame(event: RuntimeAgentEvent, strip: 'tool_result' | 'tool_input' | 'stub' | null): Omit<ClientExecutorFrame, 'cursor'> {
  const loop = event.event.loop
  const base = {
    kind: 'executor' as const,
    agentId: event.agentId,
    filePath: event.filePath,
    ...(loop !== undefined ? { loop } : {}),
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.absorbedTurnIds?.length ? { absorbedTurnIds: event.absorbedTurnIds } : {}),
  }
  if (!strip) return { ...base, event: event.event }
  if (strip === 'tool_input') {
    const payload = (event.event.payload ?? {}) as Record<string, unknown>
    const cut = truncateInput(payload.input)
    if (!cut.truncated) return { ...base, event: event.event }
    return { ...base, stripped: 'tool_input', event: { ...event.event, payload: { ...payload, input: cut.value, inputTruncated: true } } }
  }
  if (strip === 'stub') return { ...base, stripped: 'stub', event: { ...event.event, payload: stubPayload(event.event.payload) } }
  const payload = (event.event.payload ?? {}) as Record<string, unknown> & { result?: { content?: unknown; isError?: unknown } }
  const content = payload.result?.content
  const { result: _result, ...rest } = payload
  return {
    ...base,
    stripped: 'tool_result',
    event: { ...event.event, payload: { ...rest, result: { isError: !!payload.result?.isError }, resultSize: typeof content === 'string' ? content.length : 0 } },
  }
}

/** A tool input with each top-level field cut to TOOL_INPUT_CHARS (a non-string field over it becomes its cut JSON). */
function truncateInput(input: unknown): { value: unknown; truncated: boolean } {
  const cutString = (text: string) => text.length > TOOL_INPUT_CHARS ? `${text.slice(0, TOOL_INPUT_CHARS)}…` : text
  if (typeof input === 'string') return { value: cutString(input), truncated: input.length > TOOL_INPUT_CHARS }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const json = trySafeJsonStringify(input)
    if ('json' in json && json.json.length > TOOL_INPUT_CHARS) return { value: cutString(json.json), truncated: true }
    return { value: input, truncated: false }
  }
  let truncated = false
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string') {
      out[key] = cutString(value)
      truncated ||= value.length > TOOL_INPUT_CHARS
    } else if (value && typeof value === 'object') {
      const json = trySafeJsonStringify(value)
      if ('json' in json && json.json.length > TOOL_INPUT_CHARS) {
        out[key] = cutString(json.json)
        truncated = true
      } else out[key] = value
    } else out[key] = value
  }
  return { value: truncated ? out : input, truncated }
}

/**
 * A payload reduced for a session not focused on its agent: the scalar
 * fields (strings up to STUB_STRING_CHARS), plus `size`, the serialized size
 * of the whole payload. The client fetches the rest on demand.
 */
export function stubPayload(payload: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value
      else if (typeof value === 'string' && value.length <= STUB_STRING_CHARS) out[key] = value
    }
  }
  const json = trySafeJsonStringify(payload)
  out.size = 'json' in json ? json.json.length : 0
  return out
}

/**
 * A frame's JSON. When its payload cannot be serialized at all (a throwing
 * getter or toJSON), the envelope is kept and the payload becomes
 * `{unserializable: reason}`, with `unserializable: true` on the frame, so
 * the client sees that something happened.
 */
function frameJson(frame: Record<string, unknown>, payloadAt: 'event' | 'payload'): string {
  const whole = trySafeJsonStringify(frame)
  if ('json' in whole) return whole.json
  const inner = payloadAt === 'event' ? (frame.event as Record<string, unknown>).payload : frame.payload
  const reason = (() => { const r = trySafeJsonStringify(inner); return 'error' in r ? r.error : whole.error })()
  console.error(`[ADF Daemon] A ${String(frame.kind)} frame could not be serialized: ${reason}`)
  const replaced = payloadAt === 'event'
    ? { ...frame, event: { ...(frame.event as Record<string, unknown>), payload: { unserializable: reason } }, unserializable: true }
    : { ...frame, payload: { unserializable: reason }, unserializable: true }
  return safeJsonStringify(replaced)
}

// --- Documents (W2-A) --------------------------------------------------------------

/** The RuntimeService calls a session's documents go through (W2-A, design D4). */
type DocumentRuntime = Pick<RuntimeService, 'openDocument' | 'releaseDocument' | 'releaseDocumentHolder' | 'getAgentOrDocument'>

/**
 * Open documents behind the session routes: hold = `openDocument(path,
 * {holder: sessionId})`, release = `releaseDocument`, session end =
 * `releaseDocumentHolder(sessionId)`. The holder is the session id only.
 */
export function runtimeDocumentHost(runtime: DocumentRuntime): ClientDocumentHost {
  return {
    async hold(sessionId, request) {
      const filePath = request.filePath ?? (request.agentId ? runtime.getAgentOrDocument(request.agentId)?.filePath ?? null : null)
      if (!filePath) {
        throw new ClientSessionError(request.agentId ? `Unknown agent "${request.agentId}"; hold it by its filePath` : 'filePath or agentId is required', request.agentId ? 404 : 400, request.agentId ? 'not_found' : 'bad_request')
      }
      const info = await runDocumentCall(() => runtime.openDocument(filePath, { holder: sessionId }))
      return { ...info }
    },
    async release(sessionId, agentId) {
      await runDocumentCall(() => runtime.releaseDocument(agentId, sessionId))
    },
    async releaseHolder(sessionId) {
      return runtime.releaseDocumentHolder(sessionId)
    },
  }
}

/** RuntimeService's refusals (RuntimeLoopError) as ClientSessionError, with their status and code. */
async function runDocumentCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    const e = err as { statusCode?: unknown; code?: unknown; message?: unknown }
    if (typeof e?.statusCode === 'number') {
      throw new ClientSessionError(String(e.message), e.statusCode, typeof e.code === 'string' ? e.code : 'conflict')
    }
    throw err
  }
}

/**
 * Open documents for the registry: the runtime document host, and W2-A's
 * holder sweep asking the registry whether a holder is a live session, so a
 * live session's documents are never swept. Returns the unwire function.
 */
export function wireDocumentsToClientSessions(
  sessions: ClientSessionRegistry,
  runtime: DocumentRuntime & Pick<RuntimeService, 'setDocumentHolderCheck'>,
): () => void {
  sessions.setDocumentHost(runtimeDocumentHost(runtime))
  runtime.setDocumentHolderCheck((holder) => sessions.has(holder))
  return () => {
    runtime.setDocumentHolderCheck(null)
    sessions.setDocumentHost(null)
  }
}

// --- Producers ------------------------------------------------------------------

type Listener = (...args: any[]) => void

interface Emitter {
  on(event: string, listener: Listener): unknown
  off(event: string, listener: Listener): unknown
}

interface ManagerLike extends Emitter {
  getServerState?(name: string): { toolCount?: number; hostDenied?: string } | null
  getServerStates?(): Array<{ name: string; status: McpServerStatus; error?: string }>
}

/**
 * RuntimeService → executor, host and file frames, plus the per-agent
 * producers of a loaded agent (MCP and adapter status, adapter inbound,
 * workspace data, runtime config changes), and workspace data for an open
 * document whose agent is not loaded (Studio forwards it for whatever file
 * is open, running or not). Returns the unwire function.
 */
export function wireRuntimeToClientSessions(
  sessions: ClientSessionRegistry,
  runtime: Pick<RuntimeService, 'listAgents'> & Partial<Pick<RuntimeService, 'getAgentWorkspaceByPath'>> & Emitter,
): () => void {
  const attached = new Map<string, () => void>()
  /** Open documents' workspace-data watchers, by agent id: only while the agent is not loaded. */
  const documentWatchers = new Map<string, { filePath: string; detach: () => void }>()
  const watchDocument = (agentId: string, filePath: string) => {
    documentWatchers.get(agentId)?.detach()
    documentWatchers.delete(agentId)
    // A loaded agent's own watcher covers the workspace the document shares.
    if (attached.has(agentId)) return
    const workspace = runtime.getAgentWorkspaceByPath?.(filePath)?.workspace as LoadedAgentParts['workspace'] | undefined
    if (!workspace) return
    const target = () => ({ agentId, filePath: sessions.pathForAgent(agentId) ?? filePath })
    documentWatchers.set(agentId, { filePath, detach: watchWorkspaceData(sessions, workspace, target) })
  }
  const onDocumentOpened = (event: RuntimeDocumentEvent) => watchDocument(event.agentId, event.filePath)
  const onDocumentClosed = (event: RuntimeDocumentEvent) => {
    documentWatchers.get(event.agentId)?.detach()
    documentWatchers.delete(event.agentId)
  }
  for (const agent of runtime.listAgents()) sessions.indexAgent(agent.filePath, agent.id)

  const onEvent = (event: RuntimeAgentEvent) => sessions.publishExecutor(event)
  const onLifecycle = (event: RuntimeLifecycleEvent) => sessions.publishHost(event)
  const onRenamed = (event: RuntimeAgentFileRenamedEvent) => {
    sessions.publishPush('file_renamed', { oldPath: event.oldFilePath, newPath: event.filePath }, { agentId: event.agentId, filePath: event.filePath })
  }
  const onPathChanged = (event: RuntimeAgentPathChangedEvent) => {
    sessions.unindexAgent(event.oldFilePath, event.agentId)
    sessions.indexAgent(event.filePath, event.agentId)
    sessions.publishPush('agent_path_changed', { oldFilePath: event.oldFilePath, filePath: event.filePath }, { agentId: event.agentId, filePath: event.filePath })
    // The watcher announces the same move (W1-E); the registry sends it once.
    sessions.publishPush('file_renamed', { oldPath: event.oldFilePath, newPath: event.filePath }, { agentId: event.agentId, filePath: event.filePath })
  }
  const onLoaded = (event: RuntimeAgentLoadedEvent) => {
    sessions.indexAgent(event.filePath, event.agentId)
    attached.get(event.agentId)?.()
    attached.set(event.agentId, attachLoadedAgent(sessions, event))
    // The loaded agent's watcher takes the slot; the document's goes.
    documentWatchers.get(event.agentId)?.detach()
  }
  const onUnloaded = (event: RuntimeAgentUnloadedEvent) => {
    sessions.unindexAgent(event.filePath, event.agentId)
    attached.get(event.agentId)?.()
    attached.delete(event.agentId)
    // Stop keeps a held document open (D4), opened before or while it ran:
    // its workspace is watched again. Nothing is open there: nothing to watch.
    const filePath = documentWatchers.get(event.agentId)?.filePath ?? event.filePath
    if (filePath) watchDocument(event.agentId, filePath)
  }

  runtime.on('agent-event', onEvent)
  runtime.on('agent-lifecycle', onLifecycle)
  runtime.on('agent-file-renamed', onRenamed)
  runtime.on('agent-path-changed', onPathChanged)
  runtime.on('agent-loaded', onLoaded)
  runtime.on('agent-unloaded', onUnloaded)
  runtime.on('document-opened', onDocumentOpened)
  runtime.on('document-closed', onDocumentClosed)
  return () => {
    runtime.off('agent-event', onEvent)
    runtime.off('agent-lifecycle', onLifecycle)
    runtime.off('agent-file-renamed', onRenamed)
    runtime.off('agent-path-changed', onPathChanged)
    runtime.off('agent-loaded', onLoaded)
    runtime.off('agent-unloaded', onUnloaded)
    runtime.off('document-opened', onDocumentOpened)
    runtime.off('document-closed', onDocumentClosed)
    for (const detach of attached.values()) detach()
    attached.clear()
    for (const doc of documentWatchers.values()) doc.detach()
    documentWatchers.clear()
  }
}

/** The parts of a loaded agent the per-agent producers read. */
interface LoadedAgentParts {
  workspace: MeshInboxUpdate['workspace'] & {
    setOnDataChangeCallback(callback: ((scope: WorkspaceDataScope) => void) | null): void
  }
  mcpManager?: ManagerLike | null
  adapterManager?: Emitter | null
  modelNotInEffect?(): ModelNotInEffect[] | undefined
}

function attachLoadedAgent(sessions: ClientSessionRegistry, event: RuntimeAgentLoadedEvent): () => void {
  const agentId = event.agentId
  const agent = event.agent as unknown as LoadedAgentParts
  const filePath = () => sessions.pathForAgent(agentId) ?? event.filePath
  const target = () => ({ agentId, filePath: filePath() })
  const undo: Array<() => void> = []

  const mcp = agent.mcpManager
  if (mcp) {
    const onStatus = (name: string, status: McpServerStatus, error?: string) => {
      const state = mcp.getServerState?.(name)
      sessions.publishPush('mcp_status', { name, status, error, hostDenied: state?.hostDenied, toolCount: state?.toolCount }, target())
    }
    mcp.on('status-changed', onStatus)
    undo.push(() => mcp.off('status-changed', onStatus))
    // The servers got their first status during the start, before anyone listened.
    for (const { name, status, error } of mcp.getServerStates?.() ?? []) onStatus(name, status, error)
  }

  const adapters = agent.adapterManager
  if (adapters) {
    const onStatus = (type: string, status: AdapterStatus, error?: string) => {
      sessions.publishPush('adapter_status', { type, status, error }, target())
    }
    // The assembler's own listener (registered at assembly, before this one)
    // has written the message to the inbox by now.
    const onInbound = (type: string) => {
      // Nobody listens, including to the mesh notification.
      if (sessions.size === 0) return
      const path = filePath()
      try {
        sessions.publishInbox(agent.workspace, target())
      } catch (err) {
        console.error(`[ADF Daemon] Inbox read for the client stream failed (${path ?? agentId}):`, err)
      }
      if (path) {
        sessions.publishPush('mesh', { type: 'message_routed', payload: { filePath: `station:${type}`, toFilePaths: [path] }, timestamp: Date.now() }, target())
      }
    }
    adapters.on('status-changed', onStatus)
    adapters.on('inbound', onInbound)
    undo.push(() => {
      adapters.off('status-changed', onStatus)
      adapters.off('inbound', onInbound)
    })
  }

  undo.push(watchWorkspaceData(sessions, agent.workspace, target))
  const onConfigChanged = (config: AgentConfig) => {
    // W3-F: the revision this change took (an API write took it with its
    // writer; otherwise it was the agent's). A workspace that cannot say
    // still gets its frame, without them.
    let revision: { revision: number; writer: ResourceWriter | null } | null = null
    try { revision = configRevision(agent.workspace as unknown as RevisionedWorkspace) } catch { revision = null }
    sessions.publishPush('config_changed', { filePath: filePath(), config, ...(revision ? { revision: revision.revision, writer: revision.writer, modelNotInEffect: agent.modelNotInEffect?.() } : {}) }, target())
  }
  undo.push(subscribeAgentRuntimeSignals(agent.workspace, { onConfigChanged }))
  // A model saved during the start, or a loop's: known only now.
  if (agent.modelNotInEffect?.()) onConfigChanged(event.ref.config)

  return () => { for (const fn of undo) fn() }
}

const workspaceWatchers = new WeakMap<object, symbol>()

/**
 * WORKSPACE_DATA_CHANGED for one workspace, coalesced per scope over 250 ms
 * as Studio does. The workspace has one data-change slot: the latest watcher
 * owns it, and an older watcher's detach leaves a newer one in place (an open
 * document taking over a stopped agent's workspace, W2-A).
 */
export function watchWorkspaceData(
  sessions: ClientSessionRegistry,
  workspace: Pick<LoadedAgentParts['workspace'], 'setOnDataChangeCallback'>,
  target: () => { agentId: string; filePath: string | null },
): () => void {
  const token = Symbol('client-stream')
  workspaceWatchers.set(workspace, token)
  const pending = new Map<WorkspaceDataScope, ReturnType<typeof setTimeout>>()
  workspace.setOnDataChangeCallback((scope) => {
    if (pending.has(scope)) return
    const timer = setTimeout(() => {
      pending.delete(scope)
      sessions.publishPush('workspace_data', { scope }, target())
    }, 250)
    timer.unref?.()
    pending.set(scope, timer)
  })
  return () => {
    // A change already signalled is still sent: an agent that turns off
    // right after a write (Off is immediate) must not drop the hint.
    for (const [scope, timer] of pending) {
      clearTimeout(timer)
      try { sessions.publishPush('workspace_data', { scope }, target()) } catch { /* best effort */ }
    }
    pending.clear()
    if (workspaceWatchers.get(workspace) !== token) return
    workspaceWatchers.delete(workspace)
    try { workspace.setOnDataChangeCallback(null) } catch { /* closed */ }
  }
}

/** The mesh's pushes: MESH_EVENT, mesh inbox deliveries, inter-agent messages and mesh-persisted config defaults. */
export function wireMeshToClientSessions(
  sessions: ClientSessionRegistry,
  mesh: Emitter & { setConfigPersistedListener?(listener: ((filePath: string, config: AgentConfig) => void) | null): void },
): () => void {
  const onMeshEvent = (event: MeshEvent) => {
    const filePath = typeof event.payload?.filePath === 'string' && !event.payload.filePath.startsWith('station:') ? event.payload.filePath : null
    sessions.publishPush('mesh', event, { filePath })
  }
  const onInbox = ({ filePath, workspace }: MeshInboxUpdate) => {
    try {
      sessions.publishInbox(workspace, { filePath })
    } catch (err) {
      console.error(`[ADF Daemon] Inbox read for the client stream failed (${filePath}):`, err)
    }
  }
  // Every delivery to a registered agent (mesh-manager `agent_incoming`):
  // the full message to sessions focused on the recipient, a stub to the rest.
  const onIncoming = (data: { filePath: string; fromAgent: string; toAgent: string; channel?: string; content: string }) => {
    const base = { fromAgent: data.fromAgent, toAgent: data.toAgent, ...(data.channel ? { channel: data.channel } : {}), direction: 'incoming' as const }
    sessions.publishPush('inter_agent_message', { ...base, content: data.content }, { filePath: data.filePath }, {
      unfocused: () => ({ ...base, size: data.content.length }),
    })
  }
  mesh.on('mesh_event', onMeshEvent)
  mesh.on('inbox_updated', onInbox)
  mesh.on('agent_incoming', onIncoming)
  mesh.setConfigPersistedListener?.((filePath, config) => sessions.publishPush('config_changed', { filePath, config }, { filePath }))
  return () => {
    mesh.off('mesh_event', onMeshEvent)
    mesh.off('inbox_updated', onInbox)
    mesh.off('agent_incoming', onIncoming)
    mesh.setConfigPersistedListener?.(null)
  }
}

/** COMPUTE_CONTAINER_PHASE and COMPUTE_BROWSER_SESSION from the compute service. */
export function wireComputeToClientSessions(sessions: ClientSessionRegistry, compute: Emitter): () => void {
  const onPhase = (event: ContainerPhaseEvent) => sessions.publishPush('compute_phase', event, { agentId: event.agentId ?? null })
  const onBrowser = (event: BrowserSessionEvent) => sessions.publishPush('browser_session', event, { agentId: event.agentId, filePath: event.agentFilePath })
  compute.on('container-phase', onPhase)
  compute.on('browser-session', onBrowser)
  return () => {
    compute.off('container-phase', onPhase)
    compute.off('browser-session', onBrowser)
  }
}

/** Umbilical envelopes for sessions opened with `umbilical: true` (the daemon's GET /events bus). */
export function wireEventBusToClientSessions(
  sessions: ClientSessionRegistry,
  bus: { subscribe(listener: (envelope: { event: UmbilicalEvent }) => void): () => void },
): () => void {
  return bus.subscribe((envelope) => sessions.publishUmbilical(envelope.event))
}

/** APPROVALS_CHANGED: every hub snapshot, as Studio sends it to every window. */
export function wireApprovalsToClientSessions(
  sessions: ClientSessionRegistry,
  hub: { subscribe(listener: (snapshot: NotificationsSnapshot) => void): () => void },
): () => void {
  return hub.subscribe((snapshot) => sessions.publishPush('approvals', snapshot))
}

/**
 * The tracked-folder watcher's pushes (W1-E, dir-watcher.ts), which also
 * carries the file routes' and RuntimeService's renames: `tracked_dirs`,
 * `file_renamed`, `autostart`, `autostart_overflow`. A rename that
 * wireRuntimeToClientSessions announced too is sent once.
 */
export function wireTrackedDirWatcherToClientSessions(
  sessions: ClientSessionRegistry,
  watcher: Pick<TrackedDirWatcher, 'on' | 'off'>,
): () => void {
  const onTracked = (push: { dirPath: string }) => sessions.publishPush('tracked_dirs', { dirPath: push.dirPath })
  const onRenamed = (push: { oldPath: string; newPath: string }) => {
    const agentId = sessions.agentIdForPath(push.newPath) ?? sessions.agentIdForPath(push.oldPath)
    sessions.publishPush('file_renamed', { oldPath: push.oldPath, newPath: push.newPath }, { agentId, filePath: push.newPath })
  }
  const onAutostart = (notice: WatcherAutostartNotice) => {
    sessions.publishPush('autostart', notice, { agentId: 'agentId' in notice ? notice.agentId ?? null : null, filePath: notice.filePath })
  }
  const onOverflow = (notice: { dropped: number; queueLimit: number }) => sessions.publishPush('autostart_overflow', notice)
  watcher.on('tracked_dirs', onTracked)
  watcher.on('file_renamed', onRenamed)
  watcher.on('autostart', onAutostart)
  watcher.on('autostart_overflow', onOverflow)
  return () => {
    watcher.off('tracked_dirs', onTracked)
    watcher.off('file_renamed', onRenamed)
    watcher.off('autostart', onAutostart)
    watcher.off('autostart_overflow', onOverflow)
  }
}

// --- Install progress --------------------------------------------------------------

type InstallTopic = 'mcp_install' | 'adapter_install' | 'sandbox_install'

/**
 * A package service whose `install` also reports progress on the client
 * stream, as Studio's install handlers do: `installing` per progress line,
 * then `installed` or `error`. `progressArg` is the index of the install
 * call's progress callback (1 for npm and adapters, 2 for Python and
 * sandbox packages). Every other member is the service's own.
 */
export function withInstallProgress<S extends { install(...args: any[]): Promise<unknown> }>(
  service: S,
  topic: InstallTopic,
  progressArg: number,
  sessions: ClientSessionRegistry,
): S {
  const install = async (...args: unknown[]): Promise<unknown> => {
    const pkg = String(args[0])
    const own = args[progressArg] as ((message: string) => void) | undefined
    const callArgs = [...args]
    while (callArgs.length <= progressArg) callArgs.push(undefined)
    callArgs[progressArg] = (message: string) => {
      sessions.publishPush(topic, { package: pkg, status: 'installing', progress: message })
      own?.(message)
    }
    try {
      const result = await service.install(...callArgs)
      sessions.publishPush(topic, { package: pkg, status: 'installed' })
      return result
    } catch (error) {
      sessions.publishPush(topic, { package: pkg, status: 'error', error: String(error) })
      throw error
    }
  }
  return new Proxy(service, {
    get(target, prop, receiver) {
      if (prop === 'install') return install
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
