import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { buildAgentContext } from '../../../src/main/daemon/context-routes'
import { ContextOverflowError } from '../../../src/main/providers/context-overflow'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'
import { isTransientProviderError } from '../../../src/main/runtime/agent-executor'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { LLMResponse } from '../../../src/shared/types/provider.types'
import { effectiveCompactThreshold } from '../../../src/shared/utils/compact-threshold'

describe('effectiveCompactThreshold', () => {
  it('changes nothing when the context is not known', () => {
    expect(effectiveCompactThreshold(undefined, undefined)).toEqual({ value: 100_000 })
    expect(effectiveCompactThreshold(250_000, undefined)).toEqual({ value: 250_000 })
  })

  it('defaults to three quarters of a small context', () => {
    expect(effectiveCompactThreshold(null, 32_768).value).toBe(24_576)
    expect(effectiveCompactThreshold(null, 262_144).value).toBe(100_000)
  })

  it('lowers a setting the context cannot hold, and says so', () => {
    expect(effectiveCompactThreshold(200_000, 131_072)).toEqual({ value: 114_688, contextLimit: 131_072, loweredFrom: 200_000 })
    expect(effectiveCompactThreshold(20_000, 32_768)).toEqual({ value: 20_000, contextLimit: 32_768 })
  })

  it('leaves room for history above large instructions and tools', () => {
    const { value } = effectiveCompactThreshold(null, 16_384, 13_000)
    expect(value).toBeGreaterThan(13_000)
    expect(value).toBeLessThan(16_384)
  })
})

/** Answers with `reply`; a function may throw. A summary request is counted apart. */
class LimitedProvider implements LLMProvider {
  readonly name = 'Local models'
  readonly modelId = 'model-1'
  readonly turns: CreateMessageOptions[] = []
  readonly summaries: CreateMessageOptions[] = []
  onTurn: (call: number) => void = () => {}

  constructor(
    private readonly limit: number | undefined,
    private readonly reply: (call: number) => { text: string; input: number },
    private readonly summarize: (call: number) => void = () => {},
  ) {}

  contextLimit() { return this.limit }

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    if (options.oneShot) {
      this.summaries.push(options)
      this.summarize(this.summaries.length)
      return this.answer('The summary.', 100)
    }
    this.turns.push(options)
    this.onTurn(this.turns.length)
    const { text, input } = this.reply(this.turns.length)
    return this.answer(text, input)
  }

  private answer(text: string, input: number): LLMResponse {
    return { id: 'r', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: input, output_tokens: 5 } }
  }

  async validateConfig() { return { valid: true } }
}

const overflow = () => new ContextOverflowError('The request has 6,009 tokens and the context of model-1 is 4,096.')
const chat = (text: string) => createDispatch(createEvent({
  type: 'chat', source: 'test',
  data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text }], created_at: Date.now() } },
}), { scope: 'agent' })

const agents: Array<{ disposeAsync(): Promise<void> }> = []
afterEach(async () => { for (const agent of agents.splice(0)) await agent.disposeAsync() })

async function agentWith(provider: LLMProvider, change: (config: AgentConfig) => AgentConfig = c => c) {
  const filePath = join(mkdtempSync(join(tmpdir(), 'adf-local-context-')), 'agent-1.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = change(workspace.getAgentConfig())
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
    workspace, filePath, provider, config: { ...config, recovery: { auto_retry: false, max_attempts: 0, base_delay_ms: 10, max_delay_ms: 10 } },
  })
  agents.push(agent)
  const events: AgentExecutionEvent[] = []
  agent.executor.on('event', (event: AgentExecutionEvent) => events.push(event))
  return { agent, events }
}

const status = (events: AgentExecutionEvent[]) => events
  .filter(e => e.type === 'context_injected' && (e.payload as { category?: string }).category === 'status')
  .map(e => (e.payload as { content: string }).content)
const errors = (events: AgentExecutionEvent[]) => events.filter(e => e.type === 'error').map(e => (e.payload as { error: string }).error)

describe('an agent on a model with a small context', () => {
  it('compacts before the context is full, and tells the owner their setting was lowered', async () => {
    const provider = new LimitedProvider(40_000, call => ({ text: 'ok', input: call === 1 ? 39_000 : 9_000 }))
    const { agent, events } = await agentWith(provider, c => ({ ...c, context: { ...c.context, compact_threshold: 90_000 } }))
    expect(agent.executor.getCompactThreshold()).toMatchObject({ value: 30_000, loweredFrom: 90_000, contextLimit: 40_000 })
    await agent.executor.executeTurn(chat('one'))
    expect(provider.summaries).toHaveLength(0)
    await agent.executor.executeTurn(chat('two'))
    expect(provider.summaries).toHaveLength(1)
    expect(status(events).join()).toMatch(/at [\d,]+ tokens, not the 90,000 set: the model's context is 40,000/)
  })

  it('asks for a summary that fits the context', async () => {
    const provider = new LimitedProvider(20_000, call => ({ text: 'word '.repeat(12_000), input: call === 1 ? 19_900 : 9_000 }))
    const { agent } = await agentWith(provider)
    await agent.executor.executeTurn(chat('one'))
    await agent.executor.executeTurn(chat('two'))
    expect(provider.summaries).toHaveLength(1)
    const [request] = provider.summaries
    expect(request.maxTokens).toBe(5_000)
    expect(JSON.stringify(request.messages).length / 5).toBeLessThan(13_500)
  })

  it('compacts and sends again when the engine refuses the size', async () => {
    const provider = new LimitedProvider(undefined, call => { if (call === 2) throw overflow(); return { text: 'ok', input: 100 } })
    const { agent, events } = await agentWith(provider)
    await agent.executor.executeTurn(chat('one'))
    const before = events.length
    let atRetry = 0
    provider.onTurn = call => { if (call === 3) atRetry = events.length }
    await agent.executor.executeTurn(chat('two'))
    // Idle in between would send the messages that wait for the end of the turn.
    const states = events.slice(before, atRetry).filter(e => e.type === 'state_changed').map(e => (e.payload as { state: string }).state)
    expect(states).toContain('thinking')
    expect(states).not.toContain('idle')
    expect(provider.summaries).toHaveLength(1)
    expect(provider.turns).toHaveLength(3)
    expect(JSON.stringify(provider.turns[2].messages)).toContain('The summary.')
    expect(agent.executor.getState()).toBe('idle')
    expect(errors(events)).toEqual([])
    expect(status(events).join()).toContain('trying again')
  })

  it.each(['interrupt', 'stop'] as const)('ends the turn without an error on %s while it compacts', async how => {
    let act = () => {}
    const provider = new LimitedProvider(undefined,
      call => { if (call === 2) throw overflow(); return { text: 'ok', input: 100 } },
      () => { act(); throw new DOMException('This operation was aborted', 'AbortError') })
    const { agent, events } = await agentWith(provider)
    await agent.executor.executeTurn(chat('one'))
    act = () => {
      if (how === 'interrupt') agent.executor.endTurnAndSetState('idle', { reason: 'interrupt' })
      else agent.executor.abort()
    }
    await agent.executor.executeTurn(chat('two'))
    const states = events.filter(e => e.type === 'state_changed').map(e => (e.payload as { state: string }).state)
    expect({ errors: errors(events), failed: states.includes('error'), state: agent.executor.getState() })
      .toEqual({ errors: [], failed: false, state: how === 'stop' ? 'stopped' : 'idle' })
    expect(provider.turns).toHaveLength(2)
  })

  it('does so once, then shows the error', async () => {
    const provider = new LimitedProvider(undefined, () => { throw overflow() })
    const { agent, events } = await agentWith(provider)
    await agent.executor.executeTurn(chat('one'))
    expect(provider.turns).toHaveLength(2)
    expect(agent.executor.getState()).toBe('error')
    expect(errors(events).join()).toContain('the context of model-1 is 4,096')
  })

  it('compacts again when a later request of the same turn does not fit', async () => {
    const provider = new LimitedProvider(undefined, call => { if (call === 1 || call === 3) throw overflow(); return { text: 'ok', input: 100 } })
    const { agent, events } = await agentWith(provider, c => ({ ...c, autonomous: true }))
    await agent.executor.executeTurn(chat('one'))
    expect(provider.summaries).toHaveLength(2)
    expect(agent.executor.getState()).toBe('idle')
    expect(errors(events)).toEqual([])
  })

  it('gives an autonomous agent the message sent while it goes on after compacting', async () => {
    const provider = new LimitedProvider(undefined, call => {
      if (call === 1) throw overflow()
      if (call > 12) throw new Error('goes on without end')
      return { text: 'ok', input: 100 }
    })
    const { agent, events } = await agentWith(provider, c => ({ ...c, autonomous: true }))
    provider.onTurn = call => { if (call === 2) void agent.executor.executeTurn(chat('hold on')) }
    await agent.executor.executeTurn(chat('one'))
    expect(JSON.stringify(provider.turns[2].messages)).toContain('hold on')
    expect(errors(events)).toEqual([])
    expect(agent.executor.getState()).toBe('idle')
  })

  it('sends less of the history when the summary request does not fit', async () => {
    const provider = new LimitedProvider(undefined,
      call => { if (call === 2) throw overflow(); return { text: 'word '.repeat(55_000), input: 100 } },
      call => { if (call === 1) throw overflow() })
    const { agent } = await agentWith(provider)
    await agent.executor.executeTurn(chat('one'))
    await agent.executor.executeTurn(chat('two'))
    const sizes = provider.summaries.map(s => JSON.stringify(s.messages).length)
    expect(sizes).toHaveLength(2)
    expect(sizes[1]).toBeLessThan(sizes[0] * 0.9)
    expect(agent.executor.getState()).toBe('idle')
  })

  it('never takes a token count for a status to retry', () => {
    const message = 'The instructions and tools take 12,503 tokens.'
    expect(isTransientProviderError(new ContextOverflowError(message, false), message)).toBe(false)
  })

  it('says so when the instructions and tools alone do not fit', async () => {
    const provider = new LimitedProvider(2_048, () => ({ text: 'ok', input: 100 }))
    const { agent, events } = await agentWith(provider)
    await agent.executor.executeTurn(chat('one'))
    expect(provider.turns).toHaveLength(0)
    expect(provider.summaries).toHaveLength(0)
    expect(errors(events).join()).toMatch(/instructions and tools take [\d,]+ tokens, and the context of model-1 is 2,048/)
  })
})

describe('GET /agents/:id/context', () => {
  const config = { model: { provider: 'local', model_id: 'model-1' }, context: { compact_threshold: 90_000 } } as AgentConfig

  it('reports the point the loop really compacts at', () => {
    const threshold = effectiveCompactThreshold(90_000, 40_000)
    const answer = buildAgentContext({ agentId: 'a', loop: 'main', config, breakdown: null, threshold, agentThreshold: threshold })
    expect(answer).toMatchObject({ compactThreshold: 30_000, compactThresholdLoweredFrom: 90_000, contextLimit: 40_000, agentCompactThreshold: 30_000, compactThresholdSource: 'agent' })
  })

  it('reports the setting without an executor', () => {
    const answer = buildAgentContext({ agentId: 'a', loop: 'main', config, breakdown: null })
    expect(answer.compactThreshold).toBe(90_000)
    expect(answer).not.toHaveProperty('contextLimit')
  })
})
