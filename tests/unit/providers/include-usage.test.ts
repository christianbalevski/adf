import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProvider } from '../../../src/main/providers/provider-factory'
import { createGrokSubscriptionProvider } from '../../../src/main/providers/grok-subscription'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

/**
 * openai-compatible backends (llama.cpp, LM Studio, vLLM, proxies, xAI) only
 * emit a usage chunk when `stream_options.include_usage` is set. Without it
 * every streaming turn reports zero usage and the runtime falls back to a
 * char-based estimate — which blinds the auto-compact gate.
 */

function agent(params?: Array<{ key: string; value: string }>): AgentConfig {
  return {
    name: 'agent-1',
    model: { provider: 'local', model_id: 'llama-3', ...(params ? { params } : {}) }
  } as unknown as AgentConfig
}

const localProvider: ProviderConfig = {
  id: 'local',
  type: 'custom',
  name: 'Local',
  apiKey: '',
  baseUrl: 'http://127.0.0.1:8080/v1'
} as ProviderConfig

const settings = { getProvider: (id: string) => (id === 'local' ? localProvider : undefined) }

let bodies: Array<Record<string, unknown>>

beforeEach(() => {
  bodies = []
  // A 400 is final (no SDK retry): each call sends exactly one request.
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ error: { message: 'captured' } }), {
      status: 400, headers: { 'content-type': 'application/json' },
    })
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const streamTurn = { messages: [{ role: 'user' as const, content: 'hi' }], onTextDelta: () => {} }

describe('openai-compatible providers request streaming usage', () => {
  it('sets include_usage on the pooled custom provider', async () => {
    await expect(createProvider(agent(), settings).createMessage(streamTurn)).rejects.toThrow()
    expect(bodies[0].stream).toBe(true)
    expect(bodies[0].stream_options).toEqual({ include_usage: true })
  })

  it('sets include_usage on the param-injected custom provider, and applies the params', async () => {
    const provider = createProvider(agent([{ key: 'top_k', value: '40' }, { key: 'seed', value: '' }]), settings)
    await expect(provider.createMessage(streamTurn)).rejects.toThrow()
    expect(bodies[0].stream_options).toEqual({ include_usage: true })
    expect(bodies[0].top_k).toBe(40)
    expect(bodies[0]).not.toHaveProperty('seed')
  })

  it('sets include_usage on the grok subscription provider, and applies the params', async () => {
    const { provider } = createGrokSubscriptionProvider({ getValidAccessToken: async () => 'token' }, { reasoning_effort: 'high' })
    await expect(provider('grok-4.5').doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      providerOptions: { xai: { reasoningEffort: 'low' } },
    } as never)).rejects.toThrow()
    expect(bodies[0].stream_options).toEqual({ include_usage: true })
    expect(bodies[0].reasoning_effort).toBe('high')
  })
})
