/**
 * Remote access routes and listeners end to end (docs/design/remote-access.md
 * §11), on a real Fastify instance with real sockets:
 *
 * - management routes: local caller + local proof, never a device token;
 * - the remote listener refuses the install's token and takes device tokens;
 * - pairing: code, owner confirmation, single delivery, brute-force lockout;
 * - revocation closes the device's streams (event bus SSE and client session);
 * - no listener on a network the user has not allowed (owner decision 2026-10-18 b);
 * - a device's session does not hold a Studio-requested stop.
 *
 * The network is faked (interfaces, gateway, OS category, Tailscale, mDNS, firewall);
 * the "private address" 192.168.77.10 is bound on 127.0.0.1 through the
 * service's bindAddress seam, on its own port.
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NetworkInterfaceInfo } from 'node:os'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-remote-access-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-remote-access-test', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import Ajv2020 from 'ajv/dist/2020'
import spec from '../docs/daemon/openapi.json'
import type { FastifyInstance } from 'fastify'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { DaemonEventBus } from '../src/main/daemon/event-bus'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import type { ComputeTransfer } from '../src/main/daemon/routes/compute-transfer-routes'
import { RemoteAccessService } from '../src/main/daemon/remote-access/service'
import { lanNetworkId, tailnetNetworkId } from '../src/main/daemon/remote-access/network-key'
import type { Announcement, Announcer } from '../src/main/daemon/remote-access/announcer'
import type { ClientSessionRegistry } from '../src/main/daemon/client-sessions'
import type { RemoteAccessEvent } from '../src/shared/types/remote-access.types'

const TOKEN = 'q'.repeat(43)
const PROOF = 'p'.repeat(43)
const LAN = '192.168.77.10'
const master = { authorization: `Bearer ${TOKEN}` }
const managed = { ...master, 'x-adf-local-proof': PROOF }
/** The test LAN: gateway aa:bb:cc:dd:ee:01, 192.168.77.0/24. */
const HOME = lanNetworkId('aa:bb:cc:dd:ee:01', '192.168.77.0/24', null)
const HOME_LABEL = 'eth0 (192.168.77.0/24)'
const TAILNET = tailnetNetworkId('tail1234.ts.net')

function validate(schema: string, body: unknown): string[] {
  const ajv = new Ajv2020({ strict: false, allErrors: true })
  ajv.addSchema(spec as object, 'spec')
  const check = ajv.compile({ $ref: `spec#/components/schemas/${schema}` })
  return check(body) ? [] : (check.errors ?? []).map((e) => `${e.instancePath} ${e.message}`)
}

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

// Counted up, so no two servers here share a port: fetch keeps connections per address.
let nextPort = 20_000 + Math.floor(Math.random() * 9_000)
/** The remote listener's port: below every OS's ephemeral range, so no listen(0) elsewhere takes it before the service binds it (cli-remote-access.test.ts). */
async function freePort(): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const port = nextPort++
    const probe = createServer()
    const ok = await new Promise<boolean>(resolve => {
      probe.once('error', () => resolve(false))
      probe.listen(port, '127.0.0.1', () => resolve(true))
    })
    if (ok) {
      await new Promise<void>(resolve => probe.close(() => resolve()))
      return port
    }
  }
  throw new Error('no free port in 20000-29999')
}

class FakeAnnouncer implements Announcer {
  readonly announced: Announcement[] = []
  announcing = false
  problem: string | null = null
  async announce(a: Announcement): Promise<void> { this.announced.push(a); this.announcing = true }
  async stop(): Promise<void> { this.announcing = false }
}

interface Harness {
  server: FastifyInstance
  service: RemoteAccessService
  port: number
  announcer: FakeAnnouncer
  events: RemoteAccessEvent[]
  logs: string[]
  requestShutdown: ReturnType<typeof vi.fn>
  /** The fake network: eth0's address, its gateway identity, what the OS says (shown only), and the slow OS read (after `gate`, if set). */
  network: { meshLan?: boolean; osCategory?: 'private' | 'public'; addr: string; gateway: string; gate: Promise<void> | null; reads: number; down?: boolean; onBind?: () => void }
  dir: string
  sessions(): ClientSessionRegistry
  whoisCalls: string[]
}

const harnesses: Harness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.service.shutdown()
    await h.server.close()
  }
})

/**
 * `allowed` (default true): the user already allowed the test LAN (remote-access.json).
 * `tailnet`: this computer is also on tailnet tail1234.ts.net at 100.101.102.103.
 */
async function harness(opts: { allowed?: boolean; osCategory?: 'private' | 'public'; platform?: NodeJS.Platform; tailnet?: boolean; startedBy?: 'studio' | 'cli'; behindProxy?: boolean; alias?: { value: unknown }; serve?: boolean; allowedHosts?: string[]; runtime?: RuntimeService; computeTransfer?: ComputeTransfer } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'adf-remote-routes-'))
  dirs.push(dir)
  if (opts.allowed !== false) {
    writeFileSync(join(dir, 'remote-access.json'), JSON.stringify({ v: 1, enabled: false, name: 'host-1', daemonId: null, allowedNetworks: [{ id: HOME, kind: 'lan', label: HOME_LABEL, addedAt: '2026-10-18T00:00:00.000Z' }] }))
  }
  const port = await freePort()
  const announcer = new FakeAnnouncer()
  const events: RemoteAccessEvent[] = []
  const logs: string[] = []
  const whoisCalls: string[] = []
  const network: Harness['network'] = { ...(opts.osCategory ? { osCategory: opts.osCategory } : {}), addr: LAN, gateway: '192.168.77.1|aa:bb:cc:dd:ee:01', gate: null, reads: 0 }
  const tailnetIp = '100.101.102.103'
  let server: FastifyInstance | null = null
  const sessions = () => (server as unknown as { adfClientSessions: ClientSessionRegistry }).adfClientSessions
  const service = new RemoteAccessService({
    settingsDir: dir,
    port,
    clientApiVersion: 2,
    platform: opts.platform ?? 'linux',
    hostName: () => 'host-1',
    interfaces: () => network.down ? {} : ({
      eth0: [{ address: network.addr, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:01', cidr: `${network.addr}/24` } as NetworkInterfaceInfo],
      ...(opts.tailnet ? { Tailscale: [{ address: tailnetIp, family: 'IPv4', internal: false, netmask: '255.255.255.255', mac: '00:00:00:00:00:00', cidr: `${tailnetIp}/32` } as NetworkInterfaceInfo] } : {}),
    }),
    gateways: async (ifaces) => new Map(ifaces.map(i => [i, network.gateway])),
    wifiNames: async () => new Map(),
    // The slow read (Windows' category): shown only, never consent.
    osCategories: async (ifaces) => {
      network.reads++
      if (network.gate) await network.gate
      return network.osCategory ? new Map(ifaces.map(i => [i, network.osCategory!])) : new Map()
    },
    tailscale: {
      self: async () => (opts.tailnet
        ? { state: 'running', ips: [tailnetIp], dnsName: 'host-1.tail1234.ts.net', tailnet: 'tail1234.ts.net' }
        : opts.serve ? { state: 'running', ips: [], dnsName: 'host-1.tail1234.ts.net' } : { state: 'absent', ips: [], dnsName: null }),
      serveStatus: async () => (opts.serve ? { serve: 'on', httpsUrl: 'https://host-1.tail1234.ts.net' } : { serve: 'unknown', httpsUrl: null }),
      setServe: async () => { throw new Error('Tailscale is not installed on this computer.') },
      serveCommand: (p, on) => (on ? ['serve', '--bg', String(p)] : ['serve', '--https=443', 'off']),
      whois: async (address: string) => { whoisCalls.push(address); return null },
      command: null,
    },
    behindProxy: opts.behindProxy ?? false,
    // Never the env of the machine running the tests.
    allowedHosts: opts.allowedHosts ?? [],
    announcer,
    firewall: async () => ({ state: 'unknown', message: 'test', commands: [] }),
    bindAddress: () => { network.onBind?.(); return '127.0.0.1' },
    wrongCodeDelayMs: 0,
    log: (line) => logs.push(line),
    // As daemon/index.ts wires it: the client push topic.
    emit: (event) => { events.push(event); sessions().publishPush('remote_access', event) },
    sessions,
    meshLan: () => network.meshLan ?? false,
    ...(opts.alias ? { runtimeAlias: { get: () => opts.alias!.value, set: (name: string) => { opts.alias!.value = name } } } : {}),
  })
  const requestShutdown = vi.fn()
  server = createDaemonHttpApi(opts.runtime ?? new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }), {
    routes: { remoteAccess: service, startedBy: opts.startedBy ?? 'studio', ...(opts.computeTransfer && { computeTransfer: opts.computeTransfer }) },
    security: { token: TOKEN, localProof: PROOF },
    eventBus: new DaemonEventBus(100),
    requestShutdown,
  })
  await server.listen({ host: '127.0.0.1', port: 0 })
  const s = server
  await service.attach((req, res) => s.routing(req, res))
  const h: Harness = { server: s, service, port, announcer, events, logs, requestShutdown, network, sessions, whoisCalls, dir }
  harnesses.push(h)
  return h
}

/** A request over the remote listener (a real socket on the remote port). */
function remote(h: Harness, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; json: any; headers: IncomingMessage['headers'] }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest({
      host: '127.0.0.1', port: h.port, method, path,
      headers: { host: `${LAN}:${h.port}`, connection: 'close', ...(payload ? { 'content-type': 'application/json' } : {}), ...headers },
    }, (res) => {
      let text = ''
      res.setEncoding('utf-8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null, headers: res.headers }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function turnOn(h: Harness): Promise<void> {
  const res = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { enabled: true } })
  expect(res.statusCode).toBe(200)
}

async function addDevice(h: Harness, label = 'agent-2 laptop'): Promise<{ id: string; token: string }> {
  const res = await h.server.inject({ method: 'POST', url: '/remote-access/devices', headers: managed, payload: { label } })
  expect(res.statusCode).toBe(201)
  return { id: res.json().device.id, token: res.json().token }
}

describe('management routes (§11.2)', () => {
  it('turn on: listeners on the private address, status and events; turn off closes them', async () => {
    const h = await harness()
    const off = await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })
    expect(off.json()).toMatchObject({ enabled: false, state: 'off', message: 'Remote access off.' })
    expect(validate('RemoteAccessStatus', off.json())).toEqual([])
    const on = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { enabled: true, name: 'agent-1 host' } })
    const status = on.json()
    expect(validate('RemoteAccessStatus', status)).toEqual([])
    expect(status).toMatchObject({ enabled: true, state: 'on', name: 'agent-1 host', message: `Listening on ${LAN}.` })
    expect(status.fingerprint).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/)
    expect(status.addresses).toEqual([{ address: LAN, family: 'IPv4', kind: 'lan', iface: 'eth0', networkId: HOME, allowed: true, listening: true, problem: null }])
    expect(status.networks).toEqual([{ id: HOME, kind: 'lan', label: HOME_LABEL, allowed: true, osCategory: 'unknown', ifaces: ['eth0'], addresses: [LAN] }])
    expect(status.allowedNetworks).toEqual([expect.objectContaining({ id: HOME, label: HOME_LABEL })])
    expect(status.urls.map((u: { url: string }) => u.url)).toEqual([`http://${LAN}:${h.port}`, `http://host-1.local:${h.port}`])
    expect(status.hostNames).toEqual(['host-1', 'host-1.local'])
    expect(h.events.map(e => e.type)).toContain('enabled')
    expect(h.announcer.announced.at(-1)).toMatchObject({ name: 'agent-1 host', port: h.port, txt: { v: '1', pair: '0', api: '2', fp: status.fingerprint } })
    expect((await remote(h, 'GET', '/remote/hello')).json).toEqual({ v: 1, name: 'agent-1 host', fingerprint: status.fingerprint, pairingOpen: false, clientApiVersion: 2, helloProof: 1 })

    const offAgain = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { enabled: false } })
    expect(offAgain.json().state).toBe('off')
    await expect(remote(h, 'GET', '/remote/hello')).rejects.toThrow()
    expect(h.announcer.announcing).toBe(false)
    expect(h.logs.some(l => /turned off: closed/.test(l))).toBe(true)
  })

  it('needs this machine: the local proof, a loopback caller, never a device token', async () => {
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    const noProof = await h.server.inject({ method: 'GET', url: '/remote-access', headers: master })
    expect(noProof.statusCode).toBe(403)
    expect(noProof.json().code).toBe('loopback_only')
    const proxied = await h.server.inject({ method: 'GET', url: '/remote-access', headers: { ...managed, 'x-forwarded-for': '203.0.113.9' } })
    expect(proxied.statusCode).toBe(403)
    for (const [method, url] of [['GET', '/remote-access'], ['PUT', '/remote-access'], ['POST', '/remote-access/networks'], ['DELETE', `/remote-access/networks/${HOME}`], ['POST', '/remote-access/devices'], ['DELETE', `/remote-access/devices/${device.id}`], ['POST', '/remote-access/pairing'], ['DELETE', '/remote-access/pairing'], ['POST', '/remote-access/pairing/claims/x'], ['POST', '/remote-access/tailscale-serve']] as const) {
      // Even from loopback with the proof (an SSH tunnel): a device token is refused.
      const res = await h.server.inject({ method, url, headers: { authorization: `Bearer ${device.token}`, 'x-adf-local-proof': PROOF }, payload: {} })
      expect(res.statusCode, `${method} ${url}`).toBe(403)
      expect(res.json().code).toBe('device_token_refused')
      const over = await remote(h, method, url, { authorization: `Bearer ${device.token}` }, {})
      expect(over.json.code).toBe('device_token_refused')
    }
  })

  it('validates bodies; there is no trustNetwork any more', async () => {
    const h = await harness()
    const empty = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: {} })
    expect(empty.statusCode).toBe(400)
    const badName = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { name: 'a‮b' } })
    expect(badName.json().code).toBe('bad_request')
    const badLabel = await h.server.inject({ method: 'POST', url: '/remote-access/devices', headers: managed, payload: { label: '' } })
    expect(badLabel.statusCode).toBe(400)
    const trust = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { trustNetwork: true } })
    expect(trust.statusCode).toBe(400)
    expect((await h.server.inject({ method: 'POST', url: '/remote-access/networks', headers: managed, payload: { id: 'net-home' } })).statusCode).toBe(400)
    const elsewhere = await h.server.inject({ method: 'POST', url: '/remote-access/networks', headers: managed, payload: { id: lanNetworkId('de:ad:be:ef:00:01', '10.0.0.0/24', null) } })
    expect(elsewhere.statusCode).toBe(404)
    expect(elsewhere.json().code).toBe('network_not_found')
    expect((await h.server.inject({ method: 'DELETE', url: `/remote-access/networks/${TAILNET}`, headers: managed })).json().code).toBe('network_not_found')
    expect((await h.server.inject({ method: 'DELETE', url: '/remote-access/devices/zzzzzzzzzz', headers: managed })).json().code).toBe('device_not_found')
  })
})

describe('tokens on the remote listener (§4.4)', () => {
  it('refuses the install token, accepts a device token, refuses it while off and after revocation', async () => {
    const h = await harness()
    await turnOn(h)
    const masterRemote = await remote(h, 'GET', '/version', master)
    expect(masterRemote.status).toBe(401)
    expect(masterRemote.json.code).toBe('master_token_remote')
    const device = await addDevice(h)
    const ok = await remote(h, 'GET', '/version', { authorization: `Bearer ${device.token}` })
    expect(ok.status).toBe(200)
    const listed = await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })
    expect(listed.json().devices[0]).toMatchObject({ id: device.id, label: 'agent-2 laptop', origin: 'token', createdBy: 'cli', lastSeenAddress: '127.0.0.1', connected: true })
    const quit = await h.server.inject({ method: 'GET', url: '/remote-access?refresh=0', headers: managed })
    expect(quit.json().devices[0]).toMatchObject({ id: device.id, connected: true })
    // The same device token through a proxy on this host (tailscale serve) works too; the install token keeps working on loopback.
    expect((await h.server.inject({ method: 'GET', url: '/version', headers: master })).statusCode).toBe(200)
    expect((await h.server.inject({ method: 'GET', url: '/version', headers: { authorization: `Bearer ${device.token}`, 'x-forwarded-for': '100.64.1.2' } })).statusCode).toBe(200)

    await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { enabled: false } })
    const whileOff = await h.server.inject({ method: 'GET', url: '/version', headers: { authorization: `Bearer ${device.token}` } })
    expect(whileOff.statusCode).toBe(401)
    expect(whileOff.json().code).toBe('remote_access_off')

    await turnOn(h)
    const revoked = await h.server.inject({ method: 'DELETE', url: `/remote-access/devices/${device.id}`, headers: managed })
    expect(revoked.statusCode, revoked.body).toBe(200)
    expect(revoked.json().device.id).toBe(device.id)
    const after = await remote(h, 'GET', '/version', { authorization: `Bearer ${device.token}` })
    expect(after.status).toBe(401)
    expect(after.json.code).toBe('device_revoked')
    expect(h.events.map(e => e.type)).toContain('device_revoked')
  })

  it('a compute file copy takes the same callers as the other compute writes', async () => {
    const { MockLLMProvider } = await import('../src/main/runtime/headless')
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const agent = runtime.createAgent({ name: 'research', provider: new MockLLMProvider() })
    const computeTransfer = vi.fn<ComputeTransfer>(async () => ({ content: '{"dest_path":"a.md"}', isError: false }))
    const h = await harness({ runtime, computeTransfer })
    await turnOn(h)
    const device = await addDevice(h)
    const paired = { authorization: `Bearer ${device.token}` }
    const copy = { from: 'vfs', to: 'shared', path: 'a.md' }
    const transfer = `/agents/${agent.id}/compute/transfer`
    for (const [url, body, accepted] of [[transfer, copy, 200], ['/compute/containers/none/rebuild', {}, 200]] as const) {
      const inject = (headers: Record<string, string>) => h.server.inject({ method: 'POST', url, headers, payload: body })
      expect((await inject({})).statusCode, url).toBe(401)
      expect((await inject({ authorization: 'Bearer wrong' })).statusCode, url).toBe(401)
      expect((await inject({ ...master, origin: 'https://example.com' })).statusCode, url).toBe(403)
      expect((await inject(master)).statusCode, url).toBe(accepted)
      expect((await remote(h, 'POST', url, master, body)).status, url).toBe(401)
      expect((await remote(h, 'POST', url, paired, body)).status, url).toBe(accepted)
    }
    // The install token on loopback, and the device over its listener. No refused caller got here.
    expect(computeTransfer).toHaveBeenCalledTimes(2)
    expect((await remote(h, 'POST', transfer, paired, copy)).json).toEqual({ success: true, transfer: { dest_path: 'a.md' } })
    expect(computeTransfer).toHaveBeenLastCalledWith(agent.id, copy, expect.anything())
    await h.server.inject({ method: 'DELETE', url: `/remote-access/devices/${device.id}`, headers: managed })
    expect((await remote(h, 'POST', transfer, paired, copy)).json.code).toBe('device_revoked')
    expect(computeTransfer).toHaveBeenCalledTimes(3)
    await runtime.shutdownAll()
    RuntimeGate._resetForTests()
  })

  it('a device session cannot claim daemon shutdown even through loopback', async () => {
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    const res = await h.server.inject({ method: 'POST', url: '/client/sessions', headers: { authorization: `Bearer ${device.token}` }, payload: { client: 'studio', version: '1', exitDaemonWhenClosed: true } })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('device_token_refused')
  })
})

describe('the authenticated hello (§5.2.1, R2A-2)', () => {
  /** fetch over the remote listener (a real socket), for the client's verifyHello. */
  const overRemote = (h: Harness) => (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const res = await remote(h, 'GET', `${url.pathname}${url.search}`)
    return new Response(JSON.stringify(res.json), { status: res.status, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  it('the daemon proves it holds the device record: verified for its token; another nonce, origin or token fails; revoked and unknown say so', async () => {
    const { verifyHello, helloProofMac, helloProofMessage } = await import('../src/main/services/remote-hello')
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    const other = await addDevice(h, 'agent-3 laptop')
    const origin = `http://${LAN}:${h.port}`
    const check = await verifyHello(origin, device.token, { fetch: overRemote(h) })
    expect(check.kind).toBe('verified')
    const fingerprint = (check as { hello: { fingerprint: string } }).hello.fingerprint
    expect(fingerprint).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/)

    // The answer, its schema, and the MAC over exactly the documented message (SHA-256 of the secret as the key).
    const nonce = 'n'.repeat(43)
    const raw = await remote(h, 'GET', `/remote/hello?${new URLSearchParams({ nonce, device: device.id, origin })}`)
    expect(raw.status).toBe(200)
    expect(validate('RemoteHello', raw.json)).toEqual([])
    // The secret is everything after `adfd_<id>_` (base64url: it may hold `_` itself).
    const key = (await import('node:crypto')).createHash('sha256').update(device.token.slice(`adfd_${device.id}_`.length)).digest()
    expect(raw.json).toEqual({ v: 1, name: 'host-1', fingerprint, pairingOpen: false, clientApiVersion: 2, helloProof: 1, device: 'known', proof: helloProofMac(key, helloProofMessage({ nonce, fingerprint, origin, device: device.id })) })
    // Replayed to a client that asked with another nonce, or dialed another origin: not verified.
    const replay = (async () => new Response(JSON.stringify(raw.json), { status: 200 })) as unknown as typeof fetch
    expect((await verifyHello(origin, device.token, { fetch: replay, nonce })).kind).toBe('verified')
    expect((await verifyHello(origin, device.token, { fetch: replay, nonce: 'm'.repeat(43) })).kind).toBe('forged')
    expect((await verifyHello(`http://192.168.77.99:${h.port}`, device.token, { fetch: replay, nonce })).kind).toBe('forged')
    // Another device's answer does not prove this one.
    const otherRaw = await remote(h, 'GET', `/remote/hello?${new URLSearchParams({ nonce, device: other.id, origin })}`)
    expect(otherRaw.json.proof).not.toBe(raw.json.proof)

    // A token this daemon never issued: unknown. A revoked device: revoked. Neither carries a proof.
    const stranger = `adfd_${'a'.repeat(10)}_${'b'.repeat(43)}`
    expect((await verifyHello(origin, stranger, { fetch: overRemote(h) })).kind).toBe('unknown_device')
    await h.server.inject({ method: 'DELETE', url: `/remote-access/devices/${device.id}`, headers: managed })
    expect((await verifyHello(origin, device.token, { fetch: overRemote(h) })).kind).toBe('revoked')
    const revokedRaw = await remote(h, 'GET', `/remote/hello?${new URLSearchParams({ nonce, device: device.id, origin })}`)
    expect(revokedRaw.json).toMatchObject({ device: 'revoked', proof: null })
  })

  it('a partial or malformed proof query is a 400; the plain hello says the daemon can prove who it is', async () => {
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    const origin = `http://${LAN}:${h.port}`
    for (const query of [{ nonce: 'n'.repeat(43) }, { nonce: 'short', device: device.id, origin }, { nonce: 'n'.repeat(43), device: 'NOT-AN-ID', origin }, { nonce: 'n'.repeat(43), device: device.id, origin: `${origin}/path` }]) {
      const res = await remote(h, 'GET', `/remote/hello?${new URLSearchParams(query as Record<string, string>)}`)
      expect(res.status, JSON.stringify(query)).toBe(400)
      expect(res.json.code).toBe('bad_request')
    }
    expect((await remote(h, 'GET', '/remote/hello')).json.helloProof).toBe(1)
  })

  /** The query of an authenticated hello for `device` claiming the client dialed `origin`. */
  const proveQuery = (device: string, origin: string) => `/remote/hello?${new URLSearchParams({ nonce: 'n'.repeat(43), device, origin })}`
  /** A request as it reaches the service: the socket the daemon accepted it on and its headers. */
  const rawOn = (socket: { listener?: string; localAddress?: string; localPort?: number }, headers: Record<string, string> = {}) => ({
    socket: { remoteAddress: '192.168.77.31', localAddress: socket.localAddress, localPort: socket.localPort, ...(socket.listener ? { [Symbol.for('adf.remoteListenerAddress')]: socket.listener } : {}) },
    headers,
  }) as unknown as IncomingMessage
  const prove = (device: string, origin: string) => ({ nonce: 'n'.repeat(43), device, origin })

  // F1 (review round 3): the daemon proves only an origin it is reached at, judged by the request's socket.
  it('a hello relayed from another address is not proved: the origin must be where the socket reached the daemon', async () => {
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    // An impostor at 192.168.77.99 (a reused DHCP address) relays the client's hello to the real daemon by its own route.
    const relayed = await remote(h, 'GET', proveQuery(device.id, `http://192.168.77.99:${h.port}`))
    expect(relayed.status).toBe(200)
    expect(relayed.json).toMatchObject({ device: 'known', proof: null })
    expect(h.logs.some(l => l.includes(`no proof for http://192.168.77.99:${h.port}`))).toBe(true)
    // Another port, or https, at the right address: not where it was reached either.
    expect((await remote(h, 'GET', proveQuery(device.id, `http://${LAN}:${h.port + 1}`))).json.proof).toBeNull()
    expect((await remote(h, 'GET', proveQuery(device.id, `https://${LAN}:${h.port}`))).json.proof).toBeNull()
    // The client refuses: no token goes out.
    const { verifyHello } = await import('../src/main/services/remote-hello')
    const relay = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const res = await remote(h, 'GET', `${url.pathname}${url.search}`)
      return new Response(JSON.stringify(res.json), { status: res.status })
    }) as typeof fetch
    expect((await verifyHello(`http://192.168.77.99:${h.port}`, device.token, { fetch: relay })).kind).toBe('forged')
    // The address dialed, on the listener it reached: proved.
    expect((await verifyHello(`http://${LAN}:${h.port}`, device.token, { fetch: relay })).kind).toBe('verified')
  })

  it('legitimate dials are proved: LAN, IPv4-mapped IPv6, tailnet, its own names, loopback, tailscale serve, ADF_DAEMON_ALLOWED_HOSTS', async () => {
    const h = await harness({ tailnet: true, serve: true, allowedHosts: ['adf.example.test', 'proxy.example.test:8443'] })
    await turnOn(h)
    const device = await addDevice(h)
    const proof = async (raw: IncomingMessage, origin: string) => ((await h.service.hello(raw, prove(device.id, origin))) as { proof: string | null }).proof
    // Remote listeners: the socket's local address and port.
    expect(await proof(rawOn({ listener: LAN, localAddress: LAN, localPort: 7385 }), `http://${LAN}:7385`)).toEqual(expect.any(String))
    expect(await proof(rawOn({ listener: LAN, localAddress: `::ffff:${LAN}`, localPort: 7385 }), `http://${LAN}:7385`)).toEqual(expect.any(String))
    expect(await proof(rawOn({ listener: '100.101.102.103', localAddress: '100.101.102.103', localPort: 7385 }), 'http://100.101.102.103:7385')).toEqual(expect.any(String))
    for (const name of ['host-1', 'host-1.local', 'host-1.tail1234.ts.net']) {
      expect(await proof(rawOn({ listener: LAN, localAddress: LAN, localPort: 7385 }), `http://${name}:7385`), name).toEqual(expect.any(String))
    }
    // ...and nothing else: another address, another port, a name that is not this computer's.
    expect(await proof(rawOn({ listener: '100.101.102.103', localAddress: '100.101.102.103', localPort: 7385 }), `http://${LAN}:7385`)).toBeNull()
    expect(await proof(rawOn({ listener: LAN, localAddress: LAN, localPort: 7385 }), `http://${LAN}:80`)).toBeNull()
    expect(await proof(rawOn({ listener: LAN, localAddress: LAN, localPort: 7385 }), 'http://elsewhere.local:7385')).toBeNull()
    expect(await proof(rawOn({ listener: LAN, localAddress: LAN, localPort: 7385 }), 'http://127.0.0.1:7385')).toBeNull()

    // The loopback listener (real requests, no remote socket): an SSH tunnel on any local port.
    const local = async (origin: string, headers: Record<string, string> = {}) => (await h.server.inject({ method: 'GET', url: proveQuery(device.id, origin), headers: { host: '127.0.0.1:9000', ...headers } })).json().proof
    expect(await local('http://127.0.0.1:9000')).toEqual(expect.any(String))
    expect(await local('http://localhost:9000', { host: 'localhost:9000' })).toEqual(expect.any(String))
    // A loopback origin through a proxy (a hijacked tunnel relayed into tailscale serve): never proved.
    expect(await local('http://127.0.0.1:9000', { 'x-forwarded-for': '100.64.9.9' })).toBeNull()
    expect(await local('http://127.0.0.1:9000', { 'tailscale-user-login': 'agent-2@example.test' })).toBeNull()
    expect(await local('http://127.0.0.1:9000', { host: 'host-1.tail1234.ts.net' })).toBeNull()
    // tailscale serve's https URL, and the names of ADF_DAEMON_ALLOWED_HOSTS (with their port when given).
    expect(await local('https://host-1.tail1234.ts.net', { host: 'host-1.tail1234.ts.net', 'x-forwarded-for': '100.64.9.9' })).toEqual(expect.any(String))
    expect(await local('https://adf.example.test', { host: 'adf.example.test' })).toEqual(expect.any(String))
    expect(await local('https://proxy.example.test:8443', { host: 'proxy.example.test:8443' })).toEqual(expect.any(String))
    expect(await local('https://proxy.example.test', { host: 'proxy.example.test' })).toBeNull()
    // Any other origin on the loopback listener: a LAN address, a public name.
    expect(await local(`http://${LAN}:${h.port}`)).toBeNull()
    expect(await local('https://evil.example.test', { host: 'evil.example.test' })).toBeNull()
  })

  it('serve off, or proxy mode: the serve URL and loopback origins are not proved', async () => {
    const h = await harness({ behindProxy: true })
    await turnOn(h)
    const device = await addDevice(h)
    const local = async (origin: string, host: string) => (await h.server.inject({ method: 'GET', url: proveQuery(device.id, origin), headers: { host } })).json().proof
    expect(await local('http://127.0.0.1:9000', '127.0.0.1:9000')).toBeNull()
    expect(await local('https://host-1.tail1234.ts.net', 'host-1.tail1234.ts.net')).toBeNull()
  })

  // F4 (review round 3): every dial asks an authenticated hello; it must not share the plain hello's 30 a minute.
  it('authenticated hellos of a known device have their own bucket per (source, device): plain hellos and other devices do not use it up', async () => {
    const { HELLO_PER_MINUTE, HELLO_PROOF_PER_MINUTE } = await import('../src/main/daemon/remote-access/service')
    expect(HELLO_PROOF_PER_MINUTE).toBeGreaterThan(HELLO_PER_MINUTE)
    const h = await harness()
    await turnOn(h)
    const a = await addDevice(h)
    const b = await addDevice(h, 'agent-3 laptop')
    const origin = `http://127.0.0.1:${h.port}`
    const hello = (query = '/remote/hello') => h.server.inject({ method: 'GET', url: query, headers: { host: `127.0.0.1:${h.port}` } })
    // Plain hellos from this source use up their 30 (the mesh sweep, a local process behind serve)...
    for (let i = 0; i < HELLO_PER_MINUTE; i++) expect((await hello()).statusCode).toBe(200)
    expect((await hello()).statusCode).toBe(429)
    // ...and device a still dials, HELLO_PROOF_PER_MINUTE times; then only a is limited, with Retry-After.
    for (let i = 0; i < HELLO_PROOF_PER_MINUTE; i++) expect((await hello(proveQuery(a.id, origin))).json().proof, `dial ${i}`).toEqual(expect.any(String))
    const limited = await hello(proveQuery(a.id, origin))
    expect(limited.statusCode).toBe(429)
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
    expect((await hello(proveQuery(b.id, origin))).json().proof).toEqual(expect.any(String))
    // A device id this daemon does not know counts as a plain hello (no free bucket per made-up id).
    expect((await hello(proveQuery('a'.repeat(10), origin))).statusCode).toBe(429)
  })
})

describe('revocation closes streams (§4.7)', () => {
  function openStream(h: Harness, path: string, token: string): Promise<{ res: IncomingMessage; chunks: string[]; closed: Promise<void> }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: h.port, path, headers: { host: `${LAN}:${h.port}`, authorization: `Bearer ${token}` } }, (res) => {
        const chunks: string[] = []
        res.setEncoding('utf-8')
        res.on('data', (c) => chunks.push(c))
        const closed = new Promise<void>(done => { res.on('close', () => done()); res.on('error', () => done()) })
        resolve({ res, chunks, closed })
      })
      req.on('error', reject)
      req.end()
    })
  }

  it('the event bus stream and the client session stream end; other devices keep theirs', async () => {
    const h = await harness()
    await turnOn(h)
    const a = await addDevice(h, 'agent-1 tablet')
    const b = await addDevice(h, 'agent-2 laptop')
    const busA = await openStream(h, '/events', a.token)
    expect(busA.res.statusCode).toBe(200)
    const busB = await openStream(h, '/events', b.token)
    const created = await remote(h, 'POST', '/client/sessions', { authorization: `Bearer ${a.token}` }, { client: 'studio', version: '1' })
    expect(created.status).toBe(201)
    const session = await openStream(h, `/client/sessions/${created.json.sessionId}/events`, a.token)
    await new Promise(r => setTimeout(r, 50))
    expect(h.sessions().sessionsOfDevice(a.id)).toBe(1)

    const revoked = await h.server.inject({ method: 'DELETE', url: `/remote-access/devices/${a.id}`, headers: managed })
    expect(revoked.json()).toMatchObject({ closedSessions: 1 })
    expect(revoked.json().closedConnections).toBeGreaterThanOrEqual(2)
    await Promise.race([Promise.all([busA.closed, session.closed]), new Promise((_, rej) => setTimeout(() => rej(new Error('streams stayed open')), 3_000))])
    expect(session.chunks.join('')).toContain('session.ended')
    expect(h.sessions().sessionsOfDevice(a.id)).toBe(0)
    expect(busB.res.destroyed).toBe(false)
    busB.res.destroy()
  })
})

describe('discovery review 1: GET /network/peers is the owner\'s only (local caller, local proof, never a device token)', () => {
  it('a device token is refused even from loopback with the proof; the install token needs the proof', async () => {
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    const viaTunnel = await h.server.inject({ method: 'GET', url: '/network/peers', headers: { authorization: `Bearer ${device.token}`, 'x-adf-local-proof': PROOF } })
    expect(viaTunnel.statusCode).toBe(403)
    expect(viaTunnel.json().code).toBe('device_token_refused')
    const over = await remote(h, 'GET', '/network/peers', { authorization: `Bearer ${device.token}` })
    expect(over.status).toBe(403)
    const noProof = await h.server.inject({ method: 'GET', url: '/network/peers', headers: master })
    expect(noProof.statusCode).toBe(403)
    expect(noProof.json().code).toBe('loopback_only')
    // The owner, with the proof: past the gate (no discovery service in this harness).
    expect((await h.server.inject({ method: 'GET', url: '/network/peers', headers: managed })).statusCode).toBe(503)
  })
})

describe('consent per network (owner decision 2026-10-18 b)', () => {
  const listening = (h: Harness) => (h.service as unknown as { listeners: { addresses(): string[] } }).listeners.addresses()
  const status = async (h: Harness) => (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json()
  const allow = (h: Harness, id: string) => h.server.inject({ method: 'POST', url: '/remote-access/networks', headers: managed, payload: { id } })
  const forget = (h: Harness, id: string) => h.server.inject({ method: 'DELETE', url: `/remote-access/networks/${id}`, headers: managed })

  it('one discovery feed: nothing is announced on a network not allowed; allowing announces, removing withdraws', async () => {
    const h = await harness({ allowed: false })
    await turnOn(h)
    expect(h.announcer.announced).toEqual([])
    expect(h.announcer.announcing).toBe(false)
    await allow(h, HOME)
    expect(h.announcer.announced.at(-1)).toMatchObject({ iface: LAN, port: h.port, txt: { v: '1', pair: '0' } })
    expect(h.announcer.announcing).toBe(true)
    await forget(h, HOME)
    expect(h.announcer.announcing).toBe(false)
  })

  it('a new network gets no listener until it is allowed; allowing opens it, removing closes it at once', async () => {
    const h = await harness({ allowed: false })
    await turnOn(h)
    const paused = await status(h)
    expect(validate('RemoteAccessStatus', paused)).toEqual([])
    expect(paused).toMatchObject({ enabled: true, state: 'paused', message: `Paused on ${HOME_LABEL}.`, allowedNetworks: [] })
    expect(paused.networks).toEqual([{ id: HOME, kind: 'lan', label: HOME_LABEL, allowed: false, osCategory: 'unknown', ifaces: ['eth0'], addresses: [LAN] }])
    expect(paused.addresses).toEqual([{ address: LAN, family: 'IPv4', kind: 'lan', iface: 'eth0', networkId: HOME, allowed: false, listening: false, problem: 'Not allowed on this network.' }])
    expect(paused.urls).toEqual([])
    expect(listening(h)).toEqual([])
    await expect(remote(h, 'GET', '/remote/hello')).rejects.toThrow(/ECONNREFUSED/)
    expect(h.announcer.announcing).toBe(false)

    const allowed = await allow(h, HOME)
    expect(allowed.statusCode).toBe(200)
    expect(allowed.json()).toMatchObject({ state: 'on', message: `Listening on ${LAN}.`, allowedNetworks: [{ id: HOME, kind: 'lan', label: HOME_LABEL }] })
    expect(listening(h)).toEqual([LAN])
    expect((await remote(h, 'GET', '/remote/hello')).status).toBe(200)
    expect(h.events.map(e => e.type)).toContain('networks_changed')
    // remote-access.json keeps the consent (the mesh reads the same list).
    expect(JSON.parse(readFileSync(join(h.dir, 'remote-access.json'), 'utf-8')).allowedNetworks).toEqual([expect.objectContaining({ id: HOME })])

    const removed = await forget(h, HOME)
    expect(removed.json()).toMatchObject({ state: 'paused', allowedNetworks: [] })
    expect(listening(h)).toEqual([])
    await expect(remote(h, 'GET', '/remote/hello')).rejects.toThrow(/ECONNREFUSED/)
    expect(JSON.parse(readFileSync(join(h.dir, 'remote-access.json'), 'utf-8')).allowedNetworks).toEqual([])
  })

  it('a device token cannot allow a network, not even over a tunnel with the local proof', async () => {
    const h = await harness({ tailnet: true })
    await turnOn(h)
    const device = await addDevice(h)
    const local = await h.server.inject({ method: 'POST', url: '/remote-access/networks', headers: { authorization: `Bearer ${device.token}`, 'x-adf-local-proof': PROOF }, payload: { id: TAILNET } })
    expect(local.statusCode).toBe(403)
    expect(local.json().code).toBe('device_token_refused')
    const over = await remote(h, 'POST', '/remote-access/networks', { authorization: `Bearer ${device.token}` }, { id: TAILNET })
    expect(over.status).toBe(403)
    expect((await status(h)).allowedNetworks.map((n: { id: string }) => n.id)).toEqual([HOME])
  })

  it('a Windows Private network without consent gets no listener; the OS category is shown, never used', async () => {
    const h = await harness({ allowed: false, platform: 'win32', osCategory: 'private' })
    await turnOn(h)
    const s = await status(h)
    expect(s).toMatchObject({ state: 'paused', networks: [{ id: HOME, allowed: false, osCategory: 'private' }] })
    expect(listening(h)).toEqual([])
    await expect(remote(h, 'GET', '/remote/hello')).rejects.toThrow(/ECONNREFUSED/)
  })

  it('a network can be allowed while remote access is off; turning on then listens', async () => {
    const h = await harness({ allowed: false, osCategory: 'public' })
    const off = await status(h)
    expect(off).toMatchObject({ enabled: false, networks: [{ id: HOME, allowed: false, osCategory: 'public' }] })
    expect((await allow(h, HOME)).json()).toMatchObject({ enabled: false, allowedNetworks: [{ id: HOME }] })
    await turnOn(h)
    expect(listening(h)).toEqual([LAN])
  })

  it('the tailnet is a network of its own: identified by its name, allowed separately', async () => {
    const h = await harness({ tailnet: true })
    await turnOn(h)
    const s = await status(h)
    expect(s.networks).toEqual([
      { id: TAILNET, kind: 'tailnet', label: 'Tailnet tail1234.ts.net', allowed: false, osCategory: 'private', ifaces: ['Tailscale'], addresses: ['100.101.102.103'] },
      expect.objectContaining({ id: HOME, allowed: true }),
    ])
    expect(s.addresses).toEqual([
      expect.objectContaining({ address: '100.101.102.103', kind: 'tailnet', networkId: TAILNET, allowed: false, listening: false }),
      expect.objectContaining({ address: LAN, allowed: true, listening: true }),
    ])
    // The tailnet not allowed yet: the LAN record names no tailnet address (TXT ts).
    expect(h.announcer.announced.at(-1)?.tailnet).toEqual([])
    expect((await allow(h, TAILNET)).json().addresses[0]).toMatchObject({ address: '100.101.102.103', allowed: true })
    // Allowed there now: the LAN record names it, so clients merge the LAN and tailnet sightings (settings-scopes.md §8).
    expect(h.announcer.announced.at(-1)).toMatchObject({ iface: LAN, tailnet: ['100.101.102.103'] })
  })
})

describe('pairing over the remote listener (§5)', () => {
  const claim = (h: Harness, code: string, deviceName = 'agent-2 laptop') => remote(h, 'POST', '/pair/claim', {}, { code, deviceName, clientKind: 'cli' })
  const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0')

  it('code → owner allows → token delivered once → it works; the code is never logged or emitted', async () => {
    const h = await harness()
    await turnOn(h)
    expect((await claim(h, '123456')).json.code).toBe('pairing_closed')
    const svc = h.service as unknown as { pairing: { perAddress: Map<string, number[]> } }
    svc.pairing.perAddress.clear() // the per-address limit has its own test
    const opened = await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })
    expect(opened.statusCode).toBe(201)
    expect(validate('PairingWindowView', opened.json())).toEqual([])
    expect(opened.json()).toMatchObject({ name: 'host-1', fingerprint: expect.stringMatching(/^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/) })
    const code = opened.json().code as string
    expect(h.announcer.announced.at(-1)?.txt.pair).toBe('1')
    expect((await remote(h, 'GET', '/remote/hello')).json.pairingOpen).toBe(true)

    const accepted = await claim(h, code)
    expect(accepted.status).toBe(202)
    const { claimId, collectSecret } = accepted.json
    const collect = { 'x-adf-pair-secret': collectSecret as string }
    expect((await remote(h, 'GET', `/pair/claims/${claimId}`, collect)).json).toEqual({ state: 'pending' })
    const view = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing
    expect(view.claim).toMatchObject({ claimId, deviceName: 'agent-2 laptop', clientKind: 'cli', address: '127.0.0.1', via: 'lan' })

    const waiting = remote(h, 'GET', `/pair/claims/${claimId}?wait=5`, collect)
    const decided = await h.server.inject({ method: 'POST', url: `/remote-access/pairing/claims/${claimId}`, headers: managed, payload: { allow: true } })
    expect(decided.json()).toMatchObject({ state: 'approved', device: { label: 'agent-2 laptop', origin: 'paired' } })
    const result = await waiting
    expect(result.headers['cache-control']).toBe('no-store')
    expect(result.json).toMatchObject({ state: 'approved', device: { label: 'agent-2 laptop' }, daemon: { name: 'host-1' } })
    expect(validate('PairClaimResult', result.json)).toEqual([])
    expect((await remote(h, 'GET', `/pair/claims/${claimId}`, collect)).json.code).toBe('claim_not_found')
    expect((await remote(h, 'GET', '/version', { authorization: `Bearer ${result.json.token}` })).status).toBe(200)

    const transcript = JSON.stringify(h.events) + h.logs.join('\n')
    expect(transcript).not.toContain(code)
    expect(transcript).not.toContain(result.json.token)
    expect(h.events.map(e => e.type)).toEqual(expect.arrayContaining(['pairing_opened', 'claim_pending', 'device_added', 'pairing_closed']))
  })

  it('brute force: 5 wrong codes lock that source out; the window stays open and the owner is told', async () => {
    const h = await harness()
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    const svc = h.service as unknown as { pairing: { perAddress: Map<string, number[]> } }
    for (let i = 4; i >= 0; i--) {
      svc.pairing.perAddress.clear() // the per-address rate limit has its own test
      const res = await claim(h, wrongOf(code))
      expect(res.status).toBe(403)
      expect(res.json).toMatchObject({ code: 'wrong_code', attemptsLeft: i })
    }
    svc.pairing.perAddress.clear()
    const locked = await claim(h, code)
    expect(locked.status).toBe(429)
    expect(locked.json.code).toBe('rate_limited')
    const pairing = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing
    expect(pairing).toMatchObject({ attemptsLeft: 15, lockedSources: 1 })
    expect(h.events.some(e => e.type === 'pairing_lockout')).toBe(true)
    expect(h.events.some(e => e.type === 'pairing_closed')).toBe(false)
    expect(h.logs.some(l => /locked out of this window after 5 wrong codes/.test(l))).toBe(true)
  })

  it('rate limit answers 429 with Retry-After; bad bodies 400; deny answers denied', async () => {
    const h = await harness()
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    expect((await claim(h, wrongOf(code))).status).toBe(403)
    const limited = await claim(h, code)
    expect(limited.status).toBe(429)
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
    expect((await remote(h, 'POST', '/pair/claim', {}, { code: '12', deviceName: 'x', clientKind: 'cli' })).status).toBe(400)
    expect((await remote(h, 'POST', '/pair/claim', {}, { code: '123456', deviceName: 'a\nb', clientKind: 'cli' })).status).toBe(400)
    const svc = h.service as unknown as { pairing: { perAddress: Map<string, number[]> } }
    svc.pairing.perAddress.clear()
    const { claimId, collectSecret } = (await claim(h, code)).json
    const collect = { 'x-adf-pair-secret': collectSecret as string }
    await h.server.inject({ method: 'POST', url: `/remote-access/pairing/claims/${claimId}`, headers: managed, payload: { allow: false } })
    expect((await remote(h, 'GET', `/pair/claims/${claimId}`, collect)).json).toEqual({ state: 'denied' })
    const again = await h.server.inject({ method: 'POST', url: `/remote-access/pairing/claims/${claimId}`, headers: managed, payload: { allow: true } })
    expect(again.statusCode).toBe(409)
    expect(again.json().code).toBe('claim_decided')
  })

  it('off: the unauthenticated routes answer 404 remote_access_off; pairing cannot open', async () => {
    const h = await harness()
    for (const [method, url] of [['GET', '/remote/hello'], ['POST', '/pair/claim'], ['GET', '/pair/claims/x']] as const) {
      const res = await h.server.inject({ method, url, payload: method === 'POST' ? { code: '123456', deviceName: 'x', clientKind: 'cli' } : undefined })
      expect(res.statusCode, url).toBe(404)
      expect(res.json().code).toBe('remote_access_off')
    }
    const open = await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })
    expect(open.statusCode).toBe(409)
    expect(open.json().code).toBe('remote_access_off')
  })
})

describe('quit with devices connected (§3.6, owner decision O3)', () => {
  it('can read devices without probing networks while sharing is off', async () => {
    const h = await harness()
    const reads = h.network.reads
    const status = await h.server.inject({ method: 'GET', url: '/remote-access?refresh=0', headers: managed })
    expect(status.json()).toMatchObject({ enabled: false, meshLan: false, devices: [] })
    // Studio's idle check asks this way whether the mesh waits for a network.
    h.network.meshLan = true
    const mesh = await h.server.inject({ method: 'GET', url: '/remote-access?refresh=0', headers: managed })
    expect(mesh.json()).toMatchObject({ enabled: false, meshLan: true })
    expect(h.network.reads).toBe(reads)

    const settings = await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })
    expect(settings.json().networks).toHaveLength(1)
    expect(h.network.reads).toBeGreaterThan(reads)
  })

  it('a device session does not hold the stop Studio asked for', async () => {
    const h = await harness({ startedBy: 'studio' })
    await turnOn(h)
    const device = await addDevice(h)
    const deviceSession = await h.server.inject({ method: 'POST', url: '/client/sessions', headers: { authorization: `Bearer ${device.token}` }, payload: { client: 'studio', version: '1' } })
    expect(deviceSession.statusCode).toBe(201)
    const studio = await h.server.inject({ method: 'POST', url: '/client/sessions', headers: master, payload: { client: 'studio', version: '1', exitDaemonWhenClosed: true } })
    const quit = await h.server.inject({ method: 'POST', url: `/client/sessions/${studio.json().sessionId}/quit`, headers: master, payload: { stopDaemon: true } })
    expect(quit.json()).toMatchObject({ stopping: true, otherSessions: 0 })
    await new Promise(r => setTimeout(r, 80))
    expect(h.requestShutdown).toHaveBeenCalled()
  })
})

describe('one name: the runtime alias (owner, 2026-10-18)', () => {
  it('hello, the status, the pairing window and mDNS use the runtime alias; PUT name writes it', async () => {
    const alias = { value: 'agent-1 desk' as unknown }
    const h = await harness({ alias })
    await turnOn(h)
    const status = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json()
    expect(status.name).toBe('agent-1 desk')
    expect((await h.server.inject({ method: 'GET', url: '/remote/hello' })).json().name).toBe('agent-1 desk')
    expect(h.announcer.announced.at(-1)?.name).toBe('agent-1 desk')
    const opened = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed, payload: {} })).json()
    expect(opened.name).toBe('agent-1 desk')
    const renamed = await h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { name: 'agent-1 study' } })
    expect(renamed.json().name).toBe('agent-1 study')
    expect(alias.value).toBe('agent-1 study')
  })

  it('a blank alias falls back to the host name', async () => {
    const h = await harness({ alias: { value: '  ' } })
    await turnOn(h)
    expect((await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().name).toBe('host-1')
  })
})

describe('security review item 1: claims stay with this machine', () => {
  /** An SSE stream over a real socket: `port` (the loopback listener, or the remote one), Host as given. */
  function stream(port: number, host: string, path: string, token: string): Promise<{ text: () => string; close: () => void }> {
    return new Promise((resolve, reject) => {
      let text = ''
      const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host, authorization: `Bearer ${token}` } }, (res) => {
        res.setEncoding('utf-8')
        res.on('data', (c) => { text += c })
        resolve({ text: () => text, close: () => res.destroy() })
      })
      req.on('error', reject)
      req.end()
    })
  }

  it('a device session never sees claim data, and the claim id alone collects nothing', async () => {
    const h = await harness()
    await turnOn(h)
    const hostile = await addDevice(h, 'agent-3 hostile')
    const deviceAuth = { authorization: `Bearer ${hostile.token}` }
    const deviceSession = await remote(h, 'POST', '/client/sessions', deviceAuth, { client: 'studio', version: '1' })
    expect(deviceSession.status).toBe(201)
    const deviceStream = await stream(h.port, `${LAN}:${h.port}`, `/client/sessions/${deviceSession.json.sessionId}/events`, hostile.token)
    const deviceBus = await stream(h.port, `${LAN}:${h.port}`, '/events', hostile.token)
    const mainPort = (h.server.server.address() as { port: number }).port
    const local = await h.server.inject({ method: 'POST', url: '/client/sessions', headers: master, payload: { client: 'studio', version: '1' } })
    const localStream = await stream(mainPort, `127.0.0.1:${mainPort}`, `/client/sessions/${local.json().sessionId}/events`, TOKEN)
    await new Promise(r => setTimeout(r, 100))

    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    const accepted = await h.server.inject({ method: 'POST', url: '/pair/claim', payload: { code, deviceName: 'agent-2 laptop', clientKind: 'studio' } })
    expect(accepted.statusCode).toBe(202)
    const { claimId, collectSecret } = accepted.json() as { claimId: string; collectSecret: string }
    expect(collectSecret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(collectSecret).not.toBe(claimId)
    await new Promise(r => setTimeout(r, 200))

    // This machine's own client gets "pending claims changed", without the claim.
    expect(localStream.text()).toContain('"topic":"remote_access"')
    expect(localStream.text()).toContain('claim_pending')
    expect(localStream.text()).not.toContain(claimId)
    // Another computer gets nothing of remote access, on either stream.
    for (const seen of [deviceStream.text(), deviceBus.text()]) {
      expect(seen).not.toContain(claimId)
      expect(seen).not.toContain('remote_access')
      expect(seen).not.toContain('agent-2 laptop')
    }
    expect(JSON.stringify(h.events)).not.toContain(claimId)
    // The owner's own client reads the claim through the local-only status.
    expect((await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing.claim.claimId).toBe(claimId)

    // A device that learned the claim id cannot collect the token: no secret, a wrong one, or its own token.
    const stolen = remote(h, 'GET', `/pair/claims/${claimId}?wait=5`, deviceAuth)
    const guessed = remote(h, 'GET', `/pair/claims/${claimId}?wait=5`, { 'x-adf-pair-secret': 'A'.repeat(43) })
    await h.server.inject({ method: 'POST', url: `/remote-access/pairing/claims/${claimId}`, headers: managed, payload: { allow: true } })
    for (const r of [await stolen, await guessed]) {
      expect(r.status).toBe(404)
      expect(r.json.code).toBe('claim_not_found')
      expect(JSON.stringify(r.json)).not.toContain('adfd_')
    }
    const legit = await remote(h, 'GET', `/pair/claims/${claimId}`, { 'x-adf-pair-secret': collectSecret })
    expect(legit.json).toMatchObject({ state: 'approved', device: { label: 'agent-2 laptop' } })
    for (const s of [deviceStream, deviceBus, localStream]) s.close()
  })
})

describe('security review item 2: a network change is never assumed allowed', () => {
  const listening = (h: Harness) => (h.service as unknown as { listeners: { addresses(): string[] } }).listeners.addresses()

  it('a new address on the same interface name is re-read before it gets a listener', async () => {
    const h = await harness()
    await turnOn(h)
    expect(listening(h)).toEqual([LAN])
    // The laptop moves to a hotel network: new address, another gateway, not allowed.
    h.network.addr = '10.9.9.9'
    h.network.gateway = '10.9.9.1|de:ad:be:ef:00:01'
    await h.service.apply({})
    expect(listening(h)).toEqual([])
    const status = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json()
    expect(status.state).toBe('paused')
    expect(status.addresses).toEqual([expect.objectContaining({ address: '10.9.9.9', allowed: false, listening: false })])
  })

  it('switching from an allowed network to one not allowed (same address, another gateway) closes the listener at once', async () => {
    const h = await harness()
    await turnOn(h)
    expect(listening(h)).toEqual([LAN])
    let release!: () => void
    h.network.gate = new Promise<void>(r => { release = r })
    h.network.gateway = '192.168.77.1|de:ad:be:ef:00:02' // another router, same subnet and address
    const readsBefore = h.network.reads
    const applying = h.service.apply({})
    for (let i = 0; i < 50 && h.network.reads <= readsBefore; i++) await new Promise(r => setTimeout(r, 10))
    // The slow OS read is still running: the listener closed before it.
    expect(listening(h)).toEqual([])
    await expect(remote(h, 'GET', '/remote/hello')).rejects.toThrow(/ECONNREFUSED/)
    release()
    await applying
    h.network.gate = null
    expect(listening(h)).toEqual([])
    expect(h.logs.some(l => /network changed on eth0: closing its listeners/.test(l))).toBe(true)
    // Back home: an allowed network again, the listener returns.
    h.network.gateway = '192.168.77.1|aa:bb:cc:dd:ee:01'
    await h.service.apply({})
    expect(listening(h)).toEqual([LAN])
  })
})

describe('security review item 3: forwarded headers name nobody', () => {
  it('X-Forwarded-For changes neither the claim\'s address nor the rate limits, and never reaches whois', async () => {
    const h = await harness()
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    const spoofed = { 'x-forwarded-for': '100.101.102.103, 203.0.113.5' }
    const claim = await h.server.inject({ method: 'POST', url: '/pair/claim', headers: spoofed, payload: { code, deviceName: 'agent-2 laptop', clientKind: 'studio' } })
    expect(claim.statusCode).toBe(202)
    const view = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing.claim
    expect(view).toMatchObject({ address: '127.0.0.1', via: 'proxy', tailnetLogin: null })
    expect(h.whoisCalls).toEqual([])
    expect(h.logs.join('\n')).not.toContain('100.101.102.103')
    // Rotating X-Forwarded-For does not reset the per-source hello limit (30 per minute).
    const codes: number[] = []
    for (let i = 0; i < 40; i++) codes.push((await h.server.inject({ method: 'GET', url: '/remote/hello', headers: { 'x-forwarded-for': `10.0.0.${i}` } })).statusCode)
    expect(codes.filter(c => c === 429).length).toBe(10)
  })

  it('behind tailscale serve (ADF_DAEMON_BEHIND_PROXY, loopback peer) the Tailscale-User-Login header names the tailnet user; whois is never run on it', async () => {
    const h = await harness({ behindProxy: true })
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    const viaServe = { 'tailscale-user-login': 'agent-2@example.test', 'x-forwarded-for': '100.101.102.103' }
    expect((await h.server.inject({ method: 'POST', url: '/pair/claim', headers: viaServe, payload: { code, deviceName: 'agent-2 laptop', clientKind: 'cli' } })).statusCode).toBe(202)
    const view = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing.claim
    expect(view).toMatchObject({ address: '127.0.0.1', via: 'proxy', tailnetLogin: 'agent-2@example.test' })
    expect(h.whoisCalls).toEqual([])
  })

  it('whois runs only for a claim that an open window and the rate limits let through', async () => {
    const h = await harness({ tailnet: true, allowed: false })
    await turnOn(h)
    expect((await h.server.inject({ method: 'POST', url: '/remote-access/networks', headers: managed, payload: { id: TAILNET } })).statusCode).toBe(200)
    const claim = (code: string) => remote(h, 'POST', '/pair/claim', {}, { code, deviceName: 'agent-2 laptop', clientKind: 'cli' })
    expect((await claim('123456')).json.code).toBe('pairing_closed')
    expect((await claim('123456')).json.code).toBe('rate_limited')
    expect(h.whoisCalls).toEqual([])
    await new Promise(r => setTimeout(r, 2_050))
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    expect((await claim(code)).status).toBe(202)
    expect(h.whoisCalls).toEqual(['127.0.0.1'])
    expect((await claim(code)).json.code).toBe('rate_limited')
    expect(h.whoisCalls).toHaveLength(1)
  })

  it('without proxy mode the Tailscale-User-Login header is ignored', async () => {
    const h = await harness()
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    await h.server.inject({ method: 'POST', url: '/pair/claim', headers: { 'tailscale-user-login': 'owner@example.test' }, payload: { code, deviceName: 'agent-2 laptop', clientKind: 'cli' } })
    expect((await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing.claim.tailnetLogin).toBeNull()
  })
})

describe('security review item 5: URL spellings do not get past the device refusal', () => {
  /** Every device-refused route (isDeviceRefusedRoute), with the method it is registered for. */
  const ROUTES: Array<[string, string]> = [
    ['GET', '/client/sessions'],
    ['POST', '/daemon/shutdown'],
    ['POST', '/client/reload-credentials'],
    ...['create', 'restore', 'import', 'unlock', 'lock', 'confirm-backup', 'trust-daemon', 'untrust-daemon'].map((a): [string, string] => ['POST', `/identity/${a}`]),
    ['POST', '/agents/agent-1/identity/reveal'],
    ['POST', '/files/agent/identity/reveal'],
    ['POST', '/settings/providers/keys/reveal'],
    ['GET', '/local-models/engine/key'],
    ['GET', '/remote-access'],
    ['PUT', '/remote-access'],
    ['POST', '/remote-access/devices'],
    ['DELETE', '/remote-access/devices/abcdefghij'],
    ['POST', '/remote-access/pairing'],
    ['DELETE', '/remote-access/pairing'],
    ['POST', '/remote-access/pairing/claims/c1'],
    ['POST', '/remote-access/tailscale-serve'],
  ]
  const hex = (c: string) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  /** Spellings Fastify may route to the same handler. */
  function variants(path: string): string[] {
    const last = path.length - 1
    const dash = path.indexOf('-')
    const second = path.indexOf('/', 1)
    return [
      path,
      path.slice(0, last) + hex(path[last]),
      path.slice(0, last) + hex(path[last]).toLowerCase(),
      ...(dash > 0 ? [path.slice(0, dash) + '%2D' + path.slice(dash + 1)] : []),
      path.slice(0, 1) + hex(path[1]) + path.slice(2),
      ...(second > 0 ? [path.slice(0, second) + '%2F' + path.slice(second + 1)] : []),
      `${path}/`,
      `/${path}`,
      `${path};x`,
      `${path}?x=1`,
    ]
  }

  it('every local-only route, every spelling: 403 device_token_refused or no route at all, from both listeners', async () => {
    const h = await harness()
    await turnOn(h)
    const device = await addDevice(h)
    const auth = { authorization: `Bearer ${device.token}` }
    const leaks: string[] = []
    let refusedPlain = 0
    for (const [method, path] of ROUTES) {
      for (const url of variants(path)) {
        const body = method === 'GET' || method === 'DELETE' ? undefined : {}
        const viaRemote = await remote(h, method, url, auth, body)
        const viaLoopback = await h.server.inject({ method: method as 'GET', url, headers: { ...auth, 'x-adf-local-proof': PROOF }, ...(body ? { payload: body } : {}) })
        for (const [where, status, code] of [['remote', viaRemote.status, viaRemote.json?.code], ['loopback', viaLoopback.statusCode, viaLoopback.json()?.code]] as const) {
          const refused = status === 403 && code === 'device_token_refused'
          if (url === path && refused) refusedPlain++
          if (!refused && status !== 404) leaks.push(`${where} ${method} ${url} → ${status} ${code ?? ''}`)
        }
      }
    }
    expect(leaks).toEqual([])
    expect(refusedPlain).toBe(ROUTES.length * 2)
  })
})

describe('security review item 6: turning off wins over an address check in flight', () => {
  it('no listener survives "off", wherever the check was when it came', async () => {
    const h = await harness()
    await turnOn(h)
    const svc = h.service as unknown as { listeners: { addresses(): string[]; closeAll(): Promise<number> } }
    const survivors: string[] = []
    for (let k = 0; k < 12; k++) {
      await svc.listeners.closeAll()
      const check = h.service.apply({ force: true })
      const off = (async () => {
        for (let i = 0; i < k; i++) await new Promise(r => setImmediate(r))
        return h.server.inject({ method: 'PUT', url: '/remote-access', headers: managed, payload: { enabled: false } })
      })()
      await Promise.all([check, off])
      await new Promise(r => setTimeout(r, 30))
      if (svc.listeners.addresses().length) survivors.push(`k=${k}: ${svc.listeners.addresses().join(',')}`)
      await turnOn(h)
    }
    expect(survivors).toEqual([])
  })
})

describe('security review item 6: "off" during a listener opening', () => {
  it('a listener that was opening when remote access turned off does not stay', async () => {
    const h = await harness()
    await turnOn(h)
    const svc = h.service as unknown as { listeners: { addresses(): string[]; closeAll(): Promise<number> } }
    await svc.listeners.closeAll()
    let off: Promise<unknown> | null = null
    // The owner turns it off at the moment the address check binds its listener.
    h.network.onBind = () => {
      h.network.onBind = undefined
      off = h.service.update({ enabled: false })
    }
    await h.service.apply({ force: true })
    await off
    await new Promise(r => setTimeout(r, 50))
    expect(svc.listeners.addresses()).toEqual([])
    await expect(remote(h, 'GET', '/remote/hello')).rejects.toThrow(/ECONNREFUSED/)
  })
})

describe('consent review 1: consent never carries over to an unidentified network', () => {
  const listening = (h: Harness) => (h.service as unknown as { listeners: { addresses(): string[] } }).listeners.addresses()

  it('the interface goes down and comes back on the same subnet and gateway IP with no MAC (a rogue AP): nothing listens', async () => {
    const h = await harness()
    await turnOn(h)
    expect(listening(h)).toEqual([LAN])
    h.network.down = true
    await h.service.apply({})
    expect(listening(h)).toEqual([])
    h.network.down = false
    h.network.gateway = '192.168.77.1|'
    await h.service.apply({})
    expect(listening(h)).toEqual([])
    const status = (await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json()
    expect(status).toMatchObject({ state: 'paused', message: 'Paused on Unidentified network.' })
    expect(status.networks).toEqual([expect.objectContaining({ id: null, label: 'Unidentified network', allowed: false })])
    // The real home router answers ARP again: home, allowed, listening.
    h.network.gateway = '192.168.77.1|aa:bb:cc:dd:ee:01'
    await h.service.apply({})
    expect(listening(h)).toEqual([LAN])
  })
})

describe('final check: no MAC after the ARP probe closes the listener; a fresh MAC keeps it', () => {
  const listening = (h: Harness) => (h.service as unknown as { listeners: { addresses(): string[] } }).listeners.addresses()

  it('sleep and wake (or a switch between polls) onto an AP with the same lease whose .1 never answers: no listener until the home MAC answers again', async () => {
    const h = await harness()
    await turnOn(h)
    expect(listening(h)).toEqual([LAN])
    // Every check probes first; the home router answers each time: the listener stays, no change.
    for (let i = 0; i < 3; i++) await h.service.apply({})
    expect(listening(h)).toEqual([LAN])
    expect(h.logs.some(l => /network changed/.test(l))).toBe(false)
    // Woke on the café AP: same address, gateway .1, no ARP answer after the probe.
    for (const gateway of ['192.168.77.1|', '192.168.77.1', '']) {
      h.network.gateway = '192.168.77.1|aa:bb:cc:dd:ee:01'
      await h.service.apply({})
      expect(listening(h), gateway).toEqual([LAN])
      h.network.gateway = gateway
      await h.service.apply({})
      expect(listening(h), gateway).toEqual([])
    }
    // A known, different MAC is another network too.
    h.network.gateway = '192.168.77.1|de:ad:be:ef:00:09'
    await h.service.apply({})
    expect(listening(h)).toEqual([])
    expect(h.logs.some(l => /network changed on eth0/.test(l))).toBe(true)
  })
})

describe('re-review 5: tailscale serve without ADF_DAEMON_BEHIND_PROXY', () => {
  it('a forged Tailscale-User-Login from a local process is never trusted: one 127.0.0.1-wide lockout, no login shown', async () => {
    const h = await harness({ serve: true })
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    const wrong = code === '000000' ? '111111' : '000000'
    // A rotating forged login: the lockout still counts every guess against loopback.
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) {
      statuses.push((await h.server.inject({ method: 'POST', url: '/pair/claim', headers: { 'tailscale-user-login': `forged-${i}@example.test` }, payload: { code: wrong, deviceName: 'm', clientKind: 'cli' } })).statusCode)
    }
    // (the per-source claim limit, 1 per 2 s, also applies to the one key)
    expect(statuses.filter(st => st === 403).length).toBeLessThanOrEqual(5)
    expect(statuses.slice(5).every(st => st === 429)).toBe(true)
    expect(h.logs.some(l => /tailscale serve fronts this daemon/.test(l) && /unverified/.test(l))).toBe(true)
  })

  it('a claim through serve without proxy mode carries no login', async () => {
    const h = await harness({ serve: true })
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    expect((await h.server.inject({ method: 'POST', url: '/pair/claim', headers: { 'tailscale-user-login': 'owner@example.com' }, payload: { code, deviceName: 'agent-2 laptop', clientKind: 'studio' } })).statusCode).toBe(202)
    expect((await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing.claim).toMatchObject({ via: 'proxy', tailnetLogin: null })
  })

  it('without serve and without proxy mode, the login header is still ignored', async () => {
    const h = await harness()
    await turnOn(h)
    const code = (await h.server.inject({ method: 'POST', url: '/remote-access/pairing', headers: managed })).json().code as string
    await h.server.inject({ method: 'POST', url: '/pair/claim', headers: { 'tailscale-user-login': 'owner@example.test' }, payload: { code, deviceName: 'agent-2 laptop', clientKind: 'cli' } })
    expect((await h.server.inject({ method: 'GET', url: '/remote-access', headers: managed })).json().pairing.claim.tailnetLogin).toBeNull()
  })
})
