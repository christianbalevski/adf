import { AgentNetworks } from '../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prewarmSharedContainer } from '../src/main/daemon/shared-container-prewarm'
import { PodmanService } from '../src/main/services/podman.service'
import { FakePodman, installFakePodman } from './unit/services/fake-podman'

/**
 * The daemon's boot prewarm starts the shared MCP container only when it was
 * provisioned before: creating it downloads a machine image, a base image and
 * packages, which only first use may trigger.
 */

afterEach(() => { vi.restoreAllMocks() })

function setup(fake: FakePodman) {
  const service = new PodmanService({ networks: new AgentNetworks() })
  installFakePodman(service, fake)
  const ensureRunning = vi.spyOn(service, 'ensureRunning').mockResolvedValue()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  return { service, ensureRunning, warn }
}

describe('shared container prewarm', () => {
  it('provisions nothing when the container was never created', async () => {
    const fake = new FakePodman()
    const { service, ensureRunning, warn } = setup(fake)
    await prewarmSharedContainer(service)
    expect(ensureRunning).not.toHaveBeenCalled()
    expect(fake.calls.map((args) => args.slice(0, 2))).toEqual([['container', 'inspect']])
    expect(warn).not.toHaveBeenCalled()
  })

  it('provisions nothing without Podman', async () => {
    const { service, ensureRunning } = setup(new FakePodman())
    vi.spyOn(service, 'findPodman').mockResolvedValue(null)
    await prewarmSharedContainer(service)
    expect(ensureRunning).not.toHaveBeenCalled()
  })

  it.each([true, false])('starts a container that exists (running: %s)', async (running) => {
    const { service, ensureRunning } = setup(new FakePodman().add({ name: 'adf-mcp', running }))
    await prewarmSharedContainer(service)
    expect(ensureRunning).toHaveBeenCalledOnce()
  })

  it('starts nothing until a slow check answers', async () => {
    const { service, ensureRunning } = setup(new FakePodman())
    let answer!: (exists: boolean) => void
    vi.spyOn(service, 'sharedContainerExists').mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const done = prewarmSharedContainer(service)
    await Promise.resolve()
    expect(ensureRunning).not.toHaveBeenCalled()
    answer(true)
    await done
    expect(ensureRunning).toHaveBeenCalledOnce()
  })

  it('logs a failed check or start, and never rejects', async () => {
    const { service, ensureRunning, warn } = setup(new FakePodman().add({ name: 'adf-mcp' }))
    const exists = vi.spyOn(service, 'sharedContainerExists').mockRejectedValueOnce(new Error('spawn failed'))
    await prewarmSharedContainer(service)
    expect(ensureRunning).not.toHaveBeenCalled()
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), 'spawn failed')
    exists.mockRestore()
    ensureRunning.mockRejectedValueOnce(new Error('machine is off'))
    await prewarmSharedContainer(service)
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), 'machine is off')
  })
})
