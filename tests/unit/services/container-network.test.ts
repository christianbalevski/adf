import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { CARRIED_DISKS } from '../../../src/main/services/container-network'
import { PodmanImages, environmentRecipe } from '../../../src/main/services/podman-image'
import { isolatedContainerName, PodmanService } from '../../../src/main/services/podman.service'
import { FakePodman, installFakePodman } from './fake-podman'
import { withIsolatedCompute, type ComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'

vi.mock('../../../src/main/services/network-relay', () => ({ ensureNetworkRelay: vi.fn() }))

const id = '12345678-1111-4111-b111-123456789abc'
const image = 'a'.repeat(64)
const sites = (...domains: string[]) => ({ mode: 'allowlist', domains })
const offline = { mode: 'offline' } as const
let leases: string

beforeEach(async () => {
  leases = await mkdtemp(join(tmpdir(), 'adf-limit-'))
  vi.stubEnv('ADF_LEASE_DIR', leases)
  vi.stubEnv('ADF_FIRECRACKER_IMAGE', image)
  vi.stubEnv('ADF_FIRECRACKER_NETWORK', 'public')
  vi.stubEnv('ADF_FIRECRACKER_VMM', undefined)
  vi.stubEnv('ADF_COMPUTE_WARM', '0')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(leases, { recursive: true, force: true })
})

/** One runtime start on `fake`, with this saved limit. */
function runtime(fake: FakePodman, rule?: unknown, networks = new AgentNetworks(() => (rule ? { networks: { [id]: rule } } : {}))) {
  const others = new Map()
  const own = new Set<string>()
  const asked: (() => void)[] = []
  const service = new PodmanService({
    networks,
    computeUsers: { claim: async () => {}, release: async () => {}, own: () => own, others: async () => { asked.shift()?.(); return { claims: others, unreadable: [] } } },
  })
  installFakePodman(service, fake)
  // Building images is podman-image.test.ts.
  ;(service as unknown as { images: { prepare: () => Promise<string> } }).images = { prepare: async () => image }
  return { service, others, own, asked, crashed: () => service.stopOutdatedLimits(), start: () => service.ensureIsolatedRunning('worker', id, [], undefined, false) }
}
const runs = (fake: FakePodman) => fake.calls.filter(a => a[0] === 'run')

describe('the container of an agent with a network limit', () => {
  const name = isolatedContainerName('worker', id)

  it('has no network, and one without a limit is made as before', async () => {
    const open = new FakePodman()
    await runtime(open).start()
    expect(runs(open)[0]).toEqual(expect.arrayContaining(['--network=bridge', 'NET_ADMIN', '-p']))
    expect(runs(open)[0].join(' ')).not.toMatch(/network-rule|adf-workspace|http_proxy/)

    const limited = new FakePodman()
    await runtime(limited, offline).start()
    expect(limited.containers.get(name)).toBeDefined()
    expect(runs(limited)[0]).toEqual(expect.arrayContaining(['--network=none', '--cap-drop=NET_RAW', '--http-proxy=false', 'http_proxy=', 'HTTPS_PROXY=']))
    expect(runs(limited)[0].join(' ')).not.toMatch(/--network=bridge|NET_ADMIN|adf-npm-cache/)
    expect(runs(limited)[0]).not.toContain('-p')
  })

  it('is made anew on the same disk for every change of the limit, and never started with an older one', async () => {
    const fake = new FakePodman()
    await runtime(fake).start()
    fake.containers.get(name)!.files = ['work.txt']
    const networks = ['bridge']
    for (const [rule, network] of [[sites('a.org'), 'none'], [sites('a.org', 'b.org'), 'none'], [offline, 'none'], [undefined, 'bridge']] as const) {
      fake.calls.length = 0
      await runtime(fake, rule).start()
      expect(fake.calls.filter(a => a[0] === 'start')).toEqual([])
      expect(runs(fake)).toHaveLength(1)
      expect(runs(fake)[0]).toContain('--network=' + network)
      expect(fake.containers.get(name)).toMatchObject({ running: true, files: ['work.txt'] })
      networks.push(network)
      // The same limit again: the same container.
      fake.containers.get(name)!.running = false
      await runtime(fake, rule).start()
      expect(runs(fake)).toHaveLength(1)
      expect(fake.calls.filter(a => a[0] === 'start')).toHaveLength(1)
    }
    expect(fake.running()).toEqual([name])
  })

  it('takes over the disk after an interrupted change, instead of an empty one', async () => {
    const fake = new FakePodman()
    await runtime(fake).start()
    fake.containers.get(name)!.files = ['work.txt']
    const exec0 = fake.exec0
    fake.exec0 = async (bin, args) => args[0] === 'run' ? { code: 125, stdout: '', stderr: 'no space' } : exec0(bin, args)
    await expect(runtime(fake, offline).start()).rejects.toThrow('no space')
    expect(fake.containers.has(name)).toBe(false)
    fake.exec0 = exec0
    await runtime(fake, offline).start()
    expect(fake.containers.get(name)?.files).toEqual(['work.txt'])
  })

  it('does not start on an empty disk when Podman cannot say whether one is saved', async () => {
    const fake = new FakePodman()
    const exec0 = fake.exec0
    fake.exec0 = async (bin, args) => args[0] === 'images' ? { code: 1, stdout: '', stderr: 'timed out' } : exec0(bin, args)
    await expect(runtime(fake, offline).start()).rejects.toThrow('Could not check for the saved disk')
    expect(runs(fake)).toEqual([])
  })

  it('stays as it is while another runtime uses it', async () => {
    const fake = new FakePodman()
    await runtime(fake).start()
    const { start, others } = runtime(fake, offline)
    others.set(name, ['pid 1'])
    await expect(start()).rejects.toThrow('Another ADF runtime uses this workspace')
    expect(fake.containers.get(name)?.running).toBe(true)
  })

  it('left running by a crash with an older limit is stopped at the start, also under the agent’s old name', async () => {
    const old = isolatedContainerName('before', id)
    const fake = new FakePodman()
    fake.add({ name, agentId: id, agentName: 'worker' }).add({ name: old, agentId: id, agentName: 'before' })
      .add({ name: isolatedContainerName('other', 'other'), agentId: 'other', agentName: 'other' })
    await runtime(fake).crashed()
    expect(fake.stopped()).toEqual([])
    const { crashed, others } = runtime(fake, offline)
    others.set(old, ['pid 1'])
    await crashed()
    expect(fake.stopped()).toEqual([name])
    others.clear()
    await crashed()
    expect(fake.running()).toEqual([isolatedContainerName('other', 'other')])

    const right = new FakePodman()
    await runtime(right, offline).start()
    await runtime(right, offline).crashed()
    expect(right.running()).toEqual([name])
    await runtime(right, sites('a.org')).crashed()
    expect(right.running()).toEqual([])
  })

  it('is not stopped as outdated when its agent starts in the meantime', async () => {
    const second = isolatedContainerName('before', id)
    const fake = new FakePodman()
    fake.add({ name, agentId: id, agentName: 'worker' }).add({ name: second, agentId: id, agentName: 'before' })
    const { crashed, own, asked } = runtime(fake, offline)
    // Both claims appear only while the other runtimes are asked, the second one after the first stop.
    asked.push(() => {}, () => { own.add(second) })
    await crashed()
    expect(fake.stopped()).toEqual([name])
  })

  it('leaves no disk behind when the owner removes it', async () => {
    const fake = new FakePodman()
    await runtime(fake).start()
    const { service, start } = runtime(fake, offline)
    await start()
    expect(fake.committed.size).toBe(1)
    await service.destroyContainer(name)
    expect(fake.committed.size).toBe(0)
  })

  it('keeps the saved disk when old environment images are removed', async () => {
    const removed: string[] = []
    const old = { Labels: { 'io.adf.environment-built-at': '1' } }
    await new PodmanImages().prepare(async args => {
      if (args[1] === 'rm') removed.push(args[2])
      const stdout = args[0] === 'images'
        ? JSON.stringify([{ ...old, Id: 'd'.repeat(64), Names: [CARRIED_DISKS + name] }, { ...old, Id: 'e'.repeat(64), Names: ['localhost/adf-environment:x'] }])
        : 'b'.repeat(64) + (args[3].includes('.Labels') ? ' 1' : '')
      return { code: 0, stdout, stderr: '' }
    }, 'base', environmentRecipe('base', []))
    expect(removed).toEqual(['e'.repeat(64)])
  })
})

describe('the virtual machine of an agent with a network limit', () => {
  it('is made anew on the same disk, without a network, and back', async () => {
    vi.stubEnv('ADF_FIRECRACKER_AGENTS', id)
    const name = isolatedContainerName('worker', id)
    const fake = new FakePodman()
    await runtime(fake).start()
    const disk = fake.containers.get(name)!.disk
    expect(disk).toBeTruthy()
    for (const [rule, network] of [[sites('a.org'), 'none'], [sites('b.org'), 'none'], [undefined, 'public']] as const) {
      fake.calls.length = 0
      await runtime(fake, rule).start()
      expect(runs(fake)).toHaveLength(1)
      expect(runs(fake)[0]).toContain('ADF_VM_NETWORK=' + network)
      expect(fake.containers.get(name)).toMatchObject({ running: true, disk })
      expect([...fake.containers.keys()]).toEqual([name])
      await runtime(fake, rule).start()
      expect(runs(fake)).toHaveLength(1)
    }
  })
})

describe('the workspace of an agent that is not loaded', () => {
  const text = JSON.stringify(offline)
  const setups = [['container', ''], ['virtual machine', id]] as const
  const actions = ['startContainer', 'rebuildContainer'] as const
  const cases = setups.flatMap(([kind, vms]) => actions.map(action => [kind, vms, action] as const))
  /** A computer after a crash: the workspace of an earlier runtime, and a new one that has loaded nothing. */
  async function restarted(vms: string, rule: unknown, files: { id: string; text: string | null }[]) {
    vi.stubEnv('ADF_FIRECRACKER_AGENTS', vms)
    const fake = new FakePodman()
    await runtime(fake, rule).start()
    const name = isolatedContainerName('worker', id)
    fake.containers.get(name)!.running = false
    fake.calls.length = 0
    const networks = new AgentNetworks(() => ({}), async () => files)
    const { service } = runtime(fake, undefined, networks)
    const use = () => withIsolatedCompute(service, { agentName: 'worker', agentId: id, isolatedContainerName: name } as ComputeCapabilities, false, async () => {})
    return { fake, service, networks, name, use }
  }

  it.each(cases)('%s: gets the limit in its file (%s%s)', async (_kind, vms, action) => {
    const { fake, service, networks, name, use } = await restarted(vms, undefined, [{ id, text }])
    await service[action](name)
    expect(runs(fake).at(-1)!.join(' ')).toMatch(/--network=none|ADF_VM_NETWORK=none/)
    networks.bind(id, text)
    const made = runs(fake).length
    await use()
    expect(runs(fake)).toHaveLength(made)
  })

  it.each(setups)('%s: is made anew when the agent loads with another limit', async (_kind, vms) => {
    const { fake, service, networks, name, use } = await restarted(vms, undefined, [])
    await service.startContainer(name)
    expect(runs(fake)).toHaveLength(0)
    networks.bind(id, text)
    await use()
    expect(runs(fake).at(-1)!.join(' ')).toMatch(/--network=none|ADF_VM_NETWORK=none/)
  })

  it('is not left open by a start that was under way when the limit became known', async () => {
    const fake = new FakePodman()
    const networks = new AgentNetworks()
    let limited: Promise<void> | undefined
    const exec0 = fake.exec0
    fake.exec0 = async (bin, args) => {
      const result = await exec0(bin, args)
      if (args[0] === 'run' && !limited) {
        networks.bind(id, text)
        limited = start()
      }
      return result
    }
    const { start } = runtime(fake, undefined, networks)
    await start()
    await limited
    expect(runs(fake).map(args => args.find(a => a.startsWith('--network=')))).toEqual(['--network=bridge', '--network=none'])
    expect(fake.containers.get(isolatedContainerName('worker', id))?.running).toBe(true)
  })

  it.each(cases)('%s: starts without its file when it was made without a limit (%s%s)', async (_kind, vms, action) => {
    const { fake, service, name } = await restarted(vms, undefined, [{ id: 'other', text: null }])
    await service[action](name)
    expect(fake.containers.get(name)?.running).toBe(true)
  })

  it.each(cases)('%s: is refused, and nothing is removed, without its file when it was made under a limit (%s%s)', async (_kind, vms, action) => {
    const { fake, service, name } = await restarted(vms, offline, [{ id: 'other', text: null }])
    await expect(service[action](name)).rejects.toThrow('network limit is unknown')
    expect(fake.calls.filter(a => ['run', 'start', 'rm'].includes(a[0]))).toEqual([])
    expect(fake.containers.has(name)).toBe(true)
  })
})
