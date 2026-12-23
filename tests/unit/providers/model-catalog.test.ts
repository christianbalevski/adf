/**
 * Model listing shared by Studio's IPC and the daemon (model-catalog.ts), and
 * the per-model reasoning levels it attaches (reasoning-levels.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/main/providers/grok-subscription/auth-manager', () => ({
  getGrokAuthManager: () => ({ getValidAccessToken: async () => { throw new Error('signed out') } }),
}))
vi.mock('../../../src/main/providers/claude-subscription', () => ({
  listClaudeSubscriptionModels: async () => ({
    models: ['claude-opus-5-5', 'claude-haiku-4-5'],
    error: 'Showing the last list.',
    reasoning: { 'claude-opus-5-5': { levels: ['low', 'high'] } },
  }),
}))

const { listProviderModelCatalog } = await import('../../../src/main/providers/model-catalog')
const { anthropicCapabilityLevels, claudeLevels, grokLevels, openRouterLevels } = await import('../../../src/main/providers/reasoning-levels')
const { KNOWN_REASONING_LEVELS } = await import('../../../src/shared/constants/reasoning-levels')

const ALL_CLAUDE = ['low', 'medium', 'high', 'xhigh', 'max']

function mockFetch(body: unknown, status = 200) {
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => { vi.unstubAllGlobals() })

describe('OpenRouter reasoning levels', () => {
  it('reverses supported_efforts to lowest first and keeps the default and budget', () => {
    expect(openRouterLevels({
      id: 'openai/gpt-x',
      reasoning: { supported_efforts: ['max', 'high', 'low', 'none'], default_effort: 'high', supports_max_tokens: true, mandatory: false },
    })).toEqual({ levels: ['none', 'low', 'high', 'max'], default: 'high', budget: true })
  })

  it('null supported_efforts is the whole gateway scale; mandatory drops "none"', () => {
    expect(openRouterLevels({ id: 'a', reasoning: { supported_efforts: null } })).toEqual({ levels: KNOWN_REASONING_LEVELS })
    expect(openRouterLevels({ id: 'b', reasoning: { supported_efforts: ['high', 'none'], mandatory: true } })).toEqual({ levels: ['high'] })
  })

  it('no supported_efforts, or no reasoning object: unknown', () => {
    expect(openRouterLevels({ id: 'anthropic/claude-x', reasoning: { mandatory: false } })).toBeUndefined()
    expect(openRouterLevels({ id: 'openrouter/auto' })).toBeUndefined()
  })

  it('a default the model does not list is not marked', () => {
    expect(openRouterLevels({ id: 'c', reasoning: { supported_efforts: ['high', 'low'], default_effort: 'medium' } })).toEqual({ levels: ['low', 'high'] })
  })
})

describe('Anthropic capabilities', () => {
  it('reads effort levels and the thinking budget', () => {
    expect(anthropicCapabilityLevels({
      effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: false }, max: { supported: true } },
      thinking: { supported: true, types: { enabled: { supported: false }, adaptive: { supported: true } } },
    })).toEqual({ levels: ['low', 'medium', 'high', 'max'] })
    expect(anthropicCapabilityLevels({
      effort: { supported: false, low: { supported: false } },
      thinking: { supported: true, types: { enabled: { supported: true } } },
    })).toEqual({ levels: [], budget: true })
  })

  it('no capabilities: undefined', () => {
    expect(anthropicCapabilityLevels(undefined)).toBeUndefined()
    expect(anthropicCapabilityLevels({ image_input: { supported: true } })).toBeUndefined()
  })
})

describe('Claude and Grok tables', () => {
  it('Claude ids by family and version', () => {
    expect(claudeLevels('claude-opus-5-5')).toEqual({ levels: ALL_CLAUDE })
    expect(claudeLevels('claude-fable-5')).toEqual({ levels: ALL_CLAUDE })
    expect(claudeLevels('claude-opus-4-7')).toEqual({ levels: ALL_CLAUDE })
    expect(claudeLevels('claude-sonnet-4-6')).toEqual({ levels: ['low', 'medium', 'high', 'max'], budget: true })
    expect(claudeLevels('claude-opus-4-5-20251101')).toEqual({ levels: ['low', 'medium', 'high'], budget: true })
    expect(claudeLevels('claude-haiku-4-5')).toEqual({ levels: [], budget: true })
    expect(claudeLevels('claude-opus-4-20250514')).toEqual({ levels: [], budget: true })
    expect(claudeLevels('claude-3-5-sonnet-20241022')).toBeUndefined()
    expect(claudeLevels('gpt-6')).toBeUndefined()
  })

  it('Grok reasoning models; non-reasoning variants are unknown', () => {
    expect(grokLevels('grok-4.3')).toEqual({ levels: ['none', 'low', 'medium', 'high'] })
    expect(grokLevels('grok-4.5')).toEqual({ levels: ['low', 'medium', 'high'] })
    // Not confirmed to take a level: unknown.
    expect(grokLevels('grok-4.20-0309-reasoning')).toBeUndefined()
    expect(grokLevels('grok-4.20-0309-non-reasoning')).toBeUndefined()
  })
})

describe('listProviderModelCatalog', () => {
  it('OpenRouter: Bearer /models, levels from each entry', async () => {
    const fetch = mockFetch({ data: [
      { id: 'openai/gpt-x', reasoning: { supported_efforts: ['high', 'medium', 'low'], default_effort: 'medium' } },
      { id: 'meta/llama' },
    ] })
    const catalog = await listProviderModelCatalog({ type: 'openrouter', baseUrl: '', apiKey: 'k' })
    expect(fetch.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/models')
    expect((fetch.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe('Bearer k')
    expect(catalog).toEqual({
      models: ['openai/gpt-x', 'meta/llama'],
      reasoning: { 'openai/gpt-x': { levels: ['low', 'medium', 'high'], default: 'medium' } },
    })
  })

  it('OpenAI and openai-compatible: models only', async () => {
    mockFetch({ data: [{ id: 'gpt-6', reasoning: { supported_efforts: ['high'] } }] })
    expect(await listProviderModelCatalog({ type: 'openai', apiKey: 'k' })).toEqual({ models: ['gpt-6'] })
    expect(await listProviderModelCatalog({ type: 'openai-compatible', baseUrl: 'http://localhost:11434/v1/' })).toEqual({ models: ['gpt-6'] })
    expect(await listProviderModelCatalog({ type: 'openai-compatible', baseUrl: '' })).toEqual({ models: [], error: 'Provider baseUrl is not configured.' })
  })

  it('Anthropic: capabilities first, the Claude table for entries without them', async () => {
    const fetch = mockFetch({ data: [
      { id: 'claude-opus-5-5', type: 'model', capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: true } }, thinking: { types: { enabled: { supported: false } } } } },
      { id: 'claude-sonnet-4-6', type: 'model' },
      { id: 'claude-3-haiku-20240307', type: 'model' },
    ] })
    const catalog = await listProviderModelCatalog({ type: 'anthropic', apiKey: 'sk' })
    expect((fetch.mock.calls[0][1]?.headers as Record<string, string>)['x-api-key']).toBe('sk')
    expect(catalog).toEqual({
      models: ['claude-opus-5-5', 'claude-sonnet-4-6', 'claude-3-haiku-20240307'],
      reasoning: {
        'claude-opus-5-5': { levels: ['low', 'high'] },
        'claude-sonnet-4-6': { levels: ['low', 'medium', 'high', 'max'], budget: true },
      },
    })
  })

  it('Anthropic errors', async () => {
    expect(await listProviderModelCatalog({ type: 'anthropic' })).toEqual({ models: [], error: 'Anthropic API key not configured.' })
    mockFetch({}, 401)
    expect(await listProviderModelCatalog({ type: 'anthropic', apiKey: 'sk' })).toEqual({ models: [], error: 'Anthropic API returned 401' })
  })

  it('a server error or a failed fetch is reported, not thrown', async () => {
    mockFetch({}, 500)
    expect(await listProviderModelCatalog({ type: 'openrouter', apiKey: 'k' })).toEqual({ models: [], error: 'Server returned 500' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await listProviderModelCatalog({ type: 'openai', apiKey: 'k' })).toEqual({ models: [], error: 'offline' })
  })

  it('claude-subscription keeps the list error; Claude Code levels win over the table', async () => {
    expect(await listProviderModelCatalog({ type: 'claude-subscription' })).toEqual({
      models: ['claude-opus-5-5', 'claude-haiku-4-5'],
      error: 'Showing the last list.',
      reasoning: { 'claude-opus-5-5': { levels: ['low', 'high'] }, 'claude-haiku-4-5': { levels: [], budget: true } },
    })
  })

  it('grok-subscription: the built-in list when signed out, with levels', async () => {
    const catalog = await listProviderModelCatalog({ type: 'grok-subscription' })
    expect(catalog.models).toContain('grok-4.5')
    expect(catalog.reasoning?.['grok-4.5']).toEqual({ levels: ['low', 'medium', 'high'] })
    expect(catalog.reasoning?.['grok-4.20-0309-non-reasoning']).toBeUndefined()
  })
})
