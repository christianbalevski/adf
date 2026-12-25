import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), `adf-delivery-egress-${process.pid}`), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

const guard = vi.hoisted(() => ({ port: 1 }))
vi.mock('../../src/main/utils/guarded-fetch', async (original) => ({
  ...await original<typeof import('../../src/main/utils/guarded-fetch')>(),
  daemonGuardPort: () => guard.port,
}))

import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { AgentNetworks } from '../../src/main/services/agent-network'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function listen(handler: RequestListener): Promise<{ port: number; url: string }> {
  const server = createServer(handler)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  const port = (server.address() as { port: number }).port
  return { port, url: `http://127.0.0.1:${port}` }
}

function sender(limit?: { mode: 'offline' }) {
  const networks = new AgentNetworks()
  const dir = mkdtempSync(join(tmpdir(), 'adf-delivery-egress-'))
  const filePath = join(dir, 'agent-1.adf')
  const agent = createHeadlessAgent({
    networks, filePath, name: 'agent-1', provider: new MockLLMProvider(),
    createOptions: { handle: 'agent-1', messaging: { mode: 'proactive', visibility: 'localhost', receive: true } as never },
  })
  const mesh = new MeshManager([dir], networks)
  if (limit) networks.bind(agent.workspace.getAgentConfig().id, JSON.stringify(limit))
  mesh.enableMesh()
  mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor)
  cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
  return (address: string) => mesh.sendMessage(filePath, 'did:key:zPeer', address, 'hello')
}

describe('msg_send delivery to another runtime', () => {
  it('never reaches the daemon control API, directly or through a redirect', async () => {
    const reached: string[] = []
    const daemon = await listen((req, res) => { reached.push(req.url!); res.end('{}') })
    guard.port = daemon.port
    const peer = await listen((_req, res) => { res.writeHead(307, { location: `${daemon.url}/agents` }); res.end() })
    const send = sender()
    for (const address of [`${daemon.url}/inbox`, `${peer.url}/agents/agent-2/inbox`]) {
      const result = await send(address)
      expect(result.success).toBe(false)
      expect(result.error).toMatch(/daemon control API/)
    }
    expect(reached).toEqual([])
  })

  it('delivers on loopback, takes the message along a redirect, and stops reading an oversized answer', async () => {
    const bodies: string[] = []
    const home = await listen((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        bodies.push((JSON.parse(body) as { payload: { content: string } }).payload.content)
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(req.url === '/big' ? `"${'x'.repeat(200_000)}"` : JSON.stringify({ message_id: 'in-1' }))
      })
    })
    const moved = await listen((_req, res) => { res.writeHead(307, { location: `${home.url}/inbox` }); res.end() })
    const send = sender()
    expect(await send(`${home.url}/inbox`)).toMatchObject({ success: true, statusCode: 202 })
    expect(await send(`${moved.url}/inbox`)).toMatchObject({ success: true, statusCode: 202 })
    expect(await send(`${home.url}/big`)).toMatchObject({ success: true, statusCode: 202 })
    expect(bodies).toEqual(['hello', 'hello', 'hello'])
  })

  it('keeps the network limit of the sender', async () => {
    const reached: string[] = []
    const peer = await listen((req, res) => { reached.push(req.url!); res.end('{}') })
    const result = await sender({ mode: 'offline' })(`${peer.url}/inbox`)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/network limit/)
    expect(reached).toEqual([])
  })
})
