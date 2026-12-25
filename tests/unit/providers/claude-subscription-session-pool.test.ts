import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CreateMessageOptions } from '../../../src/main/providers/provider.interface'
import type { LLMMessage } from '../../../src/shared/types/provider.types'

/**
 * Which Claude Code processes stay between requests. A chat keeps its process
 * (a new one sends the whole history again, uncached); a one-shot's ends with
 * its turn, and a conversation that was replaced leaves none behind. The SDK's
 * query() is faked, and Date is moved by hand.
 */

const sdk = vi.hoisted(() => {
  class FakeProcess {
    private queue: unknown[] = []
    private wake: (() => void) | null = null
    closed = false
    inputs = 0
    push(...msgs: unknown[]): void { this.queue.push(...msgs); this.wake?.() }
    close(): void { this.closed = true; this.wake?.() }
    async *messages(): AsyncGenerator<unknown> {
      while (true) {
        while (this.queue.length > 0) yield this.queue.shift()
        if (this.closed) return
        await new Promise<void>((r) => { this.wake = r })
        this.wake = null
      }
    }
  }
  return { FakeProcess, processes: [] as InstanceType<typeof FakeProcess>[] }
})

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const p = new sdk.FakeProcess()
    sdk.processes.push(p)
    void (async () => { const input = prompt[Symbol.asyncIterator](); while (!(await input.next()).done) p.inputs++ })()
    return Object.assign(p.messages(), { close: () => p.close() })
  },
}))

vi.mock('../../../src/main/providers/claude-subscription/claude-code', () => ({
  requireClaudeCode: async () => ({ path: '/fake/claude', version: '2.1.312' }),
  claudeCodeEnv: (extra?: Record<string, string>) => ({ ...extra }),
}))

const { ClaudeSubscriptionProvider, closeAllClaudeSessions, releaseClaudeSessions } = await import('../../../src/main/providers/claude-subscription/provider')

const MINUTE = 60_000
const ev = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event })
const success = { type: 'result', subtype: 'success', is_error: false, result: '' }
const text = (reply: string) => [
  ev({ type: 'message_start', message: { id: `msg_${reply}` } }),
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: reply } }),
  ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
  ev({ type: 'message_stop' }),
]
const toolUse = (id: string) => [
  ev({ type: 'message_start', message: { id: `msg_${id}` } }),
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'mcp__adf__get_weather' } }),
  ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  ev({ type: 'message_stop' }),
]
const user = (content: string): LLMMessage => ({ role: 'user', content })
const provider = new ClaudeSubscriptionProvider({ providerId: 'test', displayName: 'Claude', modelId: 'claude-opus-5-5' })
const live = () => sdk.processes.filter((p) => !p.closed)

/** Start a request; `answer` pushes what Claude Code sends for it and awaits the response. */
async function request(messages: LLMMessage[], options: Partial<CreateMessageOptions> = {}) {
  const inputs = sdk.processes.reduce((n, p) => n + p.inputs, 0)
  const before = sdk.processes.map((p) => p.inputs)
  const done = provider.createMessage({ system: 's', messages, ...options })
  done.catch(() => {})
  await vi.waitUntil(() => sdk.processes.reduce((n, p) => n + p.inputs, 0) > inputs, { timeout: 5_000 })
  const process = sdk.processes.find((p, i) => p.inputs > (before[i] ?? 0))!
  return { process, answer: async (...msgs: unknown[]) => { process.push(...msgs); return done } }
}

/** Let the event pump read everything pushed so far. */
const pumped = () => new Promise((r) => setImmediate(r))

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
afterEach(() => {
  closeAllClaudeSessions()
  sdk.processes.length = 0
  vi.useRealTimers()
})

describe('claude-subscription processes between requests', () => {
  it('keeps the process of a chat answered without tools for the next message, minutes later', async () => {
    const first = await request([user('hi')], { promptCacheKey: 'agent-1' })
    const reply = await first.answer(...text('hello'), success)
    await pumped()
    vi.advanceTimersByTime(9 * MINUTE)

    const next = await request([user('hi'), { role: 'assistant', content: reply.content }, user('and now?')], { promptCacheKey: 'agent-1' })
    expect(next.process).toBe(first.process)
    await next.answer(...text('fine'), success)
    expect(sdk.processes).toHaveLength(1)
  })

  it('ends a one-shot with its turn, and leaves the chat of the same agent alone', async () => {
    const chat = await request([user('hi')], { promptCacheKey: 'agent-1' })
    await chat.answer(...text('hello'), success)
    // The same system prompt, history and key: still not this chat's next request.
    const once = await request([user('hi'), { role: 'assistant', content: 'hello' }, user('summarize')], { promptCacheKey: 'agent-1', oneShot: true })
    expect(once.process).not.toBe(chat.process)
    await once.answer(...text('summary'))
    await pumped()
    // Claude Code can still report the plan's limits.
    expect(once.process.closed).toBe(false)
    once.process.push(success)
    await pumped()
    expect(once.process.closed).toBe(true)
    expect(live()).toEqual([chat.process])
  })

  it('ends a one-shot whose turn does not end after a minute', async () => {
    const once = await request([user('summarize')], { oneShot: true })
    await once.answer(...text('summary'))
    vi.advanceTimersByTime(MINUTE + 1)
    const chat = await request([user('hi')])
    expect(live()).toEqual([chat.process])
    await chat.answer(...text('hello'), success)
  })

  it('ends the process a compaction left waiting on tools when its loop starts over', async () => {
    const old = await request([user('hi')], { promptCacheKey: 'agent-1' })
    await old.answer(...toolUse('t1'))
    const other = await request([user('hi')], { promptCacheKey: 'agent-1-side' })
    await other.answer(...toolUse('t2'))
    const compaction = await request([user('transcript')], { oneShot: true })
    await compaction.answer(...text('summary'), success)
    await pumped()
    expect(live()).toEqual([old.process, other.process])

    const fresh = await request([user('[Loop Compacted] summary')], { promptCacheKey: 'agent-1' })
    expect(live()).toEqual([other.process, fresh.process])
    await fresh.answer(...text('on it'), success)
  })

  it('a loop with the same history and config as another gets its own process, and leaves the other one', async () => {
    const first = await request([user('hi')], { promptCacheKey: 'agent-1', dynamicInstructions: 'You are one.' })
    const reply = await first.answer(...text('hello'), success)
    await pumped()
    const history = [user('hi'), { role: 'assistant', content: reply.content } as LLMMessage, user('and now?')]
    const other = await request(history, { promptCacheKey: 'agent-2' })
    expect(other.process).not.toBe(first.process)
    await other.answer(...text('fine'), success)
    await pumped()
    const next = await request(history, { promptCacheKey: 'agent-1' })
    expect(next.process).toBe(first.process)
    await next.answer(...text('fine'), success)
    expect(live()).toEqual([first.process, other.process])
  })

  it('releasing a loop ends its process; one that is answering ends with its turn', async () => {
    const idle = await request([user('hi')], { promptCacheKey: 'agent-1' })
    await idle.answer(...toolUse('t1'))
    const other = await request([user('hi')], { promptCacheKey: 'agent-2' })
    await other.answer(...text('hello'), success)
    await pumped()
    releaseClaudeSessions('agent stopped', 'agent-1')
    expect(live()).toEqual([other.process])

    const busy = await request([user('work')], { promptCacheKey: 'agent-3' })
    releaseClaudeSessions('account changed')
    expect(live()).toEqual([busy.process])
    expect((await busy.answer(...text('done'), success)).content).toEqual([{ type: 'text', text: 'done' }])
    await pumped()
    expect(live()).toEqual([])
  })

  it('never ends a request in flight', async () => {
    const running = await request([user('one')], { promptCacheKey: 'agent-1' })
    const second = await request([user('two')], { promptCacheKey: 'agent-1' })
    expect(live()).toEqual([running.process, second.process])
    expect((await running.answer(...text('first'), success)).content).toEqual([{ type: 'text', text: 'first' }])
    await second.answer(...text('second'), success)
  })
})
