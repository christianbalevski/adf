/** A llama-server in router mode for tests: answers `fetch`, and its process is an event emitter. */
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { Catalog } from '../../../src/main/local-models/catalog'
import type { LocalModelsError } from '../../../src/main/local-models/contract'
import { PINNED_ENGINE_VERSION } from '../../../src/main/local-models/engine-manifest'
import { createLocalModelsService, type LocalModelsDeps } from '../../../src/main/local-models/service'
import type { CatalogDetail, LocalModelsState } from '../../../src/shared/types/local-models.types'

export const MODEL = 'box/m-GGUF:Q8_0'
export const COMMIT = 'a'.repeat(40)

export class FakeEngine {
  file = ''
  args: string[] = []
  env: NodeJS.ProcessEnv = {}
  /** The process id the next start gets; a real one is never used. */
  pid: number | undefined
  starts = 0
  child: (ChildProcess & EventEmitter) | null = null
  /** For a test that runs two versions. */
  version = ''
  /** Ends every start at once. */
  broken = false
  loaded = new Set<string>()
  loading = new Set<string>()
  busy = new Set<string>()
  downloading = new Set<string>()
  posts: { path: string; body: Record<string, unknown> }[] = []
  refuse: { status: number; message: string } | null = null
  /** Models that do not load. */
  unloadable = new Set<string>()
  /** The answer to a new download waits for it: the engine does not know the download until then. */
  hold: Promise<void> | null = null
  /** Every request that did not go to the engine. */
  outside: string[] = []
  speed: () => number = () => 40
  /** Where the engine first saw each model: it deletes only those from its cache. */
  private sources = new Map<string, 'cache' | 'preset'>()
  private sections = new Map<string, string>()
  private failed = new Set<string>()
  private events: ReadableStreamDefaultController<Uint8Array> | null = null

  constructor(readonly modelsDir: string) {}

  get preset(): string {
    return readFileSync(this.args[this.args.indexOf('--models-preset') + 1], 'utf-8')
  }

  private readSources(): void {
    const cached = (existsSync(this.modelsDir) ? readdirSync(this.modelsDir) : []).filter((name) => name.startsWith('models--'))
      .flatMap((name) => readdirSync(join(this.modelsDir, name, 'snapshots', COMMIT)).map((file) => `${name.slice(8).replace('--', '/')}:${file.slice(2, -5)}`))
    const sections = [...this.preset.matchAll(/^\[(.+)\]$/gm)].map((m) => m[1]).filter((id) => id !== '*')
    for (const id of this.sources.keys()) if (!cached.includes(id) && !sections.includes(id)) this.sources.delete(id)
    for (const id of [...sections, ...cached]) if (!this.sources.has(id)) this.sources.set(id, sections.includes(id) ? 'preset' : 'cache')
    // A loaded model whose part of the file changed is unloaded.
    const texts = new Map([...this.preset.matchAll(/^\[(.+)\]\n((?:.+\n)*)/gm)].map((m) => [m[1], m[2]]))
    for (const id of this.loaded) if (texts.get(id) !== this.sections.get(id)) this.loaded.delete(id)
    this.sections = texts
  }

  spawn = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }): ChildProcess => {
    this.file = file
    this.args = args
    this.env = options.env ?? {}
    this.starts++
    this.sources.clear()
    this.readSources()
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), pid: this.pid, exitCode: null as number | null, signalCode: null,
      kill: () => { this.end(0); return true },
    }) as unknown as ChildProcess & EventEmitter
    this.child = child
    if (this.broken) setTimeout(() => { child.stderr!.push('missing library x\n'); setTimeout(() => this.end(1), 5) }, 1)
    return child
  }

  end(code: number): void {
    const child = this.child
    this.child = null
    this.loaded.clear()
    this.failed.clear()
    this.downloading.clear()
    try { this.events?.close() } catch { /* closed */ }
    this.events = null
    if (child) { Object.assign(child, { exitCode: code }); child.emit('exit', code, null) }
  }

  emit(model: string, event: string, data: object = {}): void {
    this.events?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ model, event, data })}\n\n`))
  }

  /** Puts a downloaded model on disk, as the engine does. */
  store(id = MODEL): void {
    const [repo, quant] = id.split(':')
    const folder = join(this.modelsDir, `models--${repo.replace('/', '--')}`)
    mkdirSync(join(folder, 'refs'), { recursive: true })
    writeFileSync(join(folder, 'refs', 'main'), COMMIT)
    const file = join(folder, 'snapshots', COMMIT, `m-${quant}.gguf`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, Buffer.alloc(100))
  }

  finishDownload(id = MODEL): void {
    this.store(id)
    this.downloading.delete(id)
    this.emit(id, 'download_finished')
  }

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.hostname !== '127.0.0.1') {
      this.outside.push(url.href)
      throw new TypeError('no network in tests')
    }
    if (!this.child || this.broken) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    if (url.pathname === '/health') return Response.json({ status: 'ok' })
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${this.env.LLAMA_API_KEY}`) return Response.json({ error: { message: 'Invalid API Key' } }, { status: 401 })
    if (url.pathname === '/models/sse') return new Response(new ReadableStream<Uint8Array>({ start: (c) => { this.events = c } }))
    if (method !== 'GET') this.posts.push({ path: `${method} ${url.pathname}${method === 'DELETE' ? url.search : ''}`, body })
    if (method !== 'GET' && this.refuse) return Response.json({ error: { message: this.refuse.message } }, { status: this.refuse.status })
    const model = String(body.model ?? url.searchParams.get('model'))
    switch (`${method} ${url.pathname}`) {
      case 'GET /models':
        if (url.searchParams.has('reload')) this.readSources()
        return Response.json({ data: [...[...this.failed].map((id) => ({ id, status: { value: 'unloaded', failed: true, exit_code: 1 } })), ...[...this.loading].map((id) => ({ id, status: { value: 'loading' } })), ...[...new Set([...this.loaded, ...this.downloading])].map((id) => ({ id, status: { value: this.loaded.has(id) ? 'loaded' : 'downloading' }, ...(this.loaded.has(id) && { context_length: 4096 }) }))] })
      case 'GET /slots': return Response.json([{ id: 0, is_processing: this.busy.has(model) }])
      case 'POST /models/load':
        if (this.unloadable.has(model)) {
          this.failed.add(model)
          this.emit(model, 'status_change', { status: 'unloaded', exit_code: 1 })
        } else this.loaded.add(model)
        return Response.json({ success: true })
      case 'POST /models/unload':
        if (!this.loaded.has(model) && !this.downloading.has(model) && !this.sources.has(model)) return Response.json({ error: { message: 'model is not found' } }, { status: 400 })
        if (!this.loaded.delete(model) && !this.downloading.delete(model)) return Response.json({ error: { message: 'model is not running' } }, { status: 400 })
        return Response.json({ success: true })
      case 'POST /models':
        await this.hold
        this.downloading.add(model)
        return Response.json({ success: true })
      case 'DELETE /models':
        if (this.downloading.delete(model)) return Response.json({ success: true })
        if (this.sources.get(model) !== 'cache') return Response.json({ error: { message: `model name=${model} is not removable (not from cache)` } }, { status: 400 })
        rmSync(join(this.modelsDir, `models--${model.split(':')[0].replace('/', '--')}`), { recursive: true })
        return Response.json({ success: true })
      case 'POST /completion': this.loaded.add(model); return Response.json({ timings: { prompt_per_second: 500, predicted_per_second: this.speed() } })
    }
    return Response.json({ error: { message: 'not found' } }, { status: 404 })
  }) as typeof fetch
}

export interface Harness {
  engine: FakeEngine
  service: ReturnType<typeof createLocalModelsService>
  settings: Record<string, unknown>
  state(): Promise<LocalModelsState>
  dir: string
}

export function installFakeEngine(dir: string, version = PINNED_ENGINE_VERSION, previous?: string, loaded?: Record<string, string>): void {
  const root = join(dir, 'local-models', 'engine')
  for (const v of [version, previous]) {
    if (!v) continue
    mkdirSync(join(root, v), { recursive: true })
    writeFileSync(join(root, v, 'llama-server'), '')
  }
  writeFileSync(join(root, 'current.json'), JSON.stringify({ version, previous, loaded }))
}

export function harness(dir: string, deps: Partial<LocalModelsDeps> & { detail?: Partial<CatalogDetail> | LocalModelsError; stored?: object } = {}): Harness {
  const engine = new FakeEngine(join(dir, 'local-models', 'models'))
  const settings: Record<string, unknown> = { localModels: { port: 47000 + Math.floor(Math.random() * 1000), ...deps.stored } }
  const { detail } = deps
  const catalog = {
    tested: async () => ({ entries: [] }),
    search: async () => ({ entries: [] }),
    detail: async (repo: string) => {
      if (detail instanceof Error) throw detail
      return { repo, gated: false, sidecars: [], files: [{ model: MODEL, quant: 'Q8_0', sizeBytes: 100 }], ...detail }
    },
    facts: async () => ({ contextLength: 8192, kvWidth: 100 }),
  } as unknown as Catalog
  const service = createLocalModelsService({
    userDataDir: dir,
    homeDir: join(dir, 'home'),
    settings: { get: (key) => settings[key], set: (key, value) => { settings[key] = value } },
    token: { get: () => undefined, set: () => {}, delete: () => {} },
    fetch: engine.fetch,
    spawn: engine.spawn as LocalModelsDeps['spawn'],
    run: async (_file, args) => ({ code: 0, stdout: args[0] === '--list-devices' ? 'Available devices:\n  MTL0: Apple M3 Max (49152 MiB, 49152 MiB free)\n' : '', stderr: '' }),
    system: { platform: 'darwin', arch: 'arm64', cpu: 'Apple M3 Max', cores: 16, ramBytes: 64 * 1024 ** 3 },
    freeDisk: async () => 100e9,
    catalog,
    ...deps,
  })
  return { engine, service, settings, dir, state: () => service.call('state', undefined as never) }
}

export function keyFile(dir: string): string {
  const path = join(dir, 'local-models', 'engine-key')
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}
