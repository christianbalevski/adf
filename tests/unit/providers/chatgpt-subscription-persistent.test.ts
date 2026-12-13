import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatGPTSubscriptionProvider, patchCodexRequestBody } from '../../../src/main/providers/chatgpt-subscription'
import { CODEX_MODELS_URL, resetCodexCatalogCache } from '../../../src/main/providers/chatgpt-subscription/catalog'
import { reasoningLevelHeaders } from '../../../src/main/providers/openai-reasoning-level'
import {
  PersistentBudgetClock, buildPersistentContext, formatUtc, renderDeadline, renderPersistentInstructions,
} from '../../../src/main/providers/chatgpt-subscription/persistent'

const AUTH = { getRequestAuth: async () => ({ accessToken: 'test-token', accountId: 'test-account' }) }
const NOW = Date.UTC(2026, 11, 12, 9, 30, 0)

const TEMPLATE = 'Ask first{{ approval_request_channel }}. Use `{{ async_message_tool }}`, not both `{{ async_message_tool }}` and final.'
const CATALOG = {
  models: [{
    slug: 'gpt-6.3-astra',
    visibility: 'list',
    priority: 1,
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'medium', description: '' }, { effort: 'persistent', description: '' }],
    model_messages: {
      instructions_template: 'You are Codex.',
      persistent_instructions: TEMPLATE,
      persistent_turn_budget: {
        instructions: 'Work within the budget.',
        deadline_template: 'Finish by {{ deadline }}.',
        budget_seconds: 3600,
        refresh_interval_seconds: 1800,
      },
    },
  }],
}

describe('persistent level on the wire', () => {
  it('sends the stored persistent level as "disabled" and keeps the summary', () => {
    const body: Record<string, unknown> = { model: 'gpt-6.3-astra', input: [], reasoning: { summary: 'auto' } }
    const { persistent } = patchCodexRequestBody(body, 'sys', undefined, { reasoningEffort: 'persistent' })
    expect(persistent).toBe(true)
    expect(body.reasoning).toEqual({ summary: 'auto', effort: 'disabled' })
  })

  it('maps a persistent level that arrives through raw params too', () => {
    const body: Record<string, unknown> = { model: 'gpt-6.3-astra', input: [] }
    const { persistent } = patchCodexRequestBody(body, 'sys', { reasoning: { effort: 'persistent', summary: 'detailed' } })
    expect(persistent).toBe(true)
    expect(body.reasoning).toEqual({ effort: 'disabled', summary: 'detailed' })
  })

  it('writes any other stored level as is, even one the SDK dropped', () => {
    const body: Record<string, unknown> = { model: 'gpt-6.3-astra', input: [], reasoning: { summary: 'auto' } }
    const { persistent } = patchCodexRequestBody(body, 'sys', undefined, { reasoningEffort: 'none' })
    expect(persistent).toBe(false)
    expect(body.reasoning).toEqual({ summary: 'auto', effort: 'none' })
  })
})

describe('persistent-mode templates', () => {
  it('fills the deadline as a Codex UTC timestamp', () => {
    expect(formatUtc(NOW)).toBe('2026-12-12 09:30:00 UTC')
    expect(renderDeadline('Finish by {{ deadline }}. Again: {{ deadline }}.', NOW + 3600_000))
      .toBe('Finish by 2026-12-12 10:30:00 UTC. Again: 2026-12-12 10:30:00 UTC.')
  })

  it('names ask as the approval channel only when it is offered, and say as the message tool', () => {
    expect(renderPersistentInstructions(TEMPLATE, new Set(['ask', 'say'])))
      .toBe('Ask first via ask. Use `say`, not both `say` and final.')
    expect(renderPersistentInstructions(TEMPLATE, new Set()))
      .toBe('Ask first. Use `say`, not both `say` and final.')
  })

  it('puts the stable text first and the deadline last', () => {
    const context = buildPersistentContext(
      { instructions: TEMPLATE, turnBudget: { instructions: 'Budget.', deadlineTemplate: 'By {{ deadline }}.', budgetSeconds: 60 } },
      new Set(), NOW,
    )
    expect(context.lead).toEqual([
      '<persistent_mode>\nAsk first. Use `say`, not both `say` and final.\n</persistent_mode>',
      '<developer_instructions>Budget.</developer_instructions>',
    ])
    expect(context.deadline).toBe('By 2026-12-12 09:30:00 UTC.')
  })
})

describe('PersistentBudgetClock', () => {
  const budget = { instructions: '', deadlineTemplate: '', budgetSeconds: 3600, refreshIntervalSeconds: 1800 }

  it('holds the deadline, renews it after the refresh interval, and restarts after it passes', () => {
    const clock = new PersistentBudgetClock()
    expect(clock.deadline('a', budget, NOW)).toBe(NOW + 3600_000)
    expect(clock.deadline('a', budget, NOW + 600_000)).toBe(NOW + 3600_000)
    expect(clock.deadline('b', budget, NOW + 600_000)).toBe(NOW + 4200_000)
    expect(clock.deadline('a', budget, NOW + 1800_000)).toBe(NOW + 5400_000)

    const fixed = { ...budget, refreshIntervalSeconds: undefined }
    expect(clock.deadline('c', fixed, NOW)).toBe(NOW + 3600_000)
    expect(clock.deadline('c', fixed, NOW + 3000_000)).toBe(NOW + 3600_000)
    expect(clock.deadline('c', fixed, NOW + 3600_000)).toBe(NOW + 7200_000)
  })
})

describe('persistent mode through the fetch wrapper', () => {
  let sent: Array<Record<string, unknown>>

  beforeEach(() => {
    resetCodexCatalogCache()
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    sent = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (url === CODEX_MODELS_URL) return new Response(JSON.stringify(CATALOG), { status: 200 })
      sent.push(JSON.parse(String(init?.body)))
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function send(provider: ReturnType<typeof createChatGPTSubscriptionProvider>, promptCacheKey?: string) {
    const scope = provider.beginRequest('You are an ADF agent.')
    try {
      await provider.provider.responses('gpt-6.3-astra').doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'keep the build green' }] }],
        tools: [{ type: 'function', name: 'ask', description: 'Ask the owner', inputSchema: { type: 'object', properties: {} } }],
        providerOptions: promptCacheKey ? { openai: { promptCacheKey } } : undefined,
        headers: { ...scope.headers, ...reasoningLevelHeaders('persistent') },
      })
      return scope.getResponseMeta()
    } finally {
      scope.release()
    }
  }

  it('sends the catalog text as developer messages and reports it to the loop once', async () => {
    const provider = createChatGPTSubscriptionProvider(AUTH)
    const meta = await send(provider, 'adf-conversation')

    const body = sent[0]
    expect((body.reasoning as { effort: string }).effort).toBe('disabled')
    const input = body.input as Array<{ role: string; content: Array<{ text: string }> | string }>
    const persistentMode = '<persistent_mode>\nAsk first via ask. Use `say`, not both `say` and final.\n</persistent_mode>'
    const budget = '<developer_instructions>Work within the budget.</developer_instructions>'
    const deadline = 'Finish by 2026-12-12 10:30:00 UTC.'
    expect(input[0]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: persistentMode }] })
    expect(input[1]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: budget }] })
    expect(input[2].role).toBe('user')
    expect(input.at(-1)).toEqual({ role: 'developer', content: [{ type: 'input_text', text: deadline }] })
    // The system prompt still travels as instructions.
    expect(body.instructions).toBe('You are an ADF agent.')

    // Every request reports what it sent; the executor records each text once per loop.
    expect(meta?.adf).toEqual({ standingContext: [persistentMode, budget, deadline], contextSource: 'ChatGPT' })
    const again = await send(provider, 'adf-conversation')
    expect((sent[1].input as unknown[]).length).toBe(input.length)
    expect(again?.adf?.standingContext).toEqual([persistentMode, budget, deadline])

    // A renewed deadline replaces the old one.
    vi.spyOn(Date, 'now').mockReturnValue(NOW + 1800_000)
    const renewed = await send(provider, 'adf-conversation')
    expect(renewed?.adf?.standingContext).toEqual([persistentMode, budget, 'Finish by 2026-12-12 11:00:00 UTC.'])
  })

  it('fails plainly instead of sending "disabled" without the instructions', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (url === CODEX_MODELS_URL) return new Response('', { status: 503 })
      throw new Error('no request should be sent')
    }))
    const provider = createChatGPTSubscriptionProvider(AUTH)
    await expect(send(provider, 'adf-conversation')).rejects.toThrow(/Reasoning level "persistent" needs the model's persistent-mode instructions, but the ChatGPT model list could not be read/)
  })

  it('adds no persistent text to a one-shot call, but still sends "disabled"', async () => {
    const provider = createChatGPTSubscriptionProvider(AUTH)
    const meta = await send(provider)
    expect((sent[0].reasoning as { effort: string }).effort).toBe('disabled')
    expect((sent[0].input as Array<{ role: string }>).map(item => item.role)).toEqual(['user'])
    expect(meta?.adf).toBeUndefined()
  })
})
