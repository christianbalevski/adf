import { describe, expect, it } from 'vitest'
import { automaticContext, estimateFit, type MemoryFacts } from '../../../src/shared/local-models/fit'
import { GIB, hardware } from './catalog-fixture'

const facts: MemoryFacts = { contextLength: 131072, blockCount: 32, embeddingLength: 4096, headCount: 32, headCountKv: 8 }
const model = { facts, sizeBytes: 5 * GIB, kvCache: 'f16' as const, parallel: 1, hardware: hardware(16) }
const input = { ...model, context: 32768 }

describe('estimateFit', () => {
  it('adds the weights, the context and the compute buffers', () => {
    // 32 layers of 8 heads, 128 values each for K and V, 2 bytes: 4 GiB at 32k.
    expect(estimateFit(input)).toEqual({ verdict: 'fits', bytes: (5 + 4 + 1.25 + 1 / 16) * GIB, context: 32768 })
  })

  it('needs less for a quantized cache and more for each request at the same time', () => {
    const bytes = estimateFit(input).bytes
    expect(bytes - estimateFit({ ...input, kvCache: 'q8_0' }).bytes).toBe(4 * GIB * (1 - 17 / 32))
    expect(estimateFit({ ...input, parallel: 2 }).bytes - bytes).toBe(4 * GIB)
  })

  it('stops growing at the sliding window', () => {
    const sliding = { ...input, facts: { ...facts, kvWidth: 0, slidingKvWidth: 65536, slidingWindow: 1024 } }
    const [small, large] = [32768, 131072].map((context) => estimateFit({ ...sliding, context }).bytes)
    expect(large - small).toBe((131072 - 32768) * 2048)
  })

  it('counts sidecars, and leaves out what stays on disk', () => {
    const bytes = estimateFit(input).bytes
    expect(estimateFit({ ...input, sidecarBytes: GIB }).bytes - bytes).toBe(1.5 * GIB)
    expect(bytes - estimateFit({ ...input, facts: { ...facts, onDiskBytes: 2 * GIB } }).bytes).toBe(2 * GIB)
  })

  it('says unknown when the facts are missing', () => {
    expect(estimateFit({ ...input, facts: {} }).verdict).toBe('unknown')
    expect(estimateFit({ ...input, sizeBytes: 0 }).verdict).toBe('unknown')
  })

  it.each([
    ['unified memory has no second pool', hardware(8, { ramBytes: 64 * GIB }), 'too-large'],
    ['a graphics card uses RAM for the rest', hardware(8, { unifiedMemory: false, backend: 'cuda', ramBytes: 16 * GIB }), 'slow'],
    ['the rest does not fit in RAM', hardware(4, { unifiedMemory: false, backend: 'cuda', ramBytes: 8 * GIB }), 'too-large'],
    ['a CPU is slow', hardware(16, { unifiedMemory: false, backend: 'cpu' }), 'slow'],
    ['a CPU without enough RAM', hardware(8, { unifiedMemory: false, backend: 'cpu', ramBytes: 64 * GIB }), 'too-large'],
  ])('%s', (_, machine, verdict) => {
    expect(estimateFit({ ...input, hardware: machine as typeof input.hardware }).verdict).toBe(verdict)
  })
})

describe('automaticContext', () => {
  it.each([
    ['64k by default, also with room for more', 64, 131072, 65536],
    ['the largest that fits', 11, 131072, 32768],
    ['32k when nothing fits', 4, 131072, 32768],
    ['the trained length when that is shorter', 64, 8192, 8192],
    ['a step below an uneven trained length', 64, 40960, 32768],
  ])('%s', (_name, usable, contextLength, expected) => {
    expect(automaticContext({ ...model, facts: { ...facts, contextLength }, hardware: hardware(usable) })).toBe(expected)
  })

  it('goes to 128k when asked', () => {
    expect(automaticContext({ ...model, hardware: hardware(64) }, 131072)).toBe(131072)
  })
})
