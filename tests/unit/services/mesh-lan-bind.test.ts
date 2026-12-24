/**
 * The mesh server's bind address. Characterized first (5cc5ccd0: "Allow LAN
 * access" bound 0.0.0.0, every interface, also on a Public network); now LAN
 * mode follows remote access's rule and list (docs/design/remote-access.md
 * §3.3.1, owner decision 2026-10-18 b): loopback plus each private and
 * Tailscale address on a network the user allowed (lan-reach.ts).
 * getHost() keeps '0.0.0.0' as the LAN-mode marker.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createNetServer } from 'node:net'
import { request } from 'node:http'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { MeshServer, PUBLIC_LOOPBACK_WARNING } from '../../../src/main/services/mesh-server'
import { LanReach, type LanReachSnapshot } from '../../../src/main/services/lan-reach'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { defaultRemoteAccessConfig, saveRemoteAccessConfig } from '../../../src/main/daemon/remote-access/config'
import { lanNetworkId, tailnetNetworkId } from '../../../src/main/daemon/remote-access/network-key'
import type { AllowedNetwork } from '../../../src/shared/types/remote-access.types'

const HOME = lanNetworkId('aa:bb:cc:dd:ee:01', '192.168.77.0/24', null)
const allowedHome: AllowedNetwork[] = [{ id: HOME, kind: 'lan', label: 'Wi-Fi (192.168.77.0/24)', addedAt: '2026-10-18T00:00:00Z' }]
/** The saved list, as the daemon's Allow and Remove leave it. */
const setAllowedNetworks = (dir: string, allowedNetworks: AllowedNetwork[]): void => {
  saveRemoteAccessConfig(dir, { ...defaultRemoteAccessConfig(), allowedNetworks })
}

async function freePort(): Promise<number> {
  const s = createNetServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const port = (s.address() as { port: number }).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

function boundAddress(server: MeshServer): string {
  const fastify = (server as unknown as { server: { server: { address(): { address: string } } } }).server
  return fastify.server.address().address
}

function health(host: string, port: number): Promise<number> {
  return new Promise((resolve) => {
    const req = request({ host, port, path: '/health', timeout: 2_000 }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on('error', () => resolve(0))
    req.on('timeout', () => { req.destroy(); resolve(0) })
    req.end()
  })
}

const reach = (snapshot: Partial<LanReachSnapshot>): LanReach =>
  ({ snapshot: async () => ({ addresses: [], listenable: [], networks: [], tailscale: 'absent', ...snapshot }) }) as unknown as LanReach

function meshServer(port: number, lan: boolean): MeshServer {
  return new MeshServer(new CodeSandboxService(), { get: (k: string) => (k === 'meshPort' ? port : k === 'meshLan' ? lan : undefined) })
}

describe('mesh server bind', () => {
  it('stops a pending start and can then bind the same port again', async () => {
    const port = await freePort()
    const server = meshServer(port, false)
    try {
      // Studio starts peer discovery if the boot callback sees a live server.
      const boot = server.start().then(() => server.isRunning())
      const [advertise] = await Promise.all([boot, server.start(), server.stop()])
      expect(advertise).toBe(false)
      expect(server.isRunning()).toBe(false)
      expect(await health('127.0.0.1', port)).toBe(0)
      await server.start()
      expect(server.getPort()).toBe(port)
      expect(await health('127.0.0.1', port)).toBe(200)
    } finally {
      await server.stop()
    }
  })

  it('meshLan off: loopback only', async () => {
    const port = await freePort()
    const server = meshServer(port, false)
    try {
      await server.start()
      expect(server.getHost()).toBe('127.0.0.1')
      expect(server.getBindMode()).toBe('loopback')
      expect(boundAddress(server)).toBe('127.0.0.1')
      expect(server.getLanAddresses()).toEqual([])
    } finally {
      await server.stop()
    }
  })

  it('meshLan on, on a network not allowed: no wildcard bind, loopback only, not LAN-reachable', async () => {
    const port = await freePort()
    const server = meshServer(port, true)
    server.setLanReach(reach({
      addresses: [{ address: '192.168.1.20', family: 'IPv4', kind: 'lan', iface: 'Wi-Fi', networkId: 'lan-0123456789abcdef', refusal: 'Not allowed on this network.' }],
      listenable: [],
    }))
    try {
      await server.start()
      expect(server.getHost()).toBe('0.0.0.0')
      expect(server.getBindMode()).toBe('lan')
      expect(boundAddress(server)).toBe('127.0.0.1')
      expect(server.getLanAddresses()).toEqual([])
      expect(server.isLanReachable()).toBe(false)
      expect(await health('127.0.0.1', port)).toBe(200)
    } finally {
      await server.stop()
    }
  })

  it.skipIf(process.platform === 'darwin')('meshLan on, private network: each listenable address gets a listener on the same port, served by the same routes', async () => {
    const port = await freePort()
    const server = meshServer(port, true)
    // 127.0.0.2 stands in for a private LAN address (Windows and Linux route all of 127/8 to loopback).
    server.setLanReach(reach({ listenable: ['127.0.0.2'] }))
    try {
      await server.start()
      expect(boundAddress(server)).toBe('127.0.0.1')
      expect(server.getLanAddresses()).toEqual(['127.0.0.2'])
      expect(server.isLanReachable()).toBe(true)
      expect(await health('127.0.0.2', port)).toBe(200)
    } finally {
      await server.stop()
    }
    expect(await health('127.0.0.2', port)).toBe(0)
  })
})

/** A mesh with one agent of `tier` (mesh-manager's hasAgentOfTier). */
function withAgent(server: MeshServer, tier: 'lan' | 'public'): MeshServer {
  server.setMeshManager({
    hasAnyReachableAgent: () => true,
    hasAgentOfTier: (t: string) => t === tier,
    setMeshServerAddress: () => {},
    getServableAgents: () => [],
  } as never)
  return server
}

describe('owner decision 2026-10-21: a public agent needs the same consent per network as LAN', () => {
  it('a public agent, Network off, on a network not allowed: no wildcard bind, nothing beyond loopback', async () => {
    const port = await freePort()
    const server = withAgent(meshServer(port, false), 'public')
    server.setLanReach(reach({
      addresses: [{ address: '192.168.1.20', family: 'IPv4', kind: 'lan', iface: 'Wi-Fi', networkId: 'lan-0123456789abcdef', refusal: 'Not allowed on this network.' }],
      listenable: [],
    }))
    try {
      await server.start()
      expect(server.getBindMode()).toBe('lan')
      expect(boundAddress(server)).toBe('127.0.0.1')
      expect(server.getLanAddresses()).toEqual([])
      expect(server.isLanReachable()).toBe(false)
      // The status reports LAN mode, so Studio shows the consent strip for it.
      expect(server.isLanMode()).toBe(true)
    } finally {
      await server.stop()
    }
  })

  it.skipIf(process.platform === 'darwin')('a public agent on an allowed network listens on that network address only, never 0.0.0.0', async () => {
    const port = await freePort()
    const server = withAgent(meshServer(port, false), 'public')
    server.setLanReach(reach({ listenable: ['127.0.0.2'] }))
    try {
      await server.start()
      expect(boundAddress(server)).toBe('127.0.0.1')
      expect(server.getLanAddresses()).toEqual(['127.0.0.2'])
      expect(server.getLanAddresses()).not.toContain('0.0.0.0')
      expect(await health('127.0.0.2', port)).toBe(200)
    } finally {
      await server.stop()
    }
  })

  it.skipIf(process.platform === 'darwin')('a public agent: allowing the network opens its listener, removing it closes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-mesh-public-'))
    const port = await freePort()
    const lanReach = new LanReach({
      settingsDir: dir,
      interfaces: () => ({ 'Wi-Fi': [{ address: '192.168.77.10', family: 'IPv4', internal: false, netmask: '255.255.255.0' } as never] }),
      tailscale: async () => ({ state: 'absent', ips: [], dnsName: null }),
      gateways: async (ifaces) => new Map(ifaces.map((i) => [i, '192.168.77.1|aa:bb:cc:dd:ee:01'])),
      wifiNames: async () => new Map(),
      osCategories: async (ifaces) => new Map(ifaces.map((i) => [i, 'private' as const])),
    })
    const server = withAgent(meshServer(port, false), 'public')
    server.setLanReach(lanReach, { bindAddress: () => '127.0.0.2' })
    try {
      await server.start()
      expect(server.getLanAddresses()).toEqual([])
      expect(await health('127.0.0.2', port)).toBe(0)
      setAllowedNetworks(dir, allowedHome)
      await server.syncLan(true)
      expect(server.getLanAddresses()).toEqual(['192.168.77.10'])
      setAllowedNetworks(dir, [])
      await server.syncLan(true)
      expect(server.getLanAddresses()).toEqual([])
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a lan agent alone turns on LAN mode too', async () => {
    const port = await freePort()
    const server = withAgent(meshServer(port, false), 'lan')
    server.setLanReach(reach({ listenable: [] }))
    try {
      await server.start()
      expect(server.getBindMode()).toBe('lan')
      expect(boundAddress(server)).toBe('127.0.0.1')
      // Only a public agent is expected beyond the LAN: a lan agent gets no server warning.
      expect(server.getWarning()).toBeNull()
    } finally {
      await server.stop()
    }
  })

  it('review A8: a public agent with no allowed network (a headless VPS): one visible warning naming MESH_HOST, in the log and the status', async () => {
    const port = await freePort()
    const server = withAgent(meshServer(port, false), 'public')
    server.setLanReach(reach({ listenable: [] }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await server.start()
      expect(server.getWarning()).toBe(PUBLIC_LOOPBACK_WARNING)
      expect(PUBLIC_LOOPBACK_WARNING).toContain('MESH_HOST')
      expect(PUBLIC_LOOPBACK_WARNING).toBe('Public agents listen on this computer only. No network is allowed. On a computer with only a public address, set MESH_HOST=0.0.0.0. Then restart the server.')
      const logged = () => warn.mock.calls.filter((c) => String(c[0]).includes('MESH_HOST')).length
      expect(logged()).toBe(1)
      // Logged once, not every check.
      await server.syncLan(true)
      expect(logged()).toBe(1)
    } finally {
      warn.mockRestore()
      await server.stop()
    }
    expect(server.getWarning()).toBeNull()
  })

  it.skipIf(process.platform === 'darwin')('review A8: the warning goes once a network listens', async () => {
    const port = await freePort()
    const server = withAgent(meshServer(port, false), 'public')
    let listenable: string[] = []
    server.setLanReach({ snapshot: async () => ({ addresses: [], listenable, networks: [], tailscale: 'absent' }) } as unknown as LanReach)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await server.start()
      expect(server.getWarning()).toBe(PUBLIC_LOOPBACK_WARNING)
      listenable = ['127.0.0.2']
      await server.syncLan(true)
      expect(server.getLanAddresses()).toEqual(['127.0.0.2'])
      expect(server.getWarning()).toBeNull()
    } finally {
      warn.mockRestore()
      await server.stop()
    }
  })
})

describe('LanReach (the rule both the mesh and remote access use)', () => {
  const ifaces = {
    'Wi-Fi': [{ address: '192.168.77.10', family: 'IPv4', internal: false, netmask: '255.255.255.0' } as never],
    'vEthernet (WSL)': [{ address: '172.20.0.1', family: 'IPv4', internal: false, netmask: '255.255.240.0' } as never],
    Tailscale: [{ address: '100.101.102.103', family: 'IPv4', internal: false, netmask: '255.255.255.255' } as never],
    Ethernet: [{ address: '203.0.113.5', family: 'IPv4', internal: false, netmask: '255.255.255.0' } as never],
  }
  const tailscale = async () => ({ state: 'running' as const, ips: ['100.101.102.103'], dnsName: 'agent-1-pc.tail1234.ts.net', tailnet: 'tail1234.ts.net' })
  const gateways = async (names: readonly string[]) => new Map(names.map((i) => [i, '192.168.77.1|aa:bb:cc:dd:ee:01']))
  const quiet = { wifiNames: async () => new Map<string, string>(), osCategories: async () => new Map<string, 'private' | 'public'>() }

  it('nothing allowed: nothing listens, the LAN nor the tailnet (first visit)', async () => {
    const r = new LanReach({ settingsDir: null, interfaces: () => ifaces, tailscale, gateways, ...quiet })
    const s = await r.snapshot()
    expect(s.listenable).toEqual([])
    expect(s.networks.map((n) => [n.kind, n.allowed])).toEqual([['tailnet', false], ['lan', false]])
    expect(s.addresses.find((a) => a.address === '192.168.77.10')).toMatchObject({ networkId: HOME, refusal: 'Not allowed on this network.' })
  })

  it('allowed networks listen; virtual adapters and public addresses never', async () => {
    const allowed: AllowedNetwork[] = [...allowedHome, { id: tailnetNetworkId('tail1234.ts.net'), kind: 'tailnet', label: 'Tailnet tail1234.ts.net', addedAt: '2026-10-18T00:00:00Z' }]
    const r = new LanReach({ settingsDir: null, interfaces: () => ifaces, tailscale, gateways, allowed: async () => allowed, ...quiet })
    const s = await r.snapshot()
    expect(s.listenable).toEqual(['100.101.102.103', '192.168.77.10'])
    expect(s.tailscale).toBe('running')
  })
})

describe('the mesh follows the same consent as remote access (remote-access.json allowedNetworks)', () => {
  it.skipIf(process.platform === 'darwin')('no listener until the network is allowed; allowing opens it, removing closes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-mesh-consent-'))
    const port = await freePort()
    const reach = new LanReach({
      settingsDir: dir,
      interfaces: () => ({ 'Wi-Fi': [{ address: '192.168.77.10', family: 'IPv4', internal: false, netmask: '255.255.255.0' } as never] }),
      tailscale: async () => ({ state: 'absent', ips: [], dnsName: null }),
      gateways: async (ifaces) => new Map(ifaces.map((i) => [i, '192.168.77.1|aa:bb:cc:dd:ee:01'])),
      wifiNames: async () => new Map(),
      osCategories: async (ifaces) => new Map(ifaces.map((i) => [i, 'private' as const])),
    })
    const server = meshServer(port, true)
    server.setLanReach(reach, { bindAddress: () => '127.0.0.2' })
    try {
      await server.start()
      // A Windows Private network is not consent.
      expect(server.getLanAddresses()).toEqual([])
      expect(server.isLanMode()).toBe(true)
      expect(await health('127.0.0.2', port)).toBe(0)
      setAllowedNetworks(dir, allowedHome)
      await server.syncLan(true)
      expect(server.getLanAddresses()).toEqual(['192.168.77.10'])
      expect(await health('127.0.0.2', port)).toBe(200)
      setAllowedNetworks(dir, [])
      await server.syncLan(true)
      expect(server.getLanAddresses()).toEqual([])
      expect(await health('127.0.0.2', port)).toBe(0)
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('re-review 2: the mesh closes its LAN listener when the network changes', () => {
  it.skipIf(process.platform === 'darwin')('a switch to a network not allowed (same interface and address, another gateway) closes the listener at once, before the slow OS read ends', async () => {
    const port = await freePort()
    const net = { gateway: '192.168.77.1|aa:bb:cc:dd:ee:01', gate: null as Promise<void> | null, reads: 0 }
    const reach = new LanReach({
      settingsDir: null,
      interfaces: () => ({ 'Wi-Fi': [{ address: '192.168.77.10', family: 'IPv4', internal: false, netmask: '255.255.255.0' } as never] }),
      tailscale: async () => ({ state: 'absent', ips: [], dnsName: null }),
      gateways: async (ifaces) => new Map(ifaces.map((i) => [i, net.gateway])),
      allowed: async () => allowedHome,
      wifiNames: async () => new Map(),
      osCategories: async () => {
        net.reads++
        if (net.gate) await net.gate
        return new Map()
      },
    })
    const server = meshServer(port, true)
    // 192.168.77.10 is bound on 127.0.0.2 (the daemon tests' bindAddress seam).
    server.setLanReach(reach, { bindAddress: () => '127.0.0.2' })
    try {
      await server.start()
      expect(server.getLanAddresses()).toEqual(['192.168.77.10'])
      expect(await health('127.0.0.2', port)).toBe(200)
      // The laptop moves: another router, a network not allowed.
      let release!: () => void
      net.gate = new Promise<void>((r) => { release = r })
      net.gateway = '192.168.77.1|de:ad:be:ef:00:02'
      const reads = net.reads
      const sync = server.syncLan(false)
      for (let i = 0; i < 100 && net.reads === reads; i++) await new Promise((r) => setTimeout(r, 10))
      expect(net.reads).toBe(reads + 1)
      // The slow read is still running: the listener closed before it.
      expect(server.getLanAddresses()).toEqual([])
      expect(await health('127.0.0.2', port)).toBe(0)
      release()
      await sync
      expect(server.getLanAddresses()).toEqual([])
      // Back home it listens again; no MAC after the probe (final check) closes it.
      net.gate = null
      net.gateway = '192.168.77.1|aa:bb:cc:dd:ee:01'
      await server.syncLan(false)
      expect(server.getLanAddresses()).toEqual(['192.168.77.10'])
      net.gateway = '192.168.77.1|'
      await server.syncLan(false)
      expect(server.getLanAddresses()).toEqual([])
    } finally {
      await server.stop()
    }
  })
})

describe('a saved messaging.visibility switches LAN reach on the running server', () => {
  it.skipIf(process.platform === 'darwin')('localhost to lan opens the LAN listeners, back closes them; a second lan agent keeps them; loopback connections survive', async () => {
    const port = await freePort()
    const server = meshServer(port, false)
    const tiers = new Map<string, string>([['a', 'localhost']])
    server.setMeshManager({
      hasAnyReachableAgent: () => true,
      hasAgentOfTier: (t: string) => Array.from(tiers.values()).includes(t),
      setMeshServerAddress: () => {},
      getServableAgents: () => [],
    } as never)
    server.setLanReach(reach({ listenable: ['127.0.0.2'] }))
    const { connect } = await import('node:net')
    try {
      await server.start()
      expect(server.getBindMode()).toBe('loopback')
      expect(await health('127.0.0.2', port)).toBe(0)
      // A loopback connection held open across both switches.
      const socket = connect(port, '127.0.0.1')
      let closed = false
      socket.on('close', () => { closed = true })
      socket.on('error', () => {})
      await new Promise<void>((r) => socket.once('connect', () => r()))

      tiers.set('a', 'lan')
      await server.syncBindMode()
      expect(server.getBindMode()).toBe('lan')
      expect(server.getHost()).toBe('0.0.0.0')
      expect(server.isLanMode()).toBe(true)
      expect(await health('127.0.0.2', port)).toBe(200)

      // A second lan agent: one going back to localhost keeps LAN listening.
      tiers.set('b', 'lan')
      tiers.set('a', 'localhost')
      await server.syncBindMode()
      expect(await health('127.0.0.2', port)).toBe(200)

      tiers.set('b', 'localhost')
      await server.syncBindMode()
      expect(server.getBindMode()).toBe('loopback')
      expect(server.getHost()).toBe('127.0.0.1')
      expect(await health('127.0.0.2', port)).toBe(0)
      expect(await health('127.0.0.1', port)).toBe(200)
      expect(closed).toBe(false)
      socket.destroy()
    } finally {
      await server.stop()
    }
  })

  it.skipIf(process.platform === 'darwin')('back to localhost while an address check is opening listeners leaves none open; back to lan opens them', async () => {
    const port = await freePort()
    const server = meshServer(port, false)
    let tier = 'lan'
    let listenable: string[] = []
    let onBind = () => {}
    server.setMeshManager({
      hasAnyReachableAgent: () => true,
      hasAgentOfTier: (t: string) => t === tier,
      setMeshServerAddress: () => {},
      getServableAgents: () => [],
    } as never)
    server.setLanReach({ snapshot: async () => ({ addresses: [], listenable, networks: [], tailscale: 'absent' }) } as unknown as LanReach, {
      bindAddress: (address) => { onBind(); return address },
    })
    try {
      await server.start()
      listenable = ['127.0.0.2', '127.0.0.3']
      let off: Promise<void> | undefined
      let on: Promise<void> | undefined
      onBind = () => {
        onBind = () => {}
        tier = 'localhost'
        off = server.syncBindMode()
      }
      await server.syncLan(true)
      await off
      expect(server.getBindMode()).toBe('loopback')
      expect([await health('127.0.0.2', port), await health('127.0.0.3', port)]).toEqual([0, 0])
      // And on again while a check that began before is still running.
      let release!: () => void
      const slow = new Promise<void>((r) => { release = r })
      ;(server as unknown as { lanSyncing: Promise<void> | null }).lanSyncing = slow.then(() => { (server as unknown as { lanSyncing: null }).lanSyncing = null })
      tier = 'lan'
      on = server.syncBindMode()
      release()
      await on
      expect([await health('127.0.0.2', port), await health('127.0.0.3', port)]).toEqual([200, 200])
    } finally {
      await server.stop()
    }
  })

  it('MESH_HOST never switches', async () => {
    const port = await freePort()
    vi.stubEnv('MESH_HOST', '127.0.0.1')
    const server = withAgent(meshServer(port, false), 'lan')
    try {
      await server.start()
      expect(server.getBindMode()).toBe('env')
      await server.syncBindMode()
      expect(server.getBindMode()).toBe('env')
    } finally {
      vi.unstubAllEnvs()
      await server.stop()
    }
  })
})

describe('peer discovery follows a tier change', () => {
  it.skipIf(process.platform === 'darwin')('localhost to lan publishes the announcement; back to localhost withdraws it', async () => {
    const { EventEmitter } = await import('node:events')
    const { RuntimeDiscovery } = await import('../../../src/main/services/runtime-discovery')
    const { createMeshServerBinder } = await import('../../../src/main/daemon/mesh-controls')
    const port = await freePort()
    const server = meshServer(port, false)
    const tiers = new Set<string>()
    const mesh = Object.assign(new EventEmitter(), {
      isEnabled: () => true,
      hasAnyReachableAgent: () => true,
      hasAgentOfTier: (t: string) => tiers.has(t),
      setMeshServerAddress: () => {},
      getServableAgents: () => [],
      setMdnsService: () => {},
      setDirectoryFetchCache: () => {},
      emitRuntimeDiscovered: () => {},
      emitRuntimeExpired: () => {},
    })
    server.setMeshManager(mesh as never)
    server.setLanReach(reach({ listenable: ['127.0.0.2'] }))
    const announcements: boolean[] = []
    const fakeMdns = () => Object.assign(new EventEmitter(), {
      announcing: false,
      async start(opts: { announce: boolean }) { this.announcing = opts.announce; announcements.push(opts.announce) },
      async updateAnnouncement(next: { announce: boolean }) { if (next.announce !== this.announcing) { this.announcing = next.announce; announcements.push(next.announce) } },
      async stop() { this.announcing = false; announcements.push(false) },
      isAnnouncing() { return this.announcing },
      isAnnouncingRemote: () => false,
      upsertTailnetDaemon: () => {}, expireTailnetDaemons: () => {},
      getDiscoveredRuntimes: () => [], getDiscovered: () => undefined, peers: () => [],
      upsertExternalPeer: () => {}, removeExternalPeer: () => {},
    })
    const settings = new Map<string, unknown>()
    const discovery = new RuntimeDiscovery({
      settings: { get: (k: string) => settings.get(k), set: (k: string, v: unknown) => { settings.set(k, v) } },
      meshServer: server,
      daemonPort: 7385,
      mesh: mesh as never,
      getRuntimeDid: () => 'did:key:runtime',
      getOwnerDid: () => undefined,
      createMdns: fakeMdns as never,
      createTailnet: () => ({ start: () => {}, stop: () => {}, ensureFresh: () => {}, sweepNow: async () => {} }) as never,
      fetchFn: (async () => new Response('{}')) as never,
      pollIntervalMs: 60_000,
    })
    const binder = createMeshServerBinder({
      settings: { get: () => undefined },
      mesh,
      server,
      onBound: () => { void discovery.refresh() },
      debounceMs: 10,
      log: { log: () => {}, error: () => {} },
    })
    const announcing = () => announcements.at(-1) === true
    const waitUntil = async (p: () => boolean) => { const t = Date.now(); while (!p()) { if (Date.now() - t > 3000) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)) } }
    try {
      discovery.start()
      binder.ensure()
      await waitUntil(() => server.isRunning())
      await new Promise(r => setTimeout(r, 100))
      expect(announcing()).toBe(false)

      tiers.add('lan')
      binder.ensure()
      await waitUntil(() => server.getBindMode() === 'lan' && announcing())
      expect(server.getLanAddresses()).toEqual(['127.0.0.2'])

      tiers.delete('lan')
      binder.ensure()
      await waitUntil(() => server.getBindMode() === 'loopback' && !announcing())
      expect(await health('127.0.0.2', port)).toBe(0)
      expect(await health('127.0.0.1', port)).toBe(200)
    } finally {
      binder.dispose()
      await discovery.stop()
      await server.stop()
    }
  })
})
