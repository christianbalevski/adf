/**
 * Who a WebSocket connection is with, and what mail may use it. Real sockets
 * and keys: two connection managers, or one against a peer written out here.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'

import { didToPublicKey, generateEd25519KeyPair, publicKeyToDid, extractRawPublicKey, rawPublicKeyToSpki, signEd25519, verifyEd25519 } from '../../../src/main/crypto/identity-crypto'
import { WsConnectionManager } from '../../../src/main/services/ws-connection-manager'
import { MAX_WS_PAYLOAD_BYTES } from '../../../src/main/services/mesh-limits'
import { newAuthNonce, signTranscript, verifyTranscript } from '../../../src/main/services/ws-handshake'
import type { ServingApiRoute, WsConnectionConfig } from '../../../src/shared/types/adf-v02.types'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const FILE = 'agent-1.adf'
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate: () => boolean, ms = 5000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('Timed out waiting for condition')
}

type Identity = { did: string; privateKey: Buffer }
function identity(): Identity {
  const { privateKey, publicKey } = generateEd25519KeyPair()
  return { did: publicKeyToDid(extractRawPublicKey(publicKey)), privateKey }
}
type Ingress = { from: string; identityVerified?: boolean; remoteDid?: string }

function agent(id: Identity | null, opts: { requireSignature?: boolean } = {}) {
  const ingress: Ingress[] = []
  const lambda: Array<{ type: string; data?: unknown; binary?: boolean; remote_did?: string }> = []
  const manager = new WsConnectionManager({
    getAgentDid: () => id?.did ?? null,
    getPrivateKey: () => id?.privateKey ?? null,
    getPublicKey: () => null,
    processIngressMessage: async (_file: string, message: { from: string }, transport: object) => { ingress.push({ from: message.from, ...transport }); return {} },
    getCodeSandbox: () => ({ execute: async (_id: string, _code: string, _t: number, _cb: unknown, _cfg: unknown, o: { call: { arg: never } }) => { lambda.push(o.call.arg); return {} }, destroy: () => {} }),
    getAdfCallHandler: () => ({}),
    getWorkspace: () => ({ getAgentConfig: () => ({ id: 'agent-1' }), insertLog: () => {}, readFile: () => 'export function onEvent() {}', isFileAuthorized: () => false }),
    getToolConfig: () => ({ enabledTools: [], hilTools: [] }),
    requiresSignature: () => opts.requireSignature === true,
  } as never, new AgentNetworks())
  cleanups.push(() => manager.stopAll())
  return { manager, ingress, lambda }
}

async function listen(onConnection: (socket: WebSocket) => void): Promise<string> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_WS_PAYLOAD_BYTES })
  cleanups.push(() => new Promise(resolve => { for (const c of server.clients) c.terminate(); server.close(resolve) }))
  server.on('connection', onConnection)
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const serve = (manager: WsConnectionManager) => listen(socket =>
  manager.handleInboundUpgrade(FILE, socket, { method: 'WS', path: '/ws', lambda: 'ws.ts:onEvent' } as ServingApiRoute))

const connect = (manager: WsConnectionManager, url: string, extra: Partial<WsConnectionConfig> = {}) =>
  manager.connectOutbound(FILE, { id: 'a', url, enabled: true, auto_reconnect: false, ...extra })

/** A client written out: what it received, and why it was closed. */
async function rawClient(url: string) {
  const socket = new WebSocket(url)
  cleanups.push(() => socket.terminate())
  const messages: Array<Record<string, unknown>> = []
  const state = { code: 0 }
  socket.on('message', data => messages.push(JSON.parse(data.toString())))
  socket.on('close', code => { state.code = code })
  socket.on('error', () => {})
  await new Promise(resolve => socket.once('open', resolve))
  return { socket, messages, state, send: (value: unknown) => socket.send(JSON.stringify(value)) }
}
/** The first message of a version 1 client. */
function version1Auth(id: Identity, timestamp: unknown = Date.now()) {
  const nonce = newAuthNonce()
  return { type: 'auth', did: id.did, nonce, timestamp, signature: `ed25519:${signEd25519(Buffer.from(`${id.did}${nonce}${timestamp}`), id.privateKey)}` }
}

describe('two current runtimes', () => {
  it('prove their DIDs to each other, and mail uses the connection both ways', async () => {
    const [a, b] = [identity(), identity()]
    const server = agent(b, { requireSignature: true })
    const client = agent(a)
    const url = await serve(server.manager)
    for (const extra of [{}, { did: b.did }, { auth: 'required' as const }]) {
      const result = await connect(client.manager, url, extra)
      expect(result.error).toBeUndefined()
      expect(client.manager.findConnectionByDid(FILE, b.did)).toBe(result.connection_id)
      expect(server.manager.findConnectionByDid(FILE, a.did)).not.toBeNull()
      client.manager.disconnect(result.connection_id!, FILE)
      await waitFor(() => server.manager.getConnections(FILE).length === 0)
    }
  })

  it('also where no signature is required: replies reach a client that has no address', async () => {
    const [a, b] = [identity(), identity()]
    const server = agent(b)
    const client = agent(a)
    const result = await connect(client.manager, await serve(server.manager), { did: b.did, auth: 'required' })
    expect(result.error).toBeUndefined()
    const reply = server.manager.findConnectionByDid(FILE, a.did)
    expect(reply).not.toBeNull()
    // Mail for that agent goes to its inbox, not to the route's lambda.
    expect(client.manager.findConnectionByDid(FILE, b.did)).toBeNull()
    // It may pass on messages of others; only its own are from a verified identity.
    const other = identity().did
    for (const from of [b.did, other]) await server.manager.send(reply!, JSON.stringify({ from, payload: { content: 'x' } }), FILE)
    await waitFor(() => client.ingress.length === 2)
    expect(client.ingress).toEqual([
      { from: b.did, identityVerified: true, remoteDid: b.did },
      { from: other, identityVerified: false, remoteDid: b.did },
    ])
    // No handshake message reached the lambda.
    expect(server.lambda.filter(e => e.type === 'message')).toEqual([])
  })

  it('a server that requires signatures cannot send in the name of another', async () => {
    const [a, b] = [identity(), identity()]
    const server = agent(b, { requireSignature: true })
    const client = agent(a)
    await connect(client.manager, await serve(server.manager))
    await server.manager.send(server.manager.findConnectionByDid(FILE, a.did)!, JSON.stringify({ from: identity().did, payload: { content: 'x' } }), FILE)
    await waitFor(() => client.manager.getConnections(FILE).length === 0)
    expect(client.ingress).toEqual([])
  })

  it('auth: none sends nothing and receives nothing of the handshake', async () => {
    const server = agent(identity())
    const client = await rawClient(await serve(server.manager))
    client.send({ hello: 1 })
    await waitFor(() => server.lambda.some(e => e.type === 'message'))
    expect(client.messages).toEqual([])
    expect(server.lambda.find(e => e.type === 'message')).toMatchObject({ data: '{"hello":1}', remote_did: 'anonymous' })
  })
})

describe('the proof is for one side, one peer and one connection', () => {
  const [a, b] = [identity(), identity()]
  const transcript = { clientDid: a.did, serverDid: b.did, clientNonce: newAuthNonce(), serverNonce: newAuthNonce() }

  it('every value and the role are covered; malformed values never verify', () => {
    const signature = signTranscript('client', transcript, a.privateKey)
    expect(verifyTranscript('client', transcript, signature)).toBe(true)
    for (const changed of [
      { serverDid: identity().did }, { clientNonce: newAuthNonce() }, { serverNonce: newAuthNonce() }, { clientNonce: `${transcript.clientNonce}\n` },
    ]) expect(verifyTranscript('client', { ...transcript, ...changed }, signature)).toBe(false)
    // The same agent on both ends: its client signature is not a server's.
    const self = { ...transcript, serverDid: a.did }
    expect(verifyTranscript('server', self, signTranscript('client', self, a.privateKey))).toBe(false)
  })

  /** Runs the handshake up to the proof, which `answer` makes from the challenge. */
  async function prove(answer: (challenge: Record<string, unknown>, nonce: string) => Record<string, unknown>, requireSignature = true) {
    const server = agent(b, { requireSignature })
    const client = await rawClient(await serve(server.manager))
    const nonce = newAuthNonce()
    client.send({ type: 'auth', version: 2, did: a.did, nonce })
    await waitFor(() => client.messages.length === 1)
    client.send(answer(client.messages[0], nonce))
    await waitFor(() => client.messages.length === 2)
    return { server, client, result: client.messages[1] }
  }
  const proof = (challenge: Record<string, unknown>, nonce: string, serverDid = b.did) => ({
    type: 'auth', version: 2, did: a.did, nonce, server_nonce: challenge.nonce,
    signature: signTranscript('client', { clientDid: a.did, serverDid, clientNonce: nonce, serverNonce: challenge.nonce as string }, a.privateKey),
  })

  it('a proof made for another server, or for another challenge is refused', async () => {
    for (const requireSignature of [true, false]) {
      for (const answer of [
        (c: Record<string, unknown>, n: string) => proof(c, n, identity().did),
        (_c: Record<string, unknown>, n: string) => proof({ nonce: newAuthNonce() }, n),
        (c: Record<string, unknown>, n: string) => ({ ...proof(c, n), did: identity().did }),
      ]) {
        const { server, client, result } = await prove(answer, requireSignature)
        expect(result).toMatchObject({ type: 'auth_result', success: false })
        await waitFor(() => client.state.code === 4001)
        expect(server.manager.findConnectionByDid(FILE, a.did)).toBeNull()
      }
    }
  })

  it('a proof holds no time, so the clocks of the two sides do not have to agree', async () => {
    for (const requireSignature of [true, false]) {
      expect((await prove((c, n) => proof(c, n), requireSignature)).result).toMatchObject({ success: true, server_did: b.did })
    }
    const sent: string[] = []
    const server = agent(b, { requireSignature: true })
    const url = await listen(socket => {
      socket.on('message', data => sent.push(data.toString()))
      server.manager.handleInboundUpgrade(FILE, socket, { method: 'WS', path: '/ws', lambda: 'ws.ts:onEvent' } as ServingApiRoute)
    })
    expect((await connect(agent(a).manager, url)).error).toBeUndefined()
    expect(sent.map(m => Object.keys(JSON.parse(m)))).toEqual([['type', 'version', 'did', 'nonce'], ['type', 'version', 'did', 'nonce', 'server_nonce', 'signature']])
  })
})

describe('a version 1 client', () => {
  it('connects where no signature is required, as a claim: no mail, and nothing signed for it', async () => {
    const [a, b] = [identity(), identity()]
    const server = agent(b)
    const client = await rawClient(await serve(server.manager))
    client.send(version1Auth(a))
    await waitFor(() => client.messages.length === 1)
    expect(client.messages).toEqual([{ type: 'auth_result', success: true, server_did: b.did }])
    expect(server.manager.getConnections(FILE)[0].remote_did).toBe(a.did)
    expect(server.manager.findConnectionByDid(FILE, a.did)).toBeNull()
    // The lambda can still answer on the connection itself.
    client.send({ hello: 1 })
    await waitFor(() => server.lambda.some(e => e.type === 'message'))
    const event = server.lambda.find(e => e.type === 'message') as unknown as { connection_id: string }
    expect(await server.manager.send(event.connection_id, '{"ok":1}', FILE)).toEqual({ success: true })
    await waitFor(() => client.messages.length === 2)
  })

  it('is refused with the reason where a signature is required, whatever its timestamp', async () => {
    for (const timestamp of [Date.now(), 'x']) {
      const server = agent(identity(), { requireSignature: true })
      const client = await rawClient(await serve(server.manager))
      client.send(version1Auth(identity(), timestamp))
      await waitFor(() => client.state.code === 4001)
      expect(client.messages).toHaveLength(1)
      expect(client.messages[0]).toMatchObject({ success: false, error: expect.stringMatching(/version 1 .*not accepted/) })
      expect(server.manager.getConnections(FILE)).toEqual([])
    }
  })
})

describe('a version 1 server', () => {
  /** Accepts a claim, or requires a version 1 signature. */
  async function version1Server(id: Identity, requireSignature: boolean) {
    const received: Array<Record<string, unknown>> = []
    const url = await listen(socket => socket.on('message', data => {
      const msg = JSON.parse(data.toString())
      received.push(msg)
      if (msg.type !== 'auth') return
      if (!requireSignature) { socket.send(JSON.stringify({ type: 'auth_result', success: true, server_did: id.did })); return }
      const signature = String(msg.signature ?? '').split(':')[1] ?? ''
      const valid = verifyEd25519(Buffer.from(`${msg.did}${msg.nonce}${msg.timestamp}`), signature, rawPublicKeyToSpki(didToPublicKey(msg.did)!))
      socket.send(JSON.stringify({ type: 'auth_result', success: valid, error: valid ? undefined : 'Internal error' }))
      if (!valid) socket.close(4001, 'Auth failed')
    }))
    return { url, received }
  }

  it('is connected at once and unverified; the client signs nothing', async () => {
    const b = identity()
    const { url, received } = await version1Server(b, false)
    const client = agent(identity())
    const started = Date.now()
    const result = await connect(client.manager, url)
    expect(result.error).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2000)
    expect(received).toHaveLength(1)
    expect(received[0].signature).toBeUndefined()
    expect(client.manager.findConnectionByDid(FILE, b.did)).toBeNull()
  })

  it('fails a connection that needs the server to prove itself', async () => {
    const b = identity()
    const { url } = await version1Server(b, false)
    const client = agent(identity())
    for (const extra of [{ did: b.did }, { auth: 'required' as const }]) {
      expect((await connect(client.manager, url, extra)).error).toMatch(/did not prove its identity/)
      expect(client.manager.getConnections(FILE)).toEqual([])
    }
  })

  it('that requires a signature is refused with a hint, and gets no signature', async () => {
    const { url, received } = await version1Server(identity(), true)
    expect((await connect(agent(identity()).manager, url)).error).toMatch(/older ADF, update it/)
    expect(received.every(m => m.signature === undefined)).toBe(true)
  })

  it('is remembered as one to update, by the DID it stated or the DID that was expected', async () => {
    for (const requireSignature of [false, true]) {
      const b = identity()
      const { url } = await version1Server(b, requireSignature)
      const { manager } = agent(identity())
      expect(manager.needsUpdate(FILE, b.did)).toBe(false)
      await connect(manager, url, requireSignature ? { did: b.did } : {})
      expect(manager.needsUpdate(FILE, b.did)).toBe(true)
    }
  })
})

describe('a pinned DID', () => {
  it('fails on another server, which gets no signature', async () => {
    const received: string[] = []
    const other = agent(identity(), { requireSignature: true })
    const url = await listen(socket => {
      socket.on('message', data => received.push(data.toString()))
      other.manager.handleInboundUpgrade(FILE, socket, { method: 'WS', path: '/ws', lambda: 'ws.ts:onEvent' } as ServingApiRoute)
    })
    expect((await connect(agent(identity()).manager, url, { did: identity().did })).error).toMatch(/Server DID mismatch/)
    await sleep(50)
    expect(received).toHaveLength(1)
    expect(received[0]).not.toContain('signature')
  })

  it('fails when the server states it but does not sign as it', async () => {
    const [b, impostor] = [identity(), identity()]
    for (const sign of [true, false]) {
      let hello: Record<string, unknown>
      const url = await listen(socket => socket.on('message', data => {
        const msg = JSON.parse(data.toString())
        if (!msg.server_nonce) {
          hello = msg
          socket.send(JSON.stringify({ type: 'auth_challenge', version: 2, server_did: b.did, nonce: newAuthNonce(), client_nonce: hello.nonce, signature_required: true }))
          return
        }
        const transcript = { clientDid: msg.did, serverDid: b.did, clientNonce: msg.nonce, serverNonce: msg.server_nonce }
        socket.send(JSON.stringify({ type: 'auth_result', version: 2, success: true, server_did: b.did, signature: sign ? signTranscript('server', transcript, impostor.privateKey) : undefined }))
      }))
      const client = agent(identity())
      expect((await connect(client.manager, url, { did: b.did })).error).toMatch(sign ? /Invalid server signature/ : /did not prove/)
      expect(client.manager.findConnectionByDid(FILE, b.did)).toBeNull()
    }
  })

  it('fails without a key to authenticate with, and nothing is claimed as verified', async () => {
    const server = agent(identity())
    expect((await connect(agent(null).manager, await serve(server.manager), { did: identity().did })).error).toMatch(/no private key/)
  })
})

describe('a peer with the DID of the agent itself', () => {
  it('is refused as a client, whether or not a signature is required, and also as a claim', async () => {
    const b = identity()
    for (const requireSignature of [true, false]) {
      for (const hello of [{ type: 'auth', version: 2, did: b.did, nonce: newAuthNonce() }, version1Auth(b)]) {
        const server = agent(b, { requireSignature })
        const client = await rawClient(await serve(server.manager))
        client.send(hello)
        await waitFor(() => client.state.code === 4001)
        expect(client.messages).toEqual([{ type: 'auth_result', success: false, error: expect.stringContaining('own DID') }])
        expect(server.lambda.some(e => e.type === 'message')).toBe(false)
      }
    }
  })

  it('is refused as a server, which gets no signature', async () => {
    const received: Array<Record<string, unknown>> = []
    const a = identity()
    const url = await listen(socket => socket.on('message', data => {
      const msg = JSON.parse(data.toString())
      received.push(msg)
      socket.send(JSON.stringify({ type: 'auth_challenge', version: 2, server_did: a.did, nonce: newAuthNonce(), client_nonce: msg.nonce, signature_required: true }))
    }))
    expect((await connect(agent(a).manager, url)).error).toMatch(/own DID/)
    await sleep(50)
    expect(received).toHaveLength(1)
  })
})

describe('memory', () => {
  it('messages sent before the handshake ends are kept and handed on as they came', async () => {
    const [a, b] = [identity(), identity()]
    const server = agent(b, { requireSignature: true })
    const client = await rawClient(await serve(server.manager))
    client.socket.send('early')
    client.socket.send(Buffer.from([1, 2]))
    client.socket.send('x'.repeat(600 * 1024))
    const nonce = newAuthNonce()
    client.send({ type: 'auth', version: 2, did: a.did, nonce })
    await waitFor(() => client.messages.length === 1)
    const serverNonce = client.messages[0].nonce as string
    client.send({ type: 'auth', version: 2, did: a.did, nonce, server_nonce: serverNonce, signature: signTranscript('client', { clientDid: a.did, serverDid: b.did, clientNonce: nonce, serverNonce }, a.privateKey) })
    await waitFor(() => server.lambda.filter(e => e.type === 'message').length === 3)
    await sleep(50)
    const messages = server.lambda.filter(e => e.type === 'message')
    expect(messages).toHaveLength(3)
    expect(messages.find(m => m.data === 'early')).toMatchObject({ binary: false, remote_did: a.did })
    expect(messages.find(m => m.binary)?.data).toEqual(new Uint8Array([1, 2]))
  })

  it('a client that sends more than that is disconnected, so no message is lost unnoticed', async () => {
    const server = agent(identity(), { requireSignature: true })
    for (const messages of [['x'.repeat(600 * 1024), 'x'.repeat(600 * 1024)], Array(101).fill('x')]) {
      const client = await rawClient(await serve(server.manager))
      for (const message of messages) client.socket.send(message)
      await waitFor(() => client.state.code === 1008)
    }
    expect(server.lambda.filter(e => e.type === 'message')).toEqual([])
  })

  it('a message over the limit, counted in bytes, is refused before it is sent; one at the limit arrives', async () => {
    const received: number[] = []
    const url = await listen(socket => socket.on('message', data => received.push((data as Buffer).length)))
    const client = agent(null)
    const { connection_id: id } = await connect(client.manager, url, { auth: 'none' })
    for (const tooLarge of ['\u00e9'.repeat(MAX_WS_PAYLOAD_BYTES / 2 + 1), Buffer.alloc(MAX_WS_PAYLOAD_BYTES + 1)]) {
      expect(await client.manager.send(id!, tooLarge, FILE)).toEqual({ success: false, error: expect.stringContaining('up to 64 MiB') })
    }
    expect(await client.manager.send(id!, Buffer.alloc(MAX_WS_PAYLOAD_BYTES), FILE)).toEqual({ success: true })
    await waitFor(() => received.length === 1, 20_000)
    expect(received).toEqual([MAX_WS_PAYLOAD_BYTES])
    expect(client.manager.getConnections(FILE)).toHaveLength(1)
  }, 45_000)

  it('an outbound connection takes a 45 MB message and closes on one over the limit', async () => {
    let peer: WebSocket | undefined
    const url = await listen(socket => { peer = socket })
    const client = agent(null)
    await connect(client.manager, url, { auth: 'none' })
    peer!.send(JSON.stringify({ from: 'x', payload: { content: 'x'.repeat(45_000_000) } }))
    await waitFor(() => client.ingress.length === 1, 20_000)
    let code = 0
    peer!.on('close', c => { code = c })
    peer!.send(Buffer.alloc(MAX_WS_PAYLOAD_BYTES + 1))
    await waitFor(() => code === 1009, 20_000)
    await waitFor(() => client.manager.getConnections(FILE).length === 0)
  }, 45_000)

  it('a send on a socket whose peer stopped reading closes it', async () => {
    const client = agent(null)
    const { connection_id: id } = await connect(client.manager, await listen(() => {}), { auth: 'none' })
    const { socket } = (client.manager as unknown as { connections: Map<string, { socket: WebSocket }> }).connections.get(id!)!
    Object.defineProperty(socket, 'bufferedAmount', { get: () => 257 * 1024 * 1024 })
    expect(await client.manager.send(id!, 'x', FILE)).toEqual({ success: false, error: 'Connection closed: the peer is not reading' })
    expect(client.manager.getConnections(FILE)).toEqual([])
  })
})
