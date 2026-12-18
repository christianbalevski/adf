import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const AUTH = { getRequestAuth: async () => ({ accessToken: 'test-token', accountId: 'test-account' }), getAccountId: () => 'test-account' }
vi.mock('../../../src/main/providers/chatgpt-subscription/auth-manager', () => ({ getChatGptAuthManager: () => AUTH }))

import { createProvider } from '../../../src/main/providers/provider-factory'
import { REASONING_LEVEL_HEADER } from '../../../src/main/providers/openai-reasoning-level'
import type { CreateMessageOptions } from '../../../src/main/providers/provider.interface'
import type { ReasoningConfig } from '../../../src/shared/types/provider.types'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

/*
 * @ai-sdk/openai drops reasoning levels missing from its own model table, so
 * the stored level is written into the request body by the provider's fetch.
 * These drive the real factory + AiSdkProvider + SDK and read the wire body.
 */

const PROVIDERS: Record<string, ProviderConfig> = {
  oa: { id: 'oa', type: 'openai', name: 'OpenAI', apiKey: 'sk-test', baseUrl: '' } as ProviderConfig,
  gpt: { id: 'gpt', type: 'chatgpt-subscription', name: 'ChatGPT', apiKey: '', baseUrl: '' } as ProviderConfig,
}
const settings = { getProvider: (id: string) => PROVIDERS[id] }

function agent(provider: string, params?: Array<{ key: string; value: string }>): AgentConfig {
  return {
    name: 'agent-1',
    model: { provider, model_id: 'gpt-6.3-astra', ...(params ? { params } : {}) },
  } as unknown as AgentConfig
}

let fetchSpy: ReturnType<typeof vi.fn<typeof globalThis.fetch>>

beforeEach(() => {
  // A 400 is final (no SDK retry), so each call sends exactly one request.
  fetchSpy = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    new Response(JSON.stringify({ error: { message: 'captured', type: 'invalid_request_error' } }), {
      status: 400, headers: { 'content-type': 'application/json' },
    }))
  vi.stubGlobal('fetch', fetchSpy)
})
afterEach(() => vi.unstubAllGlobals())

async function send(config: AgentConfig, reasoning?: ReasoningConfig): Promise<{ body: Record<string, unknown>; headers: Headers }> {
  const provider = createProvider(config, settings)
  const options = { system: 'Reply briefly.', messages: [{ role: 'user', content: 'hi' }], reasoning } as CreateMessageOptions
  await expect(provider.createMessage(options)).rejects.toThrow()
  expect(fetchSpy).toHaveBeenCalledOnce()
  const init = fetchSpy.mock.calls[0][1]
  return { body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) }
}

describe('stored reasoning level reaches the request body', () => {
  it.each(['persistent', 'none', 'minimal', 'ultra'])('openai: sends "%s" on gpt-6.3-astra as stored', async (level) => {
    const { body, headers } = await send(agent('oa'), { effort: level })
    expect(body.reasoning).toEqual({ effort: level, summary: 'auto' })
    expect(headers.get(REASONING_LEVEL_HEADER)).toBeNull()
  })

  it('chatgpt-subscription: sends "persistent" as the backend\'s "disabled"', async () => {
    const { body, headers } = await send(agent('gpt'), { effort: 'persistent' })
    expect(body.reasoning).toEqual({ effort: 'disabled', summary: 'auto' })
    expect(headers.get(REASONING_LEVEL_HEADER)).toBeNull()
  })

  it('chatgpt-subscription: sends any other level as stored', async () => {
    const { body } = await send(agent('gpt'), { effort: 'minimal' })
    expect((body.reasoning as { effort: string }).effort).toBe('minimal')
  })

  it.each(['oa', 'gpt'])('%s: raw params still win over the stored level', async (provider) => {
    const { body } = await send(agent(provider, [{ key: 'reasoning', value: '{"effort":"high"}' }]), { effort: 'persistent' })
    expect(body.reasoning).toEqual({ effort: 'high' })
  })

  it.each(['oa', 'gpt'])('%s: with no stored level, no effort is sent (model default)', async (provider) => {
    const { body, headers } = await send(agent(provider), { enabled: true })
    expect(body.reasoning).toEqual({ summary: 'auto' })
    expect(headers.get(REASONING_LEVEL_HEADER)).toBeNull()
  })

  it('openai: with reasoning off, nothing is written', async () => {
    const { body } = await send(agent('oa'), { enabled: false, effort: 'high' })
    expect(body.reasoning).toBeUndefined()
  })
})
