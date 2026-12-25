import { X509Certificate } from 'node:crypto'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { connect as session, createServer as h2Server } from 'node:http2'
import { createServer as httpsServer } from 'node:https'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import type { ServerHttp2Stream } from 'node:http2'
import { WebSocket, WebSocketServer } from 'ws'
import { beforeEach, expect, it, vi } from 'vitest'
import { ensureNetworkRelay, forwardSite, type NetworkRelay } from '../../../src/main/services/network-relay'
import { networkGuest } from '../../../src/main/services/network-guest'
import type { NetworkRule } from '../../../src/shared/utils/agent-network'
import { clientHelloReader } from '../../../src/main/services/tls-server-name'

// Redirect just the approved upstream dial to our test origin. TLS and HTTP/2
// run on actual sockets. No system trust settings or external sites required.
vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), connect: vi.fn() }))
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
beforeEach(() => vi.clearAllMocks())

function length(bytes: Buffer, n = 2) {
  const size = Buffer.alloc(n)
  size.writeUIntBE(bytes.length, 0, n)
  return Buffer.concat([size, bytes])
}
function record(payload: Buffer) {
  return Buffer.concat([Buffer.from([22, 3, 1]), length(payload)])
}
function hello(...names: string[]) {
  const extensions = names.map(name => {
    const list = length(Buffer.concat([Buffer.from([0]), length(Buffer.from(name, 'latin1'))]))
    return Buffer.concat([Buffer.from([0, 0]), length(list)])
  })
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0, 0, 2, 19, 1, 1, 0]), length(Buffer.concat(extensions))])
  return Buffer.concat([Buffer.from([1]), length(body, 3)])
}

it('preserves a fragmented ClientHello and following bytes exactly', () => {
  const bytes = hello('Sub.Site.example')
  const first = record(bytes.subarray(0, 2))
  const last = record(bytes.subarray(2))
  const read = clientHelloReader()
  for (const byte of Buffer.concat([first, last.subarray(0, -1)])) expect(read(Buffer.from([byte]))).toBeUndefined()
  const result = read(Buffer.concat([last.subarray(-1), Buffer.from([20, 3, 3])]))
  expect(result?.host).toBe('sub.site.example')
  expect(result?.initial).toEqual(Buffer.concat([first, last, Buffer.from([20, 3, 3])]))
})

it.each([
  ['plaintext', Buffer.from('GET / HTTP/1.1')],
  ['oversized record', Buffer.from([22, 3, 1, 255, 255])],
  ['oversized handshake', record(Buffer.from([1, 255, 255, 255]))],
  ['missing SNI', record(hello())],
  ['multiple names', record(hello('one.site.example', 'two.site.example'))],
  ['high bits', record(hello('óne.site.example'))],
  ['IP literal', record(hello('127.0.0.1'))],
  ['bare wildcard base', record(hello('site.example'))],
  ['other domain', record(hello('unrelated.example'))],
  ['bad suffix', record(hello('other-site.example'))],
  ['extra port', record(hello('one.site.example:8443'))],
] as const)('refuses %s without a dial', async (_label, bytes) => {
  const stream = Object.assign(new PassThrough(), { respond: vi.fn() })
  forwardSite(stream as unknown as ServerHttp2Stream, ['*.site.example'])
  const closed = once(stream, 'close')
  stream.end(bytes)
  await closed
  expect(connect).not.toHaveBeenCalled()
})

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No TCP port')
  return address.port
}

it('negotiates WSS directly with the pinned origin over the relay and exchanges frames', async () => {
  const net = await vi.importActual<typeof import('node:net')>('node:net')
  const cert = readFileSync('tests/backend/fixtures/remote-tls/test-only-cert.pem')
  const key = readFileSync('tests/backend/fixtures/remote-tls/test-only-key.pem')
  const origin = httpsServer({ cert, key })
  const wss = new WebSocketServer({ server: origin })
  wss.on('connection', peer => peer.on('message', data => peer.send(data)))
  const port = await listen(origin)
  vi.mocked(connect).mockImplementationOnce(() => net.connect(port, '127.0.0.1'))
  const relay = h2Server()
  relay.on('stream', stream => forwardSite(stream, ['*.site.example']))
  const channel = session('http://127.0.0.1:' + await listen(relay))
  const guest = createServer(socket => {
    const stream = channel.request({ ':method': 'POST', ':authority': 'ignored.example' }, { endStream: false })
    stream.on('error', () => socket.destroy())
    socket.on('close', () => stream.destroy())
    socket.pipe(stream).pipe(socket)
  })
  const pinned = new X509Certificate(cert).fingerprint256
  const verify = vi.fn((_name, peer) => peer.fingerprint256 === pinned ? undefined : new Error('Wrong pin'))
  const client = new WebSocket('wss://127.0.0.1:' + await listen(guest) + '/echo', {
    ca: cert, servername: 'chat.site.example', checkServerIdentity: verify,
  })
  try {
    await once(client, 'open')
    const message = once(client, 'message')
    client.send('pinned echo')
    expect((await message)[0].toString()).toBe('pinned echo')
    expect(verify).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'chat.site.example', port: 443, lookup: expect.any(Function) }))
    client.close()
    await once(client, 'close')
  } finally {
    client.terminate()
    channel.destroy()
    for (const peer of wss.clients) peer.terminate()
    wss.close()
    for (const server of [guest, relay, origin]) server.close()
  }
})

/** The guest program in this process: its DNS, port 443 and resolv.conf are caught. */
function runGuest() {
  const load = createRequire(import.meta.url)
  const toGuest = new PassThrough()
  const fromGuest = new PassThrough()
  const caught = { resolv: '', exited: false, https: undefined as Server | undefined }
  const replies: Buffer[] = []
  const dns = Object.assign(new EventEmitter(), {
    bind: (_port: number, _host: string, ready: () => void) => ready(),
    send: (reply: Buffer | Buffer[]) => { replies.push(Buffer.concat([reply].flat())) },
  })
  const modules: Record<string, unknown> = {
    'node:dgram': { createSocket: () => dns },
    'node:fs': { writeFileSync: (_path: string, text: string) => { caught.resolv = text } },
    'node:net': { createServer: (handler: (socket: Socket) => void) => {
      const server = createServer(handler)
      caught.https = server
      return { set maxConnections(n: number) { server.maxConnections = n }, listen: (_port: number, host: string, ready: () => void) => server.listen(0, host.replace('.2', '.1'), ready) }
    } },
  }
  const guestProcess = Object.assign(new EventEmitter(), { stdin: toGuest, stdout: fromGuest, pid: 4711, title: '', exit: () => { caught.exited = true } })
  new Function('require', 'process', networkGuest)((name: string) => modules[name] ?? load(name), guestProcess)
  // Separate pipes, as between two processes: closing one side must not break the other.
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() })
  child.stdin.pipe(toGuest)
  fromGuest.pipe(child.stdout)
  /** One question; undefined when the guest does not answer. */
  const ask = (name: string, type = 1, tail = Buffer.alloc(0)) => {
    replies.length = 0
    const labels = name.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]))
    dns.emit('message', Buffer.concat([Buffer.from([1, 2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...labels, Buffer.from([0, 0, type, 0, 1]), tail]), { port: 1, address: 'x' })
    const [reply] = replies
    return reply && { code: reply[3] & 15, answers: reply.readUInt16BE(6), address: [...reply.subarray(-4)].join('.') }
  }
  return { caught, child, ask, title: () => guestProcess.title }
}

it('starts one relay per run and gives the guest DNS only for the allowed sites', async () => {
  const guest = runGuest()
  vi.mocked(spawn).mockReturnValue(guest.child as never)
  const run: { relay?: NetworkRelay } = {}
  const start = (rule: NetworkRule | undefined, current = true) => ensureNetworkRelay(run, rule, 'podman', 'worker', () => current)
  await start(undefined)
  await start({ mode: 'offline' })
  expect(spawn).not.toHaveBeenCalled()

  await start({ mode: 'allowlist', domains: ['*.site.example', 'one.org'] })
  await start({ mode: 'allowlist', domains: ['*.site.example', 'one.org'] })
  expect(spawn).toHaveBeenCalledOnce()
  expect(vi.mocked(spawn).mock.calls[0][1]).toEqual(['exec', '-i', 'worker', 'node', '-e', networkGuest])
  expect(run.relay).toMatchObject({ pid: 4711, busy: false })
  expect(guest.title()).toBe('adf-https')
  expect(guest.caught.resolv).toBe('nameserver 127.0.0.2\n')

  const here = { code: 0, answers: 1, address: '127.0.0.2' }
  for (const name of ['One.org', 'a.site.example', 'a.b.site.example']) expect(guest.ask(name)).toEqual(here)
  for (const name of ['site.example', 'a.one.org', 'evil-site.example', 'other.org']) expect(guest.ask(name)).toMatchObject({ code: 3, answers: 0 })
  expect(guest.ask('one.org', 28)).toMatchObject({ code: 0, answers: 0 })
  expect(guest.ask('one_x.org')).toBeUndefined()

  // Through the guest's port 443: an allowed name is dialed, another is not.
  const port = (guest.caught.https!.address() as { port: number }).port
  const net = await vi.importActual<typeof import('node:net')>('node:net')
  const dial = async (name: string) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.on('error', () => {})
    socket.write(record(hello(name)))
    await once(socket, 'close')
  }
  vi.mocked(connect).mockImplementation(() => { const s = new PassThrough(); setImmediate(() => s.destroy(new Error('no internet'))); return s as never })
  await dial('other.org')
  expect(connect).not.toHaveBeenCalled()
  await dial('one.org')
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'one.org', port: 443 }))

  run.relay!.close()
  expect(run.relay!.signal.aborted).toBe(true)
  expect(guest.child.kill).toHaveBeenCalledOnce()
  guest.caught.https!.close()
})

it('closes a relay whose run ended while it started', async () => {
  const guest = runGuest()
  vi.mocked(spawn).mockReturnValue(guest.child as never)
  const run: { relay?: NetworkRelay } = {}
  await expect(ensureNetworkRelay(run, { mode: 'allowlist', domains: ['one.org'] }, 'podman', 'worker', () => false)).rejects.toThrow('stopped')
  expect(run.relay?.signal.aborted).toBe(true)
  guest.caught.https!.close()
})
