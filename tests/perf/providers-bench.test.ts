import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { build } from 'esbuild'

const AUTH = { getRequestAuth: async () => ({ accessToken: 'test-token', accountId: 'test-account' }), getAccountId: () => 'test-account' }
vi.mock('../../src/main/providers/chatgpt-subscription/auth-manager', () => ({ getChatGptAuthManager: () => AUTH }))

import { GroupMetaCache } from '../../src/main/adapters/group-meta'
import { createProvider } from '../../src/main/providers/provider-factory'
import type { AgentConfig } from '../../src/shared/types/adf-v02.types'
import type { ProviderConfig } from '../../src/shared/types/ipc.types'
import type { LLMMessage } from '../../src/shared/types/provider.types'

/**
 * Provider-layer benchmarks for the perf review (opt-in: RUN_BENCH=1). Every
 * op uses APIs that exist on origin/main too, so the same file gives
 * before/after numbers on either tree.
 *
 * - provider_factory_load_ms: requiring provider-factory and everything it
 *   imports (deps external, as in the main and daemon bundles), median of 7
 *   fresh processes. Provider SDKs loaded at import time land here.
 * - group_meta_burst_fetches: platform metadata fetches made by 50 messages
 *   arriving together from one uncached chat.
 * - chatgpt_reasoning_items_resent: reasoning items the second step of a
 *   ChatGPT tool loop sends back (0 = the model reasons from scratch).
 */

const RUN = process.env.RUN_BENCH === '1'
const ROOT = resolve(__dirname, '../..')

async function providerFactoryLoadMs(): Promise<number> {
  // Inside the repo, so the bundle's external requires resolve from node_modules.
  const dir = mkdtempSync(join(ROOT, '.providers-bench-'))
  try {
    const bundle = join(dir, 'provider-factory.cjs')
    await build({
      entryPoints: [join(ROOT, 'src/main/providers/provider-factory.ts')],
      bundle: true, platform: 'node', format: 'cjs', packages: 'external', outfile: bundle, logLevel: 'error',
      define: { 'import.meta.url': '__importMetaUrl' },
      banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
    })
    const runner = join(dir, 'run.cjs')
    writeFileSync(runner, [
      `const t = process.hrtime.bigint()`,
      `require(${JSON.stringify(bundle)})`,
      `console.log(Number(process.hrtime.bigint() - t) / 1e6)`,
    ].join('\n'))
    const runs: number[] = []
    for (let i = 0; i < 7; i++) runs.push(Number(execFileSync(process.execPath, [runner], { encoding: 'utf8' }).trim()))
    return runs.sort((a, b) => a - b)[3]
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function groupMetaBurstFetches(): Promise<number> {
  const cache = new GroupMetaCache()
  let fetches = 0
  const fetch = async () => {
    fetches++
    await new Promise((r) => setTimeout(r, 10))
    return { platform: 'telegram', chat_id: 'chat-1', participants: [], participant_count: 0, participants_truncated: false }
  }
  await Promise.all(Array.from({ length: 50 }, () => cache.getOrFetch('chat-1', fetch)))
  return fetches
}

async function chatgptReasoningItemsResent(): Promise<number> {
  const bodies: Array<{ input: Array<{ type?: string }> }> = []
  const events = [
    { type: 'response.created', response: { id: 'resp_1', created_at: 1, model: 'gpt-6.3-astra' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: null } },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC-1' } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fs_read', arguments: '' } },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fs_read', arguments: '{}', status: 'completed' } },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 5 } } },
  ]
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }))
  try {
    const cfg = { id: 'gpt', type: 'chatgpt-subscription', name: 'ChatGPT', apiKey: '', baseUrl: '' } as ProviderConfig
    const agent = { name: 'agent-1', model: { provider: 'gpt', model_id: 'gpt-6.3-astra' } } as unknown as AgentConfig
    const provider = createProvider(agent, { getProvider: () => cfg })
    const tools = [{ name: 'fs_read', description: 'Read a file', input_schema: { type: 'object', properties: {} } }]
    const user: LLMMessage = { role: 'user', content: 'Read a file' }
    const first = await provider.createMessage({ system: 'You are agent-1.', messages: [user], tools })
    await provider.createMessage({
      system: 'You are agent-1.', tools, messages: [
        user,
        { role: 'assistant', content: first.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
      ],
    })
    return bodies[1].input.filter((item) => item.type === 'reasoning').length
  } finally {
    vi.unstubAllGlobals()
  }
}

describe.skipIf(!RUN)('providers bench', () => {
  it('measures', async () => {
    const results = {
      provider_factory_load_ms: Number((await providerFactoryLoadMs()).toFixed(1)),
      group_meta_burst_fetches: await groupMetaBurstFetches(),
      chatgpt_reasoning_items_resent: await chatgptReasoningItemsResent(),
    }
    for (const [name, value] of Object.entries(results)) console.log(`[bench] ${name}: ${value}`)
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
    expect(results.provider_factory_load_ms).toBeGreaterThan(0)
  }, 120_000)
})
