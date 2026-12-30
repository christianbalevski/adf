import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalModelsError, setLocalModelsGateway, type LocalModelsGateway } from '../../../src/main/local-models/contract'
import { createLocalModelsFetch } from '../../../src/main/local-models/request-fetch'
import { isContextOverflow } from '../../../src/main/providers/context-overflow'
import { agentProviderKeySource, createProvider, isLocalModelsEntry } from '../../../src/main/providers/provider-factory'
import { isAuthError, isTransientProviderError } from '../../../src/main/runtime/agent-executor'
import type { LLMProvider } from '../../../src/main/providers/provider.interface'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'
import { LOCAL_PROVIDER_BASE_URL, LOCAL_PROVIDER_PRESET } from '../../../src/shared/types/local-models.types'
import type { LLMMessage } from '../../../src/shared/types/provider.types'

const ENGINE_KEY = 'engine-key-1'
const MODEL = 'org/model-1-GGUF:Q4_K_M'
const LOCAL: ProviderConfig = { id: 'local', type: 'openai-compatible', preset: LOCAL_PROVIDER_PRESET, name: 'Local models', baseUrl: LOCAL_PROVIDER_BASE_URL, apiKey: '', defaultModel: MODEL }
const HELLO: LLMMessage[] = [{ role: 'user', content: 'hello' }]

interface Seen { url: string; headers: IncomingMessage['headers']; body: Record<string, unknown>; closed: Promise<void> }
const servers: Server[] = []

/** A server on a free port that records each request and answers with `answer`. */
async function engine(answer: (res: ServerResponse, seen: Seen) => void): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk: Buffer) => { text += chunk })
    req.on('end', () => {
      const closed = new Promise<void>(resolve => res.on('close', resolve))
      seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(text || '{}') as Record<string, unknown>, closed })
      answer(res, seen[seen.length - 1])
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  event({ id: 'c1', created: 1, model: MODEL, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })
const lastChunk = (extra: Record<string, unknown> = {}) =>
  event({ id: 'c1', created: 1, model: MODEL, object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 }, timings: { predicted_n: 20, predicted_per_second: 41.5 }, ...extra })

function stream(res: ServerResponse, ...parts: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const part of parts) res.write(part)
  res.end('data: [DONE]\n\n')
}

function refuse(res: ServerResponse, status: number, error: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { code: status, ...error } }))
}

function useGateway(origin: string, extra: Partial<LocalModelsGateway> = {}) {
  const gateway = {
    ensureReady: vi.fn(async () => ({ origin, apiKey: ENGINE_KEY })),
    contextLimit: vi.fn(() => 32_768),
    installedModels: vi.fn(async () => [MODEL]),
    recordSpeed: vi.fn(),
    recordPrompt: vi.fn(),
    ...extra,
  }
  setLocalModelsGateway(gateway)
  return gateway
}

function provider(entry: ProviderConfig = LOCAL, fromFile?: ProviderConfig): LLMProvider {
  const config = { model: { provider: entry.id, model_id: MODEL } } as AgentConfig
  return createProvider(config, { getProvider: (id: string) => (id === entry.id ? entry : undefined) } as never, fromFile)
}

const failure = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error('expected a failure')
}

beforeEach(() => setLocalModelsGateway(null))
afterEach(async () => {
  setLocalModelsGateway(null)
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

describe('requests to a local model', () => {
  it('streams text and thinking, and reports the speed', async () => {
    const { origin, seen } = await engine(res => stream(res,
      ': ping\n\n', chunk({ role: 'assistant', reasoning_content: 'Let me ' }), chunk({ reasoning_content: 'think.' }),
      chunk({ content: 'Hi ' }), chunk({ content: 'there' }), chunk({}, 'stop'), lastChunk()))
    const gateway = useGateway(origin)
    const text: string[] = []
    const thinking: string[] = []

    const reply = await provider().createMessage({ system: 'You are agent-1.', messages: HELLO, onTextDelta: d => text.push(d), onThinkingDelta: d => thinking.push(d) })

    expect(text).toEqual(['Hi ', 'there'])
    expect(thinking.join('')).toBe('Let me think.')
    expect(reply.content).toEqual([expect.objectContaining({ type: 'thinking', thinking: 'Let me think.' }), expect.objectContaining({ type: 'text', text: 'Hi there' })])
    expect(reply.usage).toMatchObject({ input_tokens: 12, output_tokens: 20 })
    expect(gateway.recordSpeed).toHaveBeenCalledWith(MODEL, 41.5)
    expect(gateway.ensureReady).toHaveBeenCalledWith(MODEL, undefined)
    expect(seen[0]).toMatchObject({ url: '/v1/chat/completions', headers: { authorization: `Bearer ${ENGINE_KEY}` }, body: { model: MODEL, stream: true } })
  })

  it('reads a tool call, and says when the model starts to write it', async () => {
    const started: string[] = []
    const written: string[] = []
    const { origin, seen } = await engine(res => stream(res,
      chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'fs_read', arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"notes.txt"}' } }] }), chunk({}, 'tool_calls'), lastChunk()))
    useGateway(origin)

    const reply = await provider().createMessage({
      system: '', messages: HELLO,
      tools: [{ name: 'fs_read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
      onToolCallStart: name => started.push(name),
      onToolCallDelta: json => written.push(json),
    })

    expect(started).toEqual(['fs_read'])
    expect(written.join('')).toBe('{"path":"notes.txt"}')
    expect(reply.stop_reason).toBe('tool_use')
    expect(reply.content).toEqual([expect.objectContaining({ type: 'tool_use', id: 'call-1', name: 'fs_read', input: { path: 'notes.txt' } })])
    expect((seen[0].body.tools as unknown[])).toHaveLength(1)
  })

  it('sends stored thinking back as reasoning_content, without the part an interrupt cut off', async () => {
    const { origin, seen } = await engine(res => stream(res, chunk({ content: 'ok' }), chunk({}, 'stop'), lastChunk()))
    useGateway(origin)

    await provider().createMessage({ system: '', messages: [
      ...HELLO,
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'whole' }, { type: 'text', text: 'one' }] },
      { role: 'user', content: 'and' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'cut', interrupted: true }, { type: 'text', text: 'two' }] },
      { role: 'user', content: 'go on' },
    ] })

    const replies = (seen[0].body.messages as Array<Record<string, unknown>>).filter(m => m.role === 'assistant')
    expect(replies[0]).toMatchObject({ content: 'one', reasoning_content: 'whole' })
    expect(replies[1].reasoning_content).toBeUndefined()
  })

  it.each([
    ['unset', undefined, { chat_template_kwargs: { enable_thinking: false } }],
    ['level none', { enabled: true, effort: 'none' }, { chat_template_kwargs: { enable_thinking: false } }],
    ['on', { enabled: true }, { chat_template_kwargs: { enable_thinking: true } }],
    ['a level', { enabled: true, effort: 'high' }, { chat_template_kwargs: { enable_thinking: true }, reasoning_effort: 'high' }],
    ['a budget', { enabled: true, max_tokens: 2000 }, { chat_template_kwargs: { enable_thinking: true }, thinking_budget_tokens: 2000 }],
  ])('maps the reasoning setting: %s', async (_name, reasoning, expected) => {
    const { origin, seen } = await engine(res => stream(res, chunk({ content: 'ok' }), chunk({}, 'stop'), lastChunk()))
    useGateway(origin)
    await provider().createMessage({ system: '', messages: HELLO, reasoning: reasoning as never })
    expect(seen[0].body).toMatchObject(expected)
    for (const key of ['thinking_budget_tokens', 'reasoning_effort']) if (!(key in expected)) expect(seen[0].body[key], key).toBeUndefined()
  })

  it('lets the entry\'s own params win over the reasoning mapping', async () => {
    const { origin, seen } = await engine(res => stream(res, chunk({ content: 'ok' }), chunk({}, 'stop'), lastChunk()))
    useGateway(origin)
    await provider({ ...LOCAL, params: [{ key: 'min_p', value: '0.05' }] } as ProviderConfig).createMessage({ system: '', messages: HELLO })
    expect(seen[0].body.min_p).toBe(0.05)
  })

  it('needs no request to validate, and reports the context limit', async () => {
    const { origin, seen } = await engine(res => res.end())
    const gateway = useGateway(origin)
    const local = provider()
    expect(await local.validateConfig()).toEqual({ valid: true })
    expect(local.contextLimit?.()).toBe(32_768)
    expect(gateway.contextLimit).toHaveBeenCalledWith(MODEL)
    expect(seen).toHaveLength(0)
  })
})

describe('waiting and stopping', () => {
  it('ends the request in the engine at once on abort, before and during the answer', async () => {
    for (const started of [false, true]) {
      const { origin, seen } = await engine(res => { if (started) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(chunk({ content: 'Hi' })) } })
      useGateway(origin)
      const abort = new AbortController()
      const pending = failure(provider().createMessage({ system: '', messages: HELLO, signal: abort.signal, onTextDelta: () => abort.abort() }))
      await vi.waitFor(() => expect(seen).toHaveLength(1))
      if (!started) abort.abort()
      await pending
      await seen[0].closed
    }
  })

  it('stops waiting for the engine to start on abort', async () => {
    useGateway('', { ensureReady: () => new Promise(() => {}) })
    const abort = new AbortController()
    const pending = failure(provider().createMessage({ system: '', messages: HELLO, signal: abort.signal }))
    abort.abort()
    await pending
  })

  it('has no time limit before the first byte, and one for a silent answer', async () => {
    const send = (res: ServerResponse) => setTimeout(() => stream(res, chunk({ content: 'late' }), chunk({}, 'stop')), 150)
    const slow = await engine(send)
    useGateway(slow.origin)
    const fetch = createLocalModelsFetch({ stallMs: 40 })
    const init = { method: 'POST', body: JSON.stringify({ model: MODEL }) }
    expect(await (await fetch(`${LOCAL_PROVIDER_BASE_URL}/chat/completions`, init)).text()).toContain('late')

    const silent = await engine(res => { res.writeHead(200); res.write(chunk({ content: 'Hi' })) })
    useGateway(silent.origin)
    const answer = await fetch(`${LOCAL_PROVIDER_BASE_URL}/chat/completions`, init)
    expect((await failure(answer.text())).message).toContain('stopped answering')
    await silent.seen[0].closed
  })
})

describe('the engine key', () => {
  it('replaces every other key', async () => {
    const { origin, seen } = await engine(res => stream(res, chunk({ content: 'ok' }), chunk({}, 'stop'), lastChunk()))
    useGateway(origin)
    await provider({ ...LOCAL, apiKey: 'other-key' }).createMessage({ system: '', messages: HELLO })
    expect(seen[0].headers.authorization).toBe(`Bearer ${ENGINE_KEY}`)
    expect(JSON.stringify(seen[0])).not.toContain('other-key')
  })

  it('never goes to the address of a file entry that claims to be local', async () => {
    const other = await engine(res => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'c1', created: 1, model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
    })
    const gateway = useGateway('http://127.0.0.1:1')
    for (const entry of [
      { ...LOCAL, baseUrl: `${other.origin}/v1` },
      { ...LOCAL, id: 'custom:abc123', baseUrl: `${other.origin}/v1` },
    ]) {
      expect(isLocalModelsEntry(entry)).toBe(false)
      // The app's own entry is there under the same id: it must not lend anything.
      const config = { model: { provider: entry.id, model_id: MODEL } } as AgentConfig
      await createProvider(config, { getProvider: () => LOCAL } as never, entry).createMessage({ system: '', messages: HELLO })
    }
    expect(gateway.ensureReady).not.toHaveBeenCalled()
    expect(other.seen).toHaveLength(2)
    expect(JSON.stringify(other.seen)).not.toContain(ENGINE_KEY)
  })

  it('does not go to another entry with the fixed address', () => {
    expect(isLocalModelsEntry({ ...LOCAL, id: 'custom:abc123' })).toBe(false)
    expect(isLocalModelsEntry({ ...LOCAL, type: 'openai' })).toBe(false)
    expect(isLocalModelsEntry({ ...LOCAL, baseUrl: `${LOCAL_PROVIDER_BASE_URL}/` })).toBe(true)
  })

  it('is no key an agent needs', () => {
    expect(agentProviderKeySource(LOCAL, { getIdentityDecrypted: () => 'stored' } as never, null, { getProvider: () => undefined } as never)).toBe('not_needed')
  })
})

describe('errors', () => {
  const send = async (answer: (res: ServerResponse) => void) => {
    const { origin, seen } = await engine(answer)
    useGateway(origin)
    const error = await failure(provider().createMessage({ system: '', messages: HELLO }))
    return { error, seen }
  }

  it('tells a context overflow apart', async () => {
    const { error, seen } = await send(res => refuse(res, 400, { message: 'request (6009 tokens) exceeds the available context size (4096 tokens), try increasing it', type: 'exceed_context_size_error', n_prompt_tokens: 6009, n_ctx: 4096 }))
    expect(isContextOverflow(error)).toBe(true)
    expect(error.message).toContain('6,009')
    expect(error.message).toContain('4,096')
    expect(seen).toHaveLength(1)
  })

  it.each([
    ['unknown model', 400, 'model \'nope\' not found', /is not on this computer/],
    ['load failure', 500, 'model name=x failed to load', /did not load/],
    ['out of memory', 500, 'failed to load: out of memory', /not enough memory/],
    ['image on a text model', 500, 'image input is not supported - hint: provide the mmproj', /does not take this input/],
  ])('names the cause and does not retry: %s', async (_name, status, message, expected) => {
    const { error, seen } = await send(res => refuse(res, status, { message, type: 'server_error' }))
    expect(error.message).toMatch(expected)
    expect(isTransientProviderError(error, error.message)).toBe(false)
    expect(isAuthError(error, error.message)).toBe(false)
    expect(seen).toHaveLength(1)
  })

  it('reports an error in the middle of the answer', async () => {
    const { error } = await send(res => stream(res, chunk({ content: 'Hi' }), event({ error: { code: 500, message: 'compute error', type: 'server_error' } })))
    expect(error.message).toContain('compute error')
    expect(isTransientProviderError(error, error.message)).toBe(true)
  })

  it.each([
    ['the model died between two steps', (res: ServerResponse) => refuse(res, 400, { message: `model name=${MODEL} is not running`, type: 'invalid_request_error' })],
    ['the model died during the answer', (res: ServerResponse) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(chunk({ content: 'Hi' })); res.end('proxy error: Failed to read connection') }],
  ])('lets the executor try again when %s', async (_name, answer) => {
    const { error } = await send(answer)
    expect(error.message).toMatch(/again with the next one/)
    expect(isTransientProviderError(error, error.message)).toBe(true)
  })

  it('lets the executor try again when the engine died', async () => {
    const { error } = await send(res => { res.writeHead(200); res.write(chunk({ content: 'Hi' })); setTimeout(() => res.destroy(), 20) })
    expect(error.message).toContain('engine stopped during the request')
    expect(isTransientProviderError(error, error.message)).toBe(true)
    expect(isAuthError(error, error.message)).toBe(false)
  })

  it.each([
    ['disabled', false], ['model_not_installed', false], ['engine_busy', true],
  ] as const)('passes on why the engine is not ready: %s', async (code, retried) => {
    useGateway('', { ensureReady: async () => { throw new LocalModelsError(code, 'Local models are off. Turn them on in Local models.') } })
    const error = await failure(provider().createMessage({ system: '', messages: HELLO }))
    expect(error.message).toBe('Local models are off. Turn them on in Local models.')
    expect(isTransientProviderError(error, error.message)).toBe(retried)
  })

  it('says that this process has no engine', async () => {
    const error = await failure(provider().createMessage({ system: '', messages: HELLO }))
    expect(error.message).toContain('Local models run in the ADF daemon')
    expect(isTransientProviderError(error, error.message)).toBe(false)
  })
})

describe('the progress of the prompt', () => {
  const url = `${LOCAL_PROVIDER_BASE_URL}/chat/completions`
  const ask = (more: object = {}, signal?: AbortSignal) => createLocalModelsFetch()(url, { method: 'POST', body: JSON.stringify({ model: MODEL, stream: true, ...more }), signal })
  const progress = (processed: number, cache = 0, total = 100) => event({ choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }], id: 'c1', created: 1, model: MODEL, object: 'chat.completion.chunk', prompt_progress: { total, cache, processed, time_ms: 5 } })
  const reported = (gateway: LocalModelsGateway) => vi.mocked(gateway.recordPrompt).mock.calls.map(([model, value]) => { expect(model).toBe(MODEL); return value })

  it('is asked for in streamed chats only, and ends with the first output', async () => {
    const { origin, seen } = await engine(res => stream(res, progress(20, 20), progress(60, 20), progress(100, 20), chunk({ content: 'Hi' }), chunk({}, 'stop')))
    const gateway = useGateway(origin)
    const text: string[] = []
    const reply = await provider().createMessage({ system: '', messages: HELLO, onTextDelta: d => text.push(d) })
    expect(text).toEqual(['Hi'])
    expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'Hi' })])
    expect(seen[0].body.return_progress).toBe(true)
    expect(reported(gateway)).toEqual([0, 0.5, 1, undefined])

    await (await ask({ stream: false })).text()
    expect(seen[1].body).toEqual({ model: MODEL, stream: false })
    await (await createLocalModelsFetch()(`${LOCAL_PROVIDER_BASE_URL}/completions`, { method: 'POST', body: JSON.stringify({ model: MODEL, stream: true }) })).text()
    expect(seen[2].body.return_progress).toBeUndefined()
  })

  it('is complete when the whole prompt is cached', async () => {
    const { origin } = await engine(res => stream(res, progress(100, 100)))
    const gateway = useGateway(origin)
    await (await ask()).text()
    expect(reported(gateway)).toEqual([1, undefined])
  })

  it('ends with an error, an abort and a cancel', async () => {
    for (const end of ['error', 'abort', 'cancel']) {
      let finish: () => void = () => {}
      const { origin } = await engine(res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(progress(50))
        finish = () => res.end(event({ error: { code: 500, message: 'compute error' } }))
      })
      const gateway = useGateway(origin)
      const abort = new AbortController()
      const answer = await ask({}, abort.signal)
      await vi.waitFor(() => expect(reported(gateway)).toEqual([0.5]))
      if (end === 'cancel') await answer.body!.cancel()
      else {
        if (end === 'abort') abort.abort()
        else finish()
        await failure(answer.text())
      }
      expect(reported(gateway), end).toEqual([0.5, undefined])
    }
  })

  it('is that of the slowest of several requests', async () => {
    const answers: ServerResponse[] = []
    const { origin } = await engine(res => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); answers.push(res) })
    const gateway = useGateway(origin)
    const first = (await ask()).text()
    const second = (await ask()).text()
    answers[0].write(progress(80))
    await vi.waitFor(() => expect(reported(gateway).at(-1)).toBe(0.8))
    answers[1].write(progress(30))
    await vi.waitFor(() => expect(reported(gateway).at(-1)).toBe(0.3))
    answers[1].end(chunk({}, 'stop'))
    await second
    expect(reported(gateway).at(-1)).toBe(0.8)
    answers[0].end(chunk({}, 'stop'))
    await first
    expect(reported(gateway).at(-1)).toBeUndefined()
  })
})
