import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), `adf-warm-routes-${process.pid}`), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { CodeSandboxService } from '../../src/main/runtime/code-sandbox'
import { AgentNetworks } from '../../src/main/services/agent-network'
import { findAvailablePort, MeshServer } from '../../src/main/services/mesh-server'
import type { AdfCallHandler } from '../../src/main/runtime/adf-call-handler'
import type { AgentConfig } from '../../src/shared/types/adf-v02.types'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * Where the next server looks for a port. No two servers here share one: fetch
 * keeps connections per address, and a request on one of the server before is lost.
 */
let nextPort = 41_000 + Math.floor(Math.random() * 7_000)

/** One served agent with a warm and a cold route on the same counter, in a real sandbox. */
async function serve(opts: { maxWorkers?: number; timeout?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-warm-routes-'))
  const mesh = new MeshManager([dir], new AgentNetworks())
  mesh.enableMesh()
  const sandbox = new CodeSandboxService()
  sandbox.setMaxWorkers(opts.maxWorkers)
  cleanups.push(() => sandbox.destroyAll())
  const meshPort = await findAvailablePort(nextPort, '127.0.0.1')
  nextPort = meshPort + 25
  let finished = 0
  const handler = {
    getEnabledToolNames: () => [], getHilToolNames: () => [], setAuthorizationContext: () => {},
    // adf.sys_fetch of the sandboxed code: a request to this runtime itself.
    handleCall: async (method: string, args: { url: string }) => method === 'done' ? { result: String(++finished) } : ({ result: String((await fetch(`http://127.0.0.1:${port}/agents/agent-1/${args.url}`)).status) }),
  } as unknown as AdfCallHandler
  const filePath = join(dir, 'agent-1.adf')
  const agent = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider(), createOptions: { handle: 'agent-1' } })
  agent.workspace.writeFile('lib/api.js', `
    async function count() { globalThis.n = (globalThis.n ?? 0) + 1; return { status: 200, body: String(globalThis.n) } }
    async function slow() { globalThis.secret = 'of the first caller'; await new Promise(done => setTimeout(done, 1500)); return { status: 200, body: 'slow done' } }
    async function work() { await new Promise(done => setTimeout(done, 1000)); await adf.done(); return { status: 200, body: 'worked' } }
    async function peek() { return { status: 200, body: String(globalThis.secret) } }
    async function hang() { while (true) {} }
    async function nested() { return { status: 200, body: await adf.sys_fetch({ url: 'cold' }) } }
  `)
  const base = agent.workspace.getAgentConfig()
  agent.workspace.setAgentConfig({
    ...base,
    serving: { public: { enabled: false }, api: [
      { method: 'GET', path: '/warm', lambda: 'lib/api.js:count', warm: true },
      ...['cold:count', 'slow:slow', 'peek:peek', 'hang:hang', 'nested:nested'].map(r => r.split(':')).map(([path, fn]) => ({ method: 'GET', path: `/${path}`, lambda: `lib/api.js:${fn}` })),
      ...['GET', 'POST'].map(method => ({ method, path: '/work', lambda: 'lib/api.js:work' })),
    ] },
    limits: { ...base.limits, execution_timeout_ms: opts.timeout ?? 3000 },
  } as AgentConfig)
  mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor, handler, sandbox, null)
  cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
  const server = new MeshServer(sandbox, { get: (k: string) => (k === 'meshPort' ? meshPort : undefined) })
  server.setMeshManager(mesh)
  await server.start()
  cleanups.push(() => server.stop())
  // It takes the next port when another test took this one, and it does not throw when it cannot listen.
  if (!server.isRunning()) throw new Error('the server is not running')
  const port = server.getPort()
  const request = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/agents/agent-1/${path}`, init)
  return {
    sandbox, request,
    /** Runs of `work` that came to their end. */
    finished: () => finished,
    get: async (path: string) => (await request(path)).text(),
    logs: () => agent.workspace.getLogs(100).filter(l => l.event === 'api_response').map(l => l.message),
    /** A trigger lambda of another agent, as system-scope-handler.ts runs it. */
    otherAgent: () => sandbox.executeIsolated('agent-2:lambda:lib/t.js', 'return 42', 1000, undefined, undefined, { agent: 'agent-2', ephemeral: true }),
  }
}

export const warmRoutes = () => describe('warm API routes', () => {
  it('a request to a route that is not warm does not remove their sandbox', async () => {
    const { get } = await serve()
    expect(await get('warm')).toBe('1')
    await get('cold')
    expect(await get('warm')).toBe('2')
  }, 30_000)

  it('a route that is not warm starts fresh, also after a warm one ran', async () => {
    const { get } = await serve()
    await get('warm')
    expect(await get('cold')).toBe('1')
    expect(await get('cold')).toBe('1')
  }, 30_000)
})

export const overlap = () => describe('requests that overlap on routes that are not warm', () => {
  const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

  it('do not see the globalThis of each other, and the end of one does not end the other', async () => {
    const { get } = await serve()
    const slow = get('slow')
    await pause(700)
    expect(await get('peek')).toBe('undefined')
    expect(await slow).toBe('slow done')
  }, 30_000)

  it('one that never ends does not take another one down', async () => {
    const { get } = await serve()
    const slow = get('slow')
    await pause(300)
    const hang = get('hang')
    expect(await slow).toBe('slow done')
    expect(await hang).toMatch(/timed out/)
  }, 30_000)
})

export const manyRequests = () => describe('many requests to routes that are not warm', () => {
  it('leave workers for the lambdas of other agents', async () => {
    const { request, otherAgent, sandbox } = await serve({ maxWorkers: 4 })
    const burst = Array.from({ length: 8 }, () => request('slow'))
    await vi.waitFor(() => expect(sandbox.getResourceStats().cold).toBeGreaterThanOrEqual(2), 5000)
    for (let i = 0; i < 3; i++) expect(await otherAgent()).toMatchObject({ result: '42' })
    expect(sandbox.getResourceStats()).toMatchObject({ cold: 2, waiting: 0 })
    // 1.5 s each, two at once: the last starts after 4.5 s, within the wait also on a slow machine.
    expect((await Promise.all(burst)).map(r => r.status)).toEqual(Array(8).fill(200))
  }, 40_000)

  it('get 503 with Retry-After when too many wait, or when one waits too long', async () => {
    const { request } = await serve({ maxWorkers: 2, timeout: 20_000 })
    const first = request('slow')
    const burst = await Promise.all(Array.from({ length: 70 }, () => request('slow')))
    const refused = burst.filter(r => r.status === 503)
    expect(burst.every(r => r.status === 200 || r.status === 503)).toBe(true)
    expect(refused.length).toBeGreaterThan(40)
    expect(refused[0].headers.get('retry-after')).toBe('10')
    expect((await first).status).toBe(200)
  }, 60_000)
})

export const disconnects = () => describe('many requests to routes that are not warm', () => {
  it('of clients that disconnected do not run on and do not wait', async () => {
    const { request, get, sandbox, logs } = await serve({ maxWorkers: 4, timeout: 20_000 })
    const clients = new AbortController()
    const burst = Array.from({ length: 12 }, () => request('slow', { signal: clients.signal }).catch(() => 'closed'))
    await vi.waitFor(() => expect(sandbox.getResourceStats().cold).toBe(2), 5000)
    clients.abort()
    expect(await Promise.all(burst)).toEqual(Array(12).fill('closed'))
    await vi.waitFor(() => expect(sandbox.getResourceStats().cold).toBe(0), 1000)
    await vi.waitFor(() => expect(logs().filter(m => m.includes('client disconnected'))).toHaveLength(12))
    expect(await get('cold')).toBe('1')
  }, 30_000)

  it('a disconnect ends a running GET, and a waiting POST, and lets a running POST finish', async () => {
    const { request, sandbox, finished, logs } = await serve({ maxWorkers: 2, timeout: 20_000 })
    const cold = () => sandbox.getResourceStats().cold
    // What became of each request, for the message when none runs.
    const ends: string[] = []
    const running = () => vi.waitFor(() => expect(cold(), `${ends.join('; ') || 'no answer'}; log: ${logs().join('; ')}`).toBe(1), 5000)
    const start = (method: string) => {
      const client = new AbortController()
      void request('work', { method, signal: client.signal }).then((r) => ends.push(`${method} ${r.status}`), (e: Error) => ends.push(`${method} ${e} ${e.cause ?? ''}`))
      return () => client.abort()
    }
    const leaveGet = start('GET')
    await running()
    leaveGet()
    await vi.waitFor(() => expect(cold()).toBe(0), 800)
    expect(finished()).toBe(0)

    const leavePost = start('POST')
    await running()
    const leaveWaitingPost = start('POST')
    await new Promise(done => setTimeout(done, 200))
    leavePost()
    leaveWaitingPost()
    await vi.waitFor(() => expect(finished()).toBe(1), 5000)
    await vi.waitFor(() => expect(cold()).toBe(0), 2000)
    await new Promise(done => setTimeout(done, 1500))
    expect(finished()).toBe(1)
    expect(logs().filter(m => m.includes('client disconnected')).map(m => m.split(' ')[0]).sort()).toEqual(['GET', 'POST'])
  }, 30_000)

  it('a route that calls another one of this runtime does not wait forever', async () => {
    const { get } = await serve({ maxWorkers: 2, timeout: 20_000 })
    expect(await get('nested')).toContain('503')
    const free = await serve({ maxWorkers: 4, timeout: 20_000 })
    expect(await free.get('nested')).toContain('200')
  }, 40_000)
})
