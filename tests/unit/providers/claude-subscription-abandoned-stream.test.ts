import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createHeadlessAgent } from '../../../src/main/runtime/headless'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'

/**
 * Claude Code cuts a streaming response short when the API's stream stalls
 * (about 300 s), resets, ends early or fails mid-stream. The sequences below
 * are what the real binaries produced against a fake API; the SDK is mocked.
 *
 * 2.1.309: a made-up content_block_stop + message_stop with no message_delta,
 * the message_stop marked `abandoned_blocks`. Text-only partial: it then runs
 * a non-streaming fallback. Partial with a tool call: it has already run the
 * tool (calls are made as each block ends), reports the API error after the
 * stop, and retries streaming with the partial kept.
 * With its non-streaming fallback off, 2.1.309 also closes a partial without
 * the marker: it reports the API error, then a made-up content_block_stop,
 * message_delta with a null stop reason and an unmarked message_stop, and the
 * turn's result is an error.
 *
 * 2.1.248 never marks a close. On a reset or early end it closes the partial
 * with an unmarked message_stop (no API error first), then retries with a new
 * message_start. On a stall it sends no message_stop (text-only: fallback only;
 * with a tool call ADF has not answered: the API error, then nothing).
 *
 * A message_stop with neither a stop reason nor the marker is held until
 * Claude Code's next move: a new message_start (retrying: fail), a clean
 * result (kept: complete), or a call to a tool from it (kept, and waiting on
 * ADF: complete). A failed attempt has no reply: ADF fails it as a transient
 * provider error and the executor's retry starts from ADF's own history.
 */

type Step = unknown | { type: '__do'; fn: (o: Options) => Promise<void> }
type Options = { mcpServers: Record<string, { instance: McpServer }> }
const sdk = vi.hoisted(() => ({ turns: [] as Array<Step[]>, keepAfterClose: false }))
/** A step that ends the Claude Code process (the query iterator finishes). */
const EXIT = { type: '__exit' }
const doStep = (fn: (o: Options) => Promise<void>) => ({ type: '__do', fn })

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Options }) => {
    const gen = (async function* () {
      const inputs = prompt[Symbol.asyncIterator]()
      while (!(await inputs.next()).done) {
        const turn = sdk.turns.shift()
        if (!turn) return
        for (const m of turn) {
          if (m === EXIT) return
          if ((m as { type?: string }).type === '__do') { await (m as { fn: (o: Options) => Promise<void> }).fn(options); continue }
          yield m
        }
      }
    })()
    // keepAfterClose: like a real closed Claude Code process, which still
    // sends for about a second after ADF closes it.
    return Object.assign(gen, { close: () => { if (!sdk.keepAfterClose) void gen.return(undefined) } })
  },
}))

vi.mock('../../../src/main/providers/claude-subscription/claude-code', () => ({
  requireClaudeCode: async () => ({ path: '/fake/claude', version: '2.1.309' }),
  claudeCodeEnv: (extra?: Record<string, string>) => ({ ...extra }),
}))

const { ClaudeSubscriptionProvider, closeAllClaudeSessions } = await import('../../../src/main/providers/claude-subscription/provider')
const { logger } = await import('../../../src/main/utils/logger')

const MODEL = 'claude-opus-5-5'
const ev = (event: unknown, extra: Record<string, unknown> = {}) => ({ type: 'stream_event', parent_tool_use_id: null, event, ...extra })
const assistant = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', parent_tool_use_id: null, uuid: `u-${String(message.id)}`, session_id: 's', message, ...extra })
const success = { type: 'result', subtype: 'success', is_error: false, result: '' }
const FULL = 'full reply'
const STALLED = 'API Error: The response stopped arriving. The response above may be incomplete.'
/** Claude Code's report that the stream stalled (model `<synthetic>`, `error`). */
const stalledError = assistant({ id: 'synth-stalled', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: STALLED }], stop_reason: 'stop_sequence' }, { error: 'server_error' })

/** Claude Code calls ADF's tool handler, as it does when a tool_use block ends. Resolves when ADF answers. */
function callTool(o: Options, toolUseId: string, path: string): Promise<{ isError?: boolean; content: Array<{ text?: string }> }> {
  return (async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await o.mcpServers.adf.instance.connect(serverSide)
    const client = new Client({ name: 'claude-code', version: '0' })
    await client.connect(clientSide)
    return await client.callTool({ name: 'fs_read', arguments: { path }, _meta: { 'claudecode/toolUseId': toolUseId } }) as never
  })()
}

/** The partial that streamed before the stall. */
function partial(id: string, tool: boolean): unknown[] {
  return [
    ev({ type: 'message_start', message: { id, usage: { input_tokens: 5 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial-' } }),
    ...(tool ? [
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_partial', name: 'mcp__adf__fs_read' } }),
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"partial.txt"}' } }),
      ev({ type: 'content_block_stop', index: 1 }),
    ] : []),
  ]
}
/** 2.1.309's made-up close of an abandoned stream. */
const abandonStop309 = (id: string, from: number) => [
  ...(from === 0 ? [ev({ type: 'content_block_stop', index: 0 })] : []),
  ev({ type: 'message_stop' }, { api_message_id: id, abandoned_blocks: { api_message_id: id, from_block_index: from } }),
]

/** Text-only partial, 2.1.309: abandoned, then the non-streaming fallback's whole reply. */
const abandonedText309 = (): Step[] => [
  ...partial('msg_stream', false), ...abandonStop309('msg_stream', 0),
  assistant({ id: 'msg_fb', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'fallback reply' }], stop_reason: 'end_turn' }),
  success,
]

/** Partial with a tool call, 2.1.309: tool called as its block ends, then abandoned. */
function abandonedTool309(onToolResult: (r: Awaited<ReturnType<typeof callTool>>) => void): Step[] {
  return [
    ...partial('msg_stream', true),
    doStep(async (o) => { void callTool(o, 'toolu_partial', 'partial.txt').then(onToolResult) }),
    ...abandonStop309('msg_stream', 2),
    stalledError,
  ]
}

/** A normal streamed reply. `stop: null` = no message_delta at all, otherwise a clean finish. */
function normal(id: string, text: string, stop: string | null = 'end_turn'): unknown[] {
  return [
    ev({ type: 'message_start', message: { id, usage: { input_tokens: 10 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ...(stop ? [ev({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 3 } })] : []),
    ev({ type: 'message_stop' }, { api_message_id: id }),
    assistant({ id, role: 'assistant', model: MODEL, content: [{ type: 'text', text }], stop_reason: null }),
  ]
}

/** 2.1.309 with its non-streaming fallback off: a mid-stream API error, then an unmarked close. */
const unmarkedCloseAfterError = (): Step[] => [
  ...partial('msg_stream', false),
  assistant({ id: 'synth-err', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: boom' }], stop_reason: 'stop_sequence' }, { error: 'unknown' }),
  ev({ type: 'content_block_stop', index: 0 }, { api_message_id: 'msg_stream' }),
  ev({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } }, { api_message_id: 'msg_stream' }),
  ev({ type: 'message_stop' }, { api_message_id: 'msg_stream' }),
  { type: 'result', subtype: 'success', is_error: true, result: 'API Error: boom' },
]

/**
 * 2.1.248 reset/early end (real binary, fake API). The partial is closed with an
 * unmarked message_stop and no API error; then api_retry and the retry's own
 * message_start, which ends the session here (ADF fails at it).
 */
function cutOff248(kind: 'text-open' | 'text-closed' | 'thinking' | 'tool-unfinished'): Step[] {
  const start = ev({ type: 'message_start', message: { id: 'msg_cut', usage: { input_tokens: 5 } } })
  const text = [
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial-' } }),
    ev({ type: 'content_block_stop', index: 0 }),
  ]
  const body = kind === 'thinking' ? [
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'partial-thought' } }),
    ev({ type: 'content_block_stop', index: 0 }),
  ] : kind === 'tool-unfinished' ? [
    ...text,
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_partial', name: 'mcp__adf__fs_read' } }),
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"comm' } }),
    ev({ type: 'content_block_stop', index: 1 }),
    ev({ type: 'message_delta', delta: { stop_reason: null } }),
  ] : kind === 'text-closed' ? [...text, ev({ type: 'message_delta', delta: { stop_reason: null } })] : text
  return [
    start, ...body,
    ev({ type: 'message_stop' }),
    { type: 'system', subtype: 'api_retry', attempt: 1, error: 'unknown' },
    ...normal('msg_cc_retry', 'claude code retry reply'),
    success,
  ]
}

/**
 * A clean reply with a complete tool call but no message_delta (2.1.248 and
 * 2.1.309, real binaries): Claude Code calls the tool as its block ends, sends
 * an unmarked message_stop, and then waits on ADF's answer. `callFirst: false`
 * delivers the call after the stop instead.
 */
function cleanToolNoDelta(callFirst = true): Step[] {
  let answered: Promise<unknown> = Promise.resolve()
  const call = doStep(async (o) => { answered = callTool(o, 'toolu_nd', 'real.txt'); await new Promise((r) => setTimeout(r, 5)) })
  return [
    ev({ type: 'message_start', message: { id: 'msg_nd', usage: { input_tokens: 10 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading. ' } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_nd', name: 'mcp__adf__fs_read' } }),
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"real.txt"}' } }),
    ev({ type: 'content_block_stop', index: 1 }),
    ...(callFirst ? [call, ev({ type: 'message_stop' })] : [ev({ type: 'message_stop' }), call]),
    doStep(async () => { await answered }),
    ...normal('msg_after_nd', FULL),
    success,
  ]
}

/** A step that waits until the test releases it. `reached` resolves once every earlier step was handled. */
function gate(): { step: Step; release: () => void; reached: Promise<void> } {
  let release = () => {}
  let arrive = () => {}
  const opened = new Promise<void>((r) => { release = r })
  const reached = new Promise<void>((r) => { arrive = r })
  return { step: doStep(async () => { arrive(); await opened }), release, reached }
}

/** A step that marks that every earlier step was handled. */
function marker(): { step: Step; passed: () => boolean } {
  let passed = false
  return { step: doStep(async () => { passed = true }), passed: () => passed }
}

/**
 * A held 2.1.248 cut-off, then (once released) what Claude Code would do next:
 * its retry's message_start and reply, and a clean result. On a session that
 * still held the stop, the message_start would fail it and the result would
 * keep it (logging "kept as the reply").
 */
function heldThenRetry() {
  const g = gate()
  const end = marker()
  const steps: Step[] = [...cutOff248('text-open').slice(0, 5), g.step, ...normal('msg_cc_retry', 'late reply'), success, end.step]
  return { steps, g, end }
}

/** A tool call ADF runs; once ADF answers it, the continuation (the turn's second request) is cut short. */
const toolThenAbandon = (): Step[] => [
  ev({ type: 'message_start', message: { id: 'msg_tool', usage: { input_tokens: 10 } } }),
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_a', name: 'mcp__adf__fs_read' } }),
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"real.txt"}' } }),
  ev({ type: 'content_block_stop', index: 0 }),
  ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }),
  ev({ type: 'message_stop' }, { api_message_id: 'msg_tool' }),
  doStep(async (o) => { await callTool(o, 'toolu_a', 'real.txt') }),
  ...partial('msg_cont', false), ...abandonStop309('msg_cont', 0),
]

/** A normal tool call; Claude Code calls the handler and continues once ADF answers. */
function normalTool(id: string, toolUseId: string): Step[] {
  return [
    ev({ type: 'message_start', message: { id, usage: { input_tokens: 10 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: 'mcp__adf__fs_read' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"real.txt"}' } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }),
    ev({ type: 'message_stop' }, { api_message_id: id }),
    doStep(async (o) => { await callTool(o, toolUseId, 'real.txt') }),
    ...normal('msg_after_tool', FULL),
    success,
  ]
}

const provider = () => new ClaudeSubscriptionProvider({ providerId: 'test', displayName: 'Claude', modelId: MODEL })
const fsRead = { name: 'fs_read', description: 'read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }
const hi = () => createDispatch(createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: 1 } } }), { scope: 'agent' })

/** The real executor and loop over the provider, with recovery fast enough for a unit test. */
function agentFor(name: string) {
  const p = provider()
  vi.spyOn(p, 'validateConfig').mockResolvedValue({ valid: true })
  const agent = createHeadlessAgent({ networks: new AgentNetworks(), name, provider: p, profile: 'benchmark' })
  const config = agent.workspace.getAgentConfig()!
  const fast = { ...config, recovery: { auto_retry: true, max_attempts: 5, base_delay_ms: 5, max_delay_ms: 20 } }
  agent.workspace.setAgentConfig(fast)
  agent.executor.updateConfig(fast)
  const events: Array<{ type: string; payload?: Record<string, unknown> }> = []
  agent.executor.on('event', (e) => events.push(e))
  const assistantRows = () => agent.workspace.getLoop().filter((row) => row.role === 'assistant').map((row) => row.content_json)
  return { agent, events, assistantRows }
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

afterEach(() => {
  closeAllClaudeSessions()
  sdk.turns = []
  sdk.keepAfterClose = false
  vi.restoreAllMocks()
})

describe('claude-subscription abandoned stream', () => {
  it('fails the attempt as a transient provider error instead of returning the partial', async () => {
    sdk.turns.push(abandonedText309())
    const deltas: string[] = []
    await expect(provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }], onTextDelta: (d) => deltas.push(d) }))
      .rejects.toMatchObject({ status: 500, message: expect.stringContaining('lost the response partway through') })
    // The partial had already been streamed live.
    expect(deltas).toEqual(['partial-'])
  })

  it('stores only the retry\'s full reply, once, with no partial row', async () => {
    sdk.turns.push(abandonedText309(), [...normal('msg_retry', FULL), success])
    const { agent, events, assistantRows } = agentFor('abandoned-text')
    try {
      await agent.executor.executeTurn(hi())
      await until(() => assistantRows().length > 0)
      expect(assistantRows()).toEqual([[{ type: 'text', text: FULL }]])
      expect(JSON.stringify(agent.workspace.getLoop())).not.toContain('partial-')
      expect(String(events.find((e) => e.type === 'error')?.payload?.error)).toContain('Auto-recovery: retry 1/5')
    } finally {
      await agent.disposeAsync({ mode: 'immediate' })
    }
  })

  it('ends the turn when the abandon is followed by nothing at all', async () => {
    sdk.turns.push([...partial('msg_stream', false), ...abandonStop309('msg_stream', 0)])
    await expect(provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ status: 500 })
  })

  it('ends the turn when Claude Code exits right after the abandon', async () => {
    sdk.turns.push([...partial('msg_stream', false), ...abandonStop309('msg_stream', 0), EXIT])
    await expect(provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ status: 500 })
  })

  it('answers the tool call Claude Code made from an abandoned partial and never hands it to ADF', async () => {
    let toolResult: Awaited<ReturnType<typeof callTool>> | undefined
    sdk.turns.push(abandonedTool309((r) => { toolResult = r }))
    await expect(provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [fsRead] }))
      .rejects.toMatchObject({ status: 500 })
    await until(() => toolResult !== undefined)
    expect(toolResult).toMatchObject({ isError: true, content: [{ text: 'Cancelled.' }] })
  })

  it('runs only the retry\'s own tool call, once, and stores nothing from the partial', async () => {
    sdk.turns.push(abandonedTool309(() => {}), normalTool('msg_tool', 'toolu_real'))
    const { agent, events, assistantRows } = agentFor('abandoned-tool')
    try {
      await agent.executor.executeTurn(hi())
      await until(() => assistantRows().some((c) => JSON.stringify(c).includes(FULL)))
      const calls = events.filter((e) => e.type === 'tool_call_start').map((e) => e.payload?.id)
      expect(calls).toEqual(['toolu_real'])
      const loop = JSON.stringify(agent.workspace.getLoop())
      expect(loop).not.toContain('toolu_partial')
      expect(loop).not.toContain('partial-')
      expect(assistantRows().at(-1)).toEqual([{ type: 'text', text: FULL }])
    } finally {
      await agent.disposeAsync({ mode: 'immediate' })
    }
  })

  it('fails an unmarked close whose turn ends in an error result (2.1.309, fallback off)', async () => {
    sdk.turns.push(unmarkedCloseAfterError())
    await expect(provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ status: 500, message: expect.stringContaining('API Error: boom') })
  })

  for (const kind of ['text-open', 'text-closed', 'thinking', 'tool-unfinished'] as const) {
    it(`fails a 2.1.248 ${kind} cut-off when Claude Code starts its retry`, async () => {
      sdk.turns.push(cutOff248(kind))
      await expect(provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [fsRead] }))
        .rejects.toMatchObject({ status: 500, message: expect.stringContaining('lost the response partway through') })
    })
  }

  it('stores only the retry\'s reply after a 2.1.248 cut-off with an unfinished tool call, and runs no tool', async () => {
    sdk.turns.push(cutOff248('tool-unfinished'), [...normal('msg_retry', FULL), success])
    const { agent, events, assistantRows } = agentFor('cut-248-tool')
    try {
      await agent.executor.executeTurn(hi())
      await until(() => assistantRows().length > 0)
      expect(assistantRows()).toEqual([[{ type: 'text', text: FULL }]])
      const loop = JSON.stringify(agent.workspace.getLoop())
      expect(loop).not.toContain('partial-')
      expect(loop).not.toContain('toolu_partial')
      expect(events.filter((e) => e.type === 'tool_call_start')).toEqual([])
    } finally {
      await agent.disposeAsync({ mode: 'immediate' })
    }
  })

  it('writes nothing from a held stop to the loop and runs none of its tools until Claude Code decides', async () => {
    const g = gate()
    const steps = cutOff248('tool-unfinished')
    const stop = steps.findIndex((m) => (m as { event?: { type?: string } }).event?.type === 'message_stop')
    sdk.turns.push([...steps.slice(0, stop + 1), g.step, ...steps.slice(stop + 1)], [...normal('msg_retry', FULL), success])
    const { agent, events, assistantRows } = agentFor('held-quiet')
    try {
      const turn = agent.executor.executeTurn(hi())
      await new Promise((r) => setTimeout(r, 50))
      expect(assistantRows()).toEqual([])
      expect(JSON.stringify(agent.workspace.getLoop())).not.toContain('partial-')
      expect(events.filter((e) => e.type === 'tool_call_start')).toEqual([])
      g.release()
      await turn
      await until(() => assistantRows().length > 0)
      expect(assistantRows()).toEqual([[{ type: 'text', text: FULL }]])
    } finally {
      await agent.disposeAsync({ mode: 'immediate' })
    }
  })

  for (const how of ['abort', 'close'] as const) {
    it(`ends a held stop at once on ${how}; what Claude Code sends afterwards changes nothing`, async () => {
      sdk.keepAfterClose = true
      const { steps, g, end } = heldThenRetry()
      sdk.turns.push(steps)
      const info = vi.spyOn(logger, 'info')
      const errors = vi.spyOn(logger, 'error')
      const abort = new AbortController()
      let settled = 0
      const reply = provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }], signal: abort.signal })
      reply.then(() => { settled++ }, () => { settled++ })
      await g.reached
      if (how === 'abort') abort.abort()
      else closeAllClaudeSessions()
      // close() runs first in the abort handler, so either way the waiter gets the session's error.
      await expect(reply).rejects.toThrow('Claude Code session closed.')
      // The closed process now starts its retry and finishes the turn.
      g.release()
      await until(end.passed)
      await new Promise((r) => setTimeout(r, 10))
      expect(settled).toBe(1)
      expect(info.mock.calls.filter((c) => String(c[0]).includes('kept as the reply'))).toEqual([])
      expect(errors).not.toHaveBeenCalled()
    })
  }

  it('ends a hold when ADF takes a whole-message fallback reply: tool call, then continuation, no error', async () => {
    let answered: Promise<unknown> = Promise.resolve()
    sdk.turns.push([
      ...partial('msg_stream', false),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'message_stop' }),
      assistant({ id: 'msg_fb', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'tool_use', id: 'toolu_fb', name: 'mcp__adf__fs_read', input: { path: 'real.txt' } }], stop_reason: 'tool_use' }),
      doStep(async (o) => { answered = callTool(o, 'toolu_fb', 'real.txt') }),
      doStep(async () => { await answered }),
      ...normal('msg_after_fb', FULL),
      success,
    ])
    const info = vi.spyOn(logger, 'info')
    const { agent, events, assistantRows } = agentFor('held-then-fallback-tool')
    try {
      await agent.executor.executeTurn(hi())
      await until(() => assistantRows().some((c) => JSON.stringify(c).includes(FULL)) || events.some((e) => e.type === 'error'))
      expect(events.filter((e) => e.type === 'error')).toEqual([])
      expect(events.filter((e) => e.type === 'tool_call_start').map((e) => e.payload?.id)).toEqual(['toolu_fb'])
      expect(assistantRows().at(-1)).toEqual([{ type: 'text', text: FULL }])
      expect(JSON.stringify(agent.workspace.getLoop())).not.toContain('partial-')
      expect(info.mock.calls.filter((c) => String(c[0]).includes('kept as the reply'))).toEqual([])
    } finally {
      await agent.disposeAsync({ mode: 'immediate' })
    }
  })

  it('ends a hold when ADF takes a whole-message fallback reply: text, then result, nothing logged as kept', async () => {
    sdk.turns.push([
      ...partial('msg_stream', false),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'message_stop' }),
      assistant({ id: 'msg_fb', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'fallback reply' }], stop_reason: 'end_turn' }),
      success,
    ])
    const info = vi.spyOn(logger, 'info')
    const r = await provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })
    expect(r).toMatchObject({ id: 'msg_fb', content: [{ type: 'text', text: 'fallback reply' }] })
    expect(info.mock.calls.filter((c) => String(c[0]).includes('kept as the reply'))).toEqual([])
  })

  for (const callFirst of [true, false]) {
    it(`keeps a clean reply with a tool call and no stop reason; the tool runs once (call ${callFirst ? 'before' : 'after'} the stop)`, async () => {
      sdk.turns.push(cleanToolNoDelta(callFirst), [...normal('msg_next', FULL), success])
      const { agent, events, assistantRows } = agentFor(`clean-tool-nodelta-${callFirst}`)
      try {
        await agent.executor.executeTurn(hi())
        await until(() => assistantRows().some((c) => JSON.stringify(c).includes(FULL)))
        expect(events.filter((e) => e.type === 'tool_call_start').map((e) => e.payload?.id)).toEqual(['toolu_nd'])
        const blocks = agent.workspace.getLoop().flatMap((row) => row.content_json as Array<{ type: string; id?: string; tool_use_id?: string }>)
        expect(blocks.filter((b) => b.type === 'tool_use' && b.id === 'toolu_nd')).toHaveLength(1)
        expect(blocks.filter((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_nd')).toHaveLength(1)
        expect(events.filter((e) => e.type === 'error')).toEqual([])
      } finally {
        await agent.disposeAsync({ mode: 'immediate' })
      }
    })
  }

  it('retries a continuation cut short after a tool call from ADF\'s history: tool result once, reply once', async () => {
    sdk.turns.push(toolThenAbandon(), [...normal('msg_retry', FULL), success])
    const { agent, events, assistantRows } = agentFor('abandoned-continuation')
    try {
      await agent.executor.executeTurn(hi())
      await until(() => assistantRows().some((c) => JSON.stringify(c).includes(FULL)))
      expect(events.filter((e) => e.type === 'tool_call_start').map((e) => e.payload?.id)).toEqual(['toolu_a'])
      const rows = agent.workspace.getLoop()
      const blocks = rows.flatMap((row) => row.content_json as Array<{ type: string; id?: string; tool_use_id?: string }>)
      expect(blocks.filter((b) => b.type === 'tool_use' && b.id === 'toolu_a')).toHaveLength(1)
      expect(blocks.filter((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_a')).toHaveLength(1)
      expect(assistantRows().filter((c) => JSON.stringify(c).includes(FULL))).toEqual([[{ type: 'text', text: FULL }]])
      expect(JSON.stringify(rows)).not.toContain('partial-')
      // The cut-off continuation became a provider error and the retry ran.
      expect(String(events.find((e) => e.type === 'error')?.payload?.error)).toContain('lost the response partway through')
    } finally {
      await agent.disposeAsync({ mode: 'immediate' })
    }
  })

  it('keeps a normal streamed reply unchanged', async () => {
    sdk.turns.push([...normal('msg_ok', 'hello'), success])
    const deltas: string[] = []
    const r = await provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }], onTextDelta: (d) => deltas.push(d) })

    expect(r).toMatchObject({ id: 'msg_ok', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 10, output_tokens: 3 } })
    expect(deltas).toEqual(['hello'])
  })

  it('keeps a reply that finished cleanly without a stop reason, as Claude Code does', async () => {
    sdk.turns.push([...normal('msg_nodelta', 'complete', null), success])
    const r = await provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })
    expect(r).toMatchObject({ id: 'msg_nodelta', stop_reason: 'end_turn', content: [{ type: 'text', text: 'complete' }] })
  })

  it('logs one line, without the reply text, when it keeps a reply that had no stop reason', async () => {
    sdk.turns.push([...normal('msg_nodelta', 'secret reply text', null), success])
    const info = vi.spyOn(logger, 'info')
    await provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })
    const lines = info.mock.calls.filter((c) => String(c[0]).includes('message_stop without a stop reason'))
    expect(lines).toHaveLength(1)
    expect(JSON.stringify(lines)).not.toContain('secret reply text')
  })

  it('keeps a clean finish without a stop reason after an API error Claude Code reported for an earlier request in the turn', async () => {
    // Claude Code keeps a turn going after reporting an API error (it retries
    // the request). That error belongs to the earlier request, not this reply.
    const earlierError = assistant({ id: 'synth-earlier', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: overloaded' }], stop_reason: 'stop_sequence' }, { error: 'unknown' })
    sdk.turns.push([earlierError, ...normal('msg_after_error', 'complete', null), success])
    const r = await provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })
    expect(r).toMatchObject({ id: 'msg_after_error', stop_reason: 'end_turn', content: [{ type: 'text', text: 'complete' }] })
  })

  it('keeps a refusal Claude Code also reports as an API error (2.1.248)', async () => {
    const refusalError = assistant({ id: 'synth-refusal', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: refused' }], stop_reason: 'refusal' }, { error: 'invalid_request' })
    const stream = normal('msg_refusal', 'refused text', 'refusal')
    sdk.turns.push([...stream.slice(0, 4), refusalError, ...stream.slice(4)])
    const r = await provider().createMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })
    expect(r).toMatchObject({ id: 'msg_refusal', stop_reason: 'end_turn', content: [{ type: 'text', text: 'refused text' }] })
  })
})
