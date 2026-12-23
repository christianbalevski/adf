// SSE subscriber over fetch streaming (no EventSource dep). `GET /events` by
// default; any path and query that speaks the same protocol (cursor frames,
// `stream.hello` / `stream.gap`, `?since=&epoch=`) works too.
//
// - Resumes with `?since=<cursor>&epoch=<epoch>` after a drop, so the daemon
//   replays what was buffered while we were away. The daemon's `stream.hello`
//   (epoch + buffered cursor window) and `stream.gap` frames tell whether that
//   resume was exact; `onResume` reports it so callers reload only when needed.
// - Dedupes by `agent_id + seq` (the durable per-agent order); events with no
//   owning agent (seq 0) dedupe by transport cursor.
// - Reports every connection transition through `onState` — the store turns
//   them into the header's connection dot and a visible notice.
// - An idle watchdog (the daemon heartbeats every 30s) catches half-open
//   connections that never error.

import type { DaemonEventFrame } from './types'

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface ConnectionInfo {
  state: ConnectionState
  /** Consecutive failed attempts since the last successful open. */
  attempt: number
  /** Why the last attempt failed or the stream dropped. */
  error?: string
  /** Delay before the next attempt, when reconnecting. */
  retryInMs?: number
  /** True on an open that followed a drop: callers should resync snapshots (see onResume). */
  resumed?: boolean
}

/**
 * How a resumed connection picked up, from the daemon's `stream.hello` /
 * `stream.gap`: `exact` = every frame since our cursor was replayed; else
 * frames were lost (`evicted`) or the daemon restarted (`epoch_changed`) and
 * state must be reloaded.
 */
export interface ResumeInfo {
  exact: boolean
  reason?: 'evicted' | 'epoch_changed'
  epoch: string
}

/** A `stream.gap` control frame, as the daemon sent it. */
export interface StreamGap {
  reason: 'evicted' | 'epoch_changed'
  epoch: string
  requestedCursor?: number | null
  oldestCursor?: number | null
  latestCursor?: number
  /** Frames lost, when the daemon counted them (client sessions). */
  dropped?: number
  /** Client sessions, reason `oversized`: the agent the lost frame was about. */
  agentId?: string
}

/** What every stream frame may carry: the resume cursor. */
export interface StreamFrame {
  cursor?: number
}

export type StreamQuery = Record<string, string | number | boolean | undefined | null>

export interface EventStreamOptions<F extends StreamFrame = DaemonEventFrame> {
  baseUrl: string
  /** Stream path below `baseUrl`. Default `/events`. */
  path?: string
  /**
   * Extra query parameters; a function is re-read on every (re)connect. Empty
   * values are dropped. `since` and `epoch` belong to the stream and win.
   */
  query?: StreamQuery | (() => StreamQuery)
  /** Request headers; a function is re-read on every (re)connect, with the URL it is for. */
  headers?: Record<string, string> | ((url: string) => Record<string, string>)
  /** Awaited before every (re)connect, with its URL; a rejection fails that attempt (nothing is sent) and it retries with backoff. */
  beforeConnect?: (url: string) => Promise<void>
  /** A connection attempt failed or an open stream ended: before the retry. */
  onDrop?: () => void
  fetch?: typeof fetch
  /** Only this agent's events (`?agentId=`). */
  agentId?: string
  /** Start after this cursor, replaying the daemon's buffer past it. */
  since?: number
  /**
   * With no `since`: true replays the daemon's whole buffer on first connect,
   * false (default) starts live. Reconnects always resume from the last cursor.
   */
  replay?: boolean
  onEvent: (frame: F) => void
  /** Which parsed `data` payloads are frames. Default: an object with an `event` (umbilical frames). */
  isFrame?: (value: unknown) => value is F
  /**
   * Dedupe identity of a frame (null = never deduped). Default `dedupeKey`
   * (agent + seq is durable, a `c:<cursor>` key is cursor-scoped). Mark every
   * key built from the transport cursor `cursorScoped`, or a daemon restart
   * drops new frames until the window turns over.
   */
  dedupeKey?: (frame: F) => DedupeKey | null
  onState?: (info: ConnectionInfo) => void
  /** Once per resumed connection, when the daemon says how the resume went (daemons that send `stream.hello`). */
  onResume?: (info: ResumeInfo) => void
  /**
   * Every `stream.gap` the daemon sends, including one in the middle of a
   * live connection (a client session's ring dropped frames a slow reader
   * had not received yet). Frames were lost: reload state.
   */
  onGap?: (gap: StreamGap) => void
  /** Backoff bounds. Defaults 500ms → 10s. */
  minBackoffMs?: number
  maxBackoffMs?: number
  /** Reconnect when nothing (not even a heartbeat) arrives for this long. Default 75s. */
  idleTimeoutMs?: number
  /** Max remembered dedupe keys. Default 5000. */
  dedupeWindow?: number
}

export class EventStream<F extends StreamFrame = DaemonEventFrame> {
  private readonly options: EventStreamOptions<F>
  private readonly fetchImpl: typeof fetch
  private controller: AbortController | null = null
  private closed = false
  private started = false
  private attempt = 0
  private hasOpened = false
  private lastCursor: number
  /** Daemon run the cursor belongs to (`stream.hello`). */
  private epoch: string | null = null
  /** This connection resumes a dropped one and has not reported how yet. */
  private resumePending = false
  private readonly seen = new Set<string>()
  private readonly seenOrder: string[] = []
  /** Remembered keys that a daemon restart invalidates (DedupeKey.cursorScoped). */
  private readonly cursorScoped = new Set<string>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private info: ConnectionInfo = { state: 'idle', attempt: 0 }

  constructor(options: EventStreamOptions<F>) {
    this.options = options
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.lastCursor = options.since ?? -1
  }

  get cursor(): number {
    return this.lastCursor
  }

  get connection(): ConnectionInfo {
    return this.info
  }

  start(): this {
    if (this.started) return this
    this.started = true
    void this.connect()
    return this
  }

  close(): void {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.clearIdle()
    this.controller?.abort()
    this.setState({ state: 'closed', attempt: this.attempt })
  }

  /** Drop the current connection and reconnect now (e.g. user-requested). */
  reconnect(): void {
    if (this.closed) return
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
      void this.connect()
      return
    }
    this.controller?.abort()
  }

  private setState(info: ConnectionInfo): void {
    this.info = info
    try { this.options.onState?.(info) } catch { /* a bad listener must not kill the stream */ }
  }

  private buildUrl(): string {
    const params = new URLSearchParams()
    const query = typeof this.options.query === 'function' ? this.options.query() : this.options.query
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue
      params.set(key, String(value))
    }
    if (this.options.agentId) params.set('agentId', this.options.agentId)
    if (this.lastCursor >= 0) {
      params.set('since', String(this.lastCursor))
      // Only an epoch the daemon told us (stream.hello) goes with the cursor.
      if (this.epoch) params.set('epoch', this.epoch)
      else params.delete('epoch')
    } else {
      if (!this.options.replay) params.set('since', String(Number.MAX_SAFE_INTEGER))
      else params.delete('since')
      params.delete('epoch')
    }
    const qs = params.toString()
    return `${this.options.baseUrl}${this.options.path ?? '/events'}${qs ? `?${qs}` : ''}`
  }

  private async connect(): Promise<void> {
    if (this.closed) return
    this.retryTimer = null
    const resumed = this.hasOpened
    this.setState({ state: this.hasOpened || this.attempt > 0 ? 'reconnecting' : 'connecting', attempt: this.attempt })
    const controller = new AbortController()
    this.controller = controller
    let failure: string | undefined
    try {
      const url = this.buildUrl()
      await this.options.beforeConnect?.(url)
      if (this.closed) return
      const response = await this.fetchImpl(url, {
        headers: { Accept: 'text/event-stream', ...(typeof this.options.headers === 'function' ? this.options.headers(url) : this.options.headers ?? {}) },
        signal: controller.signal,
        // A redirect would carry the headers (token) to wherever it points.
        redirect: 'manual',
      })
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {})
        if (isRedirect(response)) throw new Error(redirectMessage(this.options.baseUrl, response))
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
      }
      this.attempt = 0
      this.resumePending = resumed
      this.hasOpened = true
      this.setState({ state: 'open', attempt: 0, resumed })
      this.armIdle()
      await this.read(response.body, controller)
      failure = 'stream ended'
    } catch (err) {
      failure = controller.signal.aborted && this.closed ? undefined : errorMessage(err)
    } finally {
      this.clearIdle()
    }
    if (this.closed) return
    try { this.options.onDrop?.() } catch { /* a bad listener must not kill the stream */ }
    this.attempt += 1
    const delay = this.backoff()
    this.setState({ state: 'reconnecting', attempt: this.attempt, error: failure, retryInMs: delay })
    this.retryTimer = setTimeout(() => { void this.connect() }, delay)
  }

  private backoff(): number {
    const min = this.options.minBackoffMs ?? 500
    const max = this.options.maxBackoffMs ?? 10_000
    const exp = Math.min(max, min * 2 ** Math.max(0, this.attempt - 1))
    return Math.round(exp / 2 + Math.random() * (exp / 2))
  }

  private armIdle(): void {
    this.clearIdle()
    const timeout = this.options.idleTimeoutMs ?? 75_000
    this.idleTimer = setTimeout(() => this.controller?.abort(new Error('idle timeout')), timeout)
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private async read(body: ReadableStream<Uint8Array>, controller: AbortController): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    const parts: string[] = []
    let endsWithCr = false
    let endsWithLineBreak = false
    const abort = () => { void reader.cancel().catch(() => {}) }
    controller.signal.addEventListener('abort', abort, { once: true })
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        this.armIdle()
        let chunk = decoder.decode(value, { stream: true })
        if (!chunk) continue
        // Treat a CRLF split across reads as one line break, including when
        // the CR already completed the frame in the preceding read.
        if (endsWithCr && chunk.startsWith('\n')) chunk = chunk.slice(1)
        endsWithCr = chunk.endsWith('\r')
        if (!chunk) continue
        chunk = chunk.replace(/\r\n?/g, '\n')

        // Search only the new text. One trailing line break from the prior
        // fragment may combine with the first line break of this chunk.
        let start = 0
        if (endsWithLineBreak && chunk.startsWith('\n')) {
          this.handleBlock(parts.join(''))
          parts.length = 0
          start = 1
        }
        let boundary = chunk.indexOf('\n\n', start)
        while (boundary !== -1) {
          parts.push(chunk.slice(start, boundary))
          this.handleBlock(parts.join(''))
          parts.length = 0
          start = boundary + 2
          boundary = chunk.indexOf('\n\n', start)
        }
        endsWithLineBreak = start < chunk.length && chunk.endsWith('\n')
        if (start < chunk.length) parts.push(chunk.slice(start))
      }
    } finally {
      controller.signal.removeEventListener('abort', abort)
    }
    if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error('aborted')
  }

  private handleBlock(block: string): void {
    const data: string[] = []
    let name = ''
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'data') data.push(value)
      else if (field === 'event') name = value
    }
    if (data.length === 0) return
    if (name === 'stream.hello' || name === 'stream.gap') {
      this.handleControl(name, data.join('\n'))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data.join('\n'))
    } catch {
      return
    }
    if (!(this.options.isFrame ?? isEventFrame)(parsed)) return
    const frame = parsed as F
    if (typeof frame.cursor === 'number') {
      // Cursors are process-local: going backwards means the daemon restarted,
      // and its seq-0 cursor keys no longer mean anything.
      if (frame.cursor < this.lastCursor) this.forgetCursorKeys()
      this.lastCursor = frame.cursor
    }
    const key = this.options.dedupeKey ? this.options.dedupeKey(frame) : defaultDedupeKey(frame)
    if (key) {
      if (this.seen.has(key.key)) return
      this.remember(key)
    }
    try { this.options.onEvent(frame) } catch { /* listener errors never break the stream */ }
  }

  /**
   * `stream.hello` carries enough to judge the resume on its own (so a quiet
   * stream reports at once); `stream.gap` confirms a loss the hello missed.
   */
  private handleControl(name: string, raw: string): void {
    let data: Record<string, unknown>
    try { data = JSON.parse(raw) as Record<string, unknown> } catch { return }
    const epoch = typeof data.epoch === 'string' ? data.epoch : null
    if (!epoch) return
    const previous = this.epoch
    this.epoch = epoch
    if (name === 'stream.hello') {
      if (previous && previous !== epoch) {
        // A restarted daemon: its cursor keys mean nothing, and it replays from 1.
        this.forgetCursorKeys()
        this.lastCursor = 0
        this.reportResume({ exact: false, reason: 'epoch_changed', epoch })
        return
      }
      const oldest = typeof data.oldestCursor === 'number' ? data.oldestCursor : null
      const latest = typeof data.latestCursor === 'number' ? data.latestCursor : 0
      const since = this.lastCursor
      // A live-only first connection skipped everything through this hello.
      // Remember that boundary even if it disconnects before its first event;
      // otherwise the next attempt skips the disconnected interval as well.
      // Replay and explicit-since subscriptions still consume their backlog.
      if (!previous && since < 0 && this.options.since === undefined && !this.options.replay) this.lastCursor = latest
      const lost = since >= 0 && since < latest && (oldest === null || since < oldest - 1)
      this.reportResume(lost ? { exact: false, reason: 'evicted', epoch } : { exact: true, epoch })
      return
    }
    const reason = data.reason === 'epoch_changed' ? 'epoch_changed' : 'evicted'
    if (reason === 'epoch_changed') { this.forgetCursorKeys(); this.lastCursor = 0 }
    const gap: StreamGap = { reason, epoch }
    if (typeof data.requestedCursor === 'number' || data.requestedCursor === null) gap.requestedCursor = data.requestedCursor
    if (typeof data.oldestCursor === 'number' || data.oldestCursor === null) gap.oldestCursor = data.oldestCursor
    if (typeof data.latestCursor === 'number') gap.latestCursor = data.latestCursor
    if (typeof data.dropped === 'number') gap.dropped = data.dropped
    try { this.options.onGap?.(gap) } catch { /* a bad listener must not kill the stream */ }
    // Normally the hello already judged this connection the same way.
    this.reportResume({ exact: false, reason, epoch })
  }

  private reportResume(info: ResumeInfo): void {
    if (!this.resumePending) return
    this.resumePending = false
    try { this.options.onResume?.(info) } catch { /* a bad listener must not kill the stream */ }
  }

  private remember({ key, cursorScoped }: DedupeKey): void {
    this.seen.add(key)
    this.seenOrder.push(key)
    if (cursorScoped) this.cursorScoped.add(key)
    const cap = this.options.dedupeWindow ?? 5000
    while (this.seenOrder.length > cap) {
      const old = this.seenOrder.shift()
      if (old) { this.seen.delete(old); this.cursorScoped.delete(old) }
    }
  }

  /** The daemon restarted: keys built from its cursors no longer identify anything. */
  private forgetCursorKeys(): void {
    if (this.cursorScoped.size === 0) return
    for (let i = this.seenOrder.length - 1; i >= 0; i--) {
      const key = this.seenOrder[i]
      if (this.cursorScoped.has(key)) {
        this.seen.delete(key)
        this.seenOrder.splice(i, 1)
      }
    }
    this.cursorScoped.clear()
  }
}

/**
 * A frame's dedupe identity. `cursorScoped`: the key is built from the
 * daemon's transport cursor (or anything else that restarts with the
 * daemon), so it is forgotten when the daemon restarts (new epoch, or the
 * cursor going backwards); otherwise a restarted daemon's new frames would
 * collide with old keys and be dropped. Durable keys (agent + seq) are kept.
 */
export interface DedupeKey {
  key: string
  cursorScoped: boolean
}

/** `a:<agent>:<seq>` for agent events, `c:<cursor>` for daemon-scope ones (and frames without an umbilical event). */
export function dedupeKey(frame: StreamFrame & { event?: Partial<DaemonEventFrame['event']> }): string | null {
  const { event } = frame
  if (event?.agent_id && typeof event.seq === 'number' && event.seq > 0) return `a:${event.agent_id}:${event.seq}`
  if (typeof frame.cursor === 'number') return `c:${frame.cursor}`
  return null
}

function defaultDedupeKey(frame: StreamFrame): DedupeKey | null {
  const key = dedupeKey(frame)
  return key ? { key, cursorScoped: key.startsWith('c:') } : null
}

/** A 3xx (or, under `redirect: 'manual'` in a browser-like fetch, an opaque redirect). */
export function isRedirect(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304)
}

/** Redirects are never followed: they would carry the token, local proof or body to another place. */
export function redirectMessage(baseUrl: string, response: Response): string {
  const location = response.headers.get('location')
  return `Daemon at ${baseUrl} answered a redirect (HTTP ${response.status}${location ? ` to ${location}` : ''}); redirects are not followed, so the token stays with ${baseUrl}`
}

/** An umbilical frame from `GET /events`: an object with an `event`. */
function isEventFrame<F>(value: unknown): value is F {
  return !!value && typeof value === 'object' && !!(value as { event?: unknown }).event
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause
    if (cause instanceof Error && cause.message) return cause.message
    return err.message
  }
  return String(err)
}

/** A client-session frame (`GET /client/sessions/:id/events`): an object with a `kind` and a cursor. */
export function isClientFrame(value: unknown): value is StreamFrame & { kind: 'executor' | 'host' | 'push' | 'umbilical' | 'turn' } {
  if (!value || typeof value !== 'object') return false
  const { kind, cursor } = value as { kind?: unknown; cursor?: unknown }
  return (kind === 'executor' || kind === 'host' || kind === 'push' || kind === 'umbilical' || kind === 'turn') && typeof cursor === 'number'
}

/** Client-session frames dedupe by their cursor alone: one cursor space per session. */
export function clientFrameDedupeKey(frame: StreamFrame): DedupeKey | null {
  return typeof frame.cursor === 'number' ? { key: `s:${frame.cursor}`, cursorScoped: true } : null
}
