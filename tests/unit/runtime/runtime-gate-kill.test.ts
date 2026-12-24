import { afterEach, describe, expect, it } from 'vitest'
import { RuntimeGate } from '../../../src/main/runtime/runtime-gate'

afterEach(() => RuntimeGate._resetForTests())

describe('RuntimeGate during a Kill', () => {
  it('resume() is refused until the Kill releases; the gate then stays stopped until a deliberate start', () => {
    const release = RuntimeGate.beginKill()
    expect(RuntimeGate.stopped).toBe(true)
    expect(RuntimeGate.killing).toBe(true)

    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(true)

    release()
    release() // a second release is a no-op
    expect(RuntimeGate.killing).toBe(false)
    expect(RuntimeGate.stopped).toBe(true)

    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(false)
  })

  it('overlapping Kills hold the gate until the last one releases', () => {
    const first = RuntimeGate.beginKill()
    const second = RuntimeGate.beginKill()
    first()
    expect(RuntimeGate.killing).toBe(true)
    second()
    expect(RuntimeGate.killing).toBe(false)
  })

  it('killedSince: a Kill begun after the epoch was taken, even one already over', () => {
    const epoch = RuntimeGate.killEpoch
    expect(RuntimeGate.killedSince(epoch)).toBe(false)
    RuntimeGate.beginKill()()
    expect(RuntimeGate.killedSince(epoch)).toBe(true)
    expect(RuntimeGate.killedSince(RuntimeGate.killEpoch)).toBe(false)
  })
})
