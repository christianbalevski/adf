import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { clearAllUmbilicalBuses } from '../../../src/main/runtime/umbilical-bus'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { ContentBlock, LLMResponse } from '../../../src/shared/types/provider.types'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'

// A whole reply with no deltas (a provider's non-streaming fallback) must still
// reach live chat, which renders only text/thinking delta batches.

type Step = {
  /** Deltas the provider streams before it returns or throws. */
  stream?: Array<{ kind: 'text' | 'thinking' | 'call' | 'input', text: string }>
  /** Throw a transient error after streaming. */
  fail?: boolean
  content?: ContentBlock[]
}

class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted-provider'
  readonly modelId = 'scripted-model-v1'
  calls = 0
  constructor(private script: Step[]) {}

  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    const step = this.script[Math.min(this.calls, this.script.length - 1)]
    this.calls++
    for (const d of step.stream ?? []) {
      if (d.kind === 'text') opts.onTextDelta?.(d.text)
      else if (d.kind === 'call') opts.onToolCallStart?.(d.text)
      else if (d.kind === 'input') opts.onToolCallDelta?.(d.text)
      else opts.onThinkingDelta?.(d.text)
    }
    if (step.fail) {
      const err = new Error('Overloaded') as Error & { statusCode: number }
      err.statusCode = 529
      throw err
    }
    const content = step.content ?? []
    return {
      id: `reply-${this.calls}`,
      content,
      stop_reason: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }
  }

  async validateConfig(): Promise<{ valid: boolean; error?: string }> {
    return { valid: true }
  }
}

function makeWorkspace(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `adf-whole-reply-${name}-`))
  const filePath = join(dir, `${name}.adf`)
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name, provider: new MockLLMProvider() }).dispose()
  return { filePath, workspace: AdfWorkspace.open(filePath) }
}

async function buildAgent(name: string, provider: LLMProvider, recovery = false) {
  const { filePath, workspace } = makeWorkspace(name)
  const stored = workspace.getAgentConfig()
  const config = { ...stored, tools: stored.tools.map(t => (t.name === 'loop_compact' ? { ...t, enabled: true } : t)) }
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
    workspace,
    filePath,
    config: recovery
      ? { ...config, recovery: { auto_retry: true, max_attempts: 3, base_delay_ms: 20, max_delay_ms: 40 } }
      : config,
    provider,
  })
  const events: AgentExecutionEvent[] = []
  agent.executor.on('event', (event: AgentExecutionEvent) => events.push(event))
  return { agent, events, workspace }
}

function chatDispatch(text = 'hello') {
  return createDispatch(
    createEvent({
      type: 'chat',
      source: 'test',
      data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text }], created_at: Date.now() } },
    }),
    { scope: 'agent' },
  )
}

async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(r => setTimeout(r, 10))
  }
}

const isDeltaBatch = (e: AgentExecutionEvent) => e.type === 'text_delta_batch' || e.type === 'thinking_delta_batch'
const joined = (events: AgentExecutionEvent[], type: string) =>
  events.filter(e => e.type === type).map(e => (e.payload as { deltas: string[] }).deltas.join('')).join('')

describe('AgentExecutor: a whole reply with no deltas reaches live chat', () => {
  beforeEach(() => clearAllUmbilicalBuses())

  it('(a) emits the reply text and thinking as delta batches before turn_complete', async () => {
    const provider = new ScriptedProvider([{
      content: [{ type: 'thinking', thinking: 'pondering' }, { type: 'text', text: 'whole reply' }],
    }])
    const { agent, events } = await buildAgent('whole', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      const types = events.map(e => e.type)
      const complete = types.indexOf('turn_complete')
      const thinkingAt = types.indexOf('thinking_delta_batch')
      const textAt = types.indexOf('text_delta_batch')
      expect(complete).toBeGreaterThan(-1)
      expect(thinkingAt).toBeGreaterThan(-1)
      expect(textAt).toBeGreaterThan(thinkingAt)
      expect(textAt).toBeLessThan(complete)
      expect(joined(events, 'text_delta_batch')).toBe('whole reply')
      expect(joined(events, 'thinking_delta_batch')).toBe('pondering')
    } finally { await agent.disposeAsync() }
  })

  it('(b) a streamed reply is emitted exactly once', async () => {
    const provider = new ScriptedProvider([{
      stream: [{ kind: 'thinking', text: 'pondering' }, { kind: 'text', text: 'streamed reply' }],
      content: [{ type: 'thinking', thinking: 'pondering' }, { type: 'text', text: 'streamed reply' }],
    }])
    const { agent, events } = await buildAgent('streamed', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      expect(joined(events, 'text_delta_batch')).toBe('streamed reply')
      expect(joined(events, 'thinking_delta_batch')).toBe('pondering')
    } finally { await agent.disposeAsync() }
  })

  it('(c) judges "nothing streamed" per call: a retry that returns a whole message is emitted', async () => {
    const provider = new ScriptedProvider([
      { stream: [{ kind: 'text', text: 'partial ' }], fail: true },
      { content: [{ type: 'text', text: 'retry reply' }] },
    ])
    const { agent, events } = await buildAgent('retry', provider, true)
    try {
      await agent.executor.executeTurn(chatDispatch())
      await until(() => provider.calls >= 2 && events.some(e => e.type === 'turn_complete'))
      const complete = events.findIndex(e => e.type === 'turn_complete')
      const before = events.slice(0, complete)
      expect(provider.calls).toBe(2)
      // The failed attempt's partial stays shown; the retry's reply follows once.
      expect(joined(before, 'text_delta_batch')).toBe('partial retry reply')
    } finally { await agent.disposeAsync() }
  })

  it('announces a call when the model starts to write it, after the text before it', async () => {
    const provider = new ScriptedProvider([
      {
        stream: [{ kind: 'text', text: 'On it.' }, { kind: 'call', text: 'sys_get_config' }],
        content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', id: 'call-1', name: 'sys_get_config', input: {} }],
      },
      { content: [{ type: 'text', text: 'Done.' }] },
    ])
    const { agent, events } = await buildAgent('writing', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      const at = events.findIndex(e => e.type === 'tool_call_writing')
      expect(events[at].payload).toEqual({ name: 'sys_get_config' })
      expect(joined(events.slice(0, at), 'text_delta_batch')).toBe('On it.')
      expect(events.findIndex(e => e.type === 'tool_call_start')).toBeGreaterThan(at)
    } finally { await agent.disposeAsync() }
  })

  it('says once what the call is for, as soon as the model has written it', async () => {
    const input = { mode: 'write', path: 'docs/fox.md', content: 'A fox.' }
    const provider = new ScriptedProvider([
      {
        stream: [{ kind: 'call', text: 'fs_write' }, ...['{"mode":"wri', 'te","path":"docs/f', 'ox.md","con', 'tent":"A fox."}'].map(text => ({ kind: 'input' as const, text }))],
        content: [{ type: 'tool_use', id: 'call-1', name: 'fs_write', input }],
      },
      { content: [{ type: 'text', text: 'Done.' }] },
    ])
    const { agent, events } = await buildAgent('writing-target', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      expect(events.filter(e => e.type === 'tool_call_writing').map(e => e.payload)).toEqual([
        { name: 'fs_write' },
        { name: 'fs_write', input: { mode: 'write', path: 'docs/fox.md' } },
      ])
    } finally { await agent.disposeAsync() }
  })

  it('announces the compaction the agent asked for', async () => {
    const provider = new ScriptedProvider([
      { content: [{ type: 'tool_use', id: 'call-1', name: 'loop_compact', input: {} }] },
      { content: [{ type: 'text', text: 'Briefing.' }] },
      { content: [{ type: 'text', text: 'Done.' }] },
    ])
    const { agent, events } = await buildAgent('compacts', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      const notice = events.findIndex(e => e.type === 'context_injected' && /^Compacting/.test(String((e.payload as { content?: unknown }).content)))
      expect(notice).toBeGreaterThan(-1)
      expect(events.findIndex(e => e.type === 'chat_updated')).toBeGreaterThan(notice)
    } finally { await agent.disposeAsync() }
  })

  it('delivers a chat sent during that compaction after it, in the same turn', async () => {
    let compacted = false
    let sent = false
    const seen: Array<{ compacted: boolean; chat: boolean }> = []
    const provider = new ScriptedProvider([
      { content: [{ type: 'tool_use', id: 'call-1', name: 'loop_compact', input: {} }] },
      { content: [{ type: 'text', text: 'Briefing.' }] },
      { content: [{ type: 'text', text: 'Done.' }] },
    ])
    const { agent, events } = await buildAgent('chat-in-compaction', provider)
    const answer = provider.createMessage.bind(provider)
    provider.createMessage = async (opts) => {
      seen.push({ compacted, chat: JSON.stringify(opts.messages).includes('and then this') })
      if (seen.length === 2 && !sent) {
        sent = true
        void agent.executor.executeTurn(chatDispatch('and then this'))
      }
      return answer(opts)
    }
    agent.executor.on('event', (e: AgentExecutionEvent) => { if (e.type === 'chat_updated') compacted = true })
    try {
      await agent.executor.executeTurn(chatDispatch())
      expect(seen).toEqual([
        { compacted: false, chat: false }, { compacted: false, chat: false }, { compacted: true, chat: true },
      ])
      expect(events.filter(e => e.type === 'turn_complete')).toHaveLength(1)
    } finally { await agent.disposeAsync() }
  })

  it('(d) adf_loop stores the whole reply exactly once', async () => {
    const provider = new ScriptedProvider([{ content: [{ type: 'text', text: 'stored once' }] }])
    const { agent, workspace } = await buildAgent('stored', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      const stored = JSON.stringify(workspace.getLoopMessages())
      expect(stored.split('stored once').length - 1).toBe(1)
    } finally { await agent.disposeAsync() }
  })

  it('(e) a tool-only reply, or an empty thinking block, emits no empty delta batch', async () => {
    const provider = new ScriptedProvider([
      {
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'thinking' },
          { type: 'tool_use', id: 'call-1', name: 'sys_get_config', input: {} },
        ],
      },
      { content: [{ type: 'text', text: '' }] },
    ])
    const { agent, events } = await buildAgent('tool-only', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      await until(() => events.some(e => e.type === 'turn_complete'))
      expect(provider.calls).toBeGreaterThanOrEqual(2)
      expect(events.filter(isDeltaBatch)).toEqual([])
    } finally { await agent.disposeAsync() }
  })

  it('(f) judges "nothing streamed" per call within one turn: a whole reply after a tool call is emitted', async () => {
    const provider = new ScriptedProvider([
      {
        stream: [{ kind: 'text', text: 'checking ' }],
        content: [{ type: 'text', text: 'checking ' }, { type: 'tool_use', id: 'call-1', name: 'sys_get_config', input: {} }],
      },
      { content: [{ type: 'text', text: 'final whole' }] },
    ])
    const { agent, events } = await buildAgent('multi-call', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      await until(() => events.some(e => e.type === 'turn_complete'))
      const complete = events.findIndex(e => e.type === 'turn_complete')
      expect(provider.calls).toBe(2)
      expect(joined(events.slice(0, complete), 'text_delta_batch')).toBe('checking final whole')
    } finally { await agent.disposeAsync() }
  })

  it('(g) after streamed thinking, the whole reply text is emitted and the thinking is not repeated', async () => {
    const provider = new ScriptedProvider([{
      stream: [{ kind: 'thinking', text: 'hmm' }],
      content: [{ type: 'thinking', thinking: 'hmm full' }, { type: 'text', text: 'the answer' }],
    }])
    const { agent, events } = await buildAgent('thinking-then-whole', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      expect(joined(events, 'text_delta_batch')).toBe('the answer')
      expect(joined(events, 'thinking_delta_batch')).toBe('hmm')
    } finally { await agent.disposeAsync() }
  })

  it('(h) after streamed text, whole thinking is not queued and the text is emitted once', async () => {
    const provider = new ScriptedProvider([{
      stream: [{ kind: 'text', text: 'answer' }],
      content: [{ type: 'thinking', thinking: 'whole thinking' }, { type: 'text', text: 'answer' }],
    }])
    const { agent, events } = await buildAgent('text-then-whole', provider)
    try {
      await agent.executor.executeTurn(chatDispatch())
      expect(events.filter(e => e.type === 'thinking_delta_batch')).toEqual([])
      expect(joined(events, 'text_delta_batch')).toBe('answer')
    } finally { await agent.disposeAsync() }
  })
})
