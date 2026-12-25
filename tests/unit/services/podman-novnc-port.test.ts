import { AgentNetworks } from '../../../src/main/services/agent-network'
import { EventEmitter } from 'events'
import { describe, expect, it, vi } from 'vitest'

// Bind probe stub: every port reports free, and no real port is bound.
vi.mock('net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('net')>()
  const createServer = () => {
    const server = new EventEmitter() as EventEmitter & { listen: () => void; close: (cb: () => void) => void }
    server.listen = () => { setImmediate(() => server.emit('listening')) }
    server.close = (cb) => { setImmediate(cb) }
    return server
  }
  return { ...actual, default: { ...actual, createServer }, createServer }
})

import { PodmanService } from '../../../src/main/services/podman.service'
import type { ContainerRecord } from '../../../src/main/services/container-record'

/** Private members the tests reach into. */
interface Internals {
  exec0: (bin: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
  record(name: string): ContainerRecord
  allocateNovncPort(record: ContainerRecord): Promise<number>
  getNovncHostPort(name: string): Promise<number | null>
  ensureContainerRunning(bin: string, name: string, identity: { kind: 'agent'; agentId: string; agentName: string }): Promise<void>
}

function serviceWithSlowPs(): Internals {
  const service = new PodmanService({ networks: new AgentNetworks() })
  vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
  const internals = service as unknown as Internals
  internals.exec0 = vi.fn(async (_bin: string, args: string[]) => {
    if (args[0] === 'ps') await new Promise((resolve) => setTimeout(resolve, 20))
    return { code: 0, stdout: '', stderr: '' }
  })
  return internals
}

describe('PodmanService noVNC port allocation', () => {
  it('gives overlapping allocations different ports and claims each on its record', async () => {
    const service = serviceWithSlowPs()
    const first = service.record('adf-one-11111111')
    const second = service.record('adf-two-22222222')

    const [a, b] = await Promise.all([
      service.allocateNovncPort(first),
      service.allocateNovncPort(second),
    ])

    expect(a).not.toBe(b)
    expect(first.novncPort).toBe(a)
    expect(second.novncPort).toBe(b)
  })

  it('allocates from a range that stays below the ephemeral range', async () => {
    const service = serviceWithSlowPs()
    const port = await service.allocateNovncPort(service.record('adf-one-11111111'))
    expect(port).toBeLessThanOrEqual(32768 - 200)
  })

  it.each([
    ['reports an error', async () => ({ code: 125, stdout: '', stderr: 'create failed' })],
    ['cannot be spawned', async () => { throw new Error('create failed') }],
  ])('releases the port when the create %s', async (_case, create) => {
    const service = serviceWithSlowPs()
    const record = service.record('adf-one-11111111')
    let claimed: number | null | undefined
    service.exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container') return { code: 1, stdout: '', stderr: 'no such container' }
      if (args[0] !== 'run') return { code: 0, stdout: '', stderr: '' }
      claimed = record.novncPort
      return create()
    })

    await expect(service.ensureContainerRunning('/usr/bin/podman', 'adf-one-11111111', { kind: 'agent', agentId: '11111111', agentName: 'one' }))
      .rejects.toThrow('create failed')

    expect(claimed).toEqual(expect.any(Number))
    expect(record.novncPort).toBeUndefined()
  })

  it('keeps a port claimed while a lookup of the missing container was in flight', async () => {
    const service = serviceWithSlowPs()
    const record = service.record('adf-one-11111111')
    let answer!: (result: { code: number; stdout: string; stderr: string }) => void
    service.exec0 = vi.fn((_bin: string, args: string[]) => args[0] === 'container'
      ? new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => { answer = resolve })
      : Promise.resolve({ code: 0, stdout: '', stderr: '' }))

    const lookup = service.getNovncHostPort('adf-one-11111111')
    const port = await service.allocateNovncPort(record)
    answer({ code: 125, stdout: '', stderr: 'no such container' })

    expect(await lookup).toBe(port)
    expect(record.novncPort).toBe(port)
  })
})
