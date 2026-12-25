/**
 * A failed `podman cp` must reach the agent. exec0 never rejects, so the copy
 * functions once ignored its exit code and fs_transfer reported success.
 */
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { FsTransferTool } from '../../../src/main/tools/built-in/fs-transfer.tool'
import { PodmanService } from '../../../src/main/services/podman.service'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

type Result = { stdout: string; stderr: string; code: number; timedOut: boolean }
const result = (code = 0, stderr = '', timedOut = false): Result => ({ stdout: '', stderr, code, timedOut })

/** The real copy functions over a scripted podman. */
class ScriptedPodman extends PodmanService {
  readonly calls: string[][] = []
  constructor(private readonly answer: (args: string[]) => Result) { super({ networks: new AgentNetworks() }) }
  override async findPodman(): Promise<string> { return 'podman' }
  protected override async exec0(_cmd: string, args: string[]): Promise<Result> {
    this.calls.push(args)
    return this.answer(args)
  }
}

const caps = { agentName: 'agent', hasIsolated: false, hasShared: true, hasHost: false, isolatedContainerName: null, agentId: 'agent-1' }

function transfer(answer: (args: string[]) => Result, input: { from: string; to: string; path: string }) {
  const podman = new ScriptedPodman(answer)
  const workspace = { readFileBuffer: () => Buffer.from('data'), writeFileBuffer: vi.fn(), getMimeType: () => 'text/plain' }
  const tool = new FsTransferTool(podman, caps as never)
  return tool.execute(input, workspace as unknown as AdfWorkspace).then((r) => ({ r, podman, workspace }))
}

const upload = { from: 'vfs', to: 'shared', path: 'dir/a.txt' }
const download = { from: 'shared', to: 'vfs', path: 'dir/a.txt' }

describe('fs_transfer when podman cp fails', () => {
  it('reports a failed copy into a container, with the reason', async () => {
    const { r } = await transfer((args) => args[0] === 'cp' ? result(1, 'no space left on device') : result(), upload)
    expect(r.isError).toBe(true)
    expect(r.content).toContain('no space left on device')
  })

  it('reports a failed copy out of a container and writes nothing', async () => {
    const { r, workspace } = await transfer((args) => args[0] === 'cp' ? result(1, 'container storage is damaged') : result(), download)
    expect(r.isError).toBe(true)
    expect(r.content).toContain('container storage is damaged')
    expect(workspace.writeFileBuffer).not.toHaveBeenCalled()
  })

  it('writes nothing when a copy out times out half way', async () => {
    const { r, workspace } = await transfer((args) => {
      if (args[0] !== 'cp') return result()
      writeFileSync(args[2], 'half')
      return result(1, '', true)
    }, download)
    expect(r.isError).toBe(true)
    expect(r.content).toContain('timed out')
    expect(workspace.writeFileBuffer).not.toHaveBeenCalled()
  })

  it('leaves the host path out of the error, also with escaped backslashes', async () => {
    let host = ''
    const { r } = await transfer((args) => {
      if (args[0] !== 'cp') return result()
      host = args[2]
      return result(1, `copy to ${host}: refused ${JSON.stringify(host)}`)
    }, download)
    expect(r.isError).toBe(true)
    expect(r.content).toContain('copy to <local copy>: refused "<local copy>"')
    expect(r.content).not.toContain(host)
  })

  it('succeeds when only the folder step fails: exec refuses a stopped container, cp does not', async () => {
    const { r, podman } = await transfer((args) => args[0] === 'exec' ? result(255, 'container is not running') : result(), upload)
    expect(r.isError).toBe(false)
    expect(podman.calls.map((c) => c[0])).toEqual(['exec', 'cp'])
  })

  it('names both reasons when the folder step and the copy fail', async () => {
    const { r } = await transfer((args) => args[0] === 'exec' ? result(255, 'container is not running') : result(1, 'no such directory'), upload)
    expect(r.isError).toBe(true)
    expect(r.content).toMatch(/no such directory.*container is not running/)
  })
})
