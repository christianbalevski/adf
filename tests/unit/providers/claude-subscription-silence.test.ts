import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { LLMMessage } from '../../../src/shared/types/provider.types'

/**
 * A Claude Code process that stays alive but sends nothing must not hold an
 * ADF agent forever: while a request is in flight ('running'), some SDK message
 * has to arrive every SILENCE_LIMIT_MS. Waiting on ADF (tools, approvals) is
 * never limited. The SDK's query() is faked: each test pushes messages into it
 * or leaves it silent, and drives time with fake timers.
 */

const sdk = vi.hoisted(() => {
  class FakeProcess {
    private queue: unknown[] = []
    private wake: (() => void) | null = null
    closed = false
    inputs: unknown[] = []
    private inputWaiters: Array<{ n: number; resolve: () => void }> = []

    push(...msgs: unknown[]): void {
      this.queue.push(...msgs)
      this.wake?.()
    }

    /** Resolves once Claude Code has read `n` user messages. */
    inputCount(n: number): Promise<void> {
      if (this.inputs.length >= n) return Promise.resolve()
      return new Promise((resolve) => this.inputWaiters.push({ n, resolve }))
    }

    gotInput(m: unknown): void {
      this.inputs.push(m)
      for (const w of [...this.inputWaiters]) {
        if (this.inputs.length >= w.n) { this.inputWaiters.splice(this.inputWaiters.indexOf(w), 1); w.resolve() }
      }
    }

    close(): void {
      this.closed = true
      this.wake?.()
    }

    /** The process dies: the SDK iterator throws (as on a non-zero exit). */
    crash(err: Error): void {
      this.crashed = err
      this.wake?.()
    }
    crashed: Error | null = null

    async *messages(): AsyncGenerator<unknown> {
      while (true) {
        while (this.queue.length > 0) yield this.queue.shift()
        if (this.crashed) throw this.crashed
        if (this.closed) return
        await new Promise<void>((r) => { this.wake = r })
        this.wake = null
      }
    }
  }
  return { FakeProcess, processes: [] as InstanceType<typeof FakeProcess>[], onQuery: null as null | (() => void) }
})

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    sdk.onQuery?.()
    const p = new sdk.FakeProcess()
    sdk.processes.push(p)
    void (async () => { for await (const m of prompt) p.gotInput(m) })()
    return Object.assign(p.messages(), { close: () => p.close() })
  },
}))

vi.mock('../../../src/main/providers/claude-subscription/claude-code', () => ({
  requireClaudeCode: async () => ({ path: '/fake/claude', version: '2.1.312' }),
  claudeCodeEnv: (extra?: Record<string, string>) => ({ ...extra }),
}))

const { ClaudeSubscriptionProvider, closeAllClaudeSessions } = await import('../../../src/main/providers/claude-subscription/provider')
const { SILENCE_LIMIT_MS } = await import('../../../src/main/providers/claude-subscription/session')
const { logger } = await import('../../../src/main/utils/logger')

const MODEL = 'claude-opus-5-5'
const ev = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event })
const success = { type: 'result', subtype: 'success', is_error: false, result: '' }
const thinkingTokens = { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 5, session_id: 's', uuid: 'u' }
const rateLimitEvent = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' }, session_id: 's', uuid: 'u' }

function streamed(id: string, text: string, stop = 'end_turn'): unknown[] {
  return [
    ev({ type: 'message_start', message: { id, usage: { input_tokens: 10 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 3 } }),
    ev({ type: 'message_stop' }),
  ]
}

function toolUse(id: string, toolUseId: string): unknown[] {
  return [
    ev({ type: 'message_start', message: { id } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: 'mcp__adf__get_weather' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":"Oslo"}' } }),
    ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
    ev({ type: 'message_stop' }),
  ]
}

const tool = { name: 'get_weather', description: 'w', input_schema: { type: 'object', properties: {} } }
const hi: LLMMessage[] = [{ role: 'user', content: 'hi' }]

function provider() {
  return new ClaudeSubscriptionProvider({ providerId: 'test', displayName: 'Claude', modelId: MODEL })
}

/** Settles a promise into an inspectable record without an unhandled rejection. */
function track<T>(p: Promise<T>) {
  const t: { settled: boolean; value?: T; error?: unknown } = { settled: false }
  p.then((v) => { t.settled = true; t.value = v }, (e) => { t.settled = true; t.error = e })
  return t
}

/** Wait for real I/O (session start) without moving fake time, unlike vi.waitUntil. */
async function until(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  // performance.now() and setImmediate are not faked: this is real time.
  const deadline = performance.now() + timeoutMs
  while (!cond()) {
    if (performance.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((r) => setImmediate(r))
  }
}

/** Advance fake time, letting the pump and promise chains run in between. */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
})

afterEach(() => {
  closeAllClaudeSessions()
  sdk.processes.length = 0
  sdk.onQuery = null
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('claude-subscription silence limit', () => {
  it('fails a turn whose Claude Code process never sends anything, at the limit and not before', async () => {
    expect(SILENCE_LIMIT_MS).toBe(20 * 60_000)
    const turn = track(provider().createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    await sdk.processes[0].inputCount(1)

    await advance(SILENCE_LIMIT_MS - 1)
    expect(turn.settled).toBe(false)
    await advance(1)
    expect(turn.settled).toBe(true)
    expect(turn.error).toMatchObject({ name: 'ClaudeProviderError', status: 504 })
    expect((turn.error as Error).message).toContain(`Claude Code sent nothing for ${SILENCE_LIMIT_MS / 60_000} minutes.`)
    // The session was closed: its Claude Code process was told to stop.
    expect(sdk.processes[0].closed).toBe(true)
  })

  it('lets the longest healthy silence through: 630 s, then the fallback ping and the reply', async () => {
    // A stream that sends headers and then nothing: Claude Code retries it
    // silently at 300 s, and its non-streaming fallback's first ping on the
    // SDK stream comes at 630 s.
    const turn = track(provider().createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)

    await advance(630_000)
    expect(turn.settled).toBe(false)
    p.push(ev({ type: 'ping' }), ...streamed('msg_slow', 'Late but fine.'), success)
    await advance(0)
    expect(turn.error).toBeUndefined()
    expect(turn.value?.content).toEqual([{ type: 'text', text: 'Late but fine.' }])
    expect(p.closed).toBe(false)
  })

  it('lets 2.1.248\'s longest healthy silence through: 900.1 s, then an api_retry and the reply', async () => {
    // The same headers-then-nothing stream on Claude Code 2.1.248, which has no
    // fallback heartbeat: silent stream retry at 300 s, fallback from 600 s,
    // cut at 300 s, and the first SDK message, an api_retry, at 900.1 s.
    const turn = track(provider().createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)

    await advance(900_100)
    expect(turn.settled).toBe(false)
    p.push({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown', session_id: 's', uuid: 'u' })
    await advance(500)
    expect(turn.settled).toBe(false)
    p.push(...streamed('msg_retry', 'Retried and fine.'), success)
    await advance(0)
    expect(turn.error).toBeUndefined()
    expect(turn.value?.content).toEqual([{ type: 'text', text: 'Retried and fine.' }])
    expect(p.closed).toBe(false)
  })

  it.each([
    ['a system thinking_tokens message', thinkingTokens],
    ['a rate_limit_event', rateLimitEvent],
  ])('restarts the clock on any message, e.g. %s', async (_label, msg) => {
    const turn = track(provider().createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)

    await advance(SILENCE_LIMIT_MS - 60_000)
    p.push(msg)
    // Past the original deadline, the turn is still alive.
    await advance(60_000 + 1)
    expect(turn.settled).toBe(false)
    expect(p.closed).toBe(false)
    // It fails exactly one limit after the last message.
    await advance(SILENCE_LIMIT_MS - 60_000 - 2)
    expect(turn.settled).toBe(false)
    await advance(1)
    expect(turn.error).toMatchObject({ status: 504 })
    expect(p.closed).toBe(true)
  })

  it('never limits a turn waiting on ADF tools or approval, and finishes it normally', async () => {
    const prov = provider()
    const first = track(prov.createMessage({ system: 's', messages: hi, tools: [tool] }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    p.push(...toolUse('msg_tool', 'toolu_1'))
    await advance(0)
    expect(first.value?.stop_reason).toBe('tool_use')

    // ADF runs the tool / waits on the owner far past the limit, within the
    // 60-minute awaiting TTL.
    await advance(3 * SILENCE_LIMIT_MS)
    expect(p.closed).toBe(false)

    const messages: LLMMessage[] = [
      ...hi,
      { role: 'assistant', content: first.value!.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' }] },
    ]
    const second = track(prov.createMessage({ system: 's', messages, tools: [tool] }))
    await advance(0)
    // Same process: the tool results went back to it, no new session.
    expect(sdk.processes).toHaveLength(1)
    // The request after the tool results gets a full limit of its own.
    await advance(SILENCE_LIMIT_MS - 1)
    expect(second.settled).toBe(false)
    p.push(...streamed('msg_final', 'It is sunny.'), success)
    await advance(0)
    expect(second.error).toBeUndefined()
    expect(second.value?.stop_reason).toBe('end_turn')
    expect(second.value?.content).toEqual([{ type: 'text', text: 'It is sunny.' }])
    expect(p.closed).toBe(false)
  })

  it('limits the request after a long tool wait again, a full limit after the results', async () => {
    const prov = provider()
    const first = track(prov.createMessage({ system: 's', messages: hi, tools: [tool] }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    p.push(...toolUse('msg_tool', 'toolu_1'))
    await advance(0)
    await advance(3 * SILENCE_LIMIT_MS)

    const messages: LLMMessage[] = [
      ...hi,
      { role: 'assistant', content: first.value!.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' }] },
    ]
    const second = track(prov.createMessage({ system: 's', messages, tools: [tool] }))
    await advance(SILENCE_LIMIT_MS - 1)
    expect(second.settled).toBe(false)
    await advance(1)
    expect(second.error).toMatchObject({ name: 'ClaudeProviderError', status: 504 })
    expect(p.closed).toBe(true)
  })

  it('fails a session gone silent after an end_turn response without its result; the next call gets that failure', async () => {
    const prov = provider()
    const first = track(prov.createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    // The response completes, but the SDK 'result' never comes.
    p.push(...streamed('msg_1', 'Hello.'))
    await advance(0)
    expect(first.value?.stop_reason).toBe('end_turn')

    // The next user message continues this session and waits for it to go idle.
    const messages: LLMMessage[] = [...hi, { role: 'assistant', content: first.value!.content }, { role: 'user', content: 'again' }]
    const second = track(prov.createMessage({ system: 's', messages }))
    await advance(SILENCE_LIMIT_MS - 1)
    expect(second.settled).toBe(false)
    await advance(1)
    expect(second.error).toMatchObject({ name: 'ClaudeProviderError', status: 504 })
    expect(p.closed).toBe(true)
    // It never reached the silent process.
    expect(p.inputs).toHaveLength(1)

    // A call after the failure starts a fresh session from ADF's history.
    const third = track(prov.createMessage({ system: 's', messages }))
    await until(() => sdk.processes.length === 2)
    const fresh = sdk.processes[1]
    await fresh.inputCount(1)
    fresh.push(...streamed('msg_2', 'Again.'), success)
    await advance(0)
    expect(third.value?.content).toEqual([{ type: 'text', text: 'Again.' }])
  })

  it('gives a continued session that sat idle a full limit for its next request', async () => {
    const prov = provider()
    const first = track(prov.createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    p.push(...streamed('msg_1', 'Hello.'), success)
    await advance(0)
    expect(first.value?.stop_reason).toBe('end_turn')

    // Idle (not limited) for 9 minutes, under the provider's 10-minute idle
    // TTL; with the full limit below, that is well past a limit since the
    // last message.
    const history: LLMMessage[] = [...hi, { role: 'assistant', content: first.value!.content }]
    let messages: LLMMessage[] = [...history, { role: 'user', content: 'two' }]
    const second = track(prov.createMessage({ system: 's', messages }))
    await p.inputCount(2)
    p.push(...streamed('msg_2', 'Two.'), success)
    await advance(0)
    expect(second.value?.stop_reason).toBe('end_turn')
    await advance(9 * 60_000)

    messages = [...messages, { role: 'assistant', content: second.value!.content }, { role: 'user', content: 'three' }]
    const third = track(prov.createMessage({ system: 's', messages }))
    await p.inputCount(3)
    await advance(SILENCE_LIMIT_MS - 1)
    expect(third.settled).toBe(false)
    p.push(...streamed('msg_3', 'Three.'), success)
    await advance(0)
    expect(third.value?.content).toEqual([{ type: 'text', text: 'Three.' }])
    expect(sdk.processes).toHaveLength(1)
  })

  it('still ends the turn at once when the abort signal fires during silence', async () => {
    const ac = new AbortController()
    const turn = track(provider().createMessage({ system: 's', messages: hi, signal: ac.signal }))
    await until(() => sdk.processes.length === 1)
    await sdk.processes[0].inputCount(1)
    await advance(SILENCE_LIMIT_MS / 2)
    ac.abort()
    await advance(0)
    expect(turn.settled).toBe(true)
    expect((turn.error as { status?: number }).status).not.toBe(504)
    expect(sdk.processes[0].closed).toBe(true)
    // A session closed before its deadline leaves no timer behind.
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('claude-subscription reason logs', () => {
  const PROMPT = 'PROMPT-TEXT-walnut'
  const DETAIL = 'API-DETAIL-quokka'
  const prompt: LLMMessage[] = [{ role: 'user', content: PROMPT }]

  function infoLines() {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {})
    return {
      all: () => spy.mock.calls.map((c) => String(c[0])),
      closed: () => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Claude Code session closed')),
    }
  }

  /** One complete turn on a fresh session; returns its process and the reply. */
  async function oneTurn(prov: InstanceType<typeof ClaudeSubscriptionProvider>, messages: LLMMessage[], n: number, promptCacheKey?: string) {
    const turn = track(prov.createMessage({ system: 's', messages, promptCacheKey }))
    await until(() => sdk.processes.length === n)
    const p = sdk.processes[n - 1]
    await p.inputCount(1)
    p.push(...streamed(`msg_${n}`, 'Reply.'), success)
    await advance(0)
    expect(turn.value?.stop_reason).toBe('end_turn')
    return { p, reply: turn.value! }
  }

  it('logs the call path before Claude Code is started, without prompt text', async () => {
    const log = infoLines()
    let atStart: string[] = []
    sdk.onQuery = () => { atStart = log.all() }
    const prov = provider()
    const { p, reply } = await oneTurn(prov, prompt, 1)
    expect(atStart).toEqual([`[ClaudeSubscription] createMessage: new session model=${MODEL} tools=0`])

    const next = track(prov.createMessage({ system: 's', messages: [...prompt, { role: 'assistant', content: reply.content }, { role: 'user', content: 'more' }] }))
    await p.inputCount(2)
    expect(log.all()).toContain(`[ClaudeSubscription] createMessage: continue (user message) model=${MODEL} tools=0`)
    p.push(...streamed('msg_x', 'Ok.'), success)
    await advance(0)
    expect(next.value?.stop_reason).toBe('end_turn')
    expect(log.all().join('\n')).not.toContain(PROMPT)
  })

  it('logs continue (tool results)', async () => {
    const log = infoLines()
    const prov = provider()
    const first = track(prov.createMessage({ system: 's', messages: prompt, tools: [tool] }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    p.push(...toolUse('msg_tool', 'toolu_1'))
    await advance(0)
    const messages: LLMMessage[] = [...prompt, { role: 'assistant', content: first.value!.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' }] }]
    const second = track(prov.createMessage({ system: 's', messages, tools: [tool] }))
    await advance(0)
    expect(log.all()).toContain(`[ClaudeSubscription] createMessage: continue (tool results) model=${MODEL} tools=1`)
    p.push(...streamed('msg_f', 'Done.'), success)
    await advance(0)
    expect(second.value?.stop_reason).toBe('end_turn')
  })

  it('logs idle timeout when the reaper closes an unused session', async () => {
    const log = infoLines()
    const prov = provider()
    await oneTurn(prov, prompt, 1)
    // An idle chat goes after ten minutes; the next call reaps it.
    await advance(601_000)
    await oneTurn(prov, [{ role: 'user', content: 'unrelated' }], 2)
    expect(log.closed()).toEqual([`[ClaudeSubscription] Claude Code session closed: idle timeout (was idle)`])
    expect(sdk.processes[0].closed).toBe(true)
    expect(log.all().join('\n')).not.toContain(PROMPT)
  })

  it('logs superseded when a cold start replaces the session of the same loop', async () => {
    const log = infoLines()
    const prov = provider()
    const { reply } = await oneTurn(prov, prompt, 1, 'loop')
    // History that extends the session's but not as a continuation (an
    // assistant message it never produced): a cold start retires it.
    await oneTurn(prov, [...prompt, { role: 'assistant', content: reply.content }, { role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }, { role: 'user', content: 'z' }], 2, 'loop')
    expect(log.closed()).toEqual([`[ClaudeSubscription] Claude Code session closed: superseded (was idle)`])
    expect(log.all().join('\n')).not.toContain(PROMPT)
  })

  it('logs silent for the watchdog', async () => {
    const log = infoLines()
    const turn = track(provider().createMessage({ system: 's', messages: prompt }))
    await until(() => sdk.processes.length === 1)
    await sdk.processes[0].inputCount(1)
    await advance(SILENCE_LIMIT_MS)
    expect(turn.error).toMatchObject({ status: 504 })
    expect(log.closed()).toEqual([`[ClaudeSubscription] Claude Code session closed: silent (was running)`])
    expect(log.all().join('\n')).not.toContain(PROMPT)
  })

  it('logs a failure by its status only, never the error text', async () => {
    const log = infoLines()
    const turn = track(provider().createMessage({ system: 's', messages: prompt }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    p.push(
      { type: 'assistant', parent_tool_use_id: null, uuid: 'e', session_id: 's', error: 'rate_limit', message: { id: 'msg_err', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: DETAIL }] } },
      { type: 'result', subtype: 'success', is_error: true, result: DETAIL },
    )
    await advance(0)
    expect(turn.error).toMatchObject({ status: 429 })
    expect((turn.error as Error).message).toContain(DETAIL)
    expect(log.closed()).toEqual([`[ClaudeSubscription] Claude Code session closed: failed (status 429) (was running)`])
    const text = log.all().join('\n')
    expect(text).not.toContain(DETAIL)
    expect(text).not.toContain(PROMPT)
  })

  it('logs crashed, without the error text, when the process dies mid-request', async () => {
    const log = infoLines()
    const turn = track(provider().createMessage({ system: 's', messages: prompt }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    p.crash(new Error(`Claude Code process exited with code 1: ${DETAIL}`))
    await advance(0)
    expect(turn.error).toMatchObject({ name: 'ClaudeProviderError', status: 500 })
    // The stderr tail reaches the error, never the log.
    expect((turn.error as Error).message).toContain(DETAIL)
    expect(log.closed()).toEqual(['[ClaudeSubscription] Claude Code session closed: crashed (was running)'])
    const text = log.all().join('\n')
    expect(text).not.toContain(DETAIL)
    expect(text).not.toContain(PROMPT)
  })

  it('logs aborted when the caller aborts a running request', async () => {
    const log = infoLines()
    const ac = new AbortController()
    const turn = track(provider().createMessage({ system: 's', messages: prompt, signal: ac.signal }))
    await until(() => sdk.processes.length === 1)
    await sdk.processes[0].inputCount(1)
    ac.abort()
    await advance(0)
    expect(turn.settled).toBe(true)
    expect(log.closed()).toEqual(['[ClaudeSubscription] Claude Code session closed: aborted (was running)'])
    expect(log.all().join('\n')).not.toContain(PROMPT)
  })

  it('logs exited when the process ends by itself, and shutdown, once per session', async () => {
    const log = infoLines()
    const prov = provider()
    const { p } = await oneTurn(prov, prompt, 1)
    p.close()
    await advance(0)
    await oneTurn(prov, [{ role: 'user', content: 'other' }], 2)
    closeAllClaudeSessions()
    closeAllClaudeSessions()
    expect(log.closed()).toEqual([
      `[ClaudeSubscription] Claude Code session closed: exited (was idle)`,
      `[ClaudeSubscription] Claude Code session closed: shutdown (was idle)`,
    ])
  })

  it('ends a held stop (no stop reason, no marker) followed by silence at the limit', async () => {
    const turn = track(provider().createMessage({ system: 's', messages: hi }))
    await until(() => sdk.processes.length === 1)
    const p = sdk.processes[0]
    await p.inputCount(1)
    // A 2.1.248-style cut-off: an unmarked message_stop with no message_delta, then nothing.
    p.push(
      ev({ type: 'message_start', message: { id: 'msg_cut', usage: { input_tokens: 5 } } }),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial-' } }),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'message_stop' }),
    )
    await advance(0)
    expect(turn.settled).toBe(false)

    await advance(SILENCE_LIMIT_MS - 1)
    expect(turn.settled).toBe(false)
    await advance(1)
    expect(turn.settled).toBe(true)
    expect(turn.error).toMatchObject({ name: 'ClaudeProviderError', status: 504 })
    expect(turn.value).toBeUndefined()
    expect(p.closed).toBe(true)
  })
})
