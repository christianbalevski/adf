import { reasoningLevelHeaders } from '../../../src/main/providers/openai-reasoning-level'
import { describe, expect, it } from 'vitest'

import { planReasoning } from '../../../src/main/providers/ai-sdk-provider'
import type { CreateMessageOptions } from '../../../src/main/providers/provider.interface'
import type { ReasoningConfig } from '../../../src/shared/types/provider.types'

// planReasoning(style, options, requestMaxTokens) maps the provider-agnostic
// `reasoning` config onto each provider's native request options. These tests
// lock the mapping matrix + the legacy thinking_budget bridge.

function opts(reasoning?: ReasoningConfig, thinkingBudget?: number): CreateMessageOptions {
  return { system: '', messages: [], reasoning, thinkingBudget } as CreateMessageOptions
}

describe('planReasoning — gating', () => {
  it('returns null when reasoning is unset (anthropic/openai/none reason only when asked)', () => {
    for (const style of ['anthropic', 'openai', 'none'] as const) {
      expect(planReasoning(style, opts())).toBeNull()
    }
  })

  it('disables OpenRouter reasoning when off (mandatory endpoints handled by runtime retry)', () => {
    const off = { providerOptions: { openrouter: { reasoning: { enabled: false } } }, omitTempParams: false }
    // unset reasoning → send an explicit disable (it reasons by default otherwise)
    expect(planReasoning('openrouter', opts())).toEqual(off)
    // explicit enabled:false → same, even if an effort is also present
    expect(planReasoning('openrouter', opts({ enabled: false, effort: 'high' }))).toEqual(off)
  })

  it('returns null for unknown / openai-compatible style (no auto-mapping — params bypass)', () => {
    expect(planReasoning(undefined, opts({ effort: 'high' }))).toBeNull()
    expect(planReasoning('none', opts({ effort: 'high' }))).toBeNull()
  })

  it('honors explicit enabled:false for non-openrouter styles (no disable signal)', () => {
    expect(planReasoning('anthropic', opts({ enabled: false, effort: 'high' }))).toBeNull()
    expect(planReasoning('openai', opts({ enabled: false, effort: 'high' }))).toBeNull()
  })

  it('turns on from effort, max_tokens, enabled, or legacy thinkingBudget', () => {
    expect(planReasoning('openrouter', opts({ effort: 'low' }))).not.toBeNull()
    expect(planReasoning('openrouter', opts({ max_tokens: 2000 }))).not.toBeNull()
    expect(planReasoning('openrouter', opts({ enabled: true }))).not.toBeNull()
    expect(planReasoning('openrouter', opts(undefined, 3000))).not.toBeNull()
  })
})

describe('planReasoning — anthropic', () => {
  it('sends a level as native effort with adaptive thinking, omits temp params', () => {
    const plan = planReasoning('anthropic', opts({ effort: 'high' }), 10_000)
    expect(plan).toEqual({
      providerOptions: { anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' } },
      omitTempParams: true,
      level: 'high',
    })
  })

  it('passes max and unknown levels through as stored', () => {
    expect(planReasoning('anthropic', opts({ effort: 'max' }))!.providerOptions!.anthropic.effort).toBe('max')
    expect(planReasoning('anthropic', opts({ effort: 'xhigh2' }))!.providerOptions!.anthropic.effort).toBe('xhigh2')
  })

  it('omits the thinking text when exclude is set', () => {
    const plan = planReasoning('anthropic', opts({ effort: 'low', exclude: true }))
    expect(plan!.providerOptions!.anthropic.thinking).toEqual({ type: 'adaptive', display: 'omitted' })
  })

  it('uses half the request max tokens as the budget when only enabled is set', () => {
    const plan = planReasoning('anthropic', opts({ enabled: true }), 10_000)
    expect(plan).toEqual({
      providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 5000 } } },
      omitTempParams: true,
    })
  })

  it('a stored budget keeps budget thinking, and the level still goes out as effort', () => {
    const plan = planReasoning('anthropic', opts({ effort: 'max', max_tokens: 5000 }), 10_000, 'claude-opus-4-6')
    expect(plan).toEqual({
      providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 5000 }, effort: 'max' } },
      omitTempParams: true,
      level: 'max',
    })
  })

  it('models before 4.6 think on a budget, with the level as effort', () => {
    const plan = planReasoning('anthropic', opts({ effort: 'high' }), 10_000, 'claude-opus-4-5-20251101')
    expect(plan).toEqual({
      providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 5000 }, effort: 'high' } },
      omitTempParams: true,
      level: 'high',
    })
    // 4.6 and later, and ids it can't place, use adaptive thinking.
    for (const id of ['claude-sonnet-4-6', 'claude-opus-5-5', 'some-proxy-alias']) {
      expect(planReasoning('anthropic', opts({ effort: 'high' }), 10_000, id)!.providerOptions!.anthropic.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    }
  })

  it('clamps the budget to [1024, 128000]', () => {
    const low = planReasoning('anthropic', opts({ max_tokens: 500 }))
    expect((low!.providerOptions!.anthropic.thinking as any).budgetTokens).toBe(1024)
    const high = planReasoning('anthropic', opts({ max_tokens: 200_000 }))
    expect((high!.providerOptions!.anthropic.thinking as any).budgetTokens).toBe(128_000)
  })

  it('falls back to a 16k base when no request max tokens is given', () => {
    const plan = planReasoning('anthropic', opts({ enabled: true }))
    expect((plan!.providerOptions!.anthropic.thinking as any).budgetTokens).toBe(8000)
  })

  it('maps legacy thinkingBudget to the budget', () => {
    const plan = planReasoning('anthropic', opts(undefined, 3000))
    expect((plan!.providerOptions!.anthropic.thinking as any).budgetTokens).toBe(3000)
    expect(plan!.omitTempParams).toBe(true)
  })
})

describe('planReasoning — openrouter', () => {
  it('passes effort through, keeps temp params', () => {
    const plan = planReasoning('openrouter', opts({ effort: 'high' }))
    expect(plan).toEqual({
      providerOptions: { openrouter: { reasoning: { effort: 'high' } } },
      omitTempParams: false,
      level: 'high',
    })
  })

  it('prefers max_tokens over effort', () => {
    const plan = planReasoning('openrouter', opts({ effort: 'high', max_tokens: 2000 }))
    expect(plan!.providerOptions!.openrouter.reasoning).toEqual({ max_tokens: 2000 })
    expect(plan!.level).toBeUndefined()
  })

  it('includes exclude when set', () => {
    const plan = planReasoning('openrouter', opts({ effort: 'high', exclude: true }))
    expect(plan!.providerOptions!.openrouter.reasoning).toEqual({ effort: 'high', exclude: true })
  })

  it('falls back to enabled:true when only enabled is set', () => {
    const plan = planReasoning('openrouter', opts({ enabled: true }))
    expect(plan!.providerOptions!.openrouter.reasoning).toEqual({ enabled: true })
  })
})

describe('planReasoning — openai / chatgpt-subscription', () => {
  it('emits reasoningEffort + reasoningSummary (default auto), and the level header', () => {
    const plan = planReasoning('openai', opts({ effort: 'high' }))
    expect(plan).toEqual({
      providerOptions: { openai: { reasoningEffort: 'high', reasoningSummary: 'auto' } },
      omitTempParams: false,
      level: 'high',
      headers: reasoningLevelHeaders('high'),
    })
  })

  it('passes the model\'s own levels through as stored (none, max, unknown)', () => {
    for (const level of ['none', 'max', 'persistent', 'xhigh2']) {
      expect(planReasoning('openai', opts({ effort: level }))!.providerOptions!.openai.reasoningEffort).toBe(level)
    }
  })

  it('honors an explicit summary', () => {
    const plan = planReasoning('openai', opts({ effort: 'medium', summary: 'detailed' }))
    expect(plan!.providerOptions!.openai).toEqual({ reasoningEffort: 'medium', reasoningSummary: 'detailed' })
  })

  it('sends no level when none is stored, so the model uses its own default', () => {
    const plan = planReasoning('openai', opts({ enabled: true }))
    expect(plan!.providerOptions!.openai).toEqual({ reasoningSummary: 'auto' })
    expect(plan!.level).toBeUndefined()
  })

  it('fails plainly on a token budget, with or without a level', () => {
    for (const r of [{ max_tokens: 8000 }, { max_tokens: 8000, effort: 'high' }]) {
      expect(() => planReasoning('openai', opts(r))).toThrow(/takes a reasoning level, not a token budget/)
    }
    expect(() => planReasoning('openai', opts(undefined, 4000))).toThrow(/not a token budget/)
  })
})

describe('planReasoning — xai / grok-subscription', () => {
  it('emits reasoningEffort under the xai key, no summary, keeps temp params', () => {
    const plan = planReasoning('xai', opts({ effort: 'high' }))
    expect(plan).toEqual({
      providerOptions: { xai: { reasoningEffort: 'high' } },
      omitTempParams: false,
      level: 'high',
    })
  })

  it('sends levels as stored, with no clamping (max, xhigh, unknown)', () => {
    for (const level of ['max', 'xhigh', 'minimal', 'xhigh2']) {
      expect(planReasoning('xai', opts({ effort: level }))!.providerOptions!.xai.reasoningEffort).toBe(level)
    }
  })

  it('sends nothing without a stored level, so the model uses its own default', () => {
    expect(planReasoning('xai', opts({ enabled: true }))).toBeNull()
    expect(() => planReasoning('xai', opts({ max_tokens: 8000 }))).toThrow(/not a token budget/)
    expect(planReasoning('xai', opts())).toBeNull()
    expect(planReasoning('xai', opts({ enabled: false, effort: 'high' }))).toBeNull()
  })
})
