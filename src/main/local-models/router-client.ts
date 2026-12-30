/** The HTTP API of `llama-server` in router mode. */

export interface RouterModel {
  id: string
  /** `unloaded`, `loading`, `loaded`, `sleeping`, `downloading`, `downloaded` or `incomplete`. */
  status: string
  failed: boolean
  exitCode?: number
  /** Tokens one request can use. */
  contextLength?: number
  vision: boolean
}

export interface RouterEvent {
  model: string
  event: string
  data: Record<string, unknown>
}

export class RouterError extends Error {
  /** `status` 0: no answer. */
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'RouterError'
  }
}

export interface Timings { promptPerSecond: number; predictedPerSecond: number }

const REQUEST_TIMEOUT_MS = 30_000

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function toRouterModel(entry: unknown): RouterModel | null {
  const model = record(entry)
  if (typeof model.id !== 'string') return null
  const status = record(model.status)
  const modalities = record(model.architecture).input_modalities
  return {
    id: model.id,
    status: String(status.value ?? 'unloaded'),
    failed: status.failed === true,
    ...(typeof status.exit_code === 'number' && { exitCode: status.exit_code }),
    ...(typeof model.context_length === 'number' && { contextLength: model.context_length }),
    vision: Array.isArray(modalities) && modalities.includes('image'),
  }
}

export class RouterClient {
  constructor(readonly origin: string, private readonly key: string, private readonly fetchImpl: typeof fetch) {}

  private async request(method: string, path: string, opts: { body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Response> {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS)
    let response: Response
    try {
      response = await this.fetchImpl(this.origin + path, {
        method,
        headers: { authorization: `Bearer ${this.key}`, ...(opts.body !== undefined && { 'content-type': 'application/json' }) },
        ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      })
    } catch (err) {
      opts.signal?.throwIfAborted()
      throw new RouterError(0, err instanceof Error ? err.message : String(err))
    }
    if (response.ok) return response
    const text = await response.text().catch(() => '')
    let message = text
    try { message = String(record(record(JSON.parse(text)).error).message ?? text) } catch { /* not JSON */ }
    throw new RouterError(response.status, message.slice(0, 500) || `status ${response.status}`)
  }

  private async json(method: string, path: string, opts?: { body?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<Record<string, unknown>> {
    const response = await this.request(method, path, opts)
    try {
      return record(await response.json())
    } catch (err) {
      throw new RouterError(0, err instanceof Error ? err.message : String(err))
    }
  }

  /** `reload` reads the preset file and the models folder again first. */
  async models(opts: { reload?: boolean; timeoutMs?: number } = {}): Promise<RouterModel[]> {
    const { data } = await this.json('GET', opts.reload ? '/models?reload=1' : '/models', { timeoutMs: opts.timeoutMs ?? 60_000 })
    return (Array.isArray(data) ? data : []).map(toRouterModel).filter((m): m is RouterModel => m !== null)
  }

  async load(model: string): Promise<void> {
    await this.json('POST', '/models/load', { body: { model } })
  }

  /** Unloads a model, or pauses its download. */
  async unload(model: string): Promise<void> {
    await this.json('POST', '/models/unload?wait=1', { body: { model } })
  }

  /** Starts or continues a download. The engine asks Hugging Face for the file list before it answers. */
  async download(model: string, sidecars: string[]): Promise<void> {
    await this.json('POST', '/models', { body: { model, sidecars }, timeoutMs: 60_000 })
  }

  async remove(model: string): Promise<void> {
    await this.json('DELETE', `/models?model=${encodeURIComponent(model)}`, { timeoutMs: 60_000 })
  }

  /** Whether a loaded model is answering a request. No answer counts as busy: a long prompt can keep it from replying. */
  async isBusy(model: string): Promise<boolean> {
    try {
      const response = await this.request('GET', `/slots?autoload=false&model=${encodeURIComponent(model)}`, { timeoutMs: 2000 })
      const slots = await response.json() as unknown
      return Array.isArray(slots) && slots.some((slot) => record(slot).is_processing === true)
    } catch (err) {
      // Not running any more, or an engine without the endpoint.
      return !(err instanceof RouterError && err.status >= 400 && err.status < 502)
    }
  }

  /** Generates `tokens` tokens and returns the engine's own timings. */
  async complete(model: string, prompt: string, tokens: number, signal?: AbortSignal): Promise<Timings> {
    const { timings } = await this.json('POST', '/completion', {
      body: { model, prompt, n_predict: tokens, temperature: 0, ignore_eos: true, cache_prompt: false, stream: false },
      timeoutMs: 15 * 60_000,
      signal,
    })
    const t = record(timings)
    return { promptPerSecond: Number(t.prompt_per_second) || 0, predictedPerSecond: Number(t.predicted_per_second) || 0 }
  }

  /** Follows the engine's events until `signal` aborts; connects again when the stream ends. */
  async follow(onEvent: (event: RouterEvent) => void, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const response = await this.fetchImpl(`${this.origin}/models/sse`, { headers: { authorization: `Bearer ${this.key}` }, signal })
        if (response.ok && response.body) {
          const decoder = new TextDecoder()
          let buffer = ''
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            for (const line of lines) {
              const event = parseEventLine(line)
              if (event) onEvent(event)
            }
          }
        }
      } catch { /* the engine stopped, or the connection timed out */ }
      if (!signal.aborted) await new Promise((r) => { setTimeout(r, 500).unref?.() })
    }
  }
}

export function parseEventLine(line: string): RouterEvent | null {
  if (!line.startsWith('data:')) return null
  try {
    const { model, event, data } = record(JSON.parse(line.slice('data:'.length)))
    return typeof model === 'string' && typeof event === 'string' ? { model, event, data: record(data) } : null
  } catch {
    return null
  }
}

/** Bytes over all files of a `download_progress` event. */
export function downloadBytes(data: Record<string, unknown>): { doneBytes: number; totalBytes: number } {
  // The README shows the files at the top of `data`; build 13663 puts them under `progress`.
  const files = Object.values(record(data.progress ?? data)).map(record)
  const sum = (key: string): number => files.reduce((total, file) => total + (Number(file[key]) || 0), 0)
  return { doneBytes: sum('done'), totalBytes: sum('total') }
}

/** 0–1 over all stages of a `loading` event. */
export function loadFraction(data: Record<string, unknown>): number | undefined {
  const { stages, current, value } = record(data.progress)
  if (!Array.isArray(stages) || stages.length === 0 || typeof value !== 'number') return undefined
  return Math.min(1, (Math.max(0, stages.indexOf(current)) + value) / stages.length)
}
