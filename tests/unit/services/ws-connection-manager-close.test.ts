/**
 * A connection this side closed stays closed and silent, whatever the peer
 * does about our close frame. Real sockets: the peers here are raw TCP, so a
 * test decides whether and how the close frame is answered.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { WebSocketServer } from 'ws'

import { StreamBindingManager } from '../../../src/main/runtime/stream-binding-manager'
import { WsConnectionManager, type WsManagerDelegate } from '../../../src/main/services/ws-connection-manager'
import type { AgentConfig, ServingApiRoute, WsConnectionConfig } from '../../../src/shared/types/adf-v02.types'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const FILE = 'agent.adf'
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate: () => boolean, ms = 5000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error('Timed out waiting for condition')
}
const portOf = (server: { address(): unknown }) => (server.address() as net.AddressInfo).port

function setup(delegate: Partial<WsManagerDelegate> = {}) {
  const received: string[] = []
  const logs: string[] = []
  const manager = new WsConnectionManager({
    getAgentDid: () => null,
    getPrivateKey: () => null,
    getPublicKey: () => null,
    processIngressMessage: async (_file: string, message: { payload: { content: string } }) => { received.push(message.payload.content); return {} },
    getCodeSandbox: () => null,
    getAdfCallHandler: () => null,
    getWorkspace: () => ({ getAgentConfig: () => ({ id: 'agent' }), insertLog: (_l: string, _o: string, event: string) => { logs.push(event) } }),
    getToolConfig: () => null,
    requiresSignature: () => false,
    ...delegate,
  } as never, new AgentNetworks())
  cleanups.push(() => manager.stopAll())
  return { manager, received, logs }
}

const frame = (opcode: number, data: Buffer) => Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data])
const closeFrame = (code: number) => frame(8, Buffer.from([code >> 8, code & 0xff]))
const alf = (content: string) => frame(1, Buffer.from(JSON.stringify({ from: 'x', payload: { content } })))

/** A WebSocket server; `onClose` is what it does about a client's close frame. */
async function rawServer(onClose: (socket: net.Socket) => void = () => {}) {
  const sockets: net.Socket[] = []
  let closes = 0
  const server = net.createServer(socket => {
    let upgraded = false
    socket.on('error', () => {})
    socket.on('data', data => {
      if (upgraded) {
        if ((data[0] & 0x0f) === 8) { closes++; onClose(socket) }
        return
      }
      upgraded = true
      const key = /sec-websocket-key: (.*)\r\n/i.exec(data.toString())![1]
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      sockets.push(socket)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanups.push(() => { for (const s of sockets) s.destroy(); server.close() })
  return { url: `ws://127.0.0.1:${portOf(server)}`, sockets, closes: () => closes }
}

const RECONNECT_MS = 20
const entry = (id: string, url: string, extra: Partial<WsConnectionConfig> = {}): WsConnectionConfig =>
  ({ id, url, enabled: true, auth: 'none', reconnect_delay_ms: RECONNECT_MS, ...extra })

describe('an outbound connection this side closed does not reconnect', () => {
  const peers: Array<[string, (socket: net.Socket) => void]> = [
    ['drops the TCP connection', socket => socket.destroy()],
    ['answers with another close code', socket => { socket.write(closeFrame(1011)); socket.end() }],
  ]
  for (const [label, onClose] of peers) {
    it(`a removed entry, when the peer ${label}`, async () => {
      const { manager, logs } = setup()
      const peer = await rawServer(onClose)
      manager.registerAgent(FILE, [entry('a', peer.url)])
      await waitFor(() => manager.getConnections(FILE).length === 1)
      manager.applyConfigs(FILE, [entry('a', peer.url)], [])
      await waitFor(() => logs.includes('ws_close'))
      expect(manager.getPendingReconnect(FILE, 'a')).toBe(0)
      await sleep(RECONNECT_MS * 5)
      expect(peer.sockets).toHaveLength(1)
    })
  }

  it('an edited entry ends with one connection, to the new address', async () => {
    const { manager, logs } = setup()
    const old = await rawServer(socket => socket.destroy())
    const fresh = await rawServer()
    manager.registerAgent(FILE, [entry('a', old.url)])
    await waitFor(() => manager.getConnections(FILE).length === 1)
    manager.applyConfigs(FILE, [entry('a', old.url)], [entry('a', fresh.url)])
    await waitFor(() => logs.includes('ws_close') && fresh.sockets.length === 1)
    await sleep(RECONNECT_MS * 5)
    expect(old.sockets).toHaveLength(1)
    expect(manager.getConnections(FILE)).toHaveLength(1)
  })

  for (const by of ['connection id', 'config id'] as const) {
    it(`ws_disconnect by ${by}; ws_connect opens it again`, async () => {
      const { manager, logs } = setup()
      const peer = await rawServer(socket => socket.destroy())
      manager.registerAgent(FILE, [entry('a', peer.url)])
      await waitFor(() => manager.getConnections(FILE).length === 1)
      if (by === 'connection id') manager.disconnect(manager.getConnections(FILE)[0].connection_id, FILE)
      else manager.disconnectByConfigId(FILE, 'a')
      await waitFor(() => logs.includes('ws_close'))
      await sleep(RECONNECT_MS * 5)
      expect(peer.sockets).toHaveLength(1)
      // Only the closed connection was called off: a new one reconnects as usual.
      await manager.connectOutbound(FILE, 'a')
      expect(peer.sockets).toHaveLength(2)
      peer.sockets[1].destroy()
      await waitFor(() => peer.sockets.length === 3)
    })
  }

  it('an entry saved under the id of an open ws_connect connection replaces it', async () => {
    const { manager } = setup()
    const peer = await rawServer(socket => socket.destroy())
    manager.registerAgent(FILE, [])
    await manager.connectOutbound(FILE, entry('x', peer.url))
    manager.upsertConfig(FILE, entry('x', peer.url))
    manager.applyConfigs(FILE, [], [entry('x', peer.url)])
    await waitFor(() => peer.sockets.length === 2)
    await waitFor(() => manager.getConnections(FILE).length === 1)
  })
})

it('a message that arrives after its outbound connection was closed is dropped', async () => {
  const { manager, received } = setup()
  const peer = await rawServer()
  manager.registerAgent(FILE, [entry('a', peer.url)])
  await waitFor(() => manager.getConnections(FILE).length === 1)
  peer.sockets[0].write(alf('before'))
  await waitFor(() => received.length === 1)
  manager.applyConfigs(FILE, [entry('a', peer.url)], [])
  await waitFor(() => peer.closes() === 1)
  peer.sockets[0].write(alf('after'))
  await sleep(50)
  expect(received).toEqual(['before'])
})

describe('inbound connections the saved config no longer accepts', () => {
  const route = { method: 'WS', path: '/ws', lambda: 'ws.ts:onEvent' } as ServingApiRoute
  const config = (patch: Record<string, unknown> = {}): AgentConfig =>
    ({ messaging: { visibility: 'lan' }, serving: { api: [route] }, security: {}, ...patch }) as unknown as AgentConfig

  /** A LAN peer that never answers our close frame. Accepted without the route's lambda: no sandbox runs here. */
  async function silentPeer(manager: WsConnectionManager, scope: 'lan' | 'localhost' = 'lan') {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    cleanups.push(() => { for (const c of server.clients) c.terminate(); server.close() })
    let accepted = false
    server.on('connection', socket => { manager.handleInboundUpgrade(FILE, socket, { ...route, lambda: undefined } as never, { scope }); accepted = true })
    const peer = net.connect(portOf(server), '127.0.0.1')
    cleanups.push(() => peer.destroy())
    const state = { closed: false, closeCode: 0 }
    peer.on('error', () => {})
    peer.on('close', () => { state.closed = true })
    // The close frame can arrive in one chunk with the handshake reply before it.
    let bytes = Buffer.alloc(0)
    peer.on('data', data => {
      bytes = Buffer.concat([bytes, data])
      const at = bytes.indexOf(0x88)
      if (at >= 0 && bytes.length >= at + 4) state.closeCode = bytes.readUInt16BE(at + 2)
    })
    peer.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
    await waitFor(() => accepted)
    const send = (text: string) => {
      const data = Buffer.from(text)
      const length = data.length < 126 ? [0x80 | data.length] : [0x80 | 126, data.length >> 8, data.length & 0xff]
      peer.write(Buffer.concat([Buffer.from([0x81, ...length, 0, 0, 0, 0]), data]))
    }
    return { send, state }
  }
  const inbound = (manager: WsConnectionManager) => manager.getConnections(FILE, { direction: 'inbound' })

  it('lowered visibility: the peer feeds a bound stream nothing more, the stream ends, the socket is cut', async () => {
    const { manager } = setup()
    let received = ''
    const sink = net.createServer(socket => {
      socket.on('data', data => { received += data })
      socket.on('error', () => {})
    })
    await new Promise<void>(resolve => sink.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => sink.close())
    const peer = await silentPeer(manager)
    const port = portOf(sink)
    const streams = new StreamBindingManager('agent', 'agent', FILE, { allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port }] }, manager, null, null, null, new AgentNetworks())
    cleanups.push(() => streams.stopAll())
    await streams.bind({
      a: { kind: 'ws', connection_id: inbound(manager)[0].connection_id },
      b: { kind: 'tcp', host: '127.0.0.1', port },
    })
    peer.send('before;')
    await waitFor(() => received === 'before;')
    manager.closeInboundRefused(FILE, config({ messaging: { visibility: 'localhost' } }))
    peer.send('after;')
    // The stream does not wait for the peer: it ends before the socket is cut.
    await waitFor(() => streams.bindingsSummary().length === 0)
    expect(peer.state.closed).toBe(false)
    await waitFor(() => peer.state.closed)
    expect(peer.state.closeCode).toBe(1008)
    expect(received).toBe('before;')
  })

  it('a peer refused while it authenticates cannot finish authenticating', async () => {
    const { manager } = setup({ requiresSignature: () => true })
    const answered: unknown[] = []
    ;(manager as unknown as { handleServerAuth: (...args: unknown[]) => void }).handleServerAuth = (...args) => { answered.push(args[1]) }
    const peer = await silentPeer(manager)
    manager.closeInboundRefused(FILE, config({ messaging: { visibility: 'localhost' } }))
    await waitFor(() => peer.state.closeCode === 1008)
    peer.send(JSON.stringify({ type: 'auth', did: 'did:key:x' }))
    await sleep(50)
    expect(answered).toEqual([])
  })

  it('a removed WS route closes its connections; other changes do not', async () => {
    const { manager } = setup()
    const peer = await silentPeer(manager)
    manager.closeInboundRefused(FILE, config())
    manager.closeInboundRefused(FILE, config({ serving: { api: [{ ...route, lambda: 'other.ts:onEvent' }, { method: 'WS', path: '/two', lambda: 'x.ts:y' }] } }))
    expect(inbound(manager)).toHaveLength(1)
    // The same path as another method is not the WS route.
    manager.closeInboundRefused(FILE, config({ serving: { api: [{ ...route, method: 'GET' }] } }))
    expect(inbound(manager)).toHaveLength(0)
    await waitFor(() => peer.state.closeCode === 1008)
  })

  it('require_signature turned on closes unsigned connections; one still authenticating is left to finish', async () => {
    const { manager } = setup()
    const unsigned = await silentPeer(manager)
    manager.closeInboundRefused(FILE, config({ security: { require_signature: true } }))
    expect(inbound(manager)).toHaveLength(0)
    await waitFor(() => unsigned.state.closeCode === 1008)

    const strict = setup({ requiresSignature: () => true })
    const pending = await silentPeer(strict.manager)
    strict.manager.closeInboundRefused(FILE, config({ security: { require_signature: true } }))
    await sleep(50)
    expect(pending.state.closeCode).toBe(0)
  })
})
