import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IsolatedCompute, onlyKeepalive } from '../../../src/main/services/isolated-compute'
import { PodmanService, isolatedContainerName } from '../../../src/main/services/podman.service'
import { getComputeBrowserInfo } from '../../../src/main/services/compute-browser-info'
import { installFakePodman } from './fake-podman'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { OtherComputeUsers } from '../../../src/main/services/compute-users'
import { withIsolatedCompute } from '../../../src/main/tools/built-in/compute-capabilities'
import type { ComputeCapabilities } from '../../../src/main/tools/built-in/compute-target'

const idle = 'PID         COMMAND      COMMAND\n1           podman-init  /run/podman-init -- sh -c exec sleep infinity\n2           sleep        sleep infinity'
const id = '12345678-1111-4111-b111-123456789abc'
const name = isolatedContainerName('test', id)
const minute = 60_000

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

type Answer = { code: number; stdout: string; stderr: string } | undefined

/** `answer` overrides the fake CLI for the calls a test cares about. */
function setup(answer: (args: string[]) => Answer | Promise<Answer> = () => undefined) {
  const own = new Set<string>()
  const others: OtherComputeUsers = { claims: new Map(), unreadable: [] }
  const service = new PodmanService({ networks: new AgentNetworks(), computeUsers: {
    claim: async n => { own.add(n) },
    release: async names => { for (const n of names) own.delete(n) },
    own: () => own, others: async () => others,
  } })
  const fake = installFakePodman(service)
  fake.add({ name, agentId: id, agentName: 'test', running: false }).add({ name: 'adf-mcp' })
  let processes = idle
  Object.assign(service, { exec0: async (bin: string, args: string[]) => {
    const own = await answer(args)
    if (own) {
      fake.calls.push(args)
      return own
    }
    return args[0] === 'top' ? { code: 0, stdout: processes, stderr: '' } : fake.exec0(bin, args)
  } })
  return { service, fake, others, own, setProcesses: (value: string) => { processes = value } }
}

/** One agent command through the same gate compute_exec uses. */
function command(service: PodmanService, display = false) {
  const caps = { hasIsolated: true, isolatedContainerName: name, agentName: 'test', agentId: id, pipPackages: [] } as unknown as ComputeCapabilities
  return withIsolatedCompute(service, caps, display, async () => 'ran')
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubEnv('ADF_COMPUTE_IDLE_MINUTES', '1')
  vi.stubEnv('ADF_COMPUTE_MAX_RUNNING', '1')
  vi.stubEnv('ADF_COMPUTE_MAX_STARTS', '1')
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('isolated lifecycle', () => {
  it('starts on demand, deduplicates, stops only idle containers and preserves their files for restart', async () => {
    const { service, fake, own } = setup()
    const start = () => service.ensureIsolatedRunning('test', id, [], undefined, false)
    await Promise.all([start(), start()])
    expect(fake.calls.filter(a => a[0] === 'start')).toHaveLength(1)
    await expect(service.ensureIsolatedRunning('two', 'abcdefgh', [], undefined, false)).rejects.toThrow('at capacity')
    await service.ensureRunning()
    await vi.advanceTimersByTimeAsync(minute)
    expect(fake.stopped()).toEqual([name])
    expect(own.has(name)).toBe(false)
    expect(fake.running()).toEqual(['adf-mcp'])
    await start()
    expect(fake.running()).toContain(name)
    expect(fake.calls.filter(a => a[0] === 'run' || a[0] === 'rm')).toEqual([])
    service.beginShutdown()
    await vi.advanceTimersByTimeAsync(minute)
    expect(fake.stopped()).toHaveLength(1)
  })

  it('retains the slot on a failed pip install and applies the same budget and idle timeout to Settings starts', async () => {
    const { service, fake } = setup()
    const other = isolatedContainerName('two', 'abcdefgh')
    fake.add({ name: other, running: false, agentId: 'abcdefgh', agentName: 'two' })
    await expect(service.ensureIsolatedRunning('test', id, ['--bad-option'], undefined, false)).rejects.toThrow('pip command options')
    expect(fake.running()).toContain(name)
    await expect(service.startContainer(other)).rejects.toThrow('at capacity')
    await vi.advanceTimersByTimeAsync(minute)
    expect(fake.stopped()).toEqual([name])
    expect(await service.startContainer(other)).toBe(true)
    await vi.advanceTimersByTimeAsync(minute)
    expect(fake.stopped()).toEqual([name, other])
  })

  it('retains ownership when Podman loses contact during startup and cannot confirm a stop', async () => {
    const { service, fake, own } = setup()
    Object.assign(service, { exec0: async (bin: string, args: string[]) => {
      if (args[0] === 'start') {
        await fake.exec0(bin, args)
        return { code: 1, stdout: '', stderr: 'connection lost' }
      }
      if (args[0] === 'container' && fake.running().includes(name)) {
        return { code: 1, stdout: '', stderr: 'timeout', timedOut: true }
      }
      return fake.exec0(bin, args)
    } })
    await expect(service.ensureIsolatedRunning('test', id, [], undefined, false)).rejects.toThrow('connection lost')
    expect(own.has(name)).toBe(true)
    await expect(service.ensureIsolatedRunning('two', 'abcdefgh')).rejects.toThrow('at capacity')
    service.beginShutdown()
  })

  it('does not touch containers for an agent that never demanded compute', async () => {
    const { service, fake } = setup()
    await service.releaseIsolated('test', id)
    expect(fake.calls).toEqual([])
  })

  it('protects long operations, MCP, detached work and uncertain or foreign ownership', async () => {
    const { service, fake, others, setProcesses } = setup()
    await service.ensureIsolatedRunning('test', id, [], undefined, false)
    await service.useIsolated(name, async () => { await vi.advanceTimersByTimeAsync(2 * minute) })
    for (const top of [idle + '\n3 node node mcp-server', idle + '\n4 sleep sleep infinity', '']) {
      setProcesses(top)
      await vi.advanceTimersByTimeAsync(minute)
    }
    setProcesses(idle)
    others.claims.set(name, ['other runtime'])
    await vi.advanceTimersByTimeAsync(minute)
    others.claims.clear()
    others.unreadable.push('unknown')
    await vi.advanceTimersByTimeAsync(minute)
    expect(fake.stopped()).toEqual([])
    others.unreadable.length = 0
    await vi.advanceTimersByTimeAsync(minute)
    expect(fake.stopped()).toEqual([name])
    const relay = idle.trimEnd() + '\n29 adf-https adf-https'
    expect(onlyKeepalive(relay, 29)).toBe(true)
    expect(onlyKeepalive(relay, 30)).toBe(false)
    expect(onlyKeepalive(relay + '\n30 node node worker.js', 29)).toBe(false)
    expect(onlyKeepalive(idle.replaceAll('\n', '\r\n'))).toBe(true)
  })

  it('only provisions a desktop for the matching live agent with desktop enabled', async () => {
    const { service, fake } = setup()
    const args = { agentName: 'test', agentId: id }
    const config = { name: 'test', id, compute: { enabled: true, browser: false } } as AgentConfig
    const live = { config, filePath: '/test.adf' }
    await getComputeBrowserInfo(service, args)
    await getComputeBrowserInfo(service, args, live)
    config.compute!.browser = true
    await getComputeBrowserInfo(service, { ...args, agentName: 'wrong' }, live)
    expect(fake.calls.some(a => a[0] === 'start')).toBe(false)
    const ready = vi.spyOn(service, 'browserReady').mockResolvedValue()
    expect(await getComputeBrowserInfo(service, args, live)).toMatchObject({ phase: 'starting' })
    await service.pendingStarts()
    expect(fake.running()).toContain(name)
    expect(ready).toHaveBeenCalledWith(name)
    service.stopBrowserWatch(name)
    service.beginShutdown()
  })
})

describe('recovery', () => {
  it('retries a failed setup after the agent reloads and keeps the failure listed until then', async () => {
    let offline = true
    const { service, fake } = setup(args => {
      if (args[0] === 'exec' && offline && args.some(a => a.includes('apt-get'))) return { code: 100, stdout: '', stderr: 'Temporary failure resolving deb.debian.org' }
      if (args[0] === 'rm') {
        fake.containers.delete(args.at(-1)!)
        return { code: 0, stdout: '', stderr: '' }
      }
      return undefined
    })
    fake.containers.delete(name)
    const listed = async () => (await service.listContainers()).find(c => c.name === name)?.state
    await expect(command(service)).rejects.toThrow('could not be set up')
    offline = false
    // Within one load it waits, so an agent cannot loop on a long setup.
    await expect(command(service)).rejects.toThrow('could not be set up')
    await service.releaseIsolated('test', id)
    expect(await listed()).toBe('failed')
    await expect(command(service)).resolves.toBe('ran')
    expect(await listed()).toBe('running')
    service.beginShutdown()
  })
})

describe('desktop', () => {
  type Internals = { ensureBrowserStack: (n: string) => Promise<void>; verifyBrowserRuntime: () => Promise<void> }
  const internals = (service: PodmanService) => service as unknown as Internals

  it('runs commands directly when the desktop failed, and retries it for the Computer tab', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { service, fake } = setup()
    vi.spyOn(internals(service), 'verifyBrowserRuntime').mockResolvedValue()
    const stack = vi.spyOn(internals(service), 'ensureBrowserStack').mockRejectedValue(new Error('no noVNC port'))
    await command(service, true)
    await vi.waitFor(() => expect(stack).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(1)
    const calls = fake.calls.length
    await command(service, true)
    await command(service, true)
    expect(fake.calls).toHaveLength(calls)
    expect(stack).toHaveBeenCalledOnce()
    await expect(service.browserReady(name)).rejects.toThrow('no noVNC port')
    expect(stack).toHaveBeenCalledTimes(2)
    service.beginShutdown()
  })

  it('does not count a desktop that finishes after its container restarted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const prep = gate()
    const began = gate()
    let gated = true
    const { service } = setup(async args => {
      if (args[0] !== 'exec') return undefined
      if (gated) {
        gated = false
        began.release()
        await prep.wait
      }
      return { code: 0, stdout: 'yes', stderr: '' }
    })
    vi.spyOn(service, 'getNovncHostPort').mockResolvedValue(6100)
    await command(service)
    gated = true
    const old = internals(service).ensureBrowserStack(name)
    await began.wait
    await service.stopContainer(name)
    await command(service)
    // The old bring-up reports success only now, during the new run.
    prep.release()
    await old
    // The new run has no desktop, so it is idle and can stop.
    await vi.advanceTimersByTimeAsync(minute)
    expect(await service.containerPhase(name)).toEqual({ phase: 'stopped', detail: undefined })
    service.beginShutdown()
  })
})

describe('start queue', () => {
  it('serves a prepared running container at once while another agent starts, and still restarts a dead one', async () => {
    vi.stubEnv('ADF_COMPUTE_MAX_RUNNING', '0')
    const slow = gate()
    const began = gate()
    const other = isolatedContainerName('two', 'abcdefgh')
    const { service, fake } = setup(async args => {
      if (args[0] === 'start' && args[1] === other) {
        began.release()
        await slow.wait
      }
      return undefined
    })
    fake.add({ name: other, running: false, agentId: 'abcdefgh', agentName: 'two' })
    const ensure = (packages: string[] = []) => service.ensureIsolatedRunning('test', id, packages, undefined, false)
    await ensure()
    const starting = service.ensureIsolatedRunning('two', 'abcdefgh', [], undefined, false)
    await began.wait
    await ensure()

    // Died unseen: the check must not trust the remembered state.
    fake.containers.get(name)!.running = false
    const restart = ensure()
    slow.release()
    await Promise.all([starting, restart])
    expect(fake.running()).toContain(name)
    expect(fake.calls.filter(a => a[0] === 'start' && a[1] === name)).toHaveLength(2)
    // Changed packages are an installation, not a reuse.
    const installs = () => fake.calls.filter(a => a[0] === 'exec' && a.includes('numpy')).length
    await ensure(['numpy'])
    expect(installs()).toBeGreaterThan(0)
    service.beginShutdown()
  })
})

describe('environment image', () => {
  it('reuses the image for a new container and builds a new one for Rebuild', async () => {
    const image = 'a'.repeat(64)
    let built = 0
    const { service, fake } = setup(args => {
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
      if (args[0] === 'build') return ok(String(built = Date.now()))
      if (args[0] === 'images') return ok('[]')
      if (args[0] === 'image' && args[1] === 'inspect') return args.at(-1)!.startsWith('localhost/') && !built ? { code: 1, stdout: '', stderr: '' } : ok(`${image} ${built}`)
      if (args[0] === 'rm') {
        fake.containers.delete(args.at(-1)!)
        return ok()
      }
      return undefined
    })
    // The base image answers with its ID alone.
    const { exec0 } = service as unknown as { exec0: (bin: string, args: string[]) => Promise<{ stdout: string }> }
    Object.assign(service, { exec0: async (bin: string, args: string[]) => {
      const result = await exec0(bin, args)
      return args[1] === 'inspect' && args[3] === '{{.Id}}' ? { ...result, stdout: image } : result
    } })
    const builds = () => fake.calls.filter(a => a[0] === 'build').length
    fake.containers.delete(name)
    await command(service)
    await service.destroyContainer('adf-mcp')
    await service.ensureRunning()
    expect(builds()).toBe(1)
    fake.add({ name, agentId: id, agentName: 'test' })
    await service.rebuildContainer(name)
    expect(builds()).toBe(2)
    await service.rebuildContainer('adf-mcp')
    expect(builds()).toBe(3)
    service.beginShutdown()
  })
})

describe('runtime admission', () => {
  const make = (check = async () => true, stop = async () => true) => new IsolatedCompute(check, stop, async () => false)
  it('queues starts, frees capacity on failure and drains waiters on shutdown', async () => {
    const scheduler = make()
    const first = gate()
    const second = gate()
    const order: string[] = []
    const a = scheduler.start('a', async () => { order.push('a'); await first.wait; throw new Error('failed') })
    const b = scheduler.start('b', async () => { order.push('b'); await second.wait })
    const c = scheduler.start('c', async () => { order.push('c') })
    expect(order).toEqual(['a'])
    first.release()
    await expect(a).rejects.toThrow('failed')
    expect(order).toEqual(['a', 'b'])
    scheduler.shutdown()
    await expect(c).rejects.toThrow('cancelled')
    second.release()
    await b
    expect(order).toEqual(['a', 'b'])
  })

  it('invalidates a pending idle check and serializes new demand behind an issued stop', async () => {
    const check = gate()
    const stopping = gate()
    const stop = vi.fn(async () => { await stopping.wait; return true })
    const scheduler = make(async () => { await check.wait; return true }, stop)
    await scheduler.start('a', async () => {})
    await vi.advanceTimersByTimeAsync(minute)
    await scheduler.use('a', async () => {})
    check.release()
    await vi.advanceTimersByTimeAsync(1)
    expect(stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(minute)
    expect(stop).toHaveBeenCalledOnce()
    const work = vi.fn(async () => {})
    const pending = scheduler.use('a', work)
    expect(work).not.toHaveBeenCalled()
    stopping.release()
    await pending
    expect(work).toHaveBeenCalledOnce()
  })
})
