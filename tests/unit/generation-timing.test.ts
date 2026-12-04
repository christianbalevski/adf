import { describe, expect, it } from 'vitest'
import { generationTiming } from '../../src/main/runtime/llm-call-metadata'

describe('generationTiming', () => {
  it('measures first token from the request start and speed over the streaming span', () => {
    expect(generationTiming(1000, 2200, 7200, { output_tokens: 500 })).toEqual({
      ttft_ms: 1200,
      total_ms: 6200,
      output_tps: 100,
    })
  })

  it('reports only total time when nothing streamed', () => {
    expect(generationTiming(0, undefined, 3000, { output_tokens: 200 })).toEqual({ total_ms: 3000 })
  })

  it('leaves out speed when the output count is a char estimate or zero', () => {
    expect(generationTiming(0, 100, 1100, { output_tokens: 50, usage_estimated: true })).toEqual({ ttft_ms: 100, total_ms: 1100 })
    expect(generationTiming(0, 100, 1100, { output_tokens: 0 })).toEqual({ ttft_ms: 100, total_ms: 1100 })
  })
})
