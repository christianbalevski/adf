// Settings → MCP routes (W1-D): probe, registration test and its
// interactive steps relayed to the client, server logs, OAuth status (a
// flag, never a token), sign-out and the Python runtime. The client
// manager, the OAuth flow and the auth preflight are faked; no process is
// spawned and no PodmanService is constructed.
import { AgentNetworks } from '../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const h = vi.hoisted(() => {
  class FakeManager {
    static instances: FakeManager[] = []
    listeners: Record<string, (...a: unknown[]) => void> = {}
    constructor() { FakeManager.instances.push(this) }
    on(event: string, fn: (...a: unknown[]) => void) { this.listeners[event] = fn; return this }
    connectOptions: unknown[] = []
    async connect(cfg: { name: string }, opts?: unknown) {
      this.connectOptions.push(opts)
      this.listeners.log?.(cfg.name, { timestamp: 1, stream: 'stderr', message: `hello from ${cfg.name}` })
      return [{ name: 'search' }]
    }
    getServerState() { return { error: undefined, logs: [] } }
    getServerReportedVersion() { return undefined }
    async disconnectAll() {}
  }
  return {
    FakeManager,
    oauthFlow: vi.fn(),
    preflight: vi.fn(),
  }
})
vi.mock('../src/main/services/mcp-client-manager', () => ({ McpClientManager: h.FakeManager }))
vi.mock('../src/main/services/mcp-http-oauth', async (orig) => ({ ...(await orig<object>()), runMcpHttpOAuthFlow: h.oauthFlow }))
vi.mock('../src/main/services/mcp-auth-preflight', async (orig) => ({ ...(await orig<object>()), runMcpAuthPreflight: h.preflight }))

import { createDaemonHttpApi, type DaemonHttpApiOptions } from '../src/main/daemon/http-api'
import { RuntimeService } from '../src/main/runtime/runtime-service'

const TOKEN = 'mcp-access-SECRET-77'
const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => {
  h.oauthFlow.mockReset()
  h.preflight.mockReset()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function setup(opts: Partial<DaemonHttpApiOptions> = {}, settingsData: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { compute: { hostAccessEnabled: true, hostApproved: [] }, ...settingsData }
  const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }), { settingsStore: { get: (k: string) => data[k] }, ...opts })
  cleanups.push(() => server.close())
  return server
}

const uvManager = {
  ensureUv: vi.fn(async () => '/bin/uv'),
  getUvVersion: vi.fn(async () => '0.5.1'),
  isPythonAvailable: vi.fn(async () => true),
  ensurePython: vi.fn(async () => {}),
}

describe('probe and logs', () => {
  it('POST /admin/mcp/probe answers as Studio and keeps the run logs for GET /admin/mcp/logs/:serverName', async () => {
    const server = setup({ routes: { gaps: { uvManager } } })
    const res = await server.inject({ method: 'POST', url: '/admin/mcp/probe', payload: { name: 'fs', command: 'node', args: ['server.js'] } })
    expect(res.json()).toEqual({ success: true, tools: [{ name: 'search' }] })
    const logs = await server.inject({ method: 'GET', url: '/admin/mcp/logs/fs' })
    expect(logs.json()).toEqual({ logs: [{ timestamp: 1, stream: 'stderr', message: 'hello from fs' }] })
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/logs/other' })).json()).toEqual({ logs: [] })
    const bad = await server.inject({ method: 'POST', url: '/admin/mcp/probe', payload: { transport: 'http', name: 'x' } })
    expect(bad.json()).toEqual({ success: false, tools: [], error: 'Invalid arguments: HTTP probes require url; stdio probes require command.' })
  })
})

type Server = ReturnType<typeof setup>

/** Poll GET /jobs/:id until the job leaves `running`. */
async function awaitJob(server: Server, jobId: string): Promise<Record<string, any>> {
  for (let i = 0; i < 500; i++) {
    const job = (await server.inject({ method: 'GET', url: `/jobs/${jobId}` })).json()
    if (job.state !== 'running') return job
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`job ${jobId} still running`)
}

async function startTest(server: Server, payload: unknown): Promise<string> {
  const res = await server.inject({ method: 'POST', url: '/admin/mcp/registration-test', payload: payload as object })
  expect(res.statusCode).toBe(202)
  const body = res.json()
  expect(body.job).toMatchObject({ id: body.jobId, kind: 'mcp.registration-test', state: 'running' })
  return body.jobId
}

describe('registration test as a job, with interactive steps', () => {
  it('an OAuth authorization URL is handed to the client while the test runs; the result arrives on the job', async () => {
    const store = { forServer: () => ({ get: vi.fn(async () => undefined), save: vi.fn(async () => {}), invalidate: vi.fn(async () => {}) }) }
    const server = setup({ routes: { gaps: { mcpAppOAuthStore: store, uvManager } } })
    let release!: () => void
    h.oauthFlow.mockImplementation(async (_url: string, _store: unknown, io: { openUrl(u: string): void }) => {
      io.openUrl('https://auth.example.test/authorize?state=abc')
      await new Promise<void>((r) => { release = r })
      return { authorized: true }
    })
    const jobId = await startTest(server, { registration: { name: 'remote', type: 'http', url: 'https://mcp.example.test/mcp', oauth: true } })
    await vi.waitFor(() => expect(h.oauthFlow).toHaveBeenCalled())
    const list = (await server.inject({ method: 'GET', url: `/admin/mcp/interactions?jobId=${jobId}` })).json()
    expect(list.interactions).toEqual([expect.objectContaining({ jobId, kind: 'open_url', state: 'pending', serverName: 'remote', url: 'https://auth.example.test/authorize?state=abc' })])
    expect((await server.inject({ method: 'POST', url: `/admin/mcp/interactions/${list.interactions[0].id}/continue` })).json()).toEqual({ success: true })
    release()
    const job = await awaitJob(server, jobId)
    expect(job.state).toBe('succeeded')
    expect(job.result).toMatchObject({ success: true, location: 'remote http', oauthRan: true, authRan: true })
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/interactions' })).json()).toEqual({ interactions: [] })
    expect((await server.inject({ method: 'POST', url: '/admin/mcp/interactions/nope/continue' })).statusCode).toBe(404)
    expect((await server.inject({ method: 'GET', url: '/jobs/no-such-job' })).statusCode).toBe(404)
  })

  it('a running sign-in is listed with its URL until the command finishes', async () => {
    const server = setup({ routes: { gaps: { uvManager } } })
    const finished = new AbortController()
    let url: string | null = null
    h.preflight.mockImplementation(async (_cfg: unknown, _opts: unknown, io: { waitForUser(i: { serverName: string; authUrl: () => string | null; signal: AbortSignal }): Promise<void> }) => {
      const shown = io.waitForUser({ serverName: 'gh', authUrl: () => url, signal: finished.signal })
      await shown // released when the command finishes
    })
    const jobId = await startTest(server, { registration: { name: 'gh', type: 'npm', npmPackage: '@acme/gh', runLocation: 'host', auth: true } })
    await vi.waitFor(async () => {
      const list = (await server.inject({ method: 'GET', url: `/admin/mcp/interactions?jobId=${jobId}` })).json()
      expect(list.interactions).toEqual([expect.objectContaining({ kind: 'sign_in', state: 'pending', serverName: 'gh' })])
      expect(list.interactions[0].url).toBeUndefined()
    })
    url = 'https://auth.example.test/gh'
    const list = (await server.inject({ method: 'GET', url: `/admin/mcp/interactions?jobId=${jobId}` })).json()
    expect(list.interactions[0].url).toBe('https://auth.example.test/gh')
    // A sign-in step is not acknowledged like a page.
    expect((await server.inject({ method: 'POST', url: `/admin/mcp/interactions/${list.interactions[0].id}/continue` })).statusCode).toBe(404)
    finished.abort()
    const job = await awaitJob(server, jobId)
    expect(job.result).toMatchObject({ success: true, location: 'host', authRan: true, notes: [] })
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/interactions' })).json()).toEqual({ interactions: [] })
  })

  it('POST …/cancel ends a sign-in the user cancelled', async () => {
    const server = setup({ routes: { gaps: { uvManager } } })
    let cancelled = false
    h.preflight.mockImplementation(async (_cfg: unknown, _opts: unknown, io: { waitForUser(i: { serverName: string; authUrl: () => string | null; signal: AbortSignal }): Promise<void> }) => {
      await io.waitForUser({ serverName: 'gh', authUrl: () => null, signal: new AbortController().signal })
      cancelled = true
      throw new Error('Sign-in to "gh" was cancelled. It is not signed in.')
    })
    const jobId = await startTest(server, { registration: { name: 'gh', type: 'npm', npmPackage: '@acme/gh', runLocation: 'host', auth: true } })
    let id = ''
    await vi.waitFor(async () => {
      const list = (await server.inject({ method: 'GET', url: `/admin/mcp/interactions?jobId=${jobId}` })).json()
      expect(list.interactions).toHaveLength(1)
      id = list.interactions[0].id
    })
    expect((await server.inject({ method: 'POST', url: `/admin/mcp/interactions/${id}/cancel` })).json()).toEqual({ success: true })
    const job = await awaitJob(server, jobId)
    expect(cancelled).toBe(true)
    expect(JSON.stringify(job)).toContain('was cancelled. It is not signed in.')
    expect((await server.inject({ method: 'POST', url: `/admin/mcp/interactions/${id}/cancel` })).statusCode).toBe(404)
  })

  it('POST /jobs/:id/cancel stops a running test and releases its pending steps', async () => {
    const server = setup({ routes: { gaps: { uvManager } } })
    let preflightDone = false
    h.preflight.mockImplementation(async (_cfg: unknown, _opts: unknown, io: { waitForUser(i: { serverName: string; authUrl: () => string | null; signal: AbortSignal }): Promise<void> }) => {
      await io.waitForUser({ serverName: 'gh', authUrl: () => null, signal: new AbortController().signal })
      preflightDone = true
    })
    const jobId = await startTest(server, { registration: { name: 'gh', type: 'npm', npmPackage: '@acme/gh', runLocation: 'host', auth: true } })
    await vi.waitFor(async () => expect((await server.inject({ method: 'GET', url: `/admin/mcp/interactions?jobId=${jobId}` })).json().interactions).toHaveLength(1))
    const cancel = await server.inject({ method: 'POST', url: `/jobs/${jobId}/cancel` })
    expect(cancel.json()).toMatchObject({ cancelled: true, job: { state: 'cancelled', error: 'Cancelled by the client' } })
    await vi.waitFor(async () => expect((await server.inject({ method: 'GET', url: '/admin/mcp/interactions' })).json().interactions).toEqual([]))
    expect(preflightDone).toBe(true) // the waiting sign-in was released
    expect((await server.inject({ method: 'GET', url: `/jobs/${jobId}` })).json().state).toBe('cancelled')
    expect((await server.inject({ method: 'POST', url: `/jobs/${jobId}/cancel` })).json()).toMatchObject({ cancelled: false })
  })

  it('cancel also stops the work in flight: the OAuth flow gets the signal (its listener closes)', async () => {
    const store = { forServer: () => ({ get: vi.fn(async () => undefined), save: vi.fn(async () => {}), invalidate: vi.fn(async () => {}) }) }
    const server = setup({ routes: { gaps: { mcpAppOAuthStore: store, uvManager } } })
    let flowSignal: AbortSignal | undefined
    h.oauthFlow.mockImplementation(async (_url: string, _store: unknown, _io: unknown, opts: { signal?: AbortSignal }) => {
      flowSignal = opts.signal
      await new Promise<void>((resolve) => opts.signal?.addEventListener('abort', () => resolve(), { once: true }))
      return { authorized: false, error: 'OAuth authorization was cancelled' }
    })
    const jobId = await startTest(server, { registration: { name: 'remote', type: 'http', url: 'https://mcp.example.test/mcp', oauth: true } })
    await vi.waitFor(() => expect(flowSignal).toBeDefined())
    expect(flowSignal!.aborted).toBe(false)
    await server.inject({ method: 'POST', url: `/jobs/${jobId}/cancel` })
    expect(flowSignal!.aborted).toBe(true)
  })

  it('a connect gets the job signal, so a cancel closes a server still starting', async () => {
    const server = setup({ routes: { gaps: { uvManager } } })
    const before = h.FakeManager.instances.length
    const jobId = await startTest(server, { registration: { name: 'remote', type: 'http', url: 'https://mcp.example.test/mcp' } })
    await awaitJob(server, jobId)
    const manager = h.FakeManager.instances[before]
    expect(manager.connectOptions).toEqual([{ signal: expect.any(AbortSignal) }])
  })

  it('without an app OAuth store an OAuth remote fails plainly', async () => {
    const server = setup()
    const jobId = await startTest(server, { registration: { name: 'remote', type: 'http', url: 'https://mcp.example.test/mcp', oauth: true } })
    const job = await awaitJob(server, jobId)
    expect(job.result).toMatchObject({ success: false, oauthRan: true, error: 'MCP OAuth sign-in is not available on this host: it has no app-level OAuth token store.' })
    expect(h.oauthFlow).not.toHaveBeenCalled()
  })
})

describe('OAuth status and sign-out', () => {
  it('status is a flag only; sign-out clears the store record', async () => {
    const view = { get: vi.fn(async () => ({ tokens: { access_token: TOKEN, token_type: 'bearer', refresh_token: TOKEN }, updatedAt: 1 })), save: vi.fn(), invalidate: vi.fn(async () => {}) }
    const store = { forServer: vi.fn(() => view) }
    const server = setup({ routes: { gaps: { mcpAppOAuthStore: store } } })
    const status = await server.inject({ method: 'GET', url: '/admin/mcp/oauth/status?name=remote&url=https%3A%2F%2Fmcp.example.test%2Fmcp' })
    expect(status.json()).toEqual({ signedIn: true, hasClient: false })
    expect(status.body).not.toContain(TOKEN)
    expect(store.forServer).toHaveBeenCalledWith('remote')
    expect(view.get).toHaveBeenCalledWith('https://mcp.example.test/mcp')
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/oauth/status' })).json()).toEqual({ signedIn: false })
    const out = await server.inject({ method: 'POST', url: '/admin/mcp/oauth/signout', payload: { name: 'remote' } })
    expect(out.json()).toEqual({ success: true })
    expect(store.forServer).toHaveBeenLastCalledWith('remote')
    expect(view.invalidate).toHaveBeenCalledWith('', 'all')
  })

  it('a Settings server that signs in with its own auth command is answered by name, without a store or url', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'adf-daemon-authstatus-'))
    const prev = process.env.ADF_USER_DATA_DIR
    process.env.ADF_USER_DATA_DIR = userData
    cleanups.push(() => {
      if (prev === undefined) delete process.env.ADF_USER_DATA_DIR
      else process.env.ADF_USER_DATA_DIR = prev
      rmSync(userData, { recursive: true, force: true })
    })
    const gmail = {
      id: 'g', name: 'gmail', type: 'npm', npmPackage: '@gongrzhe/server-gmail-autoauth-mcp', auth: true, runLocation: 'host',
      credentialFiles: [{ path: '~/.gmail-mcp/gcp-oauth.keys.json', required: true }, { path: '~/.gmail-mcp/credentials.json' }],
    }
    const server = setup({}, { mcpServers: [gmail, { ...gmail, id: 'a', name: 'gmail-agent', credentialStorage: 'agent' }] })
    const folder = join(userData, 'mcp-home', 'app', 'gmail', '.gmail-mcp')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'gcp-oauth.keys.json'), '{}')
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/oauth/status?name=gmail' })).json()).toEqual({ signedIn: false, byName: true })
    writeFileSync(join(folder, 'credentials.json'), '{}')
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/oauth/status?name=gmail' })).json()).toEqual({ signedIn: true, byName: true })
    // Unknown: no signedIn key at all.
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/oauth/status?name=gmail-agent' })).json()).toEqual({ byName: true })
  })

  it('without a store: signed out, and sign-out refuses', async () => {
    const server = setup()
    expect((await server.inject({ method: 'GET', url: '/admin/mcp/oauth/status?name=x&url=https%3A%2F%2Fx.test' })).json()).toEqual({ signedIn: false })
    expect((await server.inject({ method: 'POST', url: '/admin/mcp/oauth/signout', payload: { name: 'x' } })).json().success).toBe(false)
  })
})

describe('POST /admin/mcp/python-runtime', () => {
  it('runs as a job with the daemon UvManager', async () => {
    const server = setup({ routes: { gaps: { uvManager } } })
    const res = await server.inject({ method: 'POST', url: '/admin/mcp/python-runtime' })
    expect(res.statusCode).toBe(202)
    const job = await awaitJob(server, res.json().jobId)
    expect(job).toMatchObject({ kind: 'mcp.python-runtime', state: 'succeeded', result: { success: true, uvAvailable: true, uvVersion: '0.5.1', pythonAvailable: true, uvPath: '/bin/uv' } })
  })

  it('a second request while one runs joins it instead of downloading twice', async () => {
    let release!: () => void
    const slowUv = { ...uvManager, ensureUv: vi.fn(() => new Promise<string>((r) => { release = () => r('/bin/uv') })) }
    const server = setup({ routes: { gaps: { uvManager: slowUv } } })
    const first = (await server.inject({ method: 'POST', url: '/admin/mcp/python-runtime' })).json()
    const second = (await server.inject({ method: 'POST', url: '/admin/mcp/python-runtime' })).json()
    expect(second.jobId).toBe(first.jobId)
    expect(second.job.joined).toBe(true)
    await vi.waitFor(() => expect(slowUv.ensureUv).toHaveBeenCalledTimes(1))
    release()
    expect((await awaitJob(server, first.jobId)).state).toBe('succeeded')
    // Once it finished, a new request starts a new job.
    const third = (await server.inject({ method: 'POST', url: '/admin/mcp/python-runtime' })).json()
    expect(third.jobId).not.toBe(first.jobId)
  })
})
