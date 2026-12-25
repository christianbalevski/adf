/**
 * `adf compute cp` end to end: the CLI over a real socket, the daemon's own
 * client-session wiring, createComputeTransfer and the real fs_transfer on
 * real agent files. Only Podman and the external targets are faked.
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const external = vi.hoisted(() => ({ copyTo: vi.fn(), copyFrom: vi.fn() }))
vi.mock('../src/main/services/external-execution.service', async (original) => ({
  ...await original<object>(),
  ExternalExecutionService: class { copyTo = external.copyTo; copyFrom = external.copyFrom },
}))
vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-compute-transfer-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-compute-transfer', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { runCli } from '../src/main/cli/index'
import { createComputeTransfer } from '../src/main/daemon/compute-transfer'
import { createDaemonClientSessions } from '../src/main/daemon/client-wiring'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { AgentLeaseRegistry, processAgentLeases } from '../src/main/runtime/agent-lease'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { clearAllUmbilicalBuses } from '../src/main/runtime/umbilical-bus'
import { PodmanService } from '../src/main/services/podman.service'
import type { ComputeConfig, ToolDeclaration } from '../src/shared/types/adf-v02.types'

afterAll(() => clearAllUmbilicalBuses())
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); vi.unstubAllEnvs() })

const until = async (check: () => boolean, what: string) => {
  for (const end = Date.now() + 10_000; !check(); await new Promise(r => setTimeout(r, 10))) if (Date.now() > end) throw new Error('timed out: ' + what)
}
const box = (id: string) => ({ id, name: id, alias: 'docker-' + id, kind: 'local-container', engine: 'docker', containerRef: id, workdir: '/w' })
const EXPIRY_MS = 300

let received: Array<{ target: string; path: string; content: string }>
/** Resolves the copy that is under way. */
let finishCopy: (() => void) | null
beforeEach(() => {
  received = []
  finishCopy = null
  external.copyTo.mockReset().mockImplementation(async (target: { id: string }, hostPath: string, path: string) => {
    received.push({ target: target.id, path, content: readFileSync(hostPath, 'utf8') })
    return { skipped: [], skippedCount: 0 }
  })
  external.copyFrom.mockReset().mockImplementation(async (_target: unknown, _path: string, hostPath: string) => {
    writeFileSync(hostPath, 'from the box')
    return { skipped: [], skippedCount: 0 }
  })
})

/** A copy from an external target that lasts until finishCopy() or an abort. */
function slowCopy() {
  const signals: AbortSignal[] = []
  external.copyFrom.mockImplementation((_target: unknown, _path: string, hostPath: string, opts: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    signals.push(opts.signal)
    opts.signal.addEventListener('abort', () => reject(new Error('stopped')))
    finishCopy = () => { writeFileSync(hostPath, 'from the box'); resolve({ skipped: [], skippedCount: 0 }) }
  }))
  return signals
}

async function daemon(agent: { compute?: Partial<ComputeConfig>; tools?: ToolDeclaration[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-compute-transfer-'))
  vi.stubEnv('ADF_USER_DATA_DIR', dir)
  const agents = join(dir, 'agents')
  mkdirSync(agents)
  const filePath = join(agents, 'research.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'research', provider: new MockLLMProvider() }).dispose()
  const inFile = <T>(work: (workspace: AdfWorkspace) => T): T => {
    const workspace = AdfWorkspace.open(filePath)
    try { return work(workspace) } finally { workspace.dispose() }
  }
  const agentId = inFile(workspace => {
    const config = workspace.getAgentConfig()
    workspace.setAgentConfig({ ...config, compute: { enabled: false, allowed_targets: ['shared', 'box'], ...agent.compute }, ...(agent.tools && { tools: agent.tools }) })
    workspace.writeFile('a.md', 'A')
    workspace.writeFile('kept.md', 'kept')
    workspace.setFileProtection('kept.md', 'read_only')
    return config.id
  })

  const podman = Object.assign(new EventEmitter(), {
    copyToContainer: vi.fn(async () => {}), copyFromContainer: vi.fn(async () => {}),
    unregisterAgent: () => {}, releaseIsolated: async () => {}, listContainers: async () => [], getStatus: () => ({ status: 'running' }),
  })
  const compute = { executionTargets: [box('box'), box('other')] }
  const settings = { get: (key: string) => key === 'compute' ? compute : key === 'reviewedAgents' ? [agentId] : key === 'trackedDirectories' ? [agents] : undefined }
  const podmanService = podman as unknown as PodmanService
  const runtime = new RuntimeService({ networks: new AgentNetworks(),
    settings, enforceReviewGate: false, providerFactory: () => new MockLLMProvider(), documentHoldTtlMs: 200,
    agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks(), ...{ settings, podmanService } as never }),
  })
  const installer = { async install() { return {} } }
  const client = createDaemonClientSessions({
    runtime, mesh: new EventEmitter(), compute: podman, trackedDirWatcher: new EventEmitter(),
    approvals: { subscribe: () => () => {}, setAttendedCheck: () => {} }, eventBus: { subscribe: () => () => {} },
    packages: { mcp: installer, python: installer, adapters: installer, sandbox: installer },
    options: { expiryMs: EXPIRY_MS, log: () => {} },
  })
  const server = createDaemonHttpApi(runtime, {
    computeService: podman as never, settingsStore: settings as never,
    routes: { computeTransfer: createComputeTransfer({ runtime, podmanService, settings }) },
  })
  await server.listen({ host: '127.0.0.1', port: 0 })
  const port = (server.server.address() as AddressInfo).port
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => RuntimeGate._resetForTests(), () => runtime.shutdownAll(), () => client.unwire(), () => server.close())

  /** `adf compute …` as typed: exit code and both outputs. */
  const cli = (...args: string[]) => cliVia(fetch, ...args)
  const cliVia = async (fetch: typeof globalThis.fetch, ...args: string[]) => {
    let out = '', err = ''
    const code = await runCli(['--url', `http://127.0.0.1:${port}`, '--token', 't', 'compute', ...args], { fetch, stdout: text => { out += text }, stderr: text => { err += text }, env: {} })
    return { code, out, err }
  }
  const read = (path: string) => runtime.getAgentWorkspace(agentId)?.workspace.readFile(path) ?? inFile(workspace => workspace.readFile(path))
  return { dir, runtime, client, podman, compute, server, port, agentId, filePath, cli, cliVia, read }
}

describe.each(['running', 'closed'] as const)('a %s agent', (state) => {
  const start = async (d: Awaited<ReturnType<typeof daemon>>) => {
    if (state === 'running') await d.runtime.loadAgent(d.filePath)
    expect(d.runtime.getAgentOrDocument(d.agentId)?.running).toBe(state === 'running' ? true : undefined)
  }

  it('copies to and from the named target and touches nothing else', async () => {
    const d = await daemon()
    await start(d)
    expect(await d.cli('cp', 'research', 'vfs:a.md', 'docker-box:in/')).toMatchObject({ code: 0, err: '', out: expect.stringContaining('"dest_path": "in/a.md"') })
    expect(received).toEqual([{ target: 'box', path: 'in/a.md', content: 'A' }])
    expect(await d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')).toMatchObject({ code: 0, err: '' })
    expect(d.read('b.md')).toBe('from the box')
    expect(external.copyTo).toHaveBeenCalledTimes(1)
    expect(d.podman.copyToContainer).not.toHaveBeenCalled()
    expect(d.podman.copyFromContainer).not.toHaveBeenCalled()
  })

  it('refuses a target the agent may not use, the host and a read-only file', async () => {
    const d = await daemon()
    await start(d)
    const refused = await d.cli('cp', 'research', 'vfs:a.md', 'docker-other:a.md')
    expect(refused).toMatchObject({ code: 1, err: expect.stringContaining("This agent may not use the target 'docker-other' now.") })
    expect(await d.cli('cp', 'research', 'vfs:a.md', 'host:a.md')).toMatchObject({ code: 1, err: expect.stringMatching(/target 'host' now\..* adf compute agent \S+ host=on, /) })
    expect(await d.cli('cp', 'research', 'docker-box:x', 'vfs:kept.md')).toMatchObject({ code: 1, err: expect.stringContaining('Cannot write to "kept.md": read-only') })
    expect(d.read('kept.md')).toBe('kept')
    expect(external.copyTo).not.toHaveBeenCalled()
    // The command it gives works as it stands.
    const fix = /adf compute (agent \S+ targets=\S+)$/.exec(refused.err.trim())![1]
    expect(await d.cli(...fix.split(' '))).toMatchObject({ code: 0 })
    expect(await d.cli('cp', 'research', 'vfs:a.md', 'docker-other:a.md')).toMatchObject({ code: 0, err: '' })
  })

  it('works for the owner while the agent’s fs_transfer and compute_exec are off', async () => {
    const d = await daemon({ tools: ['fs_transfer', 'compute_exec'].map(name => ({ name, enabled: false, visible: false })) })
    await start(d)
    expect(await d.cli('cp', 'research', 'vfs:a.md', 'docker-box:')).toMatchObject({ code: 0, err: '' })
    expect(received).toHaveLength(1)
  })
})

it('builds the tool when a running agent’s registry does not hold it', async () => {
  const d = await daemon()
  await d.runtime.loadAgent(d.filePath)
  d.runtime.getLoadedAgent(d.agentId)!.agent.registry.unregister('fs_transfer')
  expect(await d.cli('cp', 'research', 'vfs:a.md', 'docker-box:')).toMatchObject({ code: 0, err: '' })
  expect(received).toHaveLength(1)
})

it('a copy on a closed agent outlives its session, reports its result and then closes the file', async () => {
  slowCopy()
  const d = await daemon()
  const run = d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')
  await until(() => finishCopy !== null, 'the copy to start')
  // Past the session's expiry and several holder sweeps (every second here).
  await until(() => d.runtime.documentHolders(d.agentId).length === 1, 'the session to expire')
  await new Promise(r => setTimeout(r, 2_500))
  expect(d.runtime.getOpenDocument(d.agentId)).toBeTruthy()
  finishCopy!()
  expect(await run).toMatchObject({ code: 0, err: '' })
  expect(d.runtime.getOpenDocument(d.agentId)).toBeUndefined()
  expect(d.read('b.md')).toBe('from the box')
})

it('a closed agent whose file opens slowly is still open for the copy', async () => {
  const d = await daemon()
  const open = d.runtime.openDocument.bind(d.runtime)
  vi.spyOn(d.runtime, 'openDocument').mockImplementationOnce(async (...args) => {
    const info = await open(...args)
    // A busy computer: the session's whole expiry passes before the answer leaves.
    for (const end = Date.now() + EXPIRY_MS + 50; Date.now() < end;);
    return info
  })
  expect(await d.cli('cp', 'research', 'vfs:a.md', 'docker-box:')).toMatchObject({ code: 0, err: '' })
  expect(received).toHaveLength(1)
})

describe.each(['is closed by the client that had it open', 'stops'])('an agent that %s right after the command looked it up', (how) => {
  it.each([
    ['cp', ['vfs:a.md', 'docker-box:']],
    ['agent', ['targets=shared']],
    ['tools', ['fs_transfer=off']],
  ])('is still reached by adf compute %s', async (op, args) => {
    const d = await daemon()
    const holder = randomUUID()
    if (how === 'stops') await d.runtime.loadAgent(d.filePath)
    else await d.runtime.openDocument(d.filePath, { holder })
    let gone = false
    const result = await d.cliVia(async (input, init) => {
      const response = await fetch(input, init)
      if (!gone && String(input).includes('inventory=1')) {
        gone = true
        if (how === 'stops') await d.runtime.unloadAgent(d.agentId)
        else await d.runtime.releaseDocument(d.agentId, holder)
        expect(d.runtime.getAgentOrDocument(d.agentId)).toBeUndefined()
      }
      return response
    }, op, 'research', ...args)
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(gone).toBe(true)
    expect(d.runtime.getAgentOrDocument(d.agentId)).toBeUndefined()
  })
})

it.each([['running', 0, ''], ['closed', 1, 'Open and unlock this agent in Studio first.']] as const)('a %s agent without its file password: exit code %i', async (state, code, message) => {
  const d = await daemon()
  if (state === 'running') await d.runtime.loadAgent(d.filePath)
  const result = await d.cliVia(async (input, init) => {
    const response = await fetch(input, init)
    if (!String(input).endsWith('/documents')) return response
    return new Response(JSON.stringify({ ...await response.json(), needsPassword: true }), { status: response.status, headers: response.headers })
  }, 'cp', 'research', 'vfs:a.md', 'docker-box:')
  expect(result).toMatchObject({ code, err: expect.stringContaining(message) })
  expect(received).toHaveLength(code === 0 ? 1 : 0)
})

it('an agent stopped during its copy keeps the file open until the copy ends', async () => {
  slowCopy()
  const d = await daemon()
  await d.runtime.loadAgent(d.filePath)
  const run = d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')
  await until(() => finishCopy !== null, 'the copy to start')
  await d.runtime.unloadAgent(d.agentId)
  finishCopy!()
  expect(await run).toMatchObject({ code: 0, err: '' })
  expect(d.runtime.getAgentOrDocument(d.agentId)).toBeUndefined()
  expect(d.read('b.md')).toBe('from the box')
})

describe('ending a copy early', () => {
  /** The route alone, for a client that can hang up. */
  const post = (d: Awaited<ReturnType<typeof daemon>>, body: object = { from: 'docker-box', to: 'vfs', path: 'out.txt', save_as: 'b.md' }) => {
    const request = httpRequest({ host: '127.0.0.1', port: d.port, method: 'POST', path: `/agents/${d.agentId}/compute/transfer`, headers: { 'content-type': 'application/json' } })
    request.on('error', () => {})
    request.end(JSON.stringify(body))
    return request
  }

  it('answers at once, and stops the copy when the client hangs up', async () => {
    const signals = slowCopy()
    const d = await daemon()
    await d.runtime.loadAgent(d.filePath)
    const request = post(d)
    // Headers before the result: no client gives up on them during a long copy.
    const status = await new Promise(resolve => request.on('response', response => { response.on('error', () => {}); resolve(response.statusCode) }))
    expect(status).toBe(200)
    await until(() => signals.length === 1, 'the copy to start')
    expect(signals[0].aborted).toBe(false)
    request.destroy()
    await until(() => signals[0].aborted, 'the copy to stop')
    await until(() => d.runtime.documentHolders(d.agentId).length === 0, 'the file to be let go')
    expect(d.runtime.getAgentWorkspace(d.agentId)?.workspace.readFile('b.md')).toBeNull()
  })

  it.each([['shared', 'vfs', 'out.txt'], ['vfs', 'shared', 'a.md']])('ends the podman cp from %s to %s when the client hangs up, and lets the file go', async (from, to, path) => {
    const d = await daemon()
    const pidFile = join(d.dir, 'pid')
    /** node in place of podman: `cp` writes its process ID and hangs, everything else succeeds. */
    class HangingPodman extends PodmanService {
      override async findPodman(): Promise<string> { return process.execPath }
      override async ensureRunning(): Promise<void> {}
      protected override exec0(cmd: string, args: string[], timeout?: number, signal?: AbortSignal) {
        const script = args[0] === 'cp' ? `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)` : '0'
        return super.exec0(cmd, ['-e', script], timeout, signal)
      }
    }
    const podman = new HangingPodman({ networks: new AgentNetworks() })
    d.podman.copyToContainer.mockImplementation(podman.copyToContainer.bind(podman) as never)
    d.podman.copyFromContainer.mockImplementation(podman.copyFromContainer.bind(podman) as never)
    await d.runtime.openDocument(d.filePath, { holder: randomUUID() })
    const request = post(d, { from, to, path, save_as: 'b.md' })
    const pid = () => { try { return Number(readFileSync(pidFile, 'utf8')) } catch { return 0 } }
    const running = () => { try { process.kill(pid(), 0); return true } catch { return false } }
    await until(() => pid() > 0, 'podman cp to start')
    expect(d.runtime.documentHolders(d.agentId)).toHaveLength(2)
    expect(await processAgentLeases().isHeld(d.filePath)).toBe(true)
    request.destroy()
    await until(() => !running(), 'podman cp to end')
    await until(() => d.runtime.documentHolders(d.agentId).length === 1, 'the file to be let go')
    await vi.waitFor(async () => expect(await processAgentLeases().isHeld(d.filePath)).toBe(false))
    expect(d.read('b.md')).toBeNull()
  })

  it('starts no copy for a client that left before it could, and does not hold up the shutdown', async () => {
    const signals = slowCopy()
    const d = await daemon()
    await d.runtime.openDocument(d.filePath, { holder: randomUUID() })
    // The guard's lease check is what the request waits for.
    const leases = processAgentLeases()
    let pass: (() => void) | null = null
    vi.spyOn(leases, 'isHeld').mockImplementationOnce(() => new Promise(resolve => { pass = () => resolve(true) }))
    const request = post(d)
    await until(() => pass !== null, 'the guard')
    request.destroy()
    await new Promise(r => setTimeout(r, 100))
    pass!()
    await new Promise(r => setTimeout(r, 100))
    expect(signals).toHaveLength(0)
    const before = Date.now()
    await d.server.close()
    expect(Date.now() - before).toBeLessThan(2_000)
  })

  it('the daemon’s shutdown does not wait for a copy', async () => {
    const signals = slowCopy()
    const d = await daemon()
    await d.runtime.loadAgent(d.filePath)
    const run = d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')
    await until(() => signals.length === 1, 'the copy to start')
    await d.server.close()
    await until(() => signals[0].aborted, 'the copy to stop')
    expect(await run).toMatchObject({ code: 1, err: 'The copy did not finish: the daemon is shutting down.\n' })
  })
})

describe('when the agent’s file goes away during a copy', () => {
  const during = async (change: (d: Awaited<ReturnType<typeof daemon>>) => unknown) => {
    slowCopy()
    const d = await daemon()
    const run = d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')
    await until(() => finishCopy !== null, 'the copy to start')
    await change(d)
    finishCopy!()
    return { d, result: await run }
  }

  it('says that it was moved', async () => {
    const { d, result } = await during(d => d.runtime.withDocumentMoved(d.filePath, async () => {
      renameSync(d.filePath, d.filePath + '.moved.adf')
      return { value: null, movedTo: d.filePath + '.moved.adf' }
    }))
    expect(result).toEqual({ code: 1, out: '', err: 'The copy did not finish: the agent’s file was moved.\n' })
    expect(d.runtime.documentHolders(d.agentId)).toEqual([])
  })

  it('says that it was deleted, and does not bring it back', async () => {
    const { d, result } = await during(d => { d.runtime.closeDocument(d.filePath); rmSync(d.filePath) })
    expect(result).toEqual({ code: 1, out: '', err: 'The copy did not finish: the agent’s file was deleted.\n' })
    expect(() => readFileSync(d.filePath)).toThrow('ENOENT')
  })

  it('says that ADF is shutting down', async () => {
    const { result } = await during(d => d.runtime.shutdownAll())
    expect(result).toEqual({ code: 1, out: '', err: 'The copy did not finish: ADF is shutting down.\n' })
  })
})

describe('the agent’s lease', () => {
  const otherRuntime = () => {
    const other = new AgentLeaseRegistry({ dir: processAgentLeases().dir, kind: 'studio-embedded', settingsPath: join(tmpdir(), 'other-settings.json') })
    cleanups.push(() => other.close())
    return other
  }

  it('is held for the copy, so no other runtime starts the agent meanwhile', async () => {
    slowCopy()
    const d = await daemon()
    const run = d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')
    await until(() => finishCopy !== null, 'the copy to start')
    const other = otherRuntime()
    expect((await other.acquire(d.filePath)).ok).toBe(false)
    finishCopy!()
    expect(await run).toMatchObject({ code: 0, err: '' })
    expect((await other.acquire(d.filePath)).ok).toBe(true)
  })

  it('stays with an agent that keeps running, and goes when it stopped during the copy', async () => {
    const d = await daemon()
    await d.runtime.loadAgent(d.filePath)
    expect(await d.cli('cp', 'research', 'vfs:a.md', 'docker-box:')).toMatchObject({ code: 0 })
    expect(await processAgentLeases().isHeld(d.filePath)).toBe(true)
    slowCopy()
    const run = d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')
    await until(() => finishCopy !== null, 'the copy to start')
    await d.runtime.unloadAgent(d.agentId)
    expect(await processAgentLeases().isHeld(d.filePath)).toBe(true)
    finishCopy!()
    expect(await run).toMatchObject({ code: 0, err: '' })
    expect(await processAgentLeases().isHeld(d.filePath)).toBe(false)
  })

  it('held by another runtime refuses the copy', async () => {
    const d = await daemon()
    await otherRuntime().acquire(d.filePath)
    expect(await d.cli('cp', 'research', 'docker-box:out.txt', 'vfs:b.md')).toMatchObject({ code: 1, err: expect.stringContaining('already running in another ADF Studio') })
    expect(external.copyFrom).not.toHaveBeenCalled()
  })
})
