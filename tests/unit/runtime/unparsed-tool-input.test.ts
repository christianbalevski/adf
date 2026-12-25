import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { createProvider } from '../../../src/main/providers/provider-factory'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent } from '../../../src/main/runtime/headless'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'

/** A tool call whose argument JSON is broken reports why, and never reaches approval. */

// Cut off one brace short: JSON.parse reports a syntax error, not an unexpected end.
const CUT_OFF = '{"path":"serving.public.enabled","value":"True","_reason":"Enable public serving"'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
  vi.unstubAllGlobals()
})

async function run(finishReason: 'length' | 'tool_calls', args: string[]) {
  let calls = 0
  vi.stubGlobal('fetch', vi.fn(async () => {
    const first = ++calls === 1
    const toolCall = (fn: object, start?: object) => ({ tool_calls: [{ index: 0, ...start, function: fn }] })
    const deltas = first
      ? [toolCall({ name: 'sys_update_config', arguments: '' }, { id: 'tu-1', type: 'function' }), ...args.map((a) => toolCall({ arguments: a }))]
      : [{ content: 'done' }]
    const chunk = (delta: object, finish_reason: string | null = null) =>
      `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'small', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    return new Response(
      deltas.map((d) => chunk(d)).join('') + chunk({}, first ? finishReason : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  }))
  const cfg: ProviderConfig = { id: 'local', type: 'openai-compatible', name: 'Local', apiKey: 'test-key', baseUrl: 'https://example.invalid/v1' }
  const provider = createProvider({ model: { provider: cfg.id, model_id: 'small' } } as AgentConfig, { getProvider: () => cfg })
  vi.spyOn(provider, 'validateConfig').mockResolvedValue({ valid: true })

  const dir = mkdtempSync(join(tmpdir(), 'adf-unparsed-input-'))
  const filePath = join(dir, 'agent-1.adf')
  const tools = [{ name: 'sys_update_config', enabled: true, visible: true, restricted: true }]
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider, createOptions: { tools } }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  cleanup.push(async () => {
    try { await agent.disposeAsync() } catch { /* cleanup */ }
    rmSync(dir, { recursive: true, force: true })
  })
  // An approval request would block here: nobody answers it.
  await agent.dispatch(createDispatch(createEvent({
    type: 'chat',
    source: 'unparsed-input-test',
    data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: Date.now() } },
  }), { scope: 'agent' }))
  return agent.session.getMessages()
    .flatMap((m) => Array.isArray(m.content) ? m.content : [])
    .find((b) => b.type === 'tool_result' && b.tool_use_id === 'tu-1')
}

describe('tool calls whose arguments never fully arrived', () => {
  const HALVES = [CUT_OFF.slice(0, 20), CUT_OFF.slice(20)]
  it.each([
    ['length', HALVES, 'output token limit'],
    ['length', [], 'output token limit'],
    ['tool_calls', HALVES, 'not valid JSON'],
  ] as const)('finish reason %s, arguments %j: says "%s"', async (finishReason, args, reason) => {
    const result = await run(finishReason, [...args])
    expect(result).toMatchObject({ is_error: true })
    expect(String(result?.content)).toContain(reason)
  }, 10_000)
})
