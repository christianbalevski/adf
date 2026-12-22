import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { containerEnvFile, containerExec, isFirecracker, vmClient } from '../../../src/main/services/firecracker'
import { getComputeBrowserInfo } from '../../../src/main/services/compute-browser-info'
import { sparePrefix } from '../../../src/main/services/compute-pool'
import { isolatedContainerName, PodmanService } from '../../../src/main/services/podman.service'
import { prepareAgentMcpContainer } from '../../../src/main/services/mcp-container-ready'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { installFakePodman } from './fake-podman'

const id = '12345678-1111-4111-b111-123456789abc'
const next = '12345678-1111-4111-b111-123456789def'
const image = 'a'.repeat(64)
let leases: string

beforeEach(async () => {
  leases = await mkdtemp(join(tmpdir(), 'adf-warm-'))
  vi.stubEnv('ADF_LEASE_DIR', leases)
  vi.stubEnv('ADF_FIRECRACKER_NETWORK', undefined)
  vi.stubEnv('ADF_FIRECRACKER_VMM', undefined)
  vi.stubEnv('ADF_FIRECRACKER_AGENTS', id + ',' + next)
  vi.stubEnv('ADF_FIRECRACKER_IMAGE', image)
  vi.stubEnv('ADF_COMPUTE_WARM', '1')
  vi.stubEnv('ADF_COMPUTE_MAX_RUNNING', '2')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(leases, { recursive: true, force: true })
})

function setup() {
  const own = new Set<string>()
  const service = new PodmanService({ computeUsers: {
    claim: async name => { own.add(name) },
    release: async names => { names.forEach(n => own.delete(n)) },
    own: () => own, others: async () => ({ claims: new Map(), unreadable: [] }),
  } })
  const fake = installFakePodman(service)
  fake.controllers = ['memory', 'cpu', 'pids']
  const start = async (agentId: string) => service.ensureIsolatedRunning('worker', agentId, [], undefined, false)
  return { service, fake, start, own }
}

describe('single-use warm compute', () => {
  it('assigns a pristine VM once, keeps the disk across restarts, honors capacity and recovers the owner', async () => {
    const { service, fake, start, own } = setup()
    const first = isolatedContainerName('worker', id)
    const second = isolatedContainerName('worker', next)
    expect(first).not.toBe(second)
    expect(isolatedContainerName('renamed', id)).toBe(first)
    await start(id)
    await service.pendingStarts()
    const spare = [...own].find(n => n.startsWith(sparePrefix))!
    expect(fake.running()).toContain(spare)
    expect(fake.containers.get(spare)?.labels).not.toHaveProperty('io.adf.agent-id')
    await Promise.all([start(next), start(next)])
    await service.pendingStarts()
    expect(fake.calls.filter(a => a[0] === 'rename')).toEqual([['rename', spare, second]])
    expect(fake.running().sort()).toEqual([first, second].sort())
    expect(await service.listContainers()).toContainEqual(expect.objectContaining({ name: second, agentId: next }))
    await expect(start('third')).rejects.toThrow('at capacity')
    await service.stopContainer(second)
    await service.startContainer(second)
    expect(fake.calls.filter(a => a[0] === 'run')).toHaveLength(2)
    service.beginShutdown()
    await service.stopAll()
    expect(own.size).toBe(0)
  })

  it('never assigns a VM to a Podman agent or substitutes it for existing state', async () => {
    const { service, fake, start } = setup()
    await start(id)
    await service.pendingStarts()
    const existing = isolatedContainerName('worker', 'ordinary')
    fake.add({ name: existing, running: false })
    await start('ordinary')
    await service.pendingStarts()
    expect(fake.calls.some(a => a[0] === 'rename')).toBe(false)
    expect(fake.running()).toContain(existing)
    expect(fake.running().some(n => n.startsWith(sparePrefix))).toBe(false)
    service.beginShutdown()
  })

  it('cold starts the selected backend when a spare has a different recipe and the base is missing', async () => {
    const { service, fake, start } = setup()
    await start(id)
    await service.pendingStarts()
    await start('ordinary')
    await service.pendingStarts()
    expect(fake.calls.some(a => a[0] === 'rename')).toBe(false)
    expect(fake.running()).toContain(isolatedContainerName('worker', 'ordinary'))
    service.beginShutdown()
  })

  it('keeps an unremovable spare under the running cap and retries cleanup before cold starting', async () => {
    const { service, fake, start, own } = setup()
    await start(id)
    await service.pendingStarts()
    const spare = [...own].find(n => n.startsWith(sparePrefix))!
    Object.assign(service, { exec0: (bin: string, args: string[]) => args[0] === 'rm'
      ? Promise.resolve({ code: 1, stderr: 'engine unavailable', stdout: '' }) : fake.exec0(bin, args) })
    await expect(start('ordinary')).rejects.toThrow('Could not remove')
    expect(own.has(spare)).toBe(true)
    expect(fake.running()).toHaveLength(2)
    Object.assign(service, { exec0: fake.exec0 })
    await start(next)
    await service.pendingStarts()
    expect(fake.containers.has(spare)).toBe(false)
    expect(fake.calls.some(a => a[0] === 'rename')).toBe(false)
    expect(fake.running()).toHaveLength(2)
    service.beginShutdown()
  })

  it('does not serve a rebuild from a spare, which may hold the old packages', async () => {
    vi.stubEnv('ADF_COMPUTE_MAX_RUNNING', '0')
    const { service, fake, start } = setup()
    Object.assign(service, { exec0: (bin: string, args: string[]) => args[0] === 'image' && args[1] === 'inspect'
      ? Promise.resolve({ code: 0, stdout: image, stderr: '' }) : fake.exec0(bin, args) })
    const renames = () => fake.calls.filter(a => a[0] === 'rename').length
    await start('ordinary')
    await service.pendingStarts()
    await start('another')
    await service.pendingStarts()
    expect(renames()).toBe(1)
    await service.rebuildContainer(isolatedContainerName('worker', 'ordinary'))
    await service.pendingStarts()
    expect(renames()).toBe(1)
    expect(fake.running()).toContain(isolatedContainerName('worker', 'ordinary'))
    service.beginShutdown()
  })

  it('rejects a Settings start when the pooled owner record was lost', async () => {
    const { service, fake } = setup()
    const name = isolatedContainerName('worker', 'ordinary')
    fake.add({ name, running: false, labels: { 'io.adf.spare': sparePrefix + 'b'.repeat(36) } })
    await expect(service.startContainer(name)).rejects.toThrow('compute policy')
    expect(fake.running()).toHaveLength(0)
    service.beginShutdown()
  })

  it('removes unassigned spares at shutdown and never returns an assigned disk', async () => {
    const { service, fake, start } = setup()
    await start(id)
    service.beginShutdown()
    await service.pendingStarts()
    await service.stopAll()
    expect([...fake.containers.keys()]).toEqual([isolatedContainerName('worker', id)])
  })
})

describe('Firecracker placement', () => {
  it.each(['qemu', 'jailer'])('gates %s privileges on a matching local image and checks restart policy', async mode => {
    const { service, fake, start } = setup()
    vi.stubEnv('ADF_COMPUTE_WARM', '0')
    vi.stubEnv('ADF_FIRECRACKER_VMM', mode)
    await expect(start(id)).rejects.toThrow('Expected a ' + mode)
    expect(fake.calls.some(a => a[0] === 'run')).toBe(false)
    fake.vmMonitor = mode
    await start(id)
    const launch = fake.calls.find(a => a[0] === 'run')!
    expect(launch).toContain('--network=none')
    expect(launch).not.toContain('--privileged')
    expect(launch.includes('--device=/dev/kvm')).toBe(mode === 'jailer')
    expect(launch.includes('--cap-add=SYS_ADMIN')).toBe(mode === 'jailer')
    expect(launch.includes('--device=/dev/net/tun')).toBe(mode === 'qemu')
    expect(launch.includes('--cap-add=NET_ADMIN')).toBe(mode === 'qemu')
    await service.stopContainer(isolatedContainerName('worker', id))
    vi.stubEnv('ADF_FIRECRACKER_VMM', 'firecracker')
    await expect(start(id)).rejects.toThrow('Cannot verify')
    expect(fake.calls.some(a => a[0] === 'start')).toBe(false)
    service.beginShutdown()
  })

  it('keeps shared MCP independent and routes isolated commands through the guest only', async () => {
    vi.stubEnv('ADF_COMPUTE_WARM', '0')
    const { service, fake } = setup()
    const config = { id, name: 'worker', compute: { enabled: true, browser: false } } as AgentConfig
    const name = isolatedContainerName('worker', id)
    expect(isFirecracker(name)).toBe(true)
    fake.add({ name: 'adf-mcp' })
    await prepareAgentMcpContainer(service, 'shared', false, config, '/worker.adf')
    expect(fake.running()).toEqual(['adf-mcp'])
    await prepareAgentMcpContainer(service, 'private', true, config, '/worker.adf')
    const launch = fake.calls.find(a => a[0] === 'run')!
    expect(launch).toEqual(expect.arrayContaining(['--device=/dev/kvm', '--network=none', '--pull=never', image]))
    expect(launch).not.toContain('-v')
    await service.execInContainer(name, '/workspace', 'echo hi', 5000)
    expect(fake.calls).toContainEqual(['exec', name, ...vmClient, 'exec', '/workspace', '5000', 'sh', '-c', 'echo hi'])
    const args = containerExec(name, ['node', 'server.js'], { interactive: true, cwd: '/workspace', envFile: 'keys' })
    expect(args).toEqual(['exec', '-i', '--env-file', 'keys', name, ...vmClient, 'exec', '/workspace', '0', 'node', 'server.js'])
    const env = containerEnvFile(name, [['PATH', '/other'], ['KEY', 'a\nLD_PRELOAD=b']])
    expect(env.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(Buffer.from(env.slice('ADF_GUEST_ENV='.length), 'base64').toString())).toEqual({ PATH: '/other', KEY: 'a\nLD_PRELOAD=b' })
    service.beginShutdown()
  })

  it('keeps the desktop in the guest and releases the loopback port on stop', async () => {
    vi.stubEnv('ADF_COMPUTE_WARM', '0')
    const { service, fake } = setup()
    const name = isolatedContainerName('worker', id)
    try {
      await expect(service.browserReady(name)).rejects.toThrow('Start the agent')
      await service.ensureIsolatedRunning('worker', id)
      await Promise.all([service.browserReady(name), service.ensureManagedBrowserUp(name)])
      expect(await service.getNovncHostPort(name)).toBeGreaterThan(0)
      const calls = fake.calls.filter(a => a[0] === 'exec')
      expect(calls.some(a => a.includes('-d') && a.at(-1)?.includes('Xtigervnc'))).toBe(true)
      expect(calls.every(a => a.includes('/opt/adf/vm.py'))).toBe(true)
      const launch = fake.calls.find(a => a[0] === 'run')!
      expect(launch).not.toContain('-p')
      expect(launch).not.toContain('--cap-add=NET_ADMIN')
      expect(launch).not.toContain('--device=/dev/net/tun')
      await service.stopIsolated('worker', id)
      expect(await service.getNovncHostPort(name)).toBeNull()
    } finally {
      service.beginShutdown()
    }
  })

  it('keeps a live desktop private when lookup has no matching browser-enabled agent', async () => {
    vi.stubEnv('ADF_COMPUTE_WARM', '0')
    const { service } = setup()
    const args = { agentName: 'worker', agentId: id }
    const config = { id, name: 'worker', compute: { enabled: true, browser: false } } as AgentConfig
    try {
      await service.ensureIsolatedRunning('worker', id)
      await service.browserReady(isolatedContainerName('worker', id))
      expect((await getComputeBrowserInfo(service, args)).hostPort).toBeNull()
      expect((await getComputeBrowserInfo(service, args, { config, filePath: null })).hostPort).toBeNull()
      const live = { config: { ...config, compute: { enabled: true } }, filePath: null }
      expect((await getComputeBrowserInfo(service, args, live)).hostPort).toBeGreaterThan(0)
      expect((await getComputeBrowserInfo(service, { ...args, agentName: 'other' }, live)).hostPort).toBeNull()
    } finally {
      service.beginShutdown()
    }
  })

  it('pins egress at creation and rejects reuse under a different owner policy', async () => {
    vi.stubEnv('ADF_COMPUTE_WARM', '0')
    vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'public')
    const { service, fake, start } = setup()
    await start(id)
    const launch = fake.calls.find(a => a[0] === 'run')!
    expect(launch).toEqual(expect.arrayContaining(['--network=bridge', '--cap-add=NET_ADMIN', '--device=/dev/net/tun',
      'io.adf.network=public', 'ADF_VM_NETWORK=public', '--cap-drop=all', '--security-opt=no-new-privileges',
      '--cpus=2', '--pids-limit=256', '--memory', '4096m', 'ADF_VM_RAM=2048']))
    await service.stopIsolated('worker', id)
    vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'none')
    await expect(start(id)).rejects.toThrow('network policy')
    expect(fake.calls.some(a => a[0] === 'start')).toBe(false)
    service.beginShutdown()
  })

  it('fails closed on invalid network mode, missing image, unavailable KVM and wrong supervisor', async () => {
    const { start, fake, service } = setup()
    vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'host')
    await expect(start(id)).rejects.toThrow('ADF_FIRECRACKER_NETWORK')
    vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'none')
    vi.stubEnv('ADF_FIRECRACKER_IMAGE', 'mutable:tag')
    await expect(start(id)).rejects.toThrow('image ID')
    expect(fake.calls).toEqual([])
    vi.stubEnv('ADF_FIRECRACKER_IMAGE', image)
    Object.assign(service, { exec0: (bin: string, args: string[]) => args[0] === 'run'
      ? Promise.resolve({ code: 1, stderr: 'no device', stdout: '' }) : fake.exec0(bin, args) })
    await expect(start(id)).rejects.toThrow('/dev/kvm')
    fake.add({ name: isolatedContainerName('worker', id) })
    await expect(start(id)).rejects.toThrow('Cannot verify')
    expect(fake.calls.some(a => a[0] === 'exec')).toBe(false)
    service.beginShutdown()
  })
})
