/** An interrupted copy ends its `podman cp`, and a VM copy still removes its folder in the VM. */
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PodmanService } from '../../../src/main/services/podman.service'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'adf-podman-copy-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

/** Runs node in place of podman: `cp` writes its process ID and hangs, `exec` succeeds and is recorded. */
class HangingPodman extends PodmanService {
  readonly calls: string[][] = []
  override async findPodman(): Promise<string> { return process.execPath }
  protected override exec0(cmd: string, args: string[], timeout?: number, signal?: AbortSignal) {
    this.calls.push(args)
    const script = args[0] === 'cp'
      ? `require('fs').writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid)); setInterval(() => {}, 1000)` : '0'
    return super.exec0(cmd, ['-e', script], timeout, signal)
  }
}

const running = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

describe('podman copies with a signal', () => {
  it.each([
    ['into a container', (p: PodmanService, s: AbortSignal) => p.copyToContainer(join(dir, 'x'), '/workspace/x', 'adf-mcp', s)],
    ['out of a container', (p: PodmanService, s: AbortSignal) => p.copyFromContainer('/workspace/x', join(dir, 'x'), 'adf-mcp', s)],
    ['into a VM', (p: PodmanService, s: AbortSignal) => p.copyToContainer(join(dir, 'x'), '/workspace/x', `adf-fc-${'a'.repeat(64)}`, s)],
  ])('end the running process: %s', async (name, copy) => {
    writeFileSync(join(dir, 'x'), 'data')
    const podman = new HangingPodman({ networks: new AgentNetworks() })
    const request = new AbortController()
    const failed = copy(podman, request.signal).then(() => 'copied', (err: Error) => err.message)
    await vi.waitFor(() => expect(readFileSync(join(dir, 'pid'), 'utf8')).toMatch(/^\d+$/), { timeout: 10_000 })
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    expect(running(pid)).toBe(true)
    request.abort()
    expect(await failed).toContain('interrupted before it was complete')
    await vi.waitFor(() => expect(running(pid)).toBe(false), { timeout: 5000 })
    if (name === 'into a VM') expect(podman.calls.at(-1)).toEqual(['exec', expect.any(String), 'sh', '-c', expect.stringMatching(/kill -9.*rm -rf "\$1"$/), 'sh', expect.stringMatching(/^\/tmp\/adf-[0-9a-f-]{36}$/)])
  }, 20_000)

  it('do not start after the signal', async () => {
    const podman = new HangingPodman({ networks: new AgentNetworks() })
    await expect(podman.copyFromContainer('/workspace/x', join(dir, 'x'), 'adf-mcp', AbortSignal.abort())).rejects.toThrow('interrupted')
    expect(existsSync(join(dir, 'pid'))).toBe(false)
  })
})
