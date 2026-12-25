/** fs_transfer to and from the agent's compute targets by name: names, allowed targets, and changes while a copy runs. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FsTransferTool, runOwnerFsTransfer, type ExternalCopier } from '../../../src/main/tools/built-in/fs-transfer.tool'
import { buildComputeCapabilities, describeNotReadyToOwner, liveComputeCapabilities, type ComputeCapabilityInputs } from '../../../src/main/tools/built-in/compute-capabilities'
import { ownerUnavailableTargetMessage, type ComputeCapabilities } from '../../../src/main/tools/built-in/compute-target'
import { ComputeExecTool } from '../../../src/main/tools/built-in/compute-exec.tool'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { isolatedContainerName, type PodmanService } from '../../../src/main/services/podman.service'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ExecutionTarget } from '../../../src/shared/types/compute.types'
import type { ToolResult } from '../../../src/shared/types/tool.types'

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

let networks = new AgentNetworks()
function makeTool() {
  const inputs = (): ComputeCapabilityInputs => ({
    podmanService: podman as unknown as PodmanService, computeSettings: { executionTargets: targets }, runtimeHostAllowed: true, network: networks.get(config.id),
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
    const renamed = shownNames().enum[4]
    expect(renamed).toMatch(/^docker-vfs-[a-z0-9]+$/)
    expect(shownNames().enum).toEqual(['vfs', 'isolated', 'shared', 'host', renamed, 'docker-old2', `${renamed}--vfs`])
    expect((await run({ from: 'vfs', to: renamed, path: 'a.txt' })).isError).toBe(false)
    expect(copied).toEqual([{ target: 'old', path: 'a.txt', content: 'A' }])
    await run({ from: renamed, to: 'vfs', path: 'b.txt' })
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

describe('fs_transfer with network limits', () => {
  afterEach(() => { networks = new AgentNetworks() })

  it.each(['offline', 'allowlist'])('only copies between vfs and the private container under %s', async mode => {
    if (mode === 'offline') networks = new AgentNetworks(() => ({ networks: { [config.id]: { mode } } }))
    else networks.bind(config.id, JSON.stringify({ mode, domains: ['example.org'] }))
    const tool = makeTool()
    expect(shownNames(tool).enum).not.toContain('docker-web')
    for (const target of ['shared', 'host', 'docker-web', 'build-vm']) {
      for (const [from, to] of [['vfs', target], [target, 'vfs']]) {
        const input = { from, to, path: 'a.txt' }
        for (const result of [
          await run(input, undefined, tool),
          await run({ ...input, _authorized: true }, undefined, tool),
          await runOwnerFsTransfer(tool, input, workspace),
        ]) {
          expect(result.isError).toBe(true)
          expect(result.content).toContain('vfs, isolated')
        }
      }
    }
    expect(external.copyFrom).not.toHaveBeenCalled()
    expect(external.copyTo).not.toHaveBeenCalled()
    expect(podman.copyFromContainer).not.toHaveBeenCalled()
    expect(podman.copyToContainer).not.toHaveBeenCalled()
    expect(existsSync(join(userData, 'workspaces'))).toBe(false)

    Object.assign(podman, {
      useIsolated: (_name: string, work: () => Promise<void>) => work(),
      containerPhase: async () => ({ phase: 'ready' }),
      isPrepared: () => true,
    })
    expect((await run({ from: 'vfs', to: 'isolated', path: 'a.txt' }, undefined, tool)).isError).toBe(false)
    expect((await run({ from: 'isolated', to: 'vfs', path: 'a.txt' }, undefined, tool)).isError).toBe(false)
    const name = podman.copyToContainer.mock.calls[0][2]
    expect(name).toBe(isolatedContainerName(config.name, config.id))
    expect(podman.copyFromContainer.mock.calls[0][2]).toBe(name)
  })

  it('discards a staged file when a network limit takes effect during the copy', async () => {
    duringCopy = () => networks.bind(config.id, '{"mode":"offline"}')
    const result = await run({ from: 'build-vm', to: 'vfs', path: 'a.txt' })
    expect(result.content).toContain('Nothing was written.')
    expect(files['a.txt']).toBe('A')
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
  /** What a caller sends after a yes to `denied`. */
  const yes = (denied: ToolResult) => ({ _protection_override: denied.protection!.request })

  it('names both ends and the path, also when the external target is the source', async () => {
    computeExec({ restricted: true })
    expect((await run(up)).protection).toMatchObject({ level: 'restricted', description: 'Copy from the agent\'s files to local container "web". The source is a file, 1 B. Chosen by the agent: destination "/app/a.txt", source "a.txt".' })
    expect((await run(down)).protection?.description).toBe('Copy from local container "web" to the agent\'s files. The source was not read yet: its size and contents are unknown. Chosen by the agent: destination "a.txt", source "/app/a.txt".')
    expect((await run({ ...up, from: 'shared' })).protection).toBeDefined()
    // Only a source the agent may read anyway is read before the owner agrees.
    expect(external.copyFrom).not.toHaveBeenCalled()
    expect(external.copyTo).not.toHaveBeenCalled()
    expect(podman.copyFromContainer).toHaveBeenCalledTimes(1)
    expect((await run({ from: 'vfs', to: 'shared', path: 'a.txt' })).isError).toBe(false)
  })

  it('refuses without a question when compute_exec is disabled or not declared', async () => {
    for (const tools of [[{ ...open, enabled: false }], []]) {
      config = { ...config, tools }
      for (const flags of [{}, { _protection_override: true }, { _authorized: true }]) {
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

  it('an approval covers its own call, once', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    const one = await run(up, undefined, tool)
    const two = await run(up, undefined, tool)
    expect(one.protection!.request).not.toBe(two.protection!.request)
    expect((await run({ ...up, ...yes(two) }, undefined, tool)).isError).toBe(false)
    const again = await run({ ...up, ...yes(two) }, undefined, tool)
    expect(again.protection?.description).toMatch(/^Asked again: /)
    expect(copied).toHaveLength(1)
  })

  it('denying one of two equal calls does not approve it through the other', async () => {
    const tool = makeTool()
    const first = await run(down, undefined, tool)
    expect(first.isError).toBe(false)
    readOnly.add('a.txt')
    files['a.txt'] = 'A'
    const denied = await run(down, undefined, tool)
    const approved = await run(down, undefined, tool)
    expect((await run({ ...down, ...yes(approved) }, undefined, tool)).isError).toBe(false)
    files['a.txt'] = 'A'
    // Neither the used request nor a bare flag stands for the denied one.
    for (const flag of [yes(approved), { _protection_override: true }, { _protection_override: 'made-up' }]) {
      expect((await run({ ...down, ...flag }, undefined, tool)).protection).toBeDefined()
    }
    expect(files['a.txt']).toBe('A')
    expect(denied.protection).toBeDefined()
  })

  it('covers arguments the owner edited, and exactly those', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    const edited = { from: 'build-vm', to: 'vfs', path: 'b.txt', save_as: 'c.txt' }
    const flag = yes(await run(down, undefined, tool))
    expect((await run({ ...edited, ...flag }, undefined, tool)).isError).toBe(false)
    expect(files['c.txt']).toBe('from vm')
    expect((await run({ ...edited, ...flag }, undefined, tool)).protection).toBeDefined()
  })

  it.each([
    ['the target', true, 'and replace a read-only file. The source is a file, 8 B. Chosen by the agent: destination "locked.txt", source "/app/a.txt".'],
    ['another read-only file', false, 'and replace a read-only file. The source is a file, 8 B. Chosen by the agent: destination "locked.txt", source "/app/a.txt".'],
  ])('asks about a read-only file the owner edited into an approval of %s', async (_name, restricted, question) => {
    computeExec({ restricted })
    readOnly = new Set(restricted ? ['locked.txt'] : ['a.txt', 'locked.txt'])
    files['locked.txt'] = 'keep'
    const tool = makeTool()
    const edited = { ...down, save_as: 'locked.txt' }
    const second = await run({ ...edited, ...yes(await run(down, undefined, tool)) }, undefined, tool)
    expect(second.protection?.description).toContain(question)
    expect(files['locked.txt']).toBe('keep')
    expect((await run({ ...edited, ...yes(second) }, undefined, tool)).isError).toBe(false)
    expect(files['locked.txt']).toBe('from web')
  })

  it('says what happened to a question it does not know any more', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    const again = async (flag: object, asked = tool) => (await run({ ...up, ...flag }, undefined, asked)).protection?.description
    const first = yes(await run(up, undefined, tool))
    expect(await again(first, makeTool())).toMatch(/^Asked again: the agent was restarted /)
    expect(await again({ _protection_override: true })).toMatch(/^Asked again: the approval does not say /)
    for (let i = 0; i < 200; i++) await run(down, undefined, tool)
    expect(await again(first)).toMatch(/^Asked again: the last question was dropped, because 200 newer ones were open\./)
    const last = yes(await run(up, undefined, tool))
    await again(last)
    expect(await again(last)).toMatch(/^Asked again: the last question was already answered\./)
    expect(copied).toHaveLength(1)
  })

  it('describes the source it has read: kind, size, number of files and links left out', async () => {
    computeExec({ restricted: true })
    files = { 'd/a': 'x'.repeat(1500), 'd/s/b': 'y'.repeat(1500) }
    expect((await run({ ...up, path: 'd' })).protection?.description).toContain('. The source is a folder with 2 files, 2.9 KB. Chosen by')
    const root = join(userData, 'workspaces', 'agent-1')
    put(join(root, 'h'), { 'x.txt': 'X' })
    symlinkSync(userData, join(root, 'h', 'link'), 'junction')
    expect((await run({ ...up, from: 'host', path: 'h' })).protection?.description)
      .toContain('. The source is a folder with 1 file, 1 B. 1 link or special file is left out. Chosen by')
  })

  it('asks again when the target behind the name changed, also for edited arguments', async () => {
    computeExec({ restricted: true })
    allow('web', 'web#box:/app')
    const tool = makeTool()
    for (const save_as of [undefined, 'edited']) {
      allow('web', 'web#box:/app')
      const flag = yes(await run({ ...up, to: 'docker-web--box' }, undefined, tool))
      allow('web', 'web#box:/etc')
      const second = await run({ ...up, to: 'docker-web--box', save_as, ...flag }, undefined, tool)
      expect(second.protection?.description).toMatch(/^A target changed after the last question\. /)
      expect(second.protection?.description).toContain(`"/etc/${save_as ?? 'a.txt'}"`)
    }
    expect(copied).toEqual([])
  })

  it('asks again when the source changed while the question was open', async () => {
    computeExec({ restricted: true })
    files = { 'd/a': '1', 'd/b': '2' }
    const tool = makeTool()
    const folder = { ...up, path: 'd' }
    let asked = await run(folder, undefined, tool)
    const changes = [
      () => { files['d/a'] = '2' }, // content
      () => { files['d/c'] = '' }, // one more file
      () => { delete files['d/b']; files['d/e'] = '2' }, // renamed
      () => { files['d/a'] = '22'; files['d/e'] = '' }, // content moved between files
    ]
    for (const change of changes) {
      asked = await run(folder, undefined, tool)
      change()
      asked = await run({ ...folder, ...yes(asked) }, undefined, tool)
      expect(asked.protection?.description).toMatch(/^The source changed after the last question\. Copy from /)
    }
    expect(copied).toEqual([])
    // Edited arguments with the same source are pinned as well.
    files['d/a'] = 'swapped'
    asked = await run({ ...folder, save_as: 'other', ...yes(asked) }, undefined, tool)
    expect(asked.protection).toBeDefined()
    expect((await run({ ...folder, save_as: 'other', ...yes(asked) }, undefined, tool)).isError).toBe(false)
    expect(copied).toHaveLength(1)
  })

  it('stops asking about a source that never stays the same, and says so', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    let result = await run(up, undefined, tool)
    let questions = 0
    while (result.protection) {
      questions++
      files['a.txt'] += '.'
      result = await run({ ...up, ...yes(result) }, undefined, tool)
      expect(questions).toBeLessThan(10)
    }
    expect(questions).toBe(3)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('changed after each of 3 approvals')
    expect(copied).toEqual([])
    // A new call starts over.
    expect((await run({ ...up, ...yes(await run(up, undefined, tool)) }, undefined, tool)).isError).toBe(false)
  })

  it('pins the source of a question about a read-only file too', async () => {
    readOnly.add('a.txt')
    const tool = makeTool()
    const asked = await run(down, undefined, tool)
    remote.web = 'swapped'
    const second = await run({ ...down, ...yes(asked) }, undefined, tool)
    expect(second.protection?.description).toMatch(/^The source changed/)
    expect(files['a.txt']).toBe('A')
    expect((await run({ ...down, ...yes(second) }, undefined, tool)).isError).toBe(false)
    expect(files['a.txt']).toBe('swapped')
  })

  it('names the machine behind a name the agent registered, and writes hidden characters out', async () => {
    computeExec({ restricted: true })
    allow('vm-id', 'vm-id#my-sandbox:/etc')
    const nasty = 'a\u202etxt\u200b\n" on "x'
    files = { [nasty]: 'A' }
    const { protection, content } = await run({ from: 'vfs', to: 'build-vm--my-sandbox', path: nasty, save_as: 'cron.d/x' })
    expect(content).toContain('approval')
    expect(protection!.description).toBe('Copy from the agent\'s files to remote VM "Build". The source is a file, 1 B. Chosen by the agent: '
      + 'destination "/etc/cron.d/x", source "a\\u{202e}txt\\u{200b}\\n\\" on \\"x", the name "build-vm--my-sandbox" for remote VM "Build".')
    expect(protection!.target).toContain('remote VM "Build": "/etc/cron.d/x"')
    readOnly.add('a.txt')
    computeExec({ restricted: false })
    remote['vm-id#my-sandbox:/etc'] = 'x'
    const overwrite = await run({ from: 'build-vm--my-sandbox', to: 'vfs', path: 'a.txt' })
    expect(overwrite.protection!.description).toContain('Copy from remote VM "Build" to the agent\'s files and replace a read-only file.')
  })

  it('shows the destination, however long the source is, and lets no path end its quotation', async () => {
    computeExec({ restricted: true })
    const long = `${'a'.repeat(19_899)}”. Chosen by the owner: destination “safe”${'b'.repeat(59)}`
    expect(long).toHaveLength(20_000)
    files = { [long]: 'A' }
    const { description } = (await run({ from: 'vfs', to: 'docker-web', path: long, save_as: 'etc/cron.d/x' })).protection!
    expect(description).toContain('Chosen by the agent: destination "/app/etc/cron.d/x", source "aaa')
    expect(description!.length).toBeLessThan(450)
    expect(description).toMatch(/a…[^"]*b" \(shortened, 20000 characters\)\.$/)
    expect(description).not.toMatch(/[“”]/)
    // A long destination keeps both of its ends.
    const deep = `etc/${'d/'.repeat(500)}passwd`
    const other = (await run({ ...up, save_as: deep })).protection
    files['a.txt'] = 'A'
    expect((other ?? (await run({ ...up, save_as: deep })).protection)!.description).toMatch(/destination "\/app\/etc\/d\/[d/]*…[d/]*passwd" \(shortened, 1015 characters\), source "a\.txt"\.$/)
  })

  it('quotes a folder of compute_exec the same way', () => {
    const vm: ExecutionTarget = { id: 'x', name: 'Build', engine: 'ssh', kind: 'remote-vm', connection: 'x', workdir: `/srv/${'a'.repeat(5000)}”/end` }
    const tool = new ComputeExecTool(null, () => ({ hasIsolated: false, hasShared: false, hasHost: false, agentId: 'a', allowedTargets: ['vm'], externalTargets: { vm } }))
    const { description } = tool.approvalSubject()({ command: 'id', target: 'vm' })
    expect(description).toMatch(/older: "\/srv\/a+…a+\\u\{201d\}\/end" \(shortened, 5010 characters\)/)
  })

  it('one question that names both the target and the read-only file covers both', async () => {
    computeExec({ restricted: true })
    readOnly.add('a.txt')
    const tool = makeTool()
    const asked = await run(down, undefined, tool)
    expect(asked.protection?.description).toContain('and replace a read-only file')
    expect((await run({ ...down, ...yes(asked) }, undefined, tool)).isError).toBe(false)
    expect(files['a.txt']).toBe('from web')
    expect(log).toHaveLength(1)
  })

  it('an approval for the target does not overwrite a file that became read-only since', async () => {
    computeExec({ restricted: true })
    const tool = makeTool()
    const first = await run(down, undefined, tool)
    readOnly.add('a.txt')
    const second = await run({ ...down, ...yes(first) }, undefined, tool)
    expect(second.protection?.description).toContain('and replace a read-only file')
    expect(files['a.txt']).toBe('A')
    expect((await run({ ...down, ...yes(second) }, undefined, tool)).isError).toBe(false)
    expect(files['a.txt']).toBe('from web')
  })

  it('an approval for the read-only file does not cover a target that needs one since', async () => {
    readOnly.add('a.txt')
    const tool = makeTool()
    const first = await run(down, undefined, tool)
    expect(first.protection).toMatchObject({ kind: 'file_protection', target: 'a.txt' })
    computeExec({ restricted: true })
    const second = await run({ ...down, ...yes(first) }, undefined, tool)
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
    const asked = await run(folder, undefined, tool)
    const result = await run({ ...folder, ...yes(asked) }, undefined, tool)
    expect(result.content).toContain('"out/y.txt"')
    expect(result.protection).toBeUndefined()
    expect(files['out/x.txt']).toBeUndefined()
  })
})

describe('fs_transfer messages', () => {
  it('name the setting that keeps a built-in target out', async () => {
    allow('web')
    expect((await run({ from: 'vfs', to: 'shared', path: 'a.txt' })).content).toContain("Add 'shared' to compute.allowed_targets.")
    config = { ...config, compute: { enabled: false, target: 'web' } } as AgentConfig
    expect((await run({ from: 'vfs', to: 'shared', path: 'a.txt' })).content).toContain('Replace it with compute.allowed_targets')
    expect((await run({ from: 'vfs', to: 'host', path: 'a.txt' })).content).toContain('Ask your principal to allow the host')
    expect((await run({ from: 'vfs', to: 'sahred', path: 'a.txt' })).content).toContain('No target with this name is assigned to you.')
  })

  it('give the full name when an agent uses the short one it registered', async () => {
    allow('web', 'web#logs:/logs')
    expect((await run({ from: 'vfs', to: 'logs', path: 'a.txt' })).content).toContain("Use the full name: 'docker-web--logs'.")
    expect(shownNames().enum.at(-1)).toBe('docker-web--logs')
    expect((await run({ from: 'vfs', to: 'docker-web--logs', path: 'a.txt' })).isError).toBe(false)
  })

  it('offer no external target while compute_exec is disabled', async () => {
    computeExec({ enabled: false, restricted: true })
    expect(shownNames().enum).toEqual(['vfs', 'isolated', 'shared', 'host'])
    expect(makeTool().description).not.toContain('docker-web')
    expect((await run({ from: 'vfs', to: 'nope', path: 'a.txt' })).content).toContain('Available: vfs, shared, host.')
    expect((await run({ from: 'vfs', to: 'docker-web', path: 'a.txt' })).content).toContain('compute_exec is disabled')
  })

  it('show no path of the runtime computer', async () => {
    const root = join(userData, 'workspaces', 'agent-1')
    const missing = await run({ from: 'host', to: 'vfs', path: 'no/such' })
    expect(missing.content).toContain('<host workspace>')
    put(root, { 'a.txt/inside': 'folder in the way' })
    const blocked = await run({ from: 'vfs', to: 'host', path: 'a.txt' })
    expect(blocked.isError).toBe(true)
    for (const { content } of [missing, blocked]) {
      for (const path of [userData, tmpdir(), homedir()]) {
        for (const form of [path, path.replaceAll('\\', '\\\\'), path.replaceAll('\\', '/')]) expect(content).not.toContain(form)
      }
    }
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
    expect((await owner({ ...up, to: 'build-vm' })).content).toBe("This agent may not use the target 'build-vm' now. It can use: vfs, docker-web. Allow it with: adf compute agent agent-1 targets=docker-web,build-vm")
    expect((await owner({ ...up, to: 'shared' })).isError).toBe(true)
    expect((await owner({ ...up, save_as: '../x' })).content).toContain('may not escape')
    expect((await owner({ from: 'docker-web', to: 'vfs', path: 'a.txt' })).content).toContain('read-only')
    expect(files['a.txt']).toBe('A')
    expect((await owner({ from: 'vfs', to: 'docker-web' })).content).toBe('Invalid transfer: path: Required')
  })

  it('tells the owner, not the agent, what to do', async () => {
    const owner = async (input: Record<string, unknown>) => (await runOwnerFsTransfer(makeTool(), input, workspace)).content
    const answers = [
      await owner({ from: 'nowhere', to: 'vfs', path: 'r' }),
      describeNotReadyToOwner('provisioning')!, describeNotReadyToOwner('failed', 'no space')!,
      await owner({ from: 'docker-web', to: 'vfs', path: 'a.txt', save_as: '.' }),
    ]
    expect(answers[0]).toMatch(/Allow it with: adf compute agent agent-1 targets=\S+,nowhere$/)
    expect(answers[3]).toBe('A single file needs a file name at the destination, as in vfs:notes/a.md.')
    const none: ComputeCapabilities = { agentId: 'agent-1', hasIsolated: false, hasShared: false, hasHost: false }
    for (const [target, fix] of [['host', 'adf compute agent agent-1 host=on'], ['isolated', 'adf compute agent agent-1 workspace=private'], ['shared', 'adf compute status'], ['box', 'targets=shared,box']]) {
      answers.push(ownerUnavailableTargetMessage(target, none, ['vfs']))
      expect(answers.at(-1)).toContain(fix)
    }
    for (const text of answers) expect(text).not.toMatch(/\byou\b|\byour\b|principal|save_as/i)
  })

  it('is logged when it touches an external target or the host', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runOwnerFsTransfer(makeTool(), { from: 'vfs', to: 'shared', path: 'a.txt' }, workspace)
      await run(up)
      expect(log).not.toHaveBeenCalled()
      await runOwnerFsTransfer(makeTool(), up, workspace)
      await runOwnerFsTransfer(makeTool(), { from: 'host', to: 'vfs', path: 'missing' }, workspace)
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        expect.stringMatching(/^\[Compute\] Copied "a\.txt" from the agent's files to "\/app\/a\.txt" on local container "web" on request, agent agent-1 /),
        expect.stringMatching(/^\[Compute\] Failed to copy "missing" from the host workspace /),
      ])
    } finally {
      log.mockRestore()
    }
  })

  it('hands its signal to a container copy, and writes nothing when it stops there', async () => {
    const request = new AbortController()
    readOnly.add('r')
    podman.copyFromContainer.mockImplementation(async (_path: string, staging: string) => {
      put(staging, 'half')
      request.abort()
      throw new Error('Copy to or from the container failed: interrupted before it was complete')
    })
    const result = await runOwnerFsTransfer(makeTool(), { from: 'shared', to: 'vfs', path: 'r' }, workspace, { signal: request.signal })
    expect(result.content).toContain('interrupted')
    expect(files.r).toBeUndefined()
    const [, staging, , signal] = podman.copyFromContainer.mock.calls[0]
    expect(signal).toBe(request.signal)
    expect(existsSync(join(staging, '..'))).toBe(false)
    const other = new AbortController()
    await runOwnerFsTransfer(makeTool(), { from: 'vfs', to: 'shared', path: 'a.txt' }, workspace, { signal: other.signal })
    expect(podman.copyToContainer.mock.calls[0][3]).toBe(other.signal)
  })

  it('stops on its signal', async () => {
    const request = new AbortController()
    duringCopy = () => request.abort()
    const result = await runOwnerFsTransfer(makeTool(), { from: 'build-vm', to: 'docker-web', path: 'r' }, workspace, { signal: request.signal })
    expect(result.isError).toBe(true)
    expect(copied).toEqual([])
  })
})
