import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHATGPT_SUBSCRIPTION_MODELS, listChatgptSubscriptionModels } from '../../../src/main/providers/chatgpt-subscription'
import { CODEX_MODELS_URL, parseCodexCatalog, resetCodexCatalogCache } from '../../../src/main/providers/chatgpt-subscription/catalog'

const AUTH = { getRequestAuth: async () => ({ accessToken: 'test-token', accountId: 'test-account' }) }

/** Shaped like a `/models` response (codex-rs/protocol/src/openai_models.rs ModelInfo). */
const CATALOG_FIXTURE = {
  models: [
    {
      slug: 'gpt-6.2-sol',
      display_name: 'GPT-6.2 Sol',
      description: 'Fast',
      default_reasoning_level: 'low',
      supported_reasoning_levels: [
        { effort: 'none', description: 'No reasoning' },
        { effort: 'low', description: 'Light' },
        { effort: 'high', description: 'Deep' },
      ],
      shell_type: 'shell_command',
      visibility: 'list',
      supported_in_api: true,
      priority: 2,
      upgrade: null,
      availability_nux: null,
      model_messages: { instructions_template: 'You are Codex.', persistent_instructions: null },
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: null,
      truncation_policy: { mode: 'bytes', limit: 10000 },
      experimental_supported_tools: [],
    },
    {
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3 Astra',
      description: 'Frontier',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low', description: 'Light' },
        { effort: 'medium', description: 'Balanced' },
        { effort: 'high', description: 'Deep' },
        { effort: 'xhigh', description: 'Deeper' },
        { effort: 'max', description: 'Deepest' },
        { effort: 'ultra', description: 'Multi-agent' },
        { effort: 'persistent', description: 'Keeps working' },
      ],
      multi_agent_reasoning_effort: 'max',
      shell_type: 'shell_command',
      visibility: 'list',
      supported_in_api: true,
      priority: 1,
      upgrade: null,
      availability_nux: null,
      model_messages: {
        instructions_template: 'You are Codex.',
        persistent_instructions: 'Keep going. Ask first{{ approval_request_channel }}. Report with `{{ async_message_tool }}`.',
        persistent_turn_budget: {
          instructions: 'You have a time budget.',
          deadline_template: 'Finish by {{ deadline }}.',
          budget_seconds: 7200,
          refresh_interval_seconds: 1800,
        },
      },
      support_verbosity: true,
      default_verbosity: 'low',
      apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'tokens', limit: 10000 },
      experimental_supported_tools: ['send_user_message_async'],
    },
    {
      slug: 'codex-auto-review',
      display_name: 'Auto review',
      description: null,
      supported_reasoning_levels: [{ effort: 'low', description: 'Light' }],
      shell_type: 'shell_command',
      visibility: 'hide',
      supported_in_api: false,
      priority: 99,
      upgrade: null,
      availability_nux: null,
      model_messages: { instructions_template: 'Review.' },
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: null,
      truncation_policy: { mode: 'bytes', limit: 10000 },
      experimental_supported_tools: [],
    },
  ],
}

const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

describe('parseCodexCatalog', () => {
  it('lists picker models in priority order with levels in catalog order, ultra dropped', () => {
    const catalog = parseCodexCatalog(CATALOG_FIXTURE)
    expect(catalog.models).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol'])
    expect(catalog.reasoning['gpt-6.3-astra']).toEqual({
      levels: ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'],
      default: 'medium',
    })
    expect(catalog.reasoning['gpt-6.2-sol']).toEqual({ levels: ['none', 'low', 'high'], default: 'low' })
    // Hidden from the picker, but a typed id still gets its levels.
    expect(catalog.reasoning['codex-auto-review']).toEqual({ levels: ['low'] })
  })

  it('reads persistent-mode text only where the entry carries it', () => {
    const catalog = parseCodexCatalog(CATALOG_FIXTURE)
    expect(catalog.persistent['gpt-6.3-astra']).toEqual({
      instructions: 'Keep going. Ask first{{ approval_request_channel }}. Report with `{{ async_message_tool }}`.',
      turnBudget: {
        instructions: 'You have a time budget.',
        deadlineTemplate: 'Finish by {{ deadline }}.',
        budgetSeconds: 7200,
        refreshIntervalSeconds: 1800,
      },
    })
    expect(catalog.persistent['gpt-6.2-sol']).toBeUndefined()
  })

  it('rejects a body without a models array', () => {
    expect(() => parseCodexCatalog({ data: [] })).toThrow('no models array')
  })
})

describe('listChatgptSubscriptionModels', () => {
  beforeEach(() => resetCodexCatalogCache())
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('reads the live catalog with the Codex client headers and caches it', async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockImplementation(async () => okJson(CATALOG_FIXTURE))
    vi.stubGlobal('fetch', fetchSpy)

    const result = await listChatgptSubscriptionModels(AUTH)
    expect(result.models).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol'])
    expect(result.reasoning?.['gpt-6.3-astra']?.default).toBe('medium')
    expect(result.error).toBeUndefined()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe(CODEX_MODELS_URL)
    expect(url).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.177.1')
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe('Bearer test-token')
    expect(headers.get('chatgpt-account-id')).toBe('test-account')
    expect(headers.get('originator')).toBe('codex_cli_rs')
    expect(headers.get('version')).toBe('0.177.1')

    await listChatgptSubscriptionModels(AUTH)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    await listChatgptSubscriptionModels(AUTH, { refresh: true })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['an HTTP error', async () => new Response('nope', { status: 500 })],
    ['a network failure', async () => { throw new Error('offline') }],
    ['an unreadable body', async () => okJson({ unexpected: true })],
  ])('falls back to the known models on %s, without an error', async (_, impl) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(impl))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await listChatgptSubscriptionModels(AUTH)
    expect(result).toEqual({ models: CHATGPT_SUBSCRIPTION_MODELS })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Model catalog unavailable'))
  })

  it('falls back when the sign-in cannot be used', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await listChatgptSubscriptionModels({ getRequestAuth: async () => { throw new Error('Not authenticated') } })
    expect(result).toEqual({ models: CHATGPT_SUBSCRIPTION_MODELS })
  })
})
