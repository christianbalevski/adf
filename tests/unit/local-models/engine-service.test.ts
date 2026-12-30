import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalModelsError } from '../../../src/main/local-models/contract'
import { engineEnv } from '../../../src/main/local-models/engine-process'
import { PINNED_ENGINE_VERSION } from '../../../src/main/local-models/engine-manifest'
import { harness, installFakeEngine, keyFile, MODEL, type Harness } from './engine-fixture'

let dir: string
let h: Harness
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'adf-local-models-')) })
afterEach(async () => {
  await h?.service.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function start(opts: Parameters<typeof harness>[1] = {}, models = [MODEL]): Harness {
  installFakeEngine(dir)
  h = harness(dir, opts)
  for (const model of models) h.engine.store(model)
  return h
}

describe('requests', () => {
  it('share one start on loopback with the stored key', async () => {
    const { service, engine } = start()
    const [a, b] = await Promise.all([service.ensureReady(MODEL), service.ensureReady(MODEL)])
    expect(engine.starts).toBe(1)
    expect(a).toEqual(b)
    expect(a.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(a.apiKey).toBe(keyFile(dir))
    expect(engine.args.slice(0, 2)).toEqual(['--host', '127.0.0.1'])
    expect(engine.args.join(' ')).not.toContain(a.apiKey)
    expect(engine.env).toMatchObject({ LLAMA_API_KEY: a.apiKey, LLAMA_CACHE: engine.modelsDir })
    expect(engine.preset).toContain(`[${MODEL}]\nctx-size = 8192\n`)
    expect(service.contextLimit(MODEL)).toBe(8192)
    expect(await service.installedModels()).toEqual([MODEL])
  })

  it('say what is missing', async () => {
    h = harness(dir)
    await expect(h.service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'model_not_installed', message: expect.stringContaining(`adf models download ${MODEL}`) })
    h.engine.store()
    await new Promise((r) => setTimeout(r, 10))
    await h.service.close()
    h = harness(dir)
    await expect(h.service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'engine_not_installed' })
    await expect(h.service.ensureReady(MODEL.toLowerCase())).rejects.toMatchObject({ code: 'model_not_found', message: expect.stringContaining(MODEL) })
    h.settings.localModels = { enabled: false }
    await expect(h.service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'disabled' })
    expect(await h.service.installedModels()).toEqual([])
  })

  it('are refused where llama.cpp has no build', async () => {
    h = harness(dir, { system: { platform: 'darwin', arch: 'x64', cpu: '', cores: 4, ramBytes: 8e9 } })
    await expect(h.service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'unsupported_platform' })
    expect((await h.state()).engine.status).toBe('unsupported')
  })

  it('stop waiting when they are aborted', async () => {
    const { service } = start()
    const abort = new AbortController()
    const waiting = service.ensureReady(MODEL, abort.signal)
    abort.abort(new Error('stopped'))
    await expect(waiting).rejects.toThrow('stopped')
  })

  it('use another port when the configured one is in use', async () => {
    const server: Server = createServer()
    const port = await new Promise<number>((r) => { server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)) })
    const { service } = start({ stored: { port } })
    const { origin } = await service.ensureReady(MODEL)
    expect(origin).not.toContain(`:${port}`)
    expect((await h.state()).engine).toMatchObject({ status: 'running', portTaken: true, url: `${origin}/v1` })
    await new Promise((r) => { server.close(r) })
  })
})

describe('crashes', () => {
  it('are shown, and the next request starts the engine again', async () => {
    const { service, engine } = start()
    await service.ensureReady(MODEL)
    engine.child!.stderr!.push('ggml_metal: out of memory\n')
    await new Promise((r) => setTimeout(r, 10))
    engine.end(134)
    expect((await h.state()).engine).toMatchObject({ status: 'failed', error: expect.stringMatching(/ended with code 134.*out of memory/) })
    await service.ensureReady(MODEL)
    expect((await h.state()).engine).toMatchObject({ status: 'running' })
    engine.end(134)
    await expect(service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'engine_failed', message: expect.stringMatching(/2 times in a row and starts again in 2 s/) })
    await service.call('engine.start', undefined as never)
    expect(engine.starts).toBe(3)
  })

  it('of a new engine version bring back the one before', async () => {
    installFakeEngine(dir, 'b99999', 'b13663')
    const files: string[] = []
    h = harness(dir, {
      spawn: ((file: string, args: string[], options: object) => {
        files.push(file)
        h.engine.broken = file.includes('b99999')
        return h.engine.spawn(file, args, options)
      }) as never,
    })
    h.engine.store()
    await h.service.ensureReady(MODEL)
    expect((await h.state()).engine).toMatchObject({ status: 'running', version: 'b13663', error: expect.stringMatching(/b99999 did not start.*missing library x/) })
    expect(files).toEqual([expect.stringContaining('b99999'), expect.stringContaining('b13663')])
  })
})

describe('environment and log', () => {
  it('keep settings of the owner\'s shell and secrets out', async () => {
    expect(engineEnv({ PATH: '/bin', LLAMA_ARG_HOST: '0.0.0.0', llama_cache: '/x', HF_TOKEN: 'hf_x', HF_ENDPOINT: 'https://mirror.example.com' }, { LLAMA_CACHE: '/m' }))
      .toEqual({ PATH: '/bin', HF_ENDPOINT: 'https://mirror.example.com', LLAMA_CACHE: '/m' })
    const token = `hf_${'a'.repeat(34)}`
    const { service, engine } = start({ token: { get: () => token, set: () => {}, delete: () => {} } })
    const { apiKey } = await service.ensureReady(MODEL)
    expect(engine.env.HF_TOKEN).toBe(token)
    engine.child!.stdout!.push(`key ${apiKey} token ${token}\n`)
    await new Promise((r) => setTimeout(r, 10))
    expect(await service.call('engine.log', undefined as never)).toEqual({ lines: ['key [key] token [key]'] })
  })
})

describe('changed settings', () => {
  it('wait for a running request, and show it', async () => {
    const { service, engine } = start()
    await service.ensureReady(MODEL)
    engine.loaded.add(MODEL)
    engine.busy.add(MODEL)
    const before = engine.preset
    let state = await service.call('model.options', { model: MODEL, options: { context: 2048 } })
    expect(state.engine).toMatchObject({ pending: true })
    expect(state.engine.error).toBeUndefined()
    expect(state.models[0]).toMatchObject({ context: 4096, options: { context: 2048 } })
    expect(engine.preset).toBe(before)
    engine.busy.clear()
    await vi.waitFor(async () => expect((await h.state()).engine.pending).toBeUndefined(), { timeout: 5000 })
    expect(engine.preset).toContain('ctx-size = 2048')
    expect(engine.starts).toBe(1)
    engine.loaded.clear()
    state = await vi.waitFor(async () => { const s = await h.state(); expect(s.models[0].context).toBe(2048); return s }, { timeout: 3000 })
  })

  it('of one model do not reach the engine when another is deleted', async () => {
    const other = 'box/a-GGUF:Q8_0'
    const { service, engine } = start({}, [MODEL, other])
    await service.call('model.load', { model: MODEL })
    engine.busy.add(MODEL)
    expect((await service.call('model.options', { model: MODEL, options: { context: 2048 } })).engine.pending).toBe(true)
    const state = await service.call('model.delete', { model: other })
    expect(state.models).toMatchObject([{ id: MODEL, status: 'loaded' }])
    expect(engine.preset).not.toContain('2048')
    engine.busy.clear()
    await vi.waitFor(() => expect(engine.preset).toContain('ctx-size = 2048'), { timeout: 5000 })
    expect(engine.preset).not.toContain(other)
  })

  it('that are saved at the same time all stay', async () => {
    const { service, settings } = start()
    await Promise.all([service.call('settings.update', { folders: [dir] }), service.call('settings.update', { parallel: 2 }), service.call('model.options', { model: MODEL, options: { context: 2048 } })])
    expect(settings.localModels).toMatchObject({ folders: [dir], parallel: 2, models: { [MODEL]: { context: 2048 } } })
  })

  it('with a value that cannot be used lose only that, and say so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { settings } = start({ stored: { models: { [MODEL]: { context: 2048, kvCache: 'q2', advanced: [{ key: 'host', value: '0.0.0.0' }, { key: 'temp', value: '0.5' }] } } } })
    const [model] = (await h.state()).models
    expect(model).toMatchObject({ status: 'unloaded', options: { context: 2048, advanced: [{ key: 'temp', value: '0.5' }] }, error: expect.stringMatching(/ignored\. KV cache must be .*host/) })
    await h.state()
    expect(warn.mock.calls.filter(([text]) => String(text).includes('KV cache must be'))).toHaveLength(1)
    warn.mockRestore()
    expect(settings.localModels).toMatchObject({ models: { [MODEL]: { kvCache: 'q2' } } })
  })

  it('restart the engine only when they must', async () => {
    const { service, engine } = start()
    await service.call('engine.start', undefined as never)
    await service.call('settings.update', { idleMinutes: 5 })
    expect(engine.starts).toBe(1)
    expect(engine.preset).toContain('sleep-idle-seconds = 300')
    await service.call('settings.update', { maxLoaded: 2 })
    expect(engine.starts).toBe(2)
    expect(engine.args).toContain('--models-memory-margin')
    const state = await service.call('settings.update', { enabled: false })
    expect(state.engine.status).toBe('stopped')
    expect(engine.child).toBeNull()
  })

  it('are checked', async () => {
    const { service } = start()
    for (const change of [{ port: 0 }, { parallel: 1.5 }, { device: 'tpu' }, { folders: ['relative'] }, { folders: [join(dir, 'none')] }, { modelsDir: 'x' }, { colour: 1 }]) {
      await expect(service.call('settings.update', change as never)).rejects.toMatchObject({ code: 'bad_request' })
    }
    await expect(service.call('model.options', { model: MODEL, options: { advanced: [{ key: 'host', value: '0.0.0.0' }] } })).rejects.toMatchObject({ code: 'bad_option' })
    await expect(service.call('token.set', { token: 'nope' })).rejects.toMatchObject({ code: 'bad_request' })
  })
})

describe('downloads', () => {
  const until = (test: (s: Awaited<ReturnType<Harness['state']>>) => void) => vi.waitFor(async () => { const s = await h.state(); test(s); return s }, { timeout: 5000 })

  it('show progress, pause, continue and finish', async () => {
    const { service, engine } = start({ detail: { sidecars: ['mmproj', 'eagle3', 'mtp'] } }, [])
    await service.call('model.download', { model: 'box/m-GGUF:q8_0' })
    // One draft head at most.
    expect(engine.posts).toEqual([{ path: 'POST /models', body: { model: MODEL, sidecars: ['mmproj', 'mtp'] } }])
    engine.emit(MODEL, 'download_progress', { progress: { 'https://x/1': { done: 40, total: 100 } } })
    await until((s) => expect(s.models).toMatchObject([{ id: MODEL, status: 'downloading', progress: { doneBytes: 40, totalBytes: 100 } }]))
    mkdirSync(engine.modelsDir, { recursive: true })
    const partial = join(engine.modelsDir, 'blob.downloadInProgress')
    writeFileSync(partial, Buffer.alloc(40))
    writeFileSync(join(engine.modelsDir, 'unfinished-downloads.json'), JSON.stringify({ downloads: [{ model: MODEL, partials: [{ path: partial }] }] }))
    const paused = await service.call('model.pause', { model: MODEL })
    expect(paused.models).toMatchObject([{ status: 'paused', progress: { doneBytes: 40, totalBytes: 100 } }])
    await expect(service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'model_not_installed', message: expect.stringMatching(/not downloaded completely/) })
    await service.call('model.download', { model: MODEL })
    rmSync(join(engine.modelsDir, 'unfinished-downloads.json'))
    engine.finishDownload()
    await until((s) => expect(s.models).toMatchObject([{ id: MODEL, status: 'unloaded', sizeBytes: 100 }]))
    await vi.waitFor(() => expect(engine.preset).toContain(`[${MODEL}]`))
  })

  it('stop with a reason when a licence is missing or the disk is full', async () => {
    start({ detail: { gated: true } }, [])
    await expect(h.service.call('model.download', { model: MODEL })).rejects.toMatchObject({ code: 'gated', message: expect.stringMatching(/huggingface\.co\/box\/m-GGUF, then add a Hugging Face token/) })
    expect((await h.state()).models).toEqual([])
    await h.service.close()
    start({ freeDisk: async () => 1000 }, [])
    await expect(h.service.call('model.download', { model: MODEL })).rejects.toMatchObject({ code: 'not_enough_disk' })
    await h.service.close()
    start({ detail: new LocalModelsError('model_not_found', 'There is no such repository.') }, [])
    await expect(h.service.call('model.download', { model: MODEL })).rejects.toMatchObject({ code: 'model_not_found' })
    await expect(h.service.call('model.download', { model: 'x]\n[y' })).rejects.toMatchObject({ code: 'bad_request' })
  })

  it.each([
    ['paused', 'model.pause', `POST /models/unload`], ['deleted', 'model.delete', `DELETE /models?model=${encodeURIComponent(MODEL)}`],
  ] as const)('that are %s before the engine knows them do not go on unseen', async (_name, op, request) => {
    const { service, engine } = start({}, [])
    let answer: () => void = () => {}
    engine.hold = new Promise((r) => { answer = r })
    const download = service.call('model.download', { model: MODEL })
    await vi.waitFor(() => expect(engine.posts).toHaveLength(1))
    expect((await service.call(op, { model: MODEL })).models).toEqual([])
    answer()
    await download
    expect(engine.downloading.size).toBe(0)
    expect(engine.posts.at(-1)?.path).toBe(request)
    expect((await h.state()).models).toEqual([])
  })

  it('go on when they were paused and continued before the engine knew them', async () => {
    const { service, engine } = start({}, [])
    let answer: () => void = () => {}
    engine.hold = new Promise((r) => { answer = r })
    const first = service.call('model.download', { model: MODEL })
    await vi.waitFor(() => expect(engine.posts).toHaveLength(1))
    await service.call('model.pause', { model: MODEL })
    const second = service.call('model.download', { model: MODEL })
    await vi.waitFor(() => expect(engine.posts).toHaveLength(2))
    answer()
    await Promise.all([first, second])
    expect(engine.downloading).toEqual(new Set([MODEL]))
    expect((await h.state()).models).toMatchObject([{ status: 'downloading' }])
  })

  it('need a repository with files', async () => {
    const { service, engine } = start({ detail: { files: [] } }, [])
    await expect(service.call('model.download', { model: MODEL })).rejects.toMatchObject({ code: 'model_not_found', message: expect.stringMatching(/has no model/) })
    expect(engine.posts).toEqual([])
    expect((await h.state()).models).toEqual([])
  })

  it('that fail later can continue', async () => {
    const { service, engine } = start({}, [])
    await service.call('model.download', { model: MODEL })
    engine.child!.stderr!.push(`E download failed for model name=${MODEL}: Download 'x' failed with status code: 403\n`)
    await new Promise((r) => setTimeout(r, 10))
    engine.emit(MODEL, 'download_failed', {})
    await until((s) => expect(s.models).toMatchObject([{ status: 'paused', error: expect.stringMatching(/accepted licence/) }]))
    await service.call('model.download', { model: MODEL })
    expect((await h.state()).models[0]).toMatchObject({ status: 'downloading' })
  })

  it('stay in the list while the engine still reads the repository', async () => {
    const { service, engine } = start({}, [])
    let answer = (): void => {}
    engine.hold = new Promise((r) => { answer = r })
    const downloading = service.call('model.download', { model: MODEL })
    await vi.waitFor(() => expect(engine.posts).toHaveLength(1))
    await h.state()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 15_000)
    try {
      await h.state()
      expect((await h.state()).models).toMatchObject([{ id: MODEL, status: 'downloading' }])
      answer()
      await downloading
      expect((await h.state()).models).toMatchObject([{ id: MODEL, status: 'downloading' }])
    } finally {
      clock.mockRestore()
    }
    expect(engine.posts.map((post) => post.path)).toEqual(['POST /models'])
  })

  it('stop with the reason when a restart fails, and can continue', async () => {
    const { service, engine } = start({}, [])
    await service.call('model.download', { model: MODEL })
    engine.broken = true
    await service.call('settings.update', { maxLoaded: 3 }).catch(() => {})
    await vi.waitFor(async () => expect((await h.state()).models).toMatchObject([{ id: MODEL, error: expect.stringContaining('missing library x') }]))
    engine.broken = false
    await service.call('engine.start', undefined as never)
    expect((await service.call('model.download', { model: MODEL })).models).toMatchObject([{ id: MODEL, status: 'downloading' }])
  })

  it('go on after a restart for a new setting', async () => {
    const { service, engine } = start({}, [])
    await service.call('model.download', { model: MODEL })
    await service.call('settings.update', { maxLoaded: 3 })
    await vi.waitFor(() => expect(engine.posts.filter((p) => p.path === 'POST /models')).toHaveLength(2))
    expect(engine.starts).toBe(2)
    expect((await h.state()).models[0].status).toBe('downloading')
  })
})

describe('models', () => {
  it('can be deleted right after their download', async () => {
    const { service, engine } = start({}, [])
    await service.call('model.download', { model: MODEL })
    engine.finishDownload()
    await vi.waitFor(() => expect(engine.preset).toContain(`[${MODEL}]`))
    expect((await service.call('model.delete', { model: MODEL })).models).toEqual([])
  })

  it('are not deleted while the engine still uses the folder before', async () => {
    const { service, engine } = start()
    await service.ensureReady(MODEL)
    engine.loaded.add(MODEL)
    engine.busy.add(MODEL)
    const next = join(dir, 'next')
    cpSync(engine.modelsDir, next, { recursive: true })
    await service.call('settings.update', { modelsDir: next })
    await expect(service.call('model.delete', { model: MODEL })).rejects.toMatchObject({ code: 'engine_busy', message: expect.stringContaining(next) })
    expect(readdirSync(engine.modelsDir)).toContain('models--box--m-GGUF')
    engine.busy.clear()
  })

  it('are deleted from the preset first, then by the engine', async () => {
    const { service, engine } = start()
    await service.call('model.options', { model: MODEL, options: { context: 2048 } })
    await service.call('engine.start', undefined as never)
    const state = await service.call('model.delete', { model: MODEL })
    expect(engine.preset).not.toContain(MODEL)
    expect(engine.posts.at(-1)?.path).toBe(`DELETE /models?model=${encodeURIComponent(MODEL)}`)
    expect(state.models).toEqual([])
    expect(state.settings.models).toEqual({})
    await expect(service.call('model.delete', { model: MODEL })).rejects.toMatchObject({ code: 'model_not_found' })
  })

  it.each([
    ['off', () => { installFakeEngine(dir); h = harness(dir, { stored: { enabled: false } }) }],
    ['missing', () => { h = harness(dir) }],
    ['broken', () => { installFakeEngine(dir); h = harness(dir); h.engine.broken = true }],
  ])('are deleted with the engine %s', async (_name, prepare) => {
    prepare()
    h.engine.store()
    expect((await h.service.call('model.delete', { model: MODEL })).models).toEqual([])
    expect(readdirSync(h.engine.modelsDir)).toEqual([])
    expect(h.engine.starts).toBe(0)
  })

  it('show how far a prompt is read', async () => {
    const { service } = start()
    service.recordPrompt(MODEL, 0.25)
    expect((await h.state()).models[0].promptProgress).toBe(0.25)
    service.recordPrompt(MODEL, undefined)
    expect((await h.state()).models[0].promptProgress).toBeUndefined()
  })

  it('in a folder of the owner load from there and are not deleted', async () => {
    const folder = join(dir, 'lm', 'pub', 'repo')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'a-Q8_0.gguf'), 'x')
    const { service, engine } = start({ stored: { folders: [join(dir, 'lm')] } }, [])
    const id = 'pub/repo/a-Q8_0'
    await service.call('model.load', { model: id })
    expect(engine.preset).toContain(`[${id}]\nmodel = ${join(folder, 'a-Q8_0.gguf')}\n`)
    expect((await h.state()).models).toMatchObject([{ id, source: 'folder', status: 'loaded' }])
    await expect(service.call('model.delete', { model: id })).rejects.toMatchObject({ code: 'not_deletable' })
    expect((await service.call('model.unload', { model: id })).models[0].status).toBe('unloaded')
  })

  it('are measured with and without their draft head', async () => {
    const folder = join(dir, 'lm', 'pub', 'repo')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'a-Q8_0.gguf'), 'x')
    writeFileSync(join(folder, 'mtp-a-Q8_0.gguf'), 'x')
    const { service, engine } = start({ stored: { folders: [join(dir, 'lm')] } }, [])
    engine.speed = () => (engine.preset.includes('spec-type = draft-mtp') ? 60 : 40)
    const model = 'pub/repo/a-Q8_0'
    expect(await service.call('model.benchmark', { model })).toEqual({ model, promptPerSecond: 500, tokensPerSecond: 60, withoutSpeculative: 40 })
    await vi.waitFor(() => expect(engine.preset).toContain('spec-type = draft-mtp'), { timeout: 5000 })
    expect((await h.state()).models[0].tokensPerSecond).toBe(60)
  })
})

describe('onInstalled', () => {
  it('follows what is installed without anybody asking for the state', async () => {
    const second = 'box/a-GGUF:Q8_0'
    const folder = join(dir, 'lm', 'pub', 'repo')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'a-Q8_0.gguf'), 'x')
    const seen: string[][] = []
    // It throws every time: the service goes on.
    const { service, engine } = start({ onInstalled: (ids) => { seen.push(ids); throw new Error('no') } })
    await vi.waitFor(() => expect(seen).toEqual([[MODEL]]))
    await service.call('model.download', { model: second })
    engine.finishDownload(second)
    await vi.waitFor(() => expect(seen.at(-1)).toEqual([second, MODEL]))
    await service.call('settings.update', { folders: [join(dir, 'lm')] })
    expect(seen.at(-1)).toEqual([second, MODEL, 'pub/repo/a-Q8_0'])
    await service.call('settings.update', { folders: [] })
    await service.call('model.delete', { model: second })
    expect(seen.at(-1)).toEqual([MODEL])
    await service.call('settings.update', { modelsDir: join(dir, 'other') })
    expect(seen.at(-1)).toEqual([])
    expect(seen).toHaveLength(6)
  })
})

describe('turning local models on again', () => {
  it('reports the models once more: nobody took them while it was off', async () => {
    const seen: string[][] = []
    const { service } = start({ stored: { enabled: false }, onInstalled: (ids) => seen.push(ids) })
    await h.state()
    expect(seen).toEqual([[MODEL]])
    await service.call('settings.update', { enabled: true })
    expect(seen).toEqual([[MODEL], [MODEL]])
  })
})

describe('state', () => {
  it('sends nothing to the internet', async () => {
    const tested = 'LiquidAI/LFM2.5-1.2B-Instruct-GGUF:Q8_0'
    // The real catalog, over a fetch that notes every address.
    h = harness(dir, { catalog: undefined })
    h.engine.store(tested)
    writeFileSync(join(h.engine.modelsDir, 'unfinished-downloads.json'), JSON.stringify({ downloads: [{ model: 'box/x-GGUF:Q8_0', partials: [] }] }))
    const settle = () => new Promise((r) => setTimeout(r, 50))
    const models = [{ id: tested, tested: true }, { id: 'box/x-GGUF:Q8_0', status: 'paused' }]
    expect((await h.state()).models).toMatchObject(models)
    await settle()
    const { outside } = h.engine
    await h.service.close()

    installFakeEngine(dir)
    h = harness(dir, { catalog: undefined })
    await h.service.call('engine.start', undefined as never)
    expect((await h.state()).models).toMatchObject(models)
    await settle()
    expect((await h.state()).engine.status).toBe('running')
    expect([...outside, ...h.engine.outside]).toEqual([])
  })
})

describe('a GPU list that cannot be read', () => {
  it.each([['fails', { code: 1, stdout: '' }], ['is empty', { code: 0, stdout: 'Available devices:\n  (none)\n' }]])('never moves a Mac to the CPU when it %s, and is read again', async (_name, first) => {
    let answer = first
    const now = vi.spyOn(Date, 'now')
    const { service, engine } = start({ run: async (_file, args) => ({ stderr: '', ...(args[0] === '--list-devices' ? answer : { code: 0, stdout: '' }) }) })
    await service.ensureReady(MODEL)
    expect(engine.preset).not.toContain('device =')
    expect(await h.state()).toMatchObject({ hardware: { backend: 'metal' }, engine: { status: 'running', error: expect.stringMatching(/did not find the GPU/) } })
    answer = { code: 0, stdout: 'Available devices:\n  MTL0: Apple M3 Max (49152 MiB, 49152 MiB free)\n' }
    const later = Date.now() + 61_000
    now.mockImplementation(() => later)
    await h.state()
    await vi.waitFor(async () => expect(await h.state()).toMatchObject({ hardware: { gpus: [{ device: 'MTL0' }] } }))
    expect((await h.state()).engine.error).toBeUndefined()
    now.mockRestore()
  })

  it('is shown on other computers too', async () => {
    const { service, engine } = start({ system: { platform: 'linux', arch: 'x64', cpu: '', cores: 8, ramBytes: 32e9 }, run: async () => ({ code: null, stdout: '', stderr: '' }) })
    await service.ensureReady(MODEL)
    expect(engine.preset).toContain('device = none')
    expect((await h.state()).engine.error).toMatch(/could not list the GPUs/)
  })
})

describe('the token', () => {
  it('stays with the engine when its store locks', async () => {
    const token = `hf_${'a'.repeat(34)}`
    let get: () => string | null = () => token
    const { service, engine } = start({ token: { get: () => get(), set: () => {}, delete: () => {} } })
    await service.ensureReady(MODEL)
    for (const [idleMinutes, locked] of [[5, () => null], [6, () => { throw new Error('locked') }]] as const) {
      get = locked
      await service.call('settings.update', { idleMinutes })
      expect(engine.preset).toContain(`sleep-idle-seconds = ${idleMinutes * 60}`)
    }
    expect(engine.starts).toBe(1)
    expect((await h.state()).hasHfToken).toBe(true)
    const state = await service.call('token.set', { token: '' })
    expect(state.hasHfToken).toBe(false)
    await vi.waitFor(() => expect(engine.starts).toBe(2), { timeout: 5000 })
  })
})

describe('the memory limit', () => {
  const [A, B, C] = ['box/a-GGUF:Q8_0', 'box/b-GGUF:Q8_0', 'box/c-GGUF:Q8_0']
  const unloads = () => h.engine.posts.filter((post) => post.path === 'POST /models/unload').map((post) => post.body.model)
  /** Each model takes about 1.5 GB. */
  const limited = (memoryLimitGb: number, deps: Parameters<typeof harness>[1] = {}) => start({ stored: { memoryLimitGb, maxLoaded: 4 }, ...deps }, [A, B, C])
  const waits = async (model: string) => (await h.state()).models.find((m) => m.id === model)?.waitsForMemory === true
  /** A model handed over counts as in use for a moment. */
  const later = () => new Promise((r) => setTimeout(r, 1600))

  it('makes the idle model leave that was unused for longest', async () => {
    const { service } = limited(4)
    for (const model of [A, B, A]) await service.call('model.load', { model })
    expect(unloads()).toEqual([])
    const state = await service.call('model.load', { model: C })
    expect(unloads()).toEqual([B])
    expect(state.models.filter((m) => m.status === 'loaded').map((m) => m.id)).toEqual([A, C])
    expect(state.hardware).toMatchObject({ limitBytes: 4 * 1024 ** 3, usableBytes: 4 * 1024 ** 3, maxBytes: 49152 * 1024 ** 2 })
    expect(h.engine.preset).toContain('cache-ram = 256')
  })

  it('counts the time without use from the end of an answer', async () => {
    const { service } = limited(4)
    for (const model of [A, B]) await service.call('model.load', { model })
    service.recordSpeed(A, 40)
    await service.call('model.load', { model: C })
    expect(unloads()).toEqual([B])
  })

  it('unloads nothing when the idle models do not free enough', async () => {
    const { service, engine } = limited(4)
    for (const model of [A, B]) await service.call('model.load', { model })
    engine.busy.add(A)
    // C needs more with this context than A leaves.
    await service.call('model.options', { model: C, options: { advanced: [{ key: 'cache-ram', value: '2048' }] } })
    await expect(service.call('model.load', { model: C })).rejects.toMatchObject({ code: 'engine_busy' })
    expect(unloads()).toEqual([])
  })

  it('keeps a model that has just loaded for a request', async () => {
    const { service, engine } = limited(2)
    await service.ensureReady(A)
    await later()
    engine.loaded.add(A)
    engine.emit(A, 'status_change', { status: 'loaded' })
    await new Promise((r) => setTimeout(r, 50))
    await expect(service.call('model.load', { model: B })).rejects.toMatchObject({ code: 'engine_busy' })
    expect(unloads()).toEqual([])
    await later()
    await service.call('model.load', { model: B })
    expect(unloads()).toEqual([A])
  }, 15_000)

  it('does not count a load a second time when the state is read later', async () => {
    const { service, engine } = limited(2)
    await service.ensureReady(A)
    engine.loading.add(A)
    await vi.waitFor(async () => expect((await h.state()).models.find((m) => m.id === A)?.status).toBe('loading'), { timeout: 5000 })
    engine.loading.clear()
    engine.loaded.add(A)
    engine.emit(A, 'status_change', { status: 'loaded' })
    await later()
    await service.call('model.load', { model: B })
    expect(unloads()).toEqual([A])
  }, 15_000)

  it('unloads the idle models when the limit gets lower than what a busy one takes', async () => {
    const { service, engine } = limited(4)
    for (const model of [A, B]) await service.call('model.load', { model })
    engine.busy.add(A)
    await service.call('settings.update', { memoryLimitGb: 1 })
    await vi.waitFor(() => expect(unloads()).toEqual([B]), { timeout: 3000 })
  })

  it('leaves the number of models alone without a limit', async () => {
    const { service } = limited(0)
    for (const model of [A, B, C]) await service.call('model.load', { model })
    expect(unloads()).toEqual([])
    expect((await h.state()).hardware.limitBytes).toBeUndefined()
  })

  it('never cuts off an answer: agents take turns, and a person is told', async () => {
    const { service, engine } = limited(2)
    await service.call('model.load', { model: A })
    engine.busy.add(A)
    await expect(service.call('model.load', { model: B })).rejects.toMatchObject({ code: 'engine_busy', message: expect.stringContaining('memory limit of 2 GB') })
    const order: string[] = []
    const second = service.ensureReady(B).then(() => { order.push(B); engine.loaded.add(B) })
    await vi.waitFor(async () => expect(await waits(B)).toBe(true), { timeout: 3000 })
    // The model in use gets no new request in front of the one that waits.
    const third = service.ensureReady(A).then(() => { order.push(A) })
    await later()
    expect([order, unloads()]).toEqual([[], []])
    engine.busy.clear()
    await second
    await third
    expect([order, unloads()]).toEqual([[B, A], [A, B]])
    expect(await waits(A) || await waits(B)).toBe(false)
  }, 15_000)

  it('is not waited for after an abort', async () => {
    const { service, engine } = limited(2)
    await service.call('model.load', { model: A })
    engine.busy.add(A)
    const abort = new AbortController()
    const waiting = service.ensureReady(B, abort.signal)
    await vi.waitFor(async () => expect(await waits(B)).toBe(true), { timeout: 3000 })
    abort.abort(new Error('stopped'))
    await expect(waiting).rejects.toThrow('stopped')
    await vi.waitFor(async () => expect(await waits(B)).toBe(false), { timeout: 3000 })
    await service.ensureReady(A)
  })

  it('refuses a model that needs more by itself, and a limit above the machine', async () => {
    const { service, engine } = limited(1)
    await expect(service.ensureReady(A)).rejects.toMatchObject({ code: 'model_load_failed', message: expect.stringMatching(/needs about 1\.5 GB with its context, and the memory limit is 1 GB/) })
    expect(engine.loaded.size).toBe(0)
    await expect(service.call('settings.update', { memoryLimitGb: 49 })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('from 1 to 48 GB') })
  })

  it('counts what the system measures when that is more', async () => {
    const run = async (file: string, args: string[]) => ({
      code: 0, stderr: '',
      stdout: args[0] === '--list-devices' ? 'Available devices:\n  MTL0: Apple M3 Max (49152 MiB, 49152 MiB free)\n'
        : file === '/bin/ps' ? `${3 * 1024 ** 2} ${h.engine.file} --port 5 --alias ${A} --cache-ram 256\n` : '',
    })
    const { service } = limited(4, { run })
    await service.call('engine.start', undefined as never)
    const state = await service.call('model.load', { model: A })
    expect(state.models[0]).toMatchObject({ id: A, memoryBytes: 3 * 1024 ** 3 })
    await service.call('model.load', { model: B })
    expect(unloads()).toEqual([A])
  })
})

describe('stopping', () => {
  it('ends a start that hangs, without going back to an older version', async () => {
    installFakeEngine(dir, 'b99999', 'b13663')
    h = harness(dir, { fetch: (async () => { throw new TypeError('fetch failed') }) as never })
    h.engine.store()
    const { service, engine } = h
    const asked = service.ensureReady(MODEL).catch((err: unknown) => err)
    const queued = service.ensureReady(MODEL).catch((err: unknown) => err)
    await vi.waitFor(() => expect(engine.starts).toBe(1))
    const { engine: after } = await service.call('engine.stop', undefined as never)
    expect(after).toMatchObject({ status: 'stopped', version: 'b99999' })
    expect(await asked).toMatchObject({ code: 'engine_failed' })
    expect(await queued).toMatchObject({ code: 'engine_failed' })
    expect(engine.starts).toBe(1)
    expect(engine.child).toBeNull()
  })
})

describe('the key', () => {
  it('is the same for everybody who asks first', async () => {
    const { service } = start()
    const [ready, shown] = await Promise.all([service.ensureReady(MODEL), service.call('engine.key', undefined as never)])
    expect(shown.key).toBe(ready.apiKey)
    expect(shown.key).toBe(keyFile(dir))
  })
})

describe('shutdown', () => {
  it('or a crash at the end of a start leaves no event stream behind', async () => {
    let reloads = 0
    let streams = 0
    installFakeEngine(dir)
    h = harness(dir, {
      fetch: (async (url: string, init?: RequestInit) => {
        if (url.endsWith('/models/sse')) streams++
        const response = await h.engine.fetch(url, init)
        if (url.endsWith('?reload=1') && ++reloads === 2) h.engine.end(1)
        return response
      }) as never,
    })
    h.engine.store()
    await expect(h.service.ensureReady(MODEL)).rejects.toMatchObject({ code: 'engine_failed' })
    await new Promise((r) => setTimeout(r, 700))
    expect(streams).toBe(0)
    expect((await h.state()).engine).toMatchObject({ status: 'failed', error: expect.stringMatching(/ended with code 1/) })
  })

  it('during a download ends the engine and its pid file, and the next start can continue', async () => {
    const { service, engine } = start({}, [])
    engine.pid = 2 ** 30
    await service.call('model.download', { model: MODEL })
    const pidFile = join(dir, 'local-models', 'engine.pid.json')
    expect(existsSync(pidFile)).toBe(true)
    const partial = join(engine.modelsDir, 'blob.downloadInProgress')
    writeFileSync(partial, Buffer.alloc(40))
    writeFileSync(join(engine.modelsDir, 'unfinished-downloads.json'), JSON.stringify({ downloads: [{ model: MODEL, partials: [{ path: partial }] }] }))
    await service.close()
    expect(engine.child).toBeNull()
    expect(existsSync(pidFile)).toBe(false)
    await expect(service.ensureReady(MODEL)).rejects.toThrow()

    h = harness(dir)
    // The full size is known again when it continues: the state asks nobody for it.
    expect((await h.state()).models).toMatchObject([{ status: 'paused', progress: { doneBytes: 40, totalBytes: 0 } }])
    expect((await h.service.call('model.download', { model: MODEL })).models[0].status).toBe('downloading')
  })

  it('during an engine install stops it and leaves no files', async () => {
    let asked: () => void = () => {}
    const asking = new Promise<void>((r) => { asked = r })
    h = harness(dir, {
      // Hangs until it is aborted.
      fetch: (async (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error))
        asked()
      })) as never,
    })
    const { engine } = await h.service.call('engine.install', {})
    expect(engine.status).toBe('installing')
    await asking
    await h.service.close()
    expect(readdirSync(join(dir, 'local-models', 'engine'))).toEqual([])
  })

  it('that was cut off: the next start removes the unfinished install', async () => {
    mkdirSync(join(dir, 'local-models', 'engine', 'install-abc'), { recursive: true })
    h = harness(dir)
    expect((await h.state()).engine.status).toBe('not-installed')
    expect(readdirSync(join(dir, 'local-models', 'engine'))).toEqual([])
  })
})

describe('engine updates', () => {
  const versions = () => readdirSync(join(dir, 'local-models', 'engine')).filter((name) => name.startsWith('b')).sort()
  const SAME = JSON.stringify([1, 'auto', {}])

  function updated(loaded: Record<string, string>, deps: Parameters<typeof harness>[1] = {}): Harness {
    installFakeEngine(dir, 'b99999', 'b13663', loaded)
    h = harness(dir, deps)
    h.engine.store()
    return h
  }

  it('go back when the new version refuses the options of a model', async () => {
    const { service } = updated({}, {
      fetch: (async (url: string, init?: RequestInit) => (String(url).endsWith('?reload=1') && h.engine.version === 'b99999'
        ? Response.json({ error: { message: 'option \'mlock\' is not recognized' } }, { status: 500 })
        : h.engine.fetch(url, init))) as never,
      spawn: ((file: string, args: string[], options: object) => {
        h.engine.version = file.includes('b99999') ? 'b99999' : 'b13663'
        return h.engine.spawn(file, args, options)
      }) as never,
    })
    await service.ensureReady(MODEL)
    expect((await h.state()).engine).toMatchObject({ version: 'b13663', status: 'running', error: expect.stringMatching(/b99999 did not start.*not recognized/) })
  })

  it('do not install the version before while it still runs', async () => {
    const { service } = start()
    await service.ensureReady(MODEL)
    // As after an update that waits for a request.
    ;(service as unknown as { current: object }).current = { version: 'b99999', previous: PINNED_ENGINE_VERSION }
    await expect(service.call('engine.install', {})).rejects.toMatchObject({ code: 'engine_busy' })
  })

  it('keep the engine before until a model loaded', async () => {
    const { service, engine } = updated({ [MODEL]: SAME })
    await service.ensureReady(MODEL)
    await h.state()
    expect(versions()).toEqual(['b13663', 'b99999'])
    // A request loads the model: nobody asks for the state.
    engine.loaded.add(MODEL)
    engine.emit(MODEL, 'status_change', { status: 'loaded' })
    await vi.waitFor(() => expect(versions()).toEqual(['b99999']))
    expect((await h.state()).engine).toMatchObject({ version: 'b99999' })
  })

  it('go back when a model that loaded before does not load, and say so', async () => {
    const { service } = updated({ [MODEL]: SAME }, {
      spawn: ((file: string, args: string[], options: object) => {
        if (file.includes('b99999')) h.engine.unloadable.add(MODEL)
        else h.engine.unloadable.clear()
        return h.engine.spawn(file, args, options)
      }) as never,
    })
    const state = await service.call('model.load', { model: MODEL })
    expect(state.engine).toMatchObject({ version: 'b13663', status: 'running', error: expect.stringMatching(/Engine b99999 could not load box\/m-GGUF:Q8_0, which loaded with b13663, so ADF uses b13663 again/) })
    expect(state.models).toMatchObject([{ id: MODEL, status: 'loaded' }])
    expect(versions()).toEqual(['b13663'])
  })

  it.each([
    ['never loaded', {}], ['loaded with other settings', { [MODEL]: JSON.stringify([1, 'auto', { context: 2048 }]) }],
  ])('stay when a model fails that %s before', async (_name, loaded) => {
    const { service, engine } = updated(loaded)
    engine.unloadable.add(MODEL)
    await expect(service.call('model.load', { model: MODEL })).rejects.toMatchObject({ code: 'model_load_failed' })
    expect((await h.state()).engine).toMatchObject({ version: 'b99999', status: 'running' })
    expect(engine.starts).toBe(1)
    expect(versions()).toEqual(['b13663', 'b99999'])
  })

  it('need free space where the engine goes, not where the models are', async () => {
    const engineFolder = join(dir, 'local-models', 'engine')
    h = harness(dir, { stored: { modelsDir: join(dir, 'other') }, freeDisk: async (folder) => (folder === engineFolder ? 1000 : 100e9) })
    await h.service.call('engine.install', {})
    await vi.waitFor(async () => expect((await h.state()).engine).toMatchObject({ status: 'not-installed', error: expect.stringMatching(/of free disk space; 0\.0 GB is free/) }))
    expect(h.engine.outside).toEqual([])
  })

  it('install only a version ADF offered', async () => {
    const { service } = start()
    await service.call('engine.install', { version: 'b1' }).then(
      () => { throw new Error('installed') },
      (err: unknown) => expect(err).toMatchObject({ code: 'bad_request' }),
    )
  })
})
