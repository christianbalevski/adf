import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const AUTH = { getRequestAuth: async () => ({ accessToken: 'test-token', accountId: 'account-1' }) }
vi.mock('../../../src/main/providers/chatgpt-subscription/auth-manager', () => ({ getChatGptAuthManager: () => AUTH }))

import { createProvider } from '../../../src/main/providers/provider-factory'
import type { LLMMessage } from '../../../src/shared/types/provider.types'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

/*
 * The ChatGPT backend runs with store:false, so it keeps nothing between
 * requests. A tool loop's reasoning only reaches the next step when the
 * request asks for it encrypted and the next request sends it back. These
 * drive the real factory, AiSdkProvider and SDK and read the wire bodies.
 */

const PROVIDERS: Record<string, ProviderConfig> = {
  gpt: { id: 'gpt', type: 'chatgpt-subscription', name: 'ChatGPT', apiKey: '', baseUrl: '' } as ProviderConfig,
}
const settings = { getProvider: (id: string) => PROVIDERS[id] }
const agent = (model: string): AgentConfig =>
  ({ name: 'agent-1', model: { provider: 'gpt', model_id: model } }) as unknown as AgentConfig

const TOOLS = [{ name: 'fs_read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }]

/** A Responses stream: one reasoning item (summary + encrypted content), then one function call. */
function toolCallStream(): Response {
  const events = [
    { type: 'response.created', response: { id: 'resp_1', created_at: 1, model: 'gpt-6.3-astra' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: null } },
    { type: 'response.reasoning_summary_part.added', item_id: 'rs_1', summary_index: 0 },
    { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: 'Read the file first.' },
    { type: 'response.reasoning_summary_part.done', item_id: 'rs_1', summary_index: 0 },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC-1' } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fs_read', arguments: '' } },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fs_read', arguments: '{"path":"a.md"}', status: 'completed' } },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } },
  ]
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

let bodies: Array<Record<string, unknown>>

beforeEach(() => {
  bodies = []
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return toolCallStream()
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Run one tool step, then return the history the next step sends. */
async function firstStep(): Promise<LLMMessage[]> {
  const user: LLMMessage = { role: 'user', content: 'Summarize a.md' }
  const response = await createProvider(agent('gpt-6.3-astra'), settings)
    .createMessage({ system: 'You are agent-1.', messages: [user], tools: TOOLS })
  return [
    user,
    { role: 'assistant', content: response.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '# a' }] },
  ]
}

const reasoningItems = (body: Record<string, unknown>) =>
  (body.input as Array<{ type?: string }>).filter((item) => item.type === 'reasoning')

describe('ChatGPT subscription reasoning round-trip', () => {
  it('asks for encrypted reasoning and keeps it on the thinking block', async () => {
    const history = await firstStep()
    expect(bodies[0].include).toEqual(['reasoning.encrypted_content'])
    expect(history[1].content).toContainEqual({
      type: 'thinking',
      thinking: 'Read the file first.',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'ENC-1', format: 'adf-openai-responses-v1', source: 'gpt/gpt-6.3-astra' }],
    })
  })

  it('sends the reasoning back, before the call it led to', async () => {
    const history = await firstStep()
    await createProvider(agent('gpt-6.3-astra'), settings).createMessage({ system: 'You are agent-1.', messages: history, tools: TOOLS })
    const input = bodies[1].input as Array<Record<string, unknown>>
    // Before: input was [user message, function_call, function_call_output];
    // the model reasoned from scratch at every step.
    expect(input.map((item) => item.type ?? item.role)).toEqual(['user', 'reasoning', 'function_call', 'function_call_output'])
    expect(reasoningItems(bodies[1])).toEqual([{ type: 'reasoning', encrypted_content: 'ENC-1', summary: [] }])
  })

  it('drops reasoning another model made: it cannot decrypt it', async () => {
    const history = await firstStep()
    await createProvider(agent('gpt-6.2-sol'), settings).createMessage({ system: 'You are agent-1.', messages: history, tools: TOOLS })
    expect(reasoningItems(bodies[1])).toEqual([])
  })

  it('sends again without reasoning another account made (a shared file, another sign-in)', async () => {
    const history = await firstStep()
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ error: { code: 'invalid_encrypted_content', message: 'The encrypted content could not be verified.' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      })
    })
    const response = await createProvider(agent('gpt-6.3-astra'), settings)
      .createMessage({ system: 'You are agent-1.', messages: history, tools: TOOLS })
    expect(reasoningItems(bodies[1])).toHaveLength(1)
    expect(reasoningItems(bodies[2])).toEqual([])
    expect(response.stop_reason).toBe('tool_use')
  })

  it('never hands it to OpenRouter', async () => {
    const history = await firstStep()
    const { convertMessages } = await import('../../../src/main/providers/ai-sdk-provider')
    const assistant = convertMessages(history, 'openrouter/openai/gpt-6.3-astra')[1]
    expect(assistant.providerOptions).toBeUndefined()
    expect(JSON.stringify(assistant)).not.toContain('ENC-1')
  })
})
