/**
 * Local models over every path a client has: the HTTP routes, the daemon
 * client, Studio's IPC channel and the browser transport, with a fake service.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { AgentNetworks } from '../src/main/services/agent-network'
import { ClientSessionRegistry, runtimeDocumentHost } from '../src/main/daemon/client-sessions'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { createDaemonLocalModels, huggingFaceTokenStore } from '../src/main/daemon/local-models-wiring'
import { MemoryProviderKeyVault } from '../src/main/daemon/provider-key-vault'
import { daemonHostAllowList } from '../src/main/daemon/request-guard'
import { registerLocalModelsRoutes } from '../src/main/daemon/routes/local-models-routes'
import type { DaemonRouteContext } from '../src/main/daemon/routes'
import { registerJobRoutes } from '../src/main/daemon/routes/job-routes'
import { LOCAL_MODELS_HANDLERS } from '../src/main/backend/daemon-mode/handlers/local-models'
import type { DaemonModeContext } from '../src/main/backend/daemon-mode/context'
import { LocalModelsError, type LocalModelsService } from '../src/main/local-models/contract'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import type { LocalModelsFailure } from '../src/preload/api'
import { createAdfApi } from '../src/shared/adf-api'
import { IPC } from '../src/shared/constants/ipc-channels'
import { DaemonClient, DaemonError, staticCredentials } from '../src/shared/daemon-client'
import type { RuntimeIpc } from '../src/shared/runtime-ipc'
import { LOCAL_MODELS_ROUTES } from '../src/shared/daemon-client/local-models'
import type { LocalModelsErrorCode, LocalModelsOp } from '../src/shared/types/local-models.types'

const TOKEN = 't'.repeat(43)
const PROOF = 'p'.repeat(43)
const DEVICE = `adfd_abcdefghij_${'x'.repeat(43)}`
const MODEL = 'owner/Model-GGUF:Q4_K_M'
const folder = mkdtempSync(join(homedir(), '.adf-local-models-test-'))
const outside = mkdtempSync(join(tmpdir(), 'adf-local-models-outside-'))
afterAll(() => { for (const dir of [folder, outside]) rmSync(dir, { recursive: true, force: true }) })
beforeAll(() => { process.env.ADF_DAEMON_BROWSE_ROOTS = folder })
afterAll(() => { delete process.env.ADF_DAEMON_BROWSE_ROOTS })

/** Valid arguments of every operation; the compiler asks for a new one. */
const ARGS: { [Op in LocalModelsOp]: Record<string, unknown> | undefined } = {
  'state': undefined,
  'settings.update': { enabled: false, device: 'cpu', parallel: 2, maxLoaded: 1, idleMinutes: 0, port: 11600, folders: [folder] },
  'engine.install': { version: 'b13663' },
  'engine.check': undefined,
  'engine.start': undefined,
  'engine.stop': undefined,
  'engine.log': undefined,
  'engine.key': undefined,
  'catalog.tested': undefined,
  'catalog.search': { query: 'qwen 3', sort: 'downloads', cursor: 'abc=' },
  'catalog.detail': { repo: 'owner/Model-GGUF' },
  'model.download': { model: MODEL },
  'model.pause': { model: MODEL },
  'model.delete': { model: MODEL },
  'model.load': { model: MODEL },
  'model.unload': { model: MODEL },
  'model.options': { model: MODEL, options: { context: 8192, kvCache: 'q8_0', speculative: false, gpuLayers: 0, vision: true, keepLoaded: true, advanced: [{ key: 'top-k', value: '20' }] } },
  'model.benchmark': { model: MODEL },
  'token.set': { token: '' },
}
const OPS = Object.keys(LOCAL_MODELS_ROUTES) as LocalModelsOp[]

type Call = (op: LocalModelsOp, args: unknown) => Promise<unknown>
const fakeService = (call: Call) => ({ call } as unknown as LocalModelsService)

const stopEngine = vi.fn(async () => {})
const open: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of open.splice(0)) await close() })

async function daemon(call: Call | null, saved: Record<string, unknown> = {}) {
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => new MockLLMProvider() })
  const sessions = new ClientSessionRegistry({ log: () => {}, documents: runtimeDocumentHost(runtime), resolveAgentId: () => null })
  let port = 0
  const server = createDaemonHttpApi(runtime, {
    version: '0.0.0-test',
    settingsStore: { filePath: join(folder, 'settings.json'), get: (key: string) => saved[key], set: (key: string, value: unknown) => { saved[key] = value }, getAll: () => saved } as never,
    routes: {
      clientSessions: sessions,
      ...(call ? { localModels: { service: async () => fakeService(call), stopEngine } } : {}),
      remoteAccess: {
        deviceAuthority: () => ({
          check: (token: string) => token === DEVICE ? { kind: 'device', id: 'abcdefghij', label: 'box-1' } : { kind: 'unknown' },
          enabled: () => true, computerName: () => 'box-1',
        }),
        enabled: () => true, noteRequest: () => {},
      } as never,
    },
    security: { token: TOKEN, localProof: PROOF, allowedHosts: () => daemonHostAllowList('127.0.0.1', port) },
  })
  await server.listen({ host: '127.0.0.1', port: 0 })
  port = (server.server.address() as { port: number }).port
  open.push(() => server.close())
  const url = `http://127.0.0.1:${port}`
  const client = (token = TOKEN, proof?: string) => new DaemonClient({
    baseUrl: url,
    credentials: { ...staticCredentials(token), ...(proof ? { localProof: () => ({ 'X-ADF-Local-Proof': proof }) } : {}) },
  })
  return { server, url, port, client }
}

/** A client's call for any operation, untyped. */
const run = (client: DaemonClient, op: LocalModelsOp, args: unknown = ARGS[op]) =>
  (client.localModels as unknown as Call)(op, args)

const failure = async (promise: Promise<unknown>): Promise<{ status: number | null; code: unknown; message: string }> => {
  const err = await promise.then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(DaemonError)
  const e = err as DaemonError
  return { status: e.status, code: (e.body as { code?: unknown } | null)?.code, message: e.message }
}

describe('routes', () => {
  it('runs every operation with its arguments', async () => {
    const calls: unknown[] = []
    const d = await daemon(async (op, args) => { calls.push([op, args]); return { op } })
    const client = d.client(TOKEN, PROOF)
    for (const op of OPS) expect(await run(client, op)).toEqual({ op })
    expect(calls).toEqual(OPS.map((op) => [op, LOCAL_MODELS_ROUTES[op].args === 'none' ? undefined : ARGS[op]]))
  })

  it('answers 503 without the service', async () => {
    const d = await daemon(null)
    expect(await failure(run(d.client(), 'state'))).toMatchObject({ status: 503, code: 'unavailable' })
  })

  it.each<[LocalModelsOp, unknown, string, string]>([
    ['settings.update', { paralel: 2 }, 'bad_request', 'Unknown field: paralel.'],
    ['settings.update', { models: {} }, 'bad_request', 'Unknown field: models.'],
    ['settings.update', { enabled: 'yes' }, 'bad_request', 'enabled must be a boolean.'],
    ['settings.update', { parallel: 0 }, 'bad_request', 'parallel must be a whole number from 1 to 64.'],
    ['settings.update', { port: 70000 }, 'bad_request', 'port must be a whole number from 1 to 65535.'],
    ['settings.update', { device: 'tpu' }, 'bad_request', 'device must be one of: auto, gpu, cpu.'],
    ['settings.update', { folders: ['models'] }, 'bad_request', 'folders.0 must be an absolute path.'],
    ['settings.update', { modelsDir: 'models' }, 'bad_request', 'modelsDir must be an absolute path.'],
    ['settings.update', { folders: [`${folder}\0x`] }, 'bad_request', 'folders.0 cannot contain line breaks or control characters.'],
    ['engine.install', { version: '../b1' }, 'bad_request', 'version must be a llama.cpp build, for example b13663.'],
    ['catalog.search', { sort: 'name' }, 'bad_request', 'sort must be one of: trending, downloads, recent.'],
    ['catalog.detail', {}, 'bad_request', 'repo is required.'],
    ['catalog.detail', { repo: '../../etc' }, 'bad_request', 'repo must be a Hugging Face repository, <owner>/<name>.'],
    ['model.load', {}, 'bad_request', 'model is required.'],
    ['model.load', { model: ' ' }, 'bad_request', 'model cannot be empty.'],
    ['model.delete', { model: 'x'.repeat(1025) }, 'bad_request', 'model can have at most 1024 characters.'],
    ['model.options', { model: MODEL, options: { ctx: 1 } }, 'bad_option', 'Unknown field in options: ctx.'],
    ['model.options', { model: MODEL, options: { context: 1.5 } }, 'bad_option', 'options.context must be a whole number from 512 to 16777216.'],
    ['model.options', { model: MODEL, options: { advanced: [{ key: '--top-k', value: '1' }] } }, 'bad_option', "options.advanced.0.key must be an option's long name without dashes in front, for example top-k."],
    // The engine reads these from a preset file: a second line would be a second option.
    ['model.options', { model: MODEL, options: { advanced: [{ key: 'top-k', value: '1\nhost = 0.0.0.0' }] } }, 'bad_option', 'options.advanced.0.value cannot contain line breaks or control characters.'],
    ['token.set', { token: 'a\nb' }, 'bad_request', 'token cannot contain line breaks or control characters.'],
  ])('refuses %s %j', async (op, args, code, message) => {
    const call = vi.fn<Call>()
    const d = await daemon(call)
    expect(await failure(run(d.client(), op, args))).toEqual({ status: 400, code, message })
    expect(call).not.toHaveBeenCalled()
  })

  it('takes the default models folder again for an empty one', async () => {
    const call = vi.fn<Call>(async () => ({}))
    const d = await daemon(call)
    await run(d.client(), 'settings.update', { modelsDir: '' })
    expect(call.mock.calls[0]).toEqual(['settings.update', { modelsDir: undefined }])
    expect('modelsDir' in (call.mock.calls[0][1] as object)).toBe(true)
  })

  it('answers each error code with its status, and another error with 500', async () => {
    const statuses: Record<LocalModelsErrorCode, number> = {
      unsupported_platform: 501, disabled: 409, engine_not_installed: 409, engine_failed: 502, engine_busy: 409, model_not_found: 404,
      model_not_installed: 409, model_load_failed: 502, not_enough_disk: 507, gated: 403, network: 502, bad_option: 400, bad_request: 400,
      not_deletable: 409, secret_store_locked: 409,
    }
    let thrown: Error = new Error('unset')
    const d = await daemon(async () => { throw thrown })
    for (const [code, status] of Object.entries(statuses)) {
      thrown = new LocalModelsError(code as LocalModelsErrorCode, `Sentence for ${code}.`)
      expect(await failure(run(d.client(), 'model.load'))).toEqual({ status, code, message: `Sentence for ${code}.` })
    }
    thrown = new Error('boom')
    expect(await failure(run(d.client(), 'model.load'))).toEqual({ status: 500, code: 'internal_error', message: 'boom' })
  })
})

describe('long work', () => {
  /** The routes alone, with a short hold. */
  async function held(call: Call, holdMs = 20) {
    const server = Fastify()
    const ctx = { options: { routes: { localModels: { service: async () => fakeService(call), stopEngine } } }, localAccess: {} } as unknown as DaemonRouteContext
    registerJobRoutes(server, ctx)
    registerLocalModelsRoutes(server, ctx, holdMs)
    await server.listen({ host: '127.0.0.1', port: 0 })
    open.push(() => server.close())
    const url = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`
    return { url, client: new DaemonClient({ baseUrl: url }) }
  }
  const later = <T>(ms: number, end: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => { try { resolve(end()) } catch (e) { reject(e as Error) } }, ms))

  it('becomes a job that the client follows to its result', async () => {
    const d = await held(() => later(100, () => ({ model: MODEL, tokensPerSecond: 48 })))
    const response = await fetch(`${d.url}/local-models/models/benchmark`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL }) })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ jobId: expect.any(String), job: { kind: 'local-models.model.benchmark', state: 'running' } })
    expect(await run(d.client, 'model.benchmark')).toEqual({ model: MODEL, tokensPerSecond: 48 })
  })

  it('keeps the sentence, status and code of a job that is refused', async () => {
    const d = await held(() => later(100, () => { throw new LocalModelsError('model_load_failed', 'The model needs more memory.') }))
    expect(await failure(run(d.client, 'model.load'))).toEqual({ status: 502, code: 'model_load_failed', message: 'The model needs more memory.' })
  })

  it('goes on when the client goes away', async () => {
    let started = false
    let done = false
    const d = await held(() => { started = true; return later(300, () => { done = true; return {} }) }, 5_000)
    const gone = new AbortController()
    void vi.waitFor(() => expect(started).toBe(true)).then(() => gone.abort())
    await fetch(`${d.url}/local-models/models/download`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL }), signal: gone.signal }).catch(() => {})
    expect(done).toBe(false)
    await vi.waitFor(() => expect(done).toBe(true))
  })
})

describe('access', () => {
  it('needs a token', async () => {
    const call = vi.fn<Call>()
    const d = await daemon(call)
    for (const op of OPS) expect((await fetch(`${d.url}${LOCAL_MODELS_ROUTES[op].path}`, { method: LOCAL_MODELS_ROUTES[op].method })).status).toBe(401)
    expect(call).not.toHaveBeenCalled()
  })

  it('shows the key to this machine only, with the local proof', async () => {
    const call = vi.fn<Call>(async () => ({ url: 'http://127.0.0.1:11535/v1', key: 'k' }))
    const d = await daemon(call)
    const get = (headers: Record<string, string>) => fetch(`${d.url}/local-models/engine/key`, { headers })
    const answers = [
      await get({ authorization: `Bearer ${TOKEN}` }),
      await get({ authorization: `Bearer ${TOKEN}`, 'x-adf-local-proof': PROOF, 'x-forwarded-for': '192.168.1.20' }),
      await get({ authorization: `Bearer ${DEVICE}`, 'x-adf-local-proof': PROOF }),
    ]
    expect(await Promise.all(answers.map(async (r) => [r.status, (await r.json() as { code: string }).code])))
      .toEqual([[403, 'loopback_only'], [403, 'loopback_only'], [403, 'device_token_refused']])
    expect(call).not.toHaveBeenCalled()
    const ok = await get({ authorization: `Bearer ${TOKEN}`, 'x-adf-local-proof': PROOF })
    expect([ok.status, ok.headers.get('cache-control')]).toEqual([200, 'no-store'])
  })

  it('lets another computer add only folders that its picker lists', async () => {
    const call = vi.fn<Call>(async () => ({}))
    const kept = join(outside, 'kept')
    const inside = join(folder, 'models')
    mkdirSync(inside)
    writeFileSync(join(folder, 'file.txt'), '')
    const d = await daemon(call, { localModels: { folders: [kept] } })
    const device = d.client(DEVICE)
    expect(await failure(run(device, 'settings.update', { folders: [kept, outside] }))).toMatchObject({ status: 400, message: expect.stringMatching(/^Outside the folders/) })
    expect(await failure(run(device, 'settings.update', { modelsDir: outside }))).toMatchObject({ status: 400, message: expect.stringMatching(/^Outside the folders/) })
    expect(await failure(run(device, 'settings.update', { folders: [join(folder, 'none')] }))).toMatchObject({ message: `No such folder: ${join(folder, 'none')}` })
    expect(await failure(run(device, 'settings.update', { folders: [join(folder, 'file.txt')] }))).toMatchObject({ message: `Not a folder: ${join(folder, 'file.txt')}` })
    expect(call).not.toHaveBeenCalled()
    await run(device, 'settings.update', { folders: [kept, inside] })
    await run(d.client(), 'settings.update', { folders: [outside] })
    expect(call).toHaveBeenCalledTimes(2)
  })
})

it('the settings routes show the settings and do not write them', async () => {
  const call = vi.fn<Call>()
  const d = await daemon(call, { localModels: { enabled: true } })
  const client = d.client()
  expect(await client.request('GET', '/settings/localModels')).toEqual({ key: 'localModels', value: { enabled: true } })
  expect(await failure(client.request('PUT', '/settings/localModels', { body: { value: { folders: [outside] } } }))).toMatchObject({ status: 403, code: 'setting_not_writable' })
})

it('an emergency stop stops the engine', async () => {
  stopEngine.mockClear()
  const d = await daemon(vi.fn<Call>())
  await d.client().request('POST', '/runtime/emergency-stop')
  expect(stopEngine).toHaveBeenCalledTimes(1)
})

it('an emergency stop does not wait for an engine that hangs', async () => {
  stopEngine.mockClear()
  stopEngine.mockImplementationOnce(() => new Promise(() => {}))
  const d = await daemon(vi.fn<Call>())
  await d.client().request('POST', '/runtime/emergency-stop')
  expect(stopEngine).toHaveBeenCalledTimes(1)
}, 60_000)

describe('Studio', () => {
  const handler = LOCAL_MODELS_HANDLERS[IPC.LOCAL_MODELS_CALL]!
  const api = (invoke: (channel: string, ...args: unknown[]) => Promise<unknown>) =>
    createAdfApi({ runtimeId: 'local', invoke, send: () => {}, on: () => {}, removeListener: () => {} } as unknown as RuntimeIpc, { platform: 'darwin', setZoomFactor: () => {} })
  const through = (client: DaemonClient) => api(async (channel, ...args) => {
    expect(channel).toBe(IPC.LOCAL_MODELS_CALL)
    return structuredClone(await handler({ ready: async () => client } as unknown as DaemonModeContext, {} as never, ...args))
  })

  it('passes arguments and results, and rejects with the sentence and the code', async () => {
    const d = await daemon(async (op, args) => {
      if (op === 'model.download') throw new LocalModelsError('gated', 'Accept the licence on Hugging Face first.')
      return { op, args }
    })
    const adfApi = through(d.client())
    expect(await adfApi.localModels('model.load', { model: MODEL })).toEqual({ op: 'model.load', args: { model: MODEL } })
    const refused = await adfApi.localModels('model.download', { model: MODEL }).then(() => null, (e: LocalModelsFailure) => e)
    expect([refused?.message, refused?.code, String(refused)]).toEqual(['Accept the licence on Hugging Face first.', 'gated', 'Accept the licence on Hugging Face first.'])
  })

  it('says so when the server is older', async () => {
    const server = Fastify()
    await server.listen({ host: '127.0.0.1', port: 0 })
    open.push(() => server.close())
    const adfApi = through(new DaemonClient({ baseUrl: `http://127.0.0.1:${(server.server.address() as { port: number }).port}` }))
    await expect(adfApi.localModels('state')).rejects.toMatchObject({ code: 'not_supported', message: 'This server has no local models. Update ADF there, then restart the server.' })
  })

  it('refuses an operation it does not know', async () => {
    expect(await handler({} as DaemonModeContext, {} as never, { op: 'toString' })).toMatchObject({ ok: false, code: 'bad_request' })
  })

  it('works in the browser', async () => {
    const d = await daemon(async (op) => {
      if (op === 'model.delete') throw new LocalModelsError('not_deletable', 'This file belongs to a folder.')
      return { op }
    })
    const host = `127.0.0.1:${d.port}`
    const headers = { host, origin: `http://${host}` }
    const launch = await d.server.inject({ method: 'POST', url: '/web/launch', headers: { host, authorization: `Bearer ${TOKEN}`, 'x-adf-local-proof': PROOF } })
    const ticket = new URLSearchParams(new URL(launch.json().url).hash.slice(1)).get('ticket')
    const login = await d.server.inject({ method: 'POST', url: '/web/session', headers, payload: { ticket } })
    const cookie = ([login.headers['set-cookie']].flat() as string[]).find((value) => value.startsWith('adf_web_session_'))!.split(';')[0]
    const adfApi = api(async (channel, ...args) => {
      const response = await d.server.inject({ method: 'POST', url: '/web/invoke', headers: { ...headers, cookie }, payload: { channel, args, clientId: 'local-models-tab-1', storageScope: login.json().storageScope } })
      expect(response.statusCode, response.body).toBe(200)
      return response.json().result
    })
    expect(await adfApi.localModels('state')).toEqual({ op: 'state' })
    await expect(adfApi.localModels('model.delete', { model: MODEL })).rejects.toMatchObject({ code: 'not_deletable' })
  })
})

describe('wiring', () => {
  const service = (over: Partial<LocalModelsService> = {}): LocalModelsService => ({
    call: vi.fn(async () => ({})) as unknown as LocalModelsService['call'], close: vi.fn(async () => {}),
    ensureReady: async () => ({ origin: 'http://127.0.0.1:1', apiKey: 'k' }), contextLimit: () => 4096, installedModels: async () => [MODEL], recordSpeed: vi.fn(), recordPrompt: vi.fn(), ...over,
  })
  const wire = (create: () => Promise<LocalModelsService>, userDataDir = join(folder, 'none')) =>
    createDaemonLocalModels({ userDataDir, settings: { get: () => undefined, set: () => {} }, vault: new MemoryProviderKeyVault(), create })

  it('builds the service on first use, once, and closing without one builds nothing', async () => {
    const create = vi.fn(async () => service())
    const idle = wire(create)
    await idle.stopLeftover()
    await idle.stopEngine()
    await idle.close()
    expect(create).not.toHaveBeenCalled()
    await expect(idle.service()).rejects.toThrow('shutting down')

    const used = wire(create)
    expect(used.gateway.contextLimit(MODEL)).toBeUndefined()
    expect(await used.gateway.installedModels()).toEqual([MODEL])
    expect(used.gateway.contextLimit(MODEL)).toBe(4096)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('looks for an engine that a killed daemon left', async () => {
    const dir = join(folder, 'left')
    mkdirSync(join(dir, 'local-models'), { recursive: true })
    writeFileSync(join(dir, 'local-models', 'engine.pid.json'), '{}')
    const create = vi.fn(async () => service())
    await wire(create, dir).stopLeftover()
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('stops the engine in an emergency stop and closes the service once', async () => {
    const built = service()
    const models = wire(async () => built)
    await models.service()
    await models.stopEngine()
    expect(built.call).toHaveBeenCalledWith('engine.stop', undefined)
    await Promise.all([models.close(), models.close()])
    expect(built.close).toHaveBeenCalledTimes(1)
  })

  it('tries again after a build that failed', async () => {
    let fail = true
    const models = wire(async () => { if (fail) { fail = false; throw new Error('no') } return service() })
    await expect(models.service()).rejects.toThrow('no')
    await expect(models.service()).resolves.toBeDefined()
  })

  it('keeps the token in the secret store and refuses to remove it while that is locked', () => {
    const vault = new MemoryProviderKeyVault()
    const token = huggingFaceTokenStore(vault)
    token.set('hf_x')
    expect([token.get(), [...vault.values.keys()]]).toEqual(['hf_x', ['local-models:huggingface']])
    vault.setUnlocked(false)
    expect(token.get()).toBeNull()
    expect(() => token.delete()).toThrow(expect.objectContaining({ code: 'secret_store_locked' }))
    vault.setUnlocked(true)
    token.delete()
    expect(token.get()).toBeNull()
  })
})
