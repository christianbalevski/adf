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
import { WsConnectionManager } from '../../src/main/services/ws-connection-manager'
import { MAX_INLINE_ATTACHMENT_BYTES, MAX_WS_PAYLOAD_BYTES, MESH_INBOX_BODY_LIMIT } from '../../src/main/services/mesh-limits'
import { extractRawPublicKey, generateEd25519KeyPair, publicKeyToDid } from '../../src/main/crypto/identity-crypto'
import WebSocket, { WebSocketServer } from 'ws'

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
  const { mesh, filePath } = meshAgent(limit)
  return (address: string) => mesh.sendMessage(filePath, 'did:key:zPeer', address, 'hello')
}

function meshAgent(limit?: { mode: 'offline' }) {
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
  return { mesh, filePath, agent, networks }
}

/** An agent here and a peer that is connected to it over a WebSocket. */
async function connectedPeer(opts: { requireSignature?: boolean } = {}) {
  const local = meshAgent()
  const connections = new WsConnectionManager({ ...local.mesh.createWsDelegate(), requiresSignature: () => opts.requireSignature === true }, local.networks)
  local.mesh.setWsConnectionManager(connections)
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_WS_PAYLOAD_BYTES })
  server.on('connection', (socket: WebSocket) => connections.handleInboundUpgrade(local.filePath, socket, { method: 'WS', path: '/ws' } as never))
  await new Promise(done => server.once('listening', done))
  cleanups.push(() => { connections.stopAll(); for (const client of server.clients) client.terminate(); server.close() })

  const keys = generateEd25519KeyPair()
  const did = publicKeyToDid(extractRawPublicKey(keys.publicKey))
  const received: string[] = []
  const peerLog: unknown[][] = []
  const peer = new WsConnectionManager({
    getAgentDid: () => did,
    getPrivateKey: () => keys.privateKey,
    processIngressMessage: async (_file: string, message: { payload: { content: string } }) => { received.push(message.payload.content); return message.payload.content === 'refuse me' ? { error: 'Blocked' } : {} },
    getWorkspace: () => ({ getAgentConfig: () => ({ id: 'peer-1' }), insertLog: (...entry: unknown[]) => { peerLog.push(entry) } }),
  } as never, new AgentNetworks())
  cleanups.push(() => peer.stopAll())
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`
  expect((await peer.connectOutbound('peer.adf', { id: 'a', url, enabled: true, auto_reconnect: false })).error).toBeUndefined()
  const send = (address: string, content: string) => local.mesh.sendMessage(local.filePath, did, address, content)
  const outbox = () => local.agent.workspace.getOutbox().map(m => m.status).sort()
  return { received, send, outbox, url, local, connections, did, peerLog }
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

it('a message over the HTTP limit is not sent and names its size; a server with a lower limit is named as the cause', async () => {
  let requests = 0
  const peer = await listen((req, res) => { requests++; req.resume(); req.on('end', () => { res.writeHead(413); res.end() }) })
  const { mesh, filePath, agent } = meshAgent()
  const send = (content: string) => mesh.sendMessage(filePath, 'did:key:zPeer', `${peer.url}/inbox`, content)
  expect((await send('x'.repeat(MESH_INBOX_BODY_LIMIT))).error).toMatch(/not sent.*\(34 MiB\) as sent, over the limit of 34 MiB for one message over HTTP/)
  expect(requests).toBe(0)
  expect(agent.workspace.getOutbox()).toEqual([])
  expect((await send('x'.repeat(1024 * 1024))).error).toMatch(/HTTP 413\. The message is 1 MiB, more than this server accepts/)
}, 30_000)

describe('msg_send to a peer connected over a WebSocket', () => {
  const large = 'x'.repeat(MAX_WS_PAYLOAD_BYTES)

  it('is not sent when the message is over the WebSocket limit, and the connection stays', async () => {
    const { received, send, outbox } = await connectedPeer()
    expect(await send('http://127.0.0.1:1/inbox', large)).toMatchObject({ success: false, error: expect.stringMatching(/not sent.*limit of 64 MiB for one message over a WebSocket/) })
    expect(outbox()).toEqual([])
    expect((await send('http://127.0.0.1:1/inbox', 'small')).success).toBe(true)
    await vi.waitFor(() => expect(received).toEqual(['small']))
  }, 60_000)

  it('goes over HTTP when the connection fails, unless it is over the HTTP limit', async () => {
    const bodies: number[] = []
    const inbox = await listen((req, res) => { req.resume(); req.on('end', () => { bodies.push(1); res.writeHead(202); res.end('{}') }) })
    const { send, connections, outbox } = await connectedPeer()
    vi.spyOn(connections, 'send').mockResolvedValue({ success: false, error: 'closed' })
    expect(await send(`${inbox.url}/inbox`, 'small')).toMatchObject({ success: true, statusCode: 202 })
    expect(await send(`${inbox.url}/inbox`, 'x'.repeat(40 * 1024 * 1024))).toMatchObject({ success: false, error: expect.stringMatching(/connection to the recipient failed.*limit of 34 MiB/) })
    expect(bodies).toHaveLength(1)
    expect(outbox()).toEqual(['delivered', 'failed'])
  }, 60_000)

  it('a message that the recipient refuses is in the log of the recipient', async () => {
    const { send, peerLog } = await connectedPeer()
    await send('http://127.0.0.1:1/inbox', 'refuse me')
    await vi.waitFor(() => expect(peerLog.flat()).toContainEqual(expect.stringMatching(/^Refused a message from did:key:.*: Blocked$/)))
  })

  it("is not sent when the sender's block list holds the DID of the peer", async () => {
    const { local, send, outbox, received, did } = await connectedPeer()
    const { url } = await listen((_req, res) => { res.writeHead(500); res.end() })
    const setBlockList = (list: string[]) => { local.mesh.getServableAgent('agent-1')!.config.messaging!.block_list = list }
    // The connection is in use once the first message went over it.
    await vi.waitFor(async () => expect((await send(url, 'open')).success).toBe(true))
    await vi.waitFor(() => expect(received).toEqual(['open']))
    const before = outbox()
    setBlockList([did])
    expect(await send(url, 'blocked')).toEqual({ success: false, error: "Recipient is blocked by sender's allow/block list" })
    expect(outbox()).toEqual(before)
    setBlockList([])
    expect((await send(url, 'open again')).success).toBe(true)
    await vi.waitFor(() => expect(received).toEqual(['open', 'open again']))
  })

  it('sends an attachment up to the attachment limit, and nothing with a larger one', async () => {
    const { local, send, outbox, received, did } = await connectedPeer()
    const attach = (size: number) => {
      local.agent.workspace.writeFileBuffer('f.bin', Buffer.alloc(size))
      return local.mesh.sendMessage(local.filePath, did, 'http://127.0.0.1:1/inbox', `file of ${size}`, undefined, undefined, undefined, ['f.bin'])
    }
    expect(await attach(40 * 1024 * 1024)).toMatchObject({ success: false, error: expect.stringMatching(/"f\.bin" is 41943040 bytes, over the limit of 26214400 bytes/) })
    expect(outbox()).toEqual([])
    expect((await attach(MAX_INLINE_ATTACHMENT_BYTES)).success).toBe(true)
    expect((await send('http://127.0.0.1:1/inbox', 'last')).success).toBe(true)
    await vi.waitFor(() => expect(received).toEqual([`file of ${MAX_INLINE_ATTACHMENT_BYTES}`, 'last']), 10_000)
  }, 60_000)

  it('an unreachable inbox of a peer with an older ADF version: the error and the log say to update it', async () => {
    const unreachable = 'http://127.0.0.1:1/inbox'
    for (const requireSignature of [false, true]) {
      const { local, url } = await connectedPeer({ requireSignature })
      const keys = generateEd25519KeyPair()
      const did = publicKeyToDid(extractRawPublicKey(keys.publicKey))
      const send = () => local.mesh.sendMessage(local.filePath, did, unreachable, 'hello')
      expect((await send()).error).not.toMatch(/older ADF/)

      const older = new WebSocket(url)
      cleanups.push(() => older.terminate())
      const answer = new Promise(done => older.once('message', done))
      older.once('open', () => older.send(JSON.stringify({ type: 'auth', did, nonce: 'n', timestamp: Date.now(), signature: 'ed25519:x' })))
      await answer
      expect((await send()).error).toMatch(/older ADF version.*Update ADF on the recipient's computer/)
      expect(local.agent.workspace.getLogs(20).some(l => l.event === 'delivery_failed' && /Update ADF/.test(l.message))).toBe(true)

      // The updated peer connects, and its mail uses the connection again.
      const updated = new WsConnectionManager({
        getAgentDid: () => did, getPrivateKey: () => keys.privateKey, processIngressMessage: async () => ({}),
        getWorkspace: () => ({ getAgentConfig: () => ({ id: 'peer-2' }), insertLog: () => {} }),
      } as never, new AgentNetworks())
      cleanups.push(() => updated.stopAll())
      const { connection_id: id } = await updated.connectOutbound('peer.adf', { id: 'b', url, enabled: true, auto_reconnect: false })
      expect((await send()).success).toBe(true)
      updated.disconnect(id!, 'peer.adf')
      await vi.waitFor(async () => expect((await send()).error).toMatch(/HTTP delivery failed/))
      expect((await send()).error).not.toMatch(/older ADF/)
    }
  }, 30_000)
})
