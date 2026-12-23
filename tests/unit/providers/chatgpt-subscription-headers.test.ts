import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHATGPT_SUBSCRIPTION_MODELS, createChatGPTSubscriptionProvider } from '../../../src/main/providers/chatgpt-subscription'

afterEach(() => vi.unstubAllGlobals())

describe('ChatGPT subscription request headers', () => {
  it('lists GPT-6.3 Astra for Studio and the daemon', () => {
    expect(CHATGPT_SUBSCRIPTION_MODELS).toContain('gpt-6.3-astra')
  })

  it.each(['gpt-6-astra', 'gpt-6.3-astra'])('sends a compatible Codex version for %s through the Responses SDK', async (model) => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('request captured'))
    vi.stubGlobal('fetch', fetchSpy)
    const { provider, setInstructions } = createChatGPTSubscriptionProvider({
      getRequestAuth: async () => ({ accessToken: 'test-token', accountId: 'test-account' }),
    })
    setInstructions('Reply briefly.')

    await expect(provider.responses(model).doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    })).rejects.toThrow('request captured')

    expect(fetchSpy).toHaveBeenCalledOnce()
    const [url, init] = fetchSpy.mock.calls[0]
    expect(String(url)).toBe('https://chatgpt.com/backend-api/codex/responses')
    const headers = new Headers(init?.headers)
    expect(headers.get('originator')).toBe('codex_cli_rs')
    expect(headers.get('version')).toBe('0.177.1')
    expect(headers.get('Authorization')).toBe('Bearer test-token')
    expect(headers.get('ChatGPT-Account-ID')).toBe('test-account')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model,
      instructions: 'Reply briefly.',
      stream: true,
      store: false,
    })
  })
})
