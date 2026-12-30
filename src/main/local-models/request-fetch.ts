import { request as httpRequest, type IncomingMessage } from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import type { LocalModelsErrorCode } from '../../shared/types/local-models.types'
import { ContextOverflowError } from '../providers/context-overflow'
import { getLocalModelsGateway, LocalModelsError, type LocalModelsGateway } from './contract'

/*
 * The fetch of the built-in local provider. The provider entry carries one
 * fixed address on every machine; each request asks the gateway where the
 * engine really listens and what its key is, so neither is in the settings or
 * in an agent file.
 *
 * It sends over node:http. Node's fetch ends a request after 300 s without
 * headers or without a body byte, and a model that loads, or reads a long
 * prompt on a CPU, takes longer.
 */

/**
 * Once an answer has started, the engine sends a comment line every 30 s while
 * it is silent. Without a byte for this long it hangs.
 */
const STALL_MS = 5 * 60_000
/** A shorter answer says little about the speed. */
const MIN_SPEED_TOKENS = 8

/**
 * The HTTP status the executor's error classification reads from the cause
 * chain: 400 is final, 503 is retried by itself. It stays off the error so
 * that its message is shown without a number.
 */
function withStatus<E extends Error>(error: E, status: number, cause?: string): E {
  return Object.assign(error, { cause: Object.assign(new Error(cause ?? error.message), { status }) })
}

/** What a retry can fix. Everything else needs the owner. */
const RETRY_CODES: readonly LocalModelsErrorCode[] = ['engine_busy', 'engine_failed', 'network']

function gatewayError(error: unknown): unknown {
  if (!(error instanceof LocalModelsError) || error.cause !== undefined) return error
  return withStatus(error, RETRY_CODES.includes(error.code) ? 503 : 400)
}

const count = (value: unknown): string => (typeof value === 'number' ? value.toLocaleString('en-US') : '?')

/** An engine error (`{ code, message, type }`) as the sentence the owner reads. */
export function engineError(model: string, status: number, error: { message?: unknown; type?: unknown; n_prompt_tokens?: unknown; n_ctx?: unknown }): Error {
  const said = typeof error.message === 'string' && error.message ? error.message : `status ${status}`
  if (error.type === 'exceed_context_size_error') {
    return withStatus(new ContextOverflowError(
      `The request has ${count(error.n_prompt_tokens)} tokens and the context of ${model} is ${count(error.n_ctx)}. Set a larger context for the model in Local models.`), 400, said)
  }
  if (/model .*not found|model is not found/i.test(said)) {
    return withStatus(new LocalModelsError('model_not_installed', `${model} is not on this computer. Download it in Local models or choose another model.`), 400, said)
  }
  if (/out of memory|insufficient memory|failed to allocate|unable to allocate|outofmemory/i.test(said)) {
    return withStatus(new LocalModelsError('model_load_failed', `There is not enough memory for ${model}. Set a smaller context for it in Local models or choose a smaller model.`), 400, said)
  }
  // Its process ended, or it was unloaded, between two steps of this request.
  if (/is not running|stop while the model was loading/i.test(said)) {
    return withStatus(new LocalModelsError('engine_failed', `${model} was unloaded during the request. It loads again with the next one.`), 503, said)
  }
  if (/failed to load/i.test(said)) {
    return withStatus(new LocalModelsError('model_load_failed', `${model} did not load. The engine log in Local models has the reason; a smaller context or model often helps.`), 400, said)
  }
  if (/(image|audio|video) input is not supported/i.test(said)) {
    return withStatus(new LocalModelsError('bad_request', `${model} does not take this input: ${said}`), 400, said)
  }
  if (status === 401 || status === 403) {
    return withStatus(new LocalModelsError('engine_failed', 'Another program answers on the port of the local engine. Stop the engine and start it again in Local models.'), 400, said)
  }
  return status >= 400 && status < 500 && status !== 429
    ? withStatus(new LocalModelsError('bad_request', `The local engine refused the request: ${said}`), 400, said)
    : withStatus(new LocalModelsError('engine_failed', `The local engine could not answer: ${said}`), 503, said)
}

/** Settles with `promise`, or rejects as soon as `signal` aborts. */
function orAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function connectionLost(error: unknown): Error {
  const { code, message } = error as { code?: string; message?: string }
  return withStatus(new LocalModelsError('engine_failed', 'The local engine stopped during the request. It starts again with the next one.'), 503, code ? `${code}: ${message}` : message)
}

function send(url: URL, init: RequestInit, headers: Record<string, string>, body: string, signal: AbortSignal | undefined): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // `agent: false`: one connection for each request, never one the engine closed meanwhile.
    const request = httpRequest(url, { method: init.method ?? 'GET', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) }, agent: false, signal })
    request.on('response', resolve)
    request.on('error', error => reject(signal?.aborted ? signal.reason : connectionLost(error)))
    request.end(body)
  })
}

async function readText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of response) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

interface AnswerReader {
  /** Sees every line and may throw to end the answer with an error. */
  line(line: string): void
  /** The engine closed the answer. May throw: it was not complete. */
  end(): void
  /** Nothing more is read, for any reason. */
  done(): void
}

/** The answer as a web stream, passed on as it arrives. */
function bodyStream(response: IncomingMessage, signal: AbortSignal | undefined, stallMs: number, reader: AnswerReader): ReadableStream<Uint8Array> {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let ended = false
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (error: unknown) => {
        if (ended) return
        ended = true
        clearTimeout(stall)
        reader.done()
        response.destroy()
        controller.error(error)
      }
      const stall = setTimeout(() => fail(withStatus(new LocalModelsError('engine_failed', 'The local engine stopped answering. Stop it and start it again in Local models.'), 503)), stallMs)
      response.on('data', (chunk: Buffer) => {
        if (ended) return
        stall.refresh()
        const lines = (pending + decoder.write(chunk)).split('\n')
        pending = lines.pop() ?? ''
        try {
          for (const line of lines) reader.line(line)
        } catch (error) {
          fail(error)
          return
        }
        controller.enqueue(chunk)
        if ((controller.desiredSize ?? 1) <= 0) response.pause()
      })
      response.on('end', () => {
        clearTimeout(stall)
        if (ended) return
        try {
          reader.line(pending + decoder.end())
          reader.end()
        } catch (error) {
          fail(error)
          return
        }
        ended = true
        reader.done()
        controller.close()
      })
      response.on('error', error => fail(signal?.aborted ? signal.reason : connectionLost(error)))
    },
    pull() {
      response.resume()
    },
    cancel() {
      ended = true
      reader.done()
      response.destroy()
    },
  }, { highWaterMark: 64 })
}

/** Requests whose prompt the engine reads now, by model. */
const prompts = new Map<string, Map<object, number>>()

/** `request` has its prompt read up to `progress`; undefined ends that. The model shows its slowest request. */
function reportPrompt(gateway: LocalModelsGateway, model: string, request: object, progress: number | undefined): void {
  const reading = prompts.get(model) ?? new Map<object, number>()
  if (progress === undefined && !reading.delete(request)) return
  if (progress !== undefined) reading.set(request, progress)
  if (reading.size > 0) prompts.set(model, reading)
  else prompts.delete(model)
  gateway.recordPrompt(model, reading.size > 0 ? Math.min(...reading.values()) : undefined)
}

/** Reads an event stream: how far the prompt is, an engine error, the speed, and whether the answer is complete. */
function eventReader(model: string, gateway: LocalModelsGateway): AnswerReader {
  const request = {}
  let complete = false
  let last = ''
  return {
    line(line) {
      if (line.trim()) last = line
      if (!line.startsWith('data:')) return
      const text = line.slice(5).trim()
      if (text.startsWith('{"error"')) {
        const error = parseJson(text)?.error as Record<string, unknown> | undefined
        throw engineError(model, typeof error?.code === 'number' ? error.code : 500, error ?? {})
      }
      if (text === '[DONE]' || /"finish_reason"\s*:\s*"/.test(text)) complete = true
      if (text.includes('"prompt_progress"')) {
        const { total, cache, processed } = (parseJson(text)?.prompt_progress ?? {}) as { total?: number; cache?: number; processed?: number }
        const left = Number(total) - Number(cache)
        // The whole prompt can come from the cache.
        const progress = left > 0 ? (Number(processed) - Number(cache)) / left : 1
        if (Number.isFinite(progress)) reportPrompt(gateway, model, request, Math.min(1, Math.max(0, progress)))
        return
      }
      reportPrompt(gateway, model, request, undefined)
      if (!text.includes('"timings"')) return
      const timings = parseJson(text)?.timings as { predicted_n?: unknown; predicted_per_second?: unknown } | undefined
      const { predicted_n: tokens, predicted_per_second: speed } = timings ?? {}
      if (typeof tokens === 'number' && tokens >= MIN_SPEED_TOKENS && typeof speed === 'number' && Number.isFinite(speed)) gateway.recordSpeed(model, speed)
    },
    // A model whose process ends leaves a line of plain text (`proxy error: …`) and a stream that ends as usual.
    end() {
      if (!complete) throw connectionLost(new Error(last.slice(0, 500) || 'The answer ended early.'))
    },
    done() {
      reportPrompt(gateway, model, request, undefined)
    },
  }
}

/** An answer in one piece. */
const WHOLE_ANSWER: AnswerReader = { line() {}, end() {}, done() {} }

/** Asks for the progress of the prompt in a streamed chat answer. The option is no part of the prompt, so the engine's cache still matches. */
function withProgress(path: string, body: string, request: Record<string, unknown> | undefined): string {
  return request?.stream === true && path.endsWith('/chat/completions') ? JSON.stringify({ ...request, return_progress: true }) : body
}

/** `stallMs`: for tests. */
export function createLocalModelsFetch({ stallMs = STALL_MS }: { stallMs?: number } = {}): typeof globalThis.fetch {
  return async (input, init = {}) => {
    const gateway = getLocalModelsGateway()
    if (!gateway) throw withStatus(new LocalModelsError('disabled', 'Local models run in the ADF daemon, and this process is not one. Run the agent in the daemon.'), 400)
    const body = typeof init.body === 'string' ? init.body : ''
    const request = parseJson(body)
    const model = String(request?.model ?? '')
    if (!model) throw withStatus(new LocalModelsError('model_not_found', 'No local model is chosen. Choose one in the agent\'s model settings.'), 400)
    const signal = init.signal ?? undefined

    let target: { origin: string; apiKey: string }
    try {
      target = await orAborted(gateway.ensureReady(model, signal), signal)
    } catch (error) {
      throw gatewayError(error)
    }
    const { pathname, search } = new URL(input instanceof Request ? input.url : input)
    const headers = new Headers(init.headers)
    // The engine gets its own key and no other: an agent file may hold one.
    for (const name of ['x-api-key', 'api-key', 'cookie']) headers.delete(name)
    headers.set('authorization', `Bearer ${target.apiKey}`)

    const response = await send(new URL(pathname + search, target.origin), init, Object.fromEntries(headers), withProgress(pathname, body, request), signal)
    const status = response.statusCode ?? 500
    if (status >= 400) {
      const text = await readText(response).catch(() => '')
      throw engineError(model, status, (parseJson(text)?.error as Record<string, unknown> | undefined) ?? { message: text.slice(0, 500) })
    }
    const responseHeaders = new Headers()
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) responseHeaders.set(name, String(value))
    const reader = response.headers['content-type']?.startsWith('text/event-stream') ? eventReader(model, gateway) : WHOLE_ANSWER
    return new Response(bodyStream(response, signal, stallMs, reader), { status, headers: responseHeaders })
  }
}
