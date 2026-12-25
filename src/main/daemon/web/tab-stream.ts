import type { ServerResponse } from 'node:http'

/** Bytes that may wait behind the frame being sent. One frame of any size may always wait. */
export const MAX_WAITING_BYTES = 8 * 1024 * 1024
/** A backlog above this is kept only while the client keeps taking it. */
const MAX_STALLED_BYTES = 1024 * 1024
const STALL_MS = 15_000
/** Small enough that a slow connection still shows progress within STALL_MS. */
const PIECE_BYTES = 64 * 1024

/**
 * One browser tab's event stream. A frame is handed to the socket in pieces,
 * each after the one before has drained: a large chat on an idle connection is
 * delivered however large it is, and a slow client is told from a stalled one.
 * Memory is bounded by the frame being sent plus MAX_WAITING_BYTES (or one
 * larger frame) behind it; past that the connection is cut.
 */
export class TabStream {
  /** frames[0] is being sent, from `offset`. */
  private readonly frames: Buffer[] = []
  private offset = 0
  private waitingBytes = 0
  private blocked = false
  private progressAt = Date.now()
  private closed = false
  private idleWaiters: Array<() => void> = []

  constructor(private readonly response: ServerResponse) {
    response.on('drain', () => {
      this.blocked = false
      this.progressAt = Date.now()
      this.flush()
    })
    response.once('close', () => this.stop())
  }

  /** False: the backlog bound was passed, the connection was cut and the frame is lost. */
  write(data: string): boolean {
    if (this.closed) return false
    const frame = Buffer.from(data)
    if (this.frames.length > 0) {
      if (this.waitingBytes > 0 && this.waitingBytes + frame.length > MAX_WAITING_BYTES) { this.cut(); return false }
      this.waitingBytes += frame.length
    } else if (!this.blocked) this.progressAt = Date.now()
    this.frames.push(frame)
    this.flush()
    return true
  }

  /** Keeps an idle connection open; cuts one that stopped taking a large backlog. */
  heartbeat(): void {
    if (this.closed) return
    if (!this.blocked) { this.write(': heartbeat\n\n'); return }
    const backlog = this.waitingBytes + (this.frames[0]?.length ?? 0) - this.offset
    if (backlog > MAX_STALLED_BYTES && Date.now() - this.progressAt >= STALL_MS) this.cut()
  }

  /** Resolves once every frame so far was taken by the client, or the stream closed. */
  drained(): Promise<void> {
    if (this.closed || !this.blocked) return Promise.resolve()
    return new Promise(resolve => this.idleWaiters.push(resolve))
  }

  end(): void {
    this.stop()
    this.response.end()
  }

  private cut(): void {
    this.stop()
    this.response.destroy()
  }

  private stop(): void {
    this.closed = true
    this.frames.length = 0
    this.offset = 0
    this.waitingBytes = 0
    this.settleIdle()
  }

  // Leaves either `blocked` set or no frame queued.
  private flush(): void {
    while (!this.closed && !this.blocked && this.frames.length > 0) {
      const piece = this.frames[0].subarray(this.offset, this.offset + PIECE_BYTES)
      this.offset += piece.length
      if (this.offset >= this.frames[0].length) {
        this.frames.shift()
        this.offset = 0
        this.waitingBytes -= this.frames[0]?.length ?? 0
      }
      this.blocked = !this.response.write(piece)
    }
    if (!this.blocked) this.settleIdle()
  }

  private settleIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve()
  }
}
