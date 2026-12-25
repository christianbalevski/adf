import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import type { AgentExecutor } from '../../../src/main/runtime/agent-executor'

// Standing provider input (re-sent with every request) shows in the loop once,
// and again after a loop clear; event-style injections are recorded each time.
type Access = { recordProviderContext(meta: unknown): void; session: { appendContextEntry(category: string, content: string): number | undefined } }
const agents: ReturnType<typeof createHeadlessAgent>[] = []
afterEach(() => { while (agents.length) agents.pop()!.dispose(); vi.restoreAllMocks() })

function fixture() {
  const agent = createHeadlessAgent({ networks: new AgentNetworks(), name: 'standing', provider: new MockLLMProvider({ latencyMs: 0 }), profile: 'benchmark' })
  agents.push(agent)
  const executor = agent.executor as unknown as Access & Pick<AgentExecutor, 'resetContextState'>
  const append = vi.spyOn(executor.session, 'appendContextEntry')
  return { executor, recorded: () => append.mock.calls.map(([, content]) => content) }
}

describe('provider context recording', () => {
  it('records standing context once per loop, and again after a clear', () => {
    const { executor, recorded } = fixture()
    const meta = { standingContext: ['<persistent_mode>…</persistent_mode>', 'Finish by 10:30.'], contextSource: 'ChatGPT' }
    executor.recordProviderContext(meta)
    executor.recordProviderContext(meta)
    expect(recorded()).toEqual(['<persistent_mode>…</persistent_mode>', 'Finish by 10:30.'])
    executor.recordProviderContext({ ...meta, standingContext: ['<persistent_mode>…</persistent_mode>', 'Finish by 11:00.'] })
    expect(recorded().at(-1)).toBe('Finish by 11:00.')
    executor.resetContextState()
    executor.recordProviderContext(meta)
    expect(recorded().slice(-2)).toEqual(['<persistent_mode>…</persistent_mode>', 'Finish by 10:30.'])
  })

  it('records each event-style injection, even when its text repeats', () => {
    const { executor, recorded } = fixture()
    executor.recordProviderContext({ contextInjections: ['No response requested.'], contextSource: 'Claude Code' })
    executor.recordProviderContext({ contextInjections: ['No response requested.'], contextSource: 'Claude Code' })
    expect(recorded()).toEqual(['No response requested.', 'No response requested.'])
  })
})
