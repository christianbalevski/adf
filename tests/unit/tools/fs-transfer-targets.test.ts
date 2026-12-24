/** fs_transfer to and from the agent's compute targets by name: names, allowed targets, and changes while a copy runs. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsTransferTool, runOwnerFsTransfer, type ExternalCopier } from '../../../src/main/tools/built-in/fs-transfer.tool'
import { buildComputeCapabilities, liveComputeCapabilities, type ComputeCapabilityInputs } from '../../../src/main/tools/built-in/compute-capabilities'
import type { ComputeCapabilities } from '../../../src/main/tools/built-in/compute-target'
import type { PodmanService } from '../../../src/main/services/podman.service'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ExecutionTarget } from '../../../src/shared/types/compute.types'

const container = (id: string, extra: Record<string, unknown> = {}): ExecutionTarget =>
  ({ id, name: id, kind: 'local-container', engine: 'docker', containerRef: id, workdir: '/app', ...extra }) as ExecutionTarget
const vm: ExecutionTarget = { id: 'vm-id', name: 'Build', alias: 'build-vm', kind: 'remote-vm', engine: 'ssh', connection: 'build', workdir: '/srv' }

const open = { name: 'compute_exec', enabled: true, visible: true, restricted: false }

let userData: string
let files: Record<string, string>
let readOnly: Set<string>
let log: unknown[][]
let config: AgentConfig
let targets: ExecutionTarget[]
/** What each external target holds: a file's text, or a folder's files. */
let remote: Record<string, string | Record<string, string>>
let copied: Array<{ target: string; path: string; content: string | string[] }>
let external: { copyTo: ReturnType<typeof vi.fn>; copyFrom: ReturnType<typeof vi.fn> }
let podman: { copyToContainer: ReturnType<typeof vi.fn>; copyFromContainer: ReturnType<typeof vi.fn> }
const none = { skipped: [] as string[], skippedCount: 0 }
/** Runs while the source is being copied. */
let duringCopy: () => void

function put(path: string, content: string | Record<string, string>) {
  if (typeof content === 'string') return writeFileSync(path, content)
  for (const [name, data] of Object.entries(content)) {
    mkdirSync(join(path, name, '..'), { recursive: true })
    writeFileSync(join(path, name), data)
  }
}

const workspace = {
  readFileBuffer: (path: string) => files[path] === undefined ? null : Buffer.from(files[path]),
  listFilePage: (prefix: string) => ({ files: Object.keys(files).filter((path) => path.startsWith(prefix)).map((path) => ({ path })) }),
  writeFileBuffer: (path: string, data: Buffer) => { files[path] = data.toString() },
  getMimeType: () => 'text/plain',
  getFileProtection: (path: string) => readOnly.has(path) ? 'read_only' : 'none',
  insertLog: (...entry: unknown[]) => { log.push(entry) },
} as unknown as AdfWorkspace

function makeTool() {
  const inputs = (): ComputeCapabilityInputs => ({
    podmanService: podman as unknown as PodmanService, computeSettings: { executionTargets: targets }, runtimeHostAllowed: true,
  })
  const caps = liveComputeCapabilities(buildComputeCapabilities(config, inputs()), () => config, inputs)
  return new FsTransferTool(podman as unknown as PodmanService, caps, external as unknown as ExternalCopier)
}

const run = (input: Record<string, unknown>, signal?: AbortSignal, tool = makeTool()) =>
  tool.execute(input, workspace, signal ? { signal } : undefined)

const allow = (...ids: string[]) => { config = { ...config, compute: { ...config.compute!, allowed_targets: ids } } }
const computeExec = (over: Partial<typeof open>) => { config = { ...config, tools: [{ ...open, ...over }] } }
const shownNames = (tool = makeTool()) => (tool.toProviderFormat().input_schema.properties as { from: { enum: string[]; description: string } }).from

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'adf-targets-'))
  vi.stubEnv('ADF_USER_DATA_DIR', userData)
  files = { 'a.txt': 'A' }
  readOnly = new Set()
  log = []
  targets = [container('web'), vm]
  config = {
    id: 'agent-1', name: 'agent', tools: [open],
    compute: { enabled: false, host_access: true, allowed_targets: ['shared', 'host', 'web', 'vm-id'] },
  } as unknown as AgentConfig
  remote = { web: 'from web', 'vm-id': 'from vm' }
  copied = []
  duringCopy = () => {}
  external = {
    copyFrom: vi.fn(async (target: ExecutionTarget, _rel: string, hostPath: string) => { put(hostPath, remote[target.id]); duringCopy(); return none }),
    copyTo: vi.fn(async (target: ExecutionTarget, hostPath: string, relPath: string) => {
      copied.push({ target: target.id, path: relPath, content: statSync(hostPath).isDirectory() ? readdirSync(hostPath) : readFileSync(hostPath, 'utf8') })
      return none
    }),
  }
  podman = {
    copyFromContainer: vi.fn(async (_path: string, staging: string) => { put(staging, 'from shared'); duringCopy() }),
    copyToContainer: vi.fn(async () => {}),
  }
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(userData, { recursive: true, force: true })
})

describe('fs_transfer names', () => {
  it('shows the model the four built-in words, then this agent\'s targets, and follows the config', () => {
    const tool = makeTool()
    expect(shownNames(tool).enum).toEqual(['vfs', 'isolated', 'shared', 'host', 'docker-web', 'build-vm'])
    expect(shownNames(tool).description).toBe("Source environment: 'vfs', 'isolated', 'shared', or 'host'.")
    expect(tool.description).toContain('docker-web, build-vm')
    allow('shared', 'vm-id')
    expect(shownNames(tool).enum).toEqual(['vfs', 'isolated', 'shared', 'host', 'build-vm'])
  })

  it('is unchanged for an agent with no external target', () => {
    const plain = new FsTransferTool(null, { hasIsolated: false, hasShared: false, hasHost: false, agentId: '' }).toProviderFormat()
    allow('shared', 'host')
    expect(JSON.stringify(makeTool().toProviderFormat())).toBe(JSON.stringify(plain))
    config = { ...config, compute: { enabled: false } } as AgentConfig
    expect(JSON.stringify(makeTool().toProviderFormat())).toBe(JSON.stringify(plain))
  })

  it('refuses a name that is not one of this agent\'s, and lists the ones that are', async () => {
    allow('shared', 'web')
    for (const name of ['nope', 'build-vm', 'web', 'vm-id', 'constructor', '']) {
      const result = await run({ from: 'vfs', to: name, path: 'a.txt' })
      expect(result.isError).toBe(true)
      expect(result.content).toContain('Available: vfs, shared, docker-web.')
    }
    expect(external.copyTo).not.toHaveBeenCalled()
  })

  it('two targets with the same name each keep a name of their own', async () => {
    targets = [container('one', { alias: 'box' }), container('two', { alias: 'box' })]
    allow('one', 'two')
    await run({ from: 'vfs', to: 'box', path: 'a.txt' })
    await run({ from: 'vfs', to: 'box-2', path: 'a.txt' })
    expect(copied.map((c) => c.target)).toEqual(['one', 'two'])
  })

  it('a target saved as vfs or host does not take over that word', async () => {
    targets = [container('old', { alias: 'vfs' }), container('old2', { alias: 'host' })]
    allow('old', 'old2', 'old#vfs:/data')
    remote.old = 'from old'
    expect(shownNames().enum).toEqual(['vfs', 'isolated', 'shared', 'host', 'docker-old', 'docker-old2', 'docker-vfs'])
    expect((await run({ from: 'vfs', to: 'docker-old', path: 'a.txt' })).isError).toBe(false)
    expect(copied).toEqual([{ target: 'old', path: 'a.txt', content: 'A' }])
    await run({ from: 'docker-old', to: 'vfs', path: 'b.txt' })
    expect(files['b.txt']).toBe('from old')
  })
})

describe('fs_transfer with an external target', () => {
  it('copies a file and a folder in, with the path, the signal and the time limit', async () => {
    files = { 'a.txt': 'A', 'dir/b.txt': 'B', 'dir/c.txt': 'C' }
    const { signal } = new AbortController()
    const result = await run({ from: 'vfs', to: 'docker-web', path: 'a.txt', save_as: 'in/x.txt' }, signal)
    expect(JSON.parse(result.content)).toEqual({ from: 'vfs', to: 'docker-web', path: 'a.txt', dest_path: 'in/x.txt' })
    await run({ from: 'vfs', to: 'build-vm', path: 'dir' }, signal)
    expect(copied).toEqual([
      { target: 'web', path: 'in/x.txt', content: 'A' },
      { target: 'vm-id', path: 'dir', content: ['b.txt', 'c.txt'] },
    ])
    expect(external.copyTo.mock.calls[0][3]).toEqual({ signal, timeoutMs: 120_000 })
  })

  it('copies out, and between two external targets', async () => {
    remote.web = { 'x.txt': 'X', 'sub/y.txt': 'Y' }
    await run({ from: 'docker-web', to: 'vfs', path: 'out' })
    expect(files).toMatchObject({ 'out/x.txt': 'X', 'out/sub/y.txt': 'Y' })
    expect((await run({ from: 'build-vm', to: 'docker-web', path: 'r.txt' })).isError).toBe(false)
    expect(copied).toEqual([{ target: 'web', path: 'r.txt', content: 'from vm' }])
    expect(external.copyFrom.mock.calls[1][3]).toMatchObject({ timeoutMs: 120_000 })
    expect((await run({ from: 'docker-web', to: 'docker-web', path: 'r.txt' })).isError).toBe(true)
  })

  it('reports a failed copy without the path of the temporary copy', async () => {
    external.copyTo.mockImplementationOnce(async (_target: ExecutionTarget, hostPath: string) => {
      throw new Error(`open ${hostPath}: denied; ${JSON.stringify(hostPath)}; ${hostPath.replaceAll('\\', '/')}`)
    })
    const result = await run({ from: 'vfs', to: 'docker-web', path: 'a.txt' })
    expect(result).toEqual({ isError: true, content: 'fs_transfer error: open <local copy>: denied; "<local copy>"; <local copy>' })
  })

  it('leaves links behind whatever the destination, and says which', async () => {
    external.copyFrom.mockImplementation(async (_target: ExecutionTarget, _rel: string, hostPath: string) => {
      put(hostPath, { 'x.txt': 'X' })
      symlinkSync(userData, join(hostPath, 'link'), 'junction')
      return none
    })
    const result = await run({ from: 'build-vm', to: 'docker-web', path: 'd' })
    expect(copied[0].content).toEqual(['x.txt'])
    expect(JSON.parse(result.content)).toMatchObject({ skipped_links: ['d/link'], skipped_count: 1 })
  })

  it('reports the links the copy itself left out, at both ends, with the exact count', async () => {
    remote['vm-id'] = { 'x.txt': 'X' }
    external.copyFrom.mockImplementationOnce(async (_target: ExecutionTarget, _rel: string, hostPath: string) => {
      put(hostPath, { 'x.txt': 'X' })
      return { skipped: ['sub/l1'], skippedCount: 1500 }
    })
    external.copyTo.mockResolvedValueOnce({ skipped: ['l2'], skippedCount: 1 })
    const result = await run({ from: 'build-vm', to: 'docker-web', path: 'd', save_as: 'e' })
    expect(JSON.parse(result.content)).toMatchObject({ skipped_links: ['e/sub/l1', 'e/l2'], skipped_count: 1501 })
  })
})

describe('fs_transfer from the host workspace', () => {
  let root: string
  beforeEach(() => {
    root = join(userData, 'workspaces', 'agent-1')
    put(join(root, 'd'), { 'x.txt': 'X' })
    writeFileSync(join(userData, 'secret.txt'), 'SECRET')
    symlinkSync(userData, join(root, 'd', 'link'), 'junction')
  })

  it.each(['docker-web', 'shared'])('to %s leaves links behind and says which', async (to) => {
    let sent: string[] = []
    podman.copyToContainer.mockImplementation(async (source: string) => { sent = readdirSync(source) })
    const result = await run({ from: 'host', to, path: 'd' })
    if (to !== 'shared') sent = copied[0].content as string[]
    expect(sent).toEqual(['x.txt'])
    expect(JSON.parse(result.content)).toMatchObject({ skipped_links: ['d/link'], skipped_count: 1 })
  })

  it('does not follow a link, and still copies the whole workspace', async () => {
    expect((await run({ from: 'host', to: 'docker-web', path: 'd/link/secret.txt' })).content).toContain('through a link')
    expect(copied).toEqual([])
    expect((await run({ from: 'host', to: 'docker-web', path: '.', save_as: 'all' })).isError).toBe(false)
    expect(copied[0].content).toEqual(['d'])
  })
})

describe('fs_transfer with file names the local disk cannot hold', () => {
  it.runIf(process.platform === 'win32')('refuses a colon on Windows and names the file', async () => {
    for (const name of ['foo:bar', 'C:x']) {
      files = { 'd/ok.txt': 'ok', [`d/${name}`]: 'data', 'a.txt': 'A' }
      const folder = await run({ from: 'vfs', to: 'docker-web', path: 'd' })
      expect(folder.isError).toBe(true)
      expect(folder.content).toContain(`"d/${name}"`)
      const toHost = await run({ from: 'vfs', to: 'host', path: 'a.txt', save_as: name })
      expect(toHost.isError).toBe(true)
      expect(toHost.content).toContain(`"${name}"`)
    }
    expect(copied).toEqual([])
    // Nothing with that name is written to this computer.
    expect((await run({ from: 'vfs', to: 'docker-web', path: 'd/C:x', save_as: 'x:y' })).isError).toBe(false)
  })

  it('names the one bad file of a folder, and not the temporary copy', async () => {
    for (const bad of ['x/a/..', 'x/../../../y']) {
      files = { 'x/ok.txt': 'ok', [bad]: 'data' }
      const result = await run({ from: 'vfs', to: 'docker-web', path: 'x' })
      expect(result.isError).toBe(true)
      expect(result.content).toContain(`Cannot copy "${bad}"`)
      expect(result.content).not.toContain('adf-transfer-')
    }
    expect(copied).toEqual([])
  })
})

describe('fs_transfer keeps to the allowed targets', () => {
  it('for the built-in words too', async () => {
    allow('web')
    for (const name of ['shared', 'host', 'isolated']) {
      expect((await run({ from: 'vfs', to: name, path: 'a.txt' })).content).toContain('Available: vfs, docker-web.')
      expect((await run({ from: name, to: 'vfs', path: 'a.txt' })).isError).toBe(true)
    }
    expect(podman.copyToContainer).not.toHaveBeenCalled()
    expect(existsSync(join(userData, 'workspaces'))).toBe(false)
  })

  it('an agent without a list keeps the built-in ones and gets no external one', async () => {
    config = { ...config, compute: { enabled: false, host_access: true } } as AgentConfig
    expect((await run({ from: 'vfs', to: 'shared', path: 'a.txt' })).isError).toBe(false)
    expect((await run({ from: 'vfs', to: 'host', path: 'a.txt' })).isError).toBe(false)
    expect(readFileSync(join(userData, 'workspaces', 'agent-1', 'a.txt'), 'utf8')).toBe('A')
    expect((await run({ from: 'vfs', to: 'docker-web', path: 'a.txt' })).content).toContain('Available: vfs, shared, host.')
  })

  it.each<[string, string, () => void]>([
    ['the external destination is revoked', 'docker-web', () => allow('shared', 'vm-id')],
    ['the external source is revoked', 'docker-web', () => allow('web')],
    ['the shared container is revoked', 'shared', () => allow('web', 'vm-id')],
    ['host access is revoked', 'host', () => { config = { ...config, compute: { ...config.compute!, host_access: false } } }],
    ['the name comes to stand for something else', 'docker-web', () => { targets = [container('web', { containerRef: 'other' }), vm] }],
    ['the target is deleted', 'docker-web', () => { targets = [vm] }],
    ['compute_exec becomes restricted', 'docker-web', () => computeExec({ restricted: true })],
    ['compute_exec is disabled', 'docker-web', () => computeExec({ enabled: false })],
  ])('writes nothing when, during the copy, %s', async (_name, to, change) => {
    duringCopy = change
    const result = await run({ from: 'build-vm', to, path: 'r.txt' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Nothing was written.')
    expect(result.protection).toBeUndefined()
    expect(copied).toEqual([])
    expect(podman.copyToContainer).not.toHaveBeenCalled()
    expect(existsSync(join(userData, 'workspaces', 'agent-1', 'r.txt'))).toBe(false)
  })

  it('writes nothing after an interrupt during the copy', async () => {
    const turn = new AbortController()
    duringCopy = () => turn.abort()
    const result = await run({ from: 'build-vm', to: 'docker-web', path: 'r.txt' }, turn.signal)
    expect(result.content).toContain('Interrupted')
    expect(copied).toEqual([])
  })
})

describe('fs_transfer asks for what compute_exec asks for', () => {
  const up = { from: 'vfs', to: 'docker-web', path: 'a.txt' }
  const down = { from: 'docker-web', to: 'vfs', path: 'a.txt' }
  const approved = { _protection_override: true }

  it('names both ends and the path, also when the external target is the source', async () => {
    computeExec({ restricted: true })
    expect((await run(up)).protection).toMatchObject({ level: 'restricted', description: 'Copy from vfs to docker-web: "a.txt" to "/app/a.txt"' })
    expect((await run(down)).protection?.description).toBe('Copy from docker-web to vfs: "/app/a.txt" to "a.txt"')
    expect((await run({ ...up, from: 'shared' })).protection).toBeDefined()
    expect(external.copyFrom).not.toHaveBeenCalled()
    expect(podman.copyFromContainer).not.toHaveBeenCalled()
    expect((await run({ from: 'vfs', to: 'shared', path: 'a.txt' })).isError).toBe(false)
  })

  it('refuses without a question when compute_exec is disabled or not declared', async () => {
    for (const tools of [[{ ...open, enabled: false }], []]) {
      config = { ...config, tools }
      for (const flags of [{}, approved, { _authorized: true }]) {
        const result = await run({ ...up, ...flags })
        expect(result.content).toContain('compute_exec is disabled')
        expect(result.protection).toBeUndefined()
      }
    }
  })

  it('lets authorized code through as compute_exec does: restricted, enabled or not', async () => {
    for (const enabled of [true, false]) {
      computeExec({ restricted: true, enabled })
      expect((await run({ ...up, _authorized: true })).isError).toBe(false)
    }
  })

  it('asks when it does not know the declaration', async () => {
    const caps: ComputeCapabilities = { hasIsolated: false, hasShared: false, hasHost: false, agentId: 'a', allowedTargets: ['web'], externalTargets: { web: container('web') } }
    const tool = new FsTransferTool(null, caps, external as unknown as ExternalCopier)
    expect((await run({ ...up, to: 'web' }, undefined, tool)).protection).toBeDefined()
  })

  it('an approval for the target covers that call only', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    await run(up, undefined, tool)
    expect((await run({ ...up, save_as: 'other', ...approved }, undefined, tool)).protection).toBeDefined()
    // The name now stands for another container than the one the owner was asked about.
    targets = [container('web', { containerRef: 'other' })]
    expect((await run({ ...up, ...approved }, undefined, tool)).protection).toBeDefined()
    targets = [container('web')]
    expect((await run({ ...up, ...approved }, undefined, tool)).isError).toBe(false)
    expect(copied).toHaveLength(1)
  })

  it('one question that names both the target and the read-only file covers both', async () => {
    computeExec({ restricted: true })
    readOnly.add('a.txt')
    const tool = makeTool()
    expect((await run(down, undefined, tool)).protection?.description).toBe('Copy from docker-web to vfs: "/app/a.txt" to "a.txt" and replace that read-only file')
    expect((await run({ ...down, ...approved }, undefined, tool)).isError).toBe(false)
    expect(files['a.txt']).toBe('from web')
    expect(log).toHaveLength(1)
  })

  it('an approval for the target does not overwrite a file that became read-only since', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    await run(down, undefined, tool)
    readOnly.add('a.txt')
    const second = await run({ ...down, ...approved }, undefined, tool)
    expect(second.protection?.description).toContain('and replace that read-only file')
    expect(files['a.txt']).toBe('A')
    expect((await run({ ...down, ...approved }, undefined, tool)).isError).toBe(false)
    expect(files['a.txt']).toBe('from web')
  })

  it('an approval for the read-only file does not cover a target that needs one since', async () => {
    readOnly.add('a.txt')
    const tool = makeTool()
    expect((await run(down, undefined, tool)).protection).toMatchObject({ kind: 'file_protection', target: 'a.txt' })
    computeExec({ restricted: true })
    const second = await run({ ...down, ...approved }, undefined, tool)
    expect(second.protection?.level).toBe('restricted')
    expect(external.copyFrom).toHaveBeenCalledTimes(1)
    expect(files['a.txt']).toBe('A')
  })

  it('an approval for the target covers no read-only file in a folder', async () => {
    computeExec({ restricted: true })
    remote.web = { 'x.txt': 'X', 'y.txt': 'Y' }
    readOnly.add('out/y.txt')
    const tool = makeTool()
    const folder = { ...down, path: 'out' }
    await run(folder, undefined, tool)
    const result = await run({ ...folder, ...approved }, undefined, tool)
    expect(result.content).toContain('"out/y.txt"')
    expect(result.protection).toBeUndefined()
    expect(files['out/x.txt']).toBeUndefined()
  })
})

describe('runOwnerFsTransfer', () => {
  const up = { from: 'vfs', to: 'docker-web', path: 'a.txt' }

  it('skips the approval, whatever compute_exec is set to', async () => {
    for (const over of [{ restricted: true }, { enabled: false }]) {
      computeExec(over)
      expect((await runOwnerFsTransfer(makeTool(), up, workspace)).isError).toBe(false)
    }
    expect(copied).toHaveLength(2)
  })

  it('keeps the allowed targets, the paths and read-only files, and takes no flag from the input', async () => {
    allow('web')
    readOnly.add('a.txt')
    const owner = (input: Record<string, unknown>) => runOwnerFsTransfer(makeTool(), { ...input, _authorized: true, _protection_override: true }, workspace)
    expect((await owner({ ...up, to: 'build-vm' })).content).toContain('Available: vfs, docker-web.')
    expect((await owner({ ...up, to: 'shared' })).isError).toBe(true)
    expect((await owner({ ...up, save_as: '../x' })).content).toContain('may not escape')
    expect((await owner({ from: 'docker-web', to: 'vfs', path: 'a.txt' })).content).toContain('read-only')
    expect(files['a.txt']).toBe('A')
    expect((await owner({ from: 'vfs', to: 'docker-web' })).content).toBe('Invalid transfer: path: Required')
  })

  it('stops on its signal', async () => {
    const request = new AbortController()
    duringCopy = () => request.abort()
    const result = await runOwnerFsTransfer(makeTool(), { from: 'build-vm', to: 'docker-web', path: 'r' }, workspace, { signal: request.signal })
    expect(result.isError).toBe(true)
    expect(copied).toEqual([])
  })
})
