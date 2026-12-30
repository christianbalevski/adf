import { AgentNetworks } from '../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { request } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), `adf-mesh-scope-${process.pid}`), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { MeshServer } from '../../src/main/services/mesh-server'
import type { AdfCallHandler } from '../../src/main/runtime/adf-call-handler'
import type { CodeSandboxService } from '../../src/main/runtime/code-sandbox'
import type { WsConnectionManager } from '../../src/main/services/ws-connection-manager'
import type { AgentConfig } from '../../src/shared/types/adf-v02.types'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Execute = (sandboxId: string, call: { arg?: { headers: Record<string, string> } } | undefined) => unknown

// Counted up, so no two servers here share a port: fetch keeps connections per address.
let nextPort = 39_000 + Math.floor(Math.random() * 1_900)

/** One runtime with a `localhost` agent (agent-1) and a `lan` agent (agent-2), served on loopback. */
async function standUp(opts: { config?: Partial<AgentConfig>; execute?: Execute } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-mesh-scope-'))
  const mesh = new MeshManager([dir], new AgentNetworks())
  mesh.enableMesh()
  const execute = async (id: string, _code: string, ...rest: unknown[]) =>
    ({ result: opts.execute?.(id, (rest[3] as { call?: never })?.call) ?? { status: 200, body: 'ok' } })
  const sandbox = {
    execute,
    executeIsolated: execute,
    getResourceStats: () => ({ maxCold: 4 }),
    destroy: () => {},
  } as unknown as CodeSandboxService
  const handler = {
    getEnabledToolNames: () => [], getHilToolNames: () => [], setAuthorizationContext: () => {}, handleCall: async () => null,
  } as unknown as AdfCallHandler
  for (const [handle, visibility] of [['agent-1', 'localhost'], ['agent-2', 'lan']] as const) {
    const filePath = join(dir, `${handle}.adf`)
    const agent = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: handle, provider: new MockLLMProvider(), createOptions: { handle } })
    agent.workspace.writeFile('public/index.html', '<h1>page</h1>')
    agent.workspace.writeFile('lib/api.js', 'async function get() {}')
    const base = agent.workspace.getAgentConfig()
    agent.workspace.setAgentConfig({
      ...base,
      messaging: { ...base.messaging, visibility },
      serving: { public: { enabled: true }, api: [{ method: 'WS', path: '/ws', lambda: 'lib/api.js:get' }] },
      ...(handle === 'agent-1' ? opts.config : {}),
    } as AgentConfig)
    mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor, handler, sandbox, null)
    cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
  }
  const port = nextPort++
  const server = new MeshServer(sandbox, { get: (k: string) => (k === 'meshPort' ? port : undefined) })
  server.setMeshManager(mesh)
  server.setWsConnectionManager({ handleInboundUpgrade: (_f: string, socket: { close(): void }) => socket.close() } as unknown as WsConnectionManager)
  // LAN mode would open listeners for the lan agent; loopback is enough here.
  vi.spyOn(server as never as { wantedBindMode(): string }, 'wantedBindMode').mockReturnValue('loopback')
  await server.start()
  cleanups.push(() => server.stop())
  return { port: server.getPort(), mesh }
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; cache?: string }> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode!, body, cache: res.headers['x-cache'] as string | undefined }))
    }).on('error', reject).end()
  })
}

/** The upgrade's outcome: 'open', or the HTTP status it was refused with. */
function upgrade(port: number, handle: string, headers: Record<string, string>): Promise<'open' | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agents/${handle}/ws`, { headers })
    ws.on('open', () => { resolve('open'); ws.terminate() })
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode!); ws.terminate() })
    ws.on('error', reject)
  })
}

describe('which loopback requests count as this computer', () => {
  it('a website name on the mesh port does not: a localhost agent refuses it, a lan agent still answers', async () => {
    const { port } = await standUp()
    const foreign = { host: `attacker.example:${port}` }
    expect((await get(port, '/agents/agent-1/', foreign)).status).toBe(403)
    expect((await get(port, '/agents/agent-1/', { host: `attacker.example.:${port}` })).status).toBe(403)
    expect((await get(port, '/agents/agent-1/', { ...foreign, 'x-forwarded-for': '192.0.2.1' })).status).toBe(403)
    expect((await get(port, '/agents/agent-2/', foreign)).status).toBe(200)
    const listed = JSON.parse((await get(port, '/agents', foreign)).body) as Array<{ handle: string }>
    expect(listed.map((c) => c.handle)).toEqual(['agent-2'])
  })

  it('local names, addresses, container and tailnet names, and tunnels on their own port do', async () => {
    const { port } = await standUp()
    for (const host of [
      `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `192.0.2.5:${port}`, `agent.localhost:${port}`,
      `${hostname()}:${port}`, `box-1:${port}`, `box-1.local:${port}`, `box-1.tail0000.ts.net:${port}`, `host.docker.internal:${port}`,
      'agent.example.com', 'agent.example.com:8443',
    ]) expect((await get(port, '/agents/agent-1/', { host })).status, host).toBe(200)
  })

  it('a tunnel on the mesh port does when an agent advertises that address', async () => {
    const { port, mesh } = await standUp()
    const agent = mesh.getServableAgent('agent-1')!
    const host = `agent.example.com:${port}`
    expect((await get(port, '/agents/agent-1/', { host })).status).toBe(403)
    agent.config.card = { endpoints: { inbox: `http://${host}/agents/agent-1/inbox` } } as never
    expect((await get(port, '/agents/agent-1/', { host })).status).toBe(200)
  })

  it("a WebSocket opened by another website's page does not; the agent's own page, local pages, proxies and clients without an Origin do", async () => {
    const { port } = await standUp()
    for (const origin of ['https://attacker.example', 'http://203.0.113.9', 'null']) {
      expect(await upgrade(port, 'agent-1', { origin }), origin).toBe(403)
      expect(await upgrade(port, 'agent-2', { origin }), origin).toBe('open')
    }
    const allowed: Array<Record<string, string>> = [
      {},
      { origin: `http://127.0.0.1:${port}` },
      { origin: 'http://localhost:3000' },
      { origin: 'chrome-extension://abc' },
      { origin: 'https://agent.example.com', host: 'agent.example.com' },
      { origin: 'https://agent.example.com', 'x-forwarded-for': '192.0.2.1' },
    ]
    for (const headers of allowed) expect(await upgrade(port, 'agent-1', headers), JSON.stringify(headers)).toBe('open')
  })
})

describe('cached API responses', () => {
  const route = (extra: object = {}) => ({
    serving: { public: { enabled: false }, api: [{ method: 'GET', path: '/data', lambda: 'lib/api.js:get', cache_ttl_ms: 60_000, ...extra }] },
    security: { require_middleware_authorization: false },
  }) as unknown as Partial<AgentConfig>
  const PATH = '/agents/agent-1/data'

  it('runs the route middleware before answering from the cache', async () => {
    let calls = 0
    const { port } = await standUp({
      config: route({ middleware: [{ lambda: 'lib/api.js:get' }] }),
      execute: (id, call) => id.includes(':mw:')
        ? (JSON.stringify(call).includes('"x-key":"good"') ? {} : { reject: { code: 401, reason: 'no' } })
        : { status: 200, body: `answer ${++calls}` },
    })
    expect(await get(port, PATH, { 'x-key': 'good' })).toEqual({ status: 200, body: 'answer 1', cache: 'MISS' })
    expect(await get(port, PATH, { 'x-key': 'good' })).toEqual({ status: 200, body: 'answer 1', cache: 'HIT' })
    expect((await get(port, PATH)).status).toBe(401)
  })

  it('shares an answer between plain requests, never between callers with different credentials', async () => {
    const { port } = await standUp({
      config: route(),
      execute: (_id, call) => ({ status: 200, body: `for ${call?.arg?.headers.authorization ?? call?.arg?.headers.cookie ?? 'anyone'}` }),
    })
    const seen = async (headers: Record<string, string>) => { const r = await get(port, PATH, headers); return `${r.body} ${r.cache}` }
    expect(await seen({})).toBe('for anyone MISS')
    expect(await seen({ 'user-agent': 'other' })).toBe('for anyone HIT')
    expect(await seen({ authorization: 'Bearer a' })).toBe('for Bearer a MISS')
    expect(await seen({ authorization: 'Bearer b' })).toBe('for Bearer b MISS')
    expect(await seen({ authorization: 'Bearer a' })).toBe('for Bearer a HIT')
    expect(await seen({ cookie: 's=1' })).toBe('for s=1 MISS')
    expect(await seen({})).toBe('for anyone HIT')
  })

  it('keeps apart callers the middleware told apart', async () => {
    const { port } = await standUp({
      config: route({ middleware: [{ lambda: 'lib/api.js:get' }] }),
      execute: (id, call) => id.includes(':mw:')
        ? { data: { method: 'GET', path: '/data', params: {}, query: {}, headers: { 'x-user': /"x-key":"(\w+)"/.exec(JSON.stringify(call))![1] }, body: null } }
        : { status: 200, body: `for ${call?.arg?.headers['x-user']}` },
    })
    expect((await get(port, PATH, { 'x-key': 'one' })).body).toBe('for one')
    expect((await get(port, PATH, { 'x-key': 'two' })).body).toBe('for two')
    expect(await get(port, PATH, { 'x-key': 'one' })).toMatchObject({ body: 'for one', cache: 'HIT' })
  })
})
