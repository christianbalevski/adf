import { describe, expect, it } from 'vitest'
import { normalizeRecording, type NormalizationContext } from './harness/normalize'
import type { ComparableRecording } from './harness/recording'

const ctx: NormalizationContext = { rootSpellings: [], ports: [], named: [], fixtureIds: [], window: { from: 0, to: 0 } }
function recording(timing: Record<string, number>, input = 100): ComparableRecording {
  return {
    scenario: 'timing', steps: [],
    pushes: { 'adf:agent:event': [{ type: 'response_metadata', payload: { model: 'test', usage: { input, output: 10 }, timing } }] },
    timelines: {}, local: [], llm: [],
    state: { adf: {}, userDataJson: {}, leases: {}, tree: [] },
  }
}

describe('R25 generation timing normalization', () => {
  it('hides the timing numbers, keeping which keys are present', () => {
    const first = normalizeRecording(recording({ ttft_ms: 3, total_ms: 606, output_tps: 16.58 }), ctx)
    const second = normalizeRecording(recording({ ttft_ms: 9, total_ms: 611, output_tps: 16.62 }), ctx)
    expect(first).toEqual(second)
    expect(normalizeRecording(recording({ total_ms: 606 }), ctx)).not.toEqual(first)
  })
  it('still compares usage', () => {
    expect(normalizeRecording(recording({ total_ms: 1 }, 101), ctx)).not.toEqual(normalizeRecording(recording({ total_ms: 1 }), ctx))
  })
})
