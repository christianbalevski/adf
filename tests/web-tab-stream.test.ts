import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_WAITING_BYTES, TabStream } from '../src/main/daemon/web/tab-stream'

const MIB = 1024 * 1024

/** A socket that takes one write at a time: each needs its own drain. */
class SlowResponse extends EventEmitter {
  readonly written: Buffer[] = []
  destroyed = false
  write(piece: Buffer): boolean { this.written.push(piece); return false }
  destroy(): void { this.destroyed = true; this.emit('close') }
  end(): void { this.emit('close') }
  drain(times = Infinity): void {
    for (let n = 0, before = -1; n < times && before !== this.written.length; n++) { before = this.written.length; this.emit('drain') }
  }
  get text(): string { return Buffer.concat(this.written).toString() }
}
function open() {
  const response = new SlowResponse()
  return { response, stream: new TabStream(response as unknown as ServerResponse) }
}
afterEach(() => { vi.useRealTimers() })

describe('browser tab stream', () => {
  it('hands a frame of any size to an idle socket piece by piece, unchanged and in order', async () => {
    const { response, stream } = open()
    const frame = 'é'.repeat(6 * MIB)
    stream.write(frame)
    stream.write('after')
    // Only one piece is in the socket until it drains.
    expect(response.written).toHaveLength(1)
    expect(response.written[0].length).toBeLessThanOrEqual(64 * 1024)
    let drained = false
    void stream.drained().then(() => { drained = true })
    response.drain(3)
    await Promise.resolve()
    expect(drained).toBe(false)
    response.drain()
    await Promise.resolve()
    expect(drained).toBe(true)
    expect(response.text === frame + 'after').toBe(true)
  })

  it('bounds what waits behind the frame being sent, and cuts past it', async () => {
    const { response, stream } = open()
    const frame = 'x'.repeat(MIB)
    for (let n = 0; n < 1 + MAX_WAITING_BYTES / MIB; n++) stream.write(frame)
    expect(response.destroyed).toBe(false)
    stream.write(frame)
    expect(response.destroyed).toBe(true)
    const { length } = response.written
    stream.write('late')
    expect(response.written).toHaveLength(length)
    await stream.drained()
  })

  it('cuts a client that stopped taking a large backlog, not one that is only slow or barely behind', () => {
    vi.useFakeTimers()
    const stalled = open()
    const slow = open()
    const small = open()
    stalled.stream.write('x'.repeat(2 * MIB))
    slow.stream.write('x'.repeat(2 * MIB))
    small.stream.write('x'.repeat(MIB / 2))
    for (let beat = 0; beat < 4; beat++) {
      vi.advanceTimersByTime(14_000)
      slow.response.drain(1)
      vi.advanceTimersByTime(1000)
      for (const { stream } of [stalled, slow, small]) stream.heartbeat()
    }
    expect(stalled.response.destroyed).toBe(true)
    expect(slow.response.destroyed).toBe(false)
    expect(small.response.destroyed).toBe(false)
    // A heartbeat never lands inside a frame.
    slow.response.drain()
    expect(slow.response.text).toBe('x'.repeat(2 * MIB))
    slow.stream.heartbeat()
    expect(slow.response.text.endsWith('x: heartbeat\n\n')).toBe(true)
  })
})
