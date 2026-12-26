/**
 * Limited access of an agent file: given with the accept of its review or
 * later, whole or not at all, and kept by everything the agent itself can do.
 * An agent accepted as it is keeps what its file says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const h = vi.hoisted(() => ({ userDataDir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { deriveLoopConfig } from '../src/main/adf/derive-loop-config'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { runCli, type CliIo } from '../src/main/cli'
import { DaemonAgentFactory } from '../src/main/daemon/daemon-agent-factory'
import { ensureDaemonEncKey } from '../src/main/daemon/daemon-enc-key'
import { DaemonIdentity } from '../src/main/daemon/daemon-identity'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { reviewSummaryFor } from '../src/main/daemon/review-ops'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { AdfCallHandler } from '../src/main/runtime/adf-call-handler'
import type { AgentExecutor } from '../src/main/runtime/agent-executor'
import { withAuthorization } from '../src/main/runtime/authorization-context'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { setWorkspaceIdentityHooks } from '../src/main/runtime/identity-provisioner'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentLeaseRegistry, processAgentLeases } from '../src/main/runtime/agent-lease'
import { AgentNetworks } from '../src/main/services/agent-network'
import { KeychainSecretBackend } from '../src/main/services/owner-secret-store'
import { CreateAdfTool } from '../src/main/tools/built-in/sys-create-adf.tool'
import { SysUpdateConfigTool } from '../src/main/tools/built-in/sys-update-config.tool'
import type { AgentConfig, LoopConfig, TaskStatus } from '../src/shared/types/adf-v02.types'
import type { AgentConfigSummary } from '../src/shared/types/ipc.types'
import { NETWORK_FILE } from '../src/shared/utils/agent-network'
import { restrictedMethods, toolIsRestricted } from '../src/shared/utils/tool-declarations'

const HOLDER = '00000000-0000-4000-8000-000000000001'
let root: string
let dir: string
const closers: Array<() => Promise<unknown> | unknown> = []

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-limited-access-')))
  h.userDataDir = join(root, 'userData')
  dir = join(root, 'agents')
  mkdirSync(h.userDataDir, { recursive: true })
  mkdirSync(dir)
  process.env.ADF_USER_DATA_DIR = h.userDataDir
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    try { await close() } catch { /* best effort */ }
  }
  setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} })
  RuntimeGate._resetForTests()
  clearPeekCache()
  delete process.env.ADF_USER_DATA_DIR
  rmSync(root, { recursive: true, force: true })
})

interface Body { filePath: string; code?: string; error?: string; reviewed: boolean; changes: string[]; accessLimited?: { changes: string[] }; summary: AgentConfigSummary & { digest?: string } }

function fakeKeychain() {
  const store = new Map<string, string>()
  class Entry {
    constructor(private service: string, private account: string) {}
    getPassword() { return store.get(`${this.service}/${this.account}`) ?? null }
    setPassword(p: string) { store.set(`${this.service}/${this.account}`, p) }
    deleteCredential() { return store.delete(`${this.service}/${this.account}`) }
  }
  return new KeychainSecretBackend(Entry)
}

async function makeDaemon() {
  const settingsPath = join(h.userDataDir, 'adf-settings.json')
  const settings = new FileSettingsStore(settingsPath)
  settings.set('providerChecksEnabled', false)
  settings.set('trackedDirectories', [dir])
  const identity = new DaemonIdentity({ settings, settingsPath, encKey: ensureDaemonEncKey(h.userDataDir), backend: fakeKeychain() })
  setWorkspaceIdentityHooks(identity.workspaceHooks())
  const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, providerFactory: () => new MockLLMProvider() })
  const server = createDaemonHttpApi(runtime, { settingsStore: settings, identity, agentFactory: new DaemonAgentFactory({ settings, identity, runtime }) })
  closers.push(() => server.close())
  closers.push(async () => {
    for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' })
    for (const d of runtime.listOpenDocuments()) runtime.closeDocument(d.filePath, 'released')
  })
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await server.inject({ method, url, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) })
    return { status: res.statusCode, body: res.json() as Body }
  }
  expect((await call('POST', '/identity/create', {})).status).toBeLessThan(300)
  const review = async (filePath: string) => (await call('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`)).body
  const accept = async (filePath: string, more: Record<string, unknown> = {}) =>
    call('POST', '/agents/review/accept', { filePath, digest: (await review(filePath)).summary.digest, claim: true, ...more })
  /** The CLI on this daemon. */
  const cli = async (...args: string[]) => {
    let out = ''
    const io: CliIo = {
      stdout: (t) => { out += t }, stderr: (t) => { out += t }, env: {},
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const { pathname, search } = new URL(String(url))
        const res = await server.inject({ method: (init?.method ?? 'GET') as 'GET', url: pathname + search, headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) })
        return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    } as CliIo
    const code = await runCli(['--url', 'http://127.0.0.1:7999', ...args], io)
    return { code, out }
  }
  return { settings, identity, runtime, call, review, accept, cli }
}

const OPEN = (name: string) => ({ name, enabled: true, visible: true, restricted: false })

/** An agent from elsewhere that has everything limited access is about. */
function file(name: string, config: Partial<AgentConfig> = {}): string {
  const filePath = join(dir, `${name}.adf`)
  const ws = AdfWorkspace.create(filePath, { name })
  try {
    const now = ws.getAgentConfig()
    ws.setAgentConfig({
      ...now,
      tools: [...now.tools.filter(t => !['compute_exec', 'msg_send', 'sys_update_config', 'sys_create_adf'].includes(t.name)), ...['compute_exec', 'msg_send', 'sys_update_config', 'sys_create_adf', 'mcp_box_run'].map(OPEN)],
      mcp: { servers: [{ name: 'box', transport: 'stdio', command: 'x', run_location: 'host' }], new_tools_restricted: false },
      compute: { ...now.compute, enabled: true, host_access: true } as AgentConfig['compute'],
      ...config,
    })
    ws.generateIdentityKeys(null)
    ws.writeFile('lib/job.ts', 'export {}')
    ws.writeFile('lib/plain.ts', 'export {}')
    ws.setFileAuthorized('lib/job.ts', true)
    ws.insertTask('t-1', 'compute_exec', '{}', undefined, false, true)
    ws.updateTaskStatus('t-1', 'pending_approval')
  } finally {
    ws.close()
  }
  return filePath
}
function read<T>(filePath: string, fn: (ws: AdfWorkspace) => T): T {
  const ws = AdfWorkspace.open(filePath)
  try { return fn(ws) } finally { ws.close() }
}
const state = (filePath: string) => read(filePath, ws => ({
  did: ws.getDid(), config: ws.getAgentConfig(), authorized: ws.listFiles().filter(f => f.authorized).map(f => f.path), task: ws.getTask('t-1')?.status,
}))
const LIMITED = { authorized: [], task: 'cancelled' }

function expectLimited(config: AgentConfig): void {
  for (const name of ['compute_exec', 'msg_send', 'sys_fetch', 'sys_update_config', 'sys_create_adf', 'mcp_box_run']) expect(toolIsRestricted(name, config), name).toBe(true)
  expect(config.compute?.host_access).toBe(false)
  expect(config.mcp?.servers[0].run_location).not.toBe('host')
}

describe('accepting a review', () => {
  it('shows the authorized code and what limited access changes; writes nothing by showing it', async () => {
    const { review } = await makeDaemon()
    const filePath = file('agent-1')
    const before = state(filePath)
    const { summary } = await review(filePath)
    expect(summary.authorizedFiles).toEqual(['lib/job.ts'])
    expect(summary.limitedAccess!.changes).toEqual(expect.arrayContaining(['Code no longer authorized: lib/job.ts', '1 unfinished tool call in the file cancelled', 'No access to this computer']))
    expect(state(filePath)).toEqual(before)
  })

  it('as it is keeps the code authorizations and the gates of the file', async () => {
    const { accept, review } = await makeDaemon()
    for (const [name, more] of [['agent-1', {}], ['agent-2', { limitAccess: false }]] as const) {
      const filePath = file(name)
      const before = state(filePath)
      const { status, body } = await accept(filePath, more)
      expect(status).toBe(200)
      expect(body.accessLimited).toBeUndefined()
      const after = state(filePath)
      expect(after).toMatchObject({ authorized: ['lib/job.ts'], task: 'pending_approval' })
      expect(after.config.tools).toEqual(before.config.tools)
      expect(after.config.compute).toEqual(before.config.compute)
      expect((await review(filePath)).summary.authorizedFiles).toEqual(['lib/job.ts'])
    }
  })

  it.each([false, true])('with limited access writes all of it with the claim (open document: %s)', async (open) => {
    const { runtime, accept, review } = await makeDaemon()
    const filePath = file('agent-1')
    const opened = open ? await runtime.openDocument(filePath, { holder: HOLDER }) : null
    const shown = (await review(filePath)).summary.limitedAccess!.changes
    const { status, body } = await accept(filePath, { limitAccess: true })
    expect(status).toBe(200)
    expect(body.accessLimited!.changes).toEqual(shown)
    const after = state(filePath)
    expect(after).toMatchObject(LIMITED)
    expectLimited(after.config)
    if (opened) expectLimited(runtime.getAgentWorkspace(opened.agentId)!.workspace.getAgentConfig())
    expect((await review(filePath))).toMatchObject({ reviewed: true, summary: { authorizedFiles: [], limitedAccess: { changes: [], remaining: [] } } })
    if (opened) expectLimited(runtime.getAgentConfig(opened.agentId).config)
  })

  it.each([false, true])('changes nothing when the claim or the change fails (open document: %s)', async (open) => {
    const { settings, identity, runtime, accept, review } = await makeDaemon()
    const filePath = file('agent-1')
    if (open) await runtime.openDocument(filePath, { holder: HOLDER })
    const before = state(filePath)
    const fail = () => { throw new Error('disk full') }
    for (const failing of [
      vi.spyOn(identity.service as unknown as { adoptCredentialsEnvelope: () => void }, 'adoptCredentialsEnvelope').mockImplementationOnce(fail),
      vi.spyOn(AdfWorkspace.prototype, 'updateTaskStatus').mockImplementationOnce(fail),
    ]) {
      expect((await accept(filePath, { limitAccess: true })).status).toBe(500)
      failing.mockRestore()
      expect(state(filePath)).toEqual(before)
      expect(settings.get('reviewedAgents') ?? []).toEqual([])
      expect((await review(filePath)).reviewed).toBe(false)
    }
    expect((await accept(filePath, { limitAccess: true })).status).toBe(200)
    expect(state(filePath)).toMatchObject(LIMITED)
  })

  it('refuses a value that is no boolean, and an answer to an older review', async () => {
    const { call, review, accept } = await makeDaemon()
    const filePath = file('agent-1')
    expect((await accept(filePath, { limitAccess: 'yes' })).status).toBe(400)
    const { digest } = (await review(filePath)).summary
    read(filePath, ws => ws.setFileAuthorized('lib/plain.ts', true))
    expect(await call('POST', '/agents/review/accept', { filePath, digest, claim: true, limitAccess: true })).toMatchObject({ status: 409, body: { code: 'review_changed' } })
    expect(state(filePath).authorized).toEqual(['lib/job.ts', 'lib/plain.ts'])
  })
})

describe('files of every kind', () => {
  const changesOf = async (daemon: Awaited<ReturnType<typeof makeDaemon>>, filePath: string) => (await daemon.review(filePath)).summary.limitedAccess!

  it('a file with missing and mistyped values has a review, and is accepted either way', async () => {
    const { call, review, accept, cli } = await makeDaemon()
    const odd = {
      tools: [{ enabled: true }, OPEN('msg_send')], mcp: { servers: [{ transport: 'stdio', command: 'x' }] },
      ws_connections: [{ id: 'c', enabled: true }], code_execution: { restricted_methods: { a: 1 } },
    } as unknown as Partial<AgentConfig>
    for (const limitAccess of [false, true]) {
      const filePath = file(`agent-${limitAccess}`, odd)
      expect((await call('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`)).status).toBe(200)
      expect((await cli('review', filePath)).out).toMatch(/MCP servers: unnamed [^]*WebSocket connections: no address/)
      expect((await accept(filePath, { limitAccess })).status).toBe(200)
      expect((await review(filePath)).reviewed).toBe(true)
      expect(toolIsRestricted('msg_send', state(filePath).config)).toBe(limitAccess)
    }
  })

  it('cancels each unfinished call and no finished one', async () => {
    const { accept } = await makeDaemon()
    const filePath = file('agent-1')
    const states: TaskStatus[] = ['pending', 'pending_approval', 'running', 'completed', 'failed', 'denied']
    read(filePath, ws => { for (const status of states) { ws.insertTask(status, 'sys_fetch', '{}'); ws.updateTaskStatus(status, status) } })
    const { body } = await accept(filePath, { limitAccess: true })
    expect(body.accessLimited!.changes).toContain('4 unfinished tool calls in the file cancelled')
    expect(read(filePath, ws => states.map(status => ws.getTask(status)?.status))).toEqual(['cancelled', 'cancelled', 'cancelled', 'completed', 'failed', 'denied'])
  })

  it('knows the servers of the settings, the network limit and the own container of the agent', async () => {
    const daemon = await makeDaemon()
    daemon.settings.set('mcpServers', [{ id: 'r-1', name: 'box', type: 'custom', command: 'x', args: [], env: [] }])
    const servers = ['box', 'other'].map(name => ({ name, transport: 'stdio' as const, command: 'x', run_location: 'host' as const }))
    const mcp = { servers: [...servers, { name: 'web', transport: 'http' as const, url: 'http://127.0.0.1:9/?key=abc' }] }
    const shared = file('agent-1', { mcp, compute: { enabled: false } as AgentConfig['compute'] })
    const shown = await changesOf(daemon, shared)
    expect(shown.changes).toContain('Always run in a container, not on this computer: MCP server other')
    expect(shown.changes).toContain('If you remove it from Settings, run in a container: MCP server box')
    expect(shown.remaining).toEqual(['Still connects at each start: MCP server web ("http://127.0.0.1:9/ (the rest is hidden)")'])
    const own = file('agent-2', { mcp })
    const limited = file('agent-3', { mcp, compute: { enabled: false } as AgentConfig['compute'] })
    read(limited, ws => ws.getDatabase().writeFile(NETWORK_FILE, Buffer.from('{"mode":"offline"}'), 'application/json', 'read_only'))
    expect((await changesOf(daemon, limited)).remaining).toEqual(['Without the network limit, Settings > Compute decides where MCP servers box, other run'])
    const placed = []
    for (const filePath of [shared, own, limited]) {
      await daemon.accept(filePath, { limitAccess: true })
      placed.push(state(filePath).config.mcp!.servers.slice(0, 2).map(s => s.run_location))
    }
    expect(placed).toEqual([['shared', 'shared'], [undefined, undefined], [undefined, undefined]])
  })

  it('leaves the web pages, API routes and autostart of the agent as they are', async () => {
    const { accept } = await makeDaemon()
    const serving = { public: { enabled: true, index: 'index.html' }, shared: { enabled: true, patterns: ['a/*'] }, api: [{ method: 'GET' as const, path: '/a', lambda: 'lib/plain.ts:a' }] } as AgentConfig['serving']
    const filePath = file('agent-1', { serving, autostart: true })
    const before = state(filePath).config
    await accept(filePath, { limitAccess: true })
    expect(state(filePath).config).toMatchObject({ serving: before.serving, autostart: true })
  })

  it('a template has neither in its review', async () => {
    const { settings } = await makeDaemon()
    const filePath = file('agent-1')
    const ws = AdfWorkspace.open(filePath)
    try {
      const summary = await reviewSummaryFor(ws, filePath, { networks: new AgentNetworks(), settings }, { relocatable: false, reviewed: false })
      expect(summary.name).toBe('agent-1')
      expect(summary).not.toHaveProperty('limitedAccess')
      expect(summary).not.toHaveProperty('authorizedFiles')
    } finally { ws.close() }
  })
})

/** Holds the next load of an agent after its review gate, until `go`. */
function holdLoad(runtime: RuntimeService): { go: () => void } {
  let go!: () => void
  const held = new Promise<void>(resolve => { go = resolve })
  const target = runtime as unknown as { openAndRegister(...args: unknown[]): Promise<unknown> }
  const load = target.openAndRegister.bind(runtime)
  vi.spyOn(target, 'openAndRegister').mockImplementationOnce(async (...args) => { const loaded = await load(...args); await held; return loaded })
  return { go }
}
const RUNS = { mcp: { servers: [] }, compute: undefined } satisfies Partial<AgentConfig>

describe('limited access and an agent that runs or starts', () => {
  const CALLS = [['with the accept', false], ['of an accepted agent', true]] as const

  it.each(CALLS)('waits for a start, then refuses, and changes nothing: %s', async (_what, accepted) => {
    const { runtime, call, accept, review } = await makeDaemon()
    const filePath = file('agent-1', RUNS)
    if (accepted) await accept(filePath)
    const { digest } = (await review(filePath)).summary
    const { go } = holdLoad(runtime)
    const loading = runtime.loadAgent(filePath, { enforceReviewGate: false })
    let answered = false
    const limiting = (accepted ? call('POST', '/agents/limit-access', { filePath }) : call('POST', '/agents/review/accept', { filePath, digest, claim: true, limitAccess: true })).finally(() => { answered = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(answered).toBe(false)
    go()
    await loading
    expect(await limiting).toMatchObject({ status: 409, body: { code: 'agent_running' } })
    const after = state(filePath)
    expect(after.authorized).toEqual(['lib/job.ts'])
    expect(toolIsRestricted('msg_send', after.config)).toBe(false)
  })

  it.each(CALLS)('says that it still starts when the wait is over, or another start began: %s', async (_what, accepted) => {
    const { runtime, call, accept } = await makeDaemon()
    const filePath = file('agent-1')
    if (accepted) await accept(filePath)
    const limit = () => (accepted ? call('POST', '/agents/limit-access', { filePath }) : accept(filePath, { limitAccess: true }))
    vi.spyOn(runtime, 'waitForLoad').mockResolvedValueOnce(false)
    expect(await limit()).toMatchObject({ status: 409, body: { code: 'agent_starting' } })
    vi.spyOn(runtime, 'isLoading').mockReturnValueOnce(true)
    expect(await limit()).toMatchObject({ status: 409, body: { code: 'agent_starting' } })
    expect(state(filePath).authorized).toEqual(['lib/job.ts'])
    expect((await limit()).status).toBe(200)
  })

  it('an accept without it waits for no start', async () => {
    const { runtime, accept } = await makeDaemon()
    const wait = vi.spyOn(runtime, 'waitForLoad')
    expect((await accept(file('agent-1'))).status).toBe(200)
    expect(wait).not.toHaveBeenCalled()
  })

  it('the review of a running agent stays the same while its calls come and go, and names its authorized code', async () => {
    const { runtime, review } = await makeDaemon()
    const filePath = file('agent-1', RUNS)
    const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: false })
    const { workspace } = runtime.getAgentWorkspace(id)!
    const shown = (await review(filePath)).summary
    workspace.insertTask('t-2', 'sys_fetch', '{}')
    const later = (await review(filePath)).summary
    expect(later.limitedAccess).not.toEqual(shown.limitedAccess)
    expect(later.digest).toBe(shown.digest)
    workspace.setFileAuthorized('lib/plain.ts', true)
    expect((await review(filePath)).summary.digest).not.toBe(shown.digest)
  })

  it.each(CALLS)('is refused while another runtime runs the file: %s', async (_what, accepted) => {
    const { call, accept } = await makeDaemon()
    const filePath = file('agent-1')
    if (accepted) await accept(filePath)
    const other = new AgentLeaseRegistry({ dir: processAgentLeases().dir, kind: 'studio-embedded', settingsPath: join(dir, 'other-settings.json') })
    closers.push(() => other.close())
    expect((await other.acquire(filePath, { agentId: state(filePath).config.id })).ok).toBe(true)
    expect(accepted ? await call('POST', '/agents/limit-access', { filePath }) : await accept(filePath, { limitAccess: true })).toMatchObject({ status: 409, body: { code: 'agent_leased' } })
    expect(state(filePath).authorized).toEqual(['lib/job.ts'])
  })
})

describe('an agent that is accepted already', () => {
  it.each([false, true])('writes nothing when nothing is left to change (open document: %s)', async (open) => {
    const { runtime, call, accept } = await makeDaemon()
    const filePath = file('agent-1')
    await accept(filePath, { limitAccess: true })
    if (open) await runtime.openDocument(filePath, { holder: HOLDER })
    const write = vi.spyOn(AdfWorkspace.prototype, 'setAgentConfig')
    const change = vi.spyOn(runtime, 'setAgentConfig')
    expect(await call('POST', '/agents/limit-access', { filePath })).toMatchObject({ status: 200, body: { changes: [] } })
    expect([write.mock.calls.length, change.mock.calls.length]).toEqual([0, 0])
    write.mockRestore()
  })

  it('still locks the fields of an accept that has nothing to limit', async () => {
    const { settings, accept } = await makeDaemon()
    const filePath = file('agent-1')
    await accept(filePath, { limitAccess: true })
    settings.set('reviewedAgents', {})
    read(filePath, ws => ws.setAgentConfig({ ...ws.getAgentConfig(), locked_fields: [] }))
    const { body } = await accept(filePath, { limitAccess: true })
    expect(body.accessLimited).toEqual({ changes: [] })
    expect(state(filePath).config.locked_fields).toContain('compute')
  })

  it.each([false, true])('gets limited access when it does not run (open document: %s)', async (open) => {
    const { runtime, call, accept } = await makeDaemon()
    const filePath = file('agent-1')
    expect(await call('POST', '/agents/limit-access', { filePath })).toMatchObject({ status: 409, body: { code: 'review_required' } })
    await accept(filePath)
    const opened = open ? await runtime.openDocument(filePath, { holder: HOLDER }) : null
    // What shows an open document hears of the change through the runtime.
    const change = vi.spyOn(runtime, 'setAgentConfig')
    const { status, body } = await call('POST', '/agents/limit-access', { filePath })
    expect(status).toBe(200)
    expect(change).toHaveBeenCalledTimes(open ? 1 : 0)
    expect(body.changes).toContain('Code no longer authorized: lib/job.ts')
    const after = state(filePath)
    expect(after).toMatchObject(LIMITED)
    expectLimited(after.config)
    if (opened) expectLimited(runtime.getAgentWorkspace(opened.agentId)!.workspace.getAgentConfig())
    expect((await call('POST', '/agents/limit-access', { filePath })).body.changes).toEqual([])
  })

  it('must be stopped first', async () => {
    const { runtime, call, accept } = await makeDaemon()
    const filePath = file('agent-1', { mcp: { servers: [] }, compute: undefined })
    await accept(filePath)
    const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: true })
    expect(await call('POST', '/agents/limit-access', { filePath })).toMatchObject({ status: 409, body: { code: 'agent_running' } })
    expect(runtime.getAgentWorkspace(id)!.workspace.listFiles().find(f => f.path === 'lib/job.ts')?.authorized).toBe(true)
    await runtime.unloadAgent(id, { mode: 'immediate' })
    expect((await call('POST', '/agents/limit-access', { filePath })).status).toBe(200)
  })

  it('a file put in its place is not the accepted agent', async () => {
    const { call, review, accept } = await makeDaemon()
    const filePath = file('agent-1')
    await accept(filePath, { limitAccess: true })
    copyFileSync(file('agent-2'), filePath)
    expect((await review(filePath))).toMatchObject({ reviewed: false, summary: { authorizedFiles: ['lib/job.ts'] } })
    expect((await call('POST', '/agents/load', { filePath, requireReview: true })).status).toBe(403)
  })
})

describe('what the agent does itself loosens nothing', () => {
  async function limited(config: Partial<AgentConfig> = {}) {
    const daemon = await makeDaemon()
    const filePath = file('agent-1', config)
    expect((await daemon.accept(filePath, { limitAccess: true })).status).toBe(200)
    return { ...daemon, filePath }
  }

  it('through sys_update_config, also when the owner approves the call', async () => {
    const { filePath } = await limited()
    const ws = AdfWorkspace.open(filePath)
    try {
      const tool = new SysUpdateConfigTool(new AgentNetworks())
      for (const input of [
        { path: 'tools.msg_send.restricted', value: false },
        { path: 'tools.sys_update_config', value: { ...OPEN('sys_update_config') } },
        { path: 'tools', value: [OPEN('msg_send')] },
        { path: 'code_execution.restricted_methods', value: [] },
        { path: 'compute.host_access', value: true },
        { path: 'security.allow_local_fetch', value: true },
        { path: 'mcp.servers', value: [{ name: 'box', transport: 'stdio', command: 'x', run_location: 'host' }] },
      ]) await tool.execute(input, ws)
      const config = ws.getAgentConfig()
      expectLimited(config)
      expect(restrictedMethods(config)).toContain('task_resolve')
      expect(config.security?.allow_local_fetch).not.toBe(true)
    } finally { ws.close() }
  })

  it('from code: writing a file authorizes nothing, and a gated tool is refused', async () => {
    const { filePath } = await limited()
    const ws = AdfWorkspace.open(filePath)
    try {
      ws.writeFile('lib/job.ts', 'export const x = 1')
      ws.writeFile('lib/new.ts', 'export {}')
      expect(ws.listFiles().filter(f => f.authorized)).toEqual([])
      const ran: string[] = []
      const handler = new AdfCallHandler({ networks: new AgentNetworks(), toolRegistry: { get: (name: string) => ({ name }), executeTool: async (name: string) => { ran.push(name); return { content: '', isError: false } } } as never, workspace: ws, config: ws.getAgentConfig(), provider: {} as never })
      for (const name of ['msg_send', 'sys_fetch', 'compute_exec', 'sys_update_config', 'mcp_box_run']) {
        expect((await withAuthorization(false, () => handler.handleCall(name, {}))).errorCode, name).toBeTruthy()
      }
      expect((await withAuthorization(false, () => handler.handleCall('task_resolve', { task_id: 't-1', action: 'approve' }))).errorCode).toBeTruthy()
      expect(ran).toEqual([])
    } finally { ws.close() }
  })

  it('through a side loop', async () => {
    const { filePath } = await limited()
    const { config } = state(filePath)
    const loop = deriveLoopConfig(config, { name: 'side', enabled: true, tools: ['msg_send', 'compute_exec', 'mcp_box_run'] } as LoopConfig)
    for (const name of ['msg_send', 'compute_exec', 'mcp_box_run']) expect(toolIsRestricted(name, loop), name).toBe(true)
    expect(loop.compute?.host_access).toBe(false)
  })

  it('through an agent it creates', async () => {
    const { filePath } = await limited()
    const ws = AdfWorkspace.open(filePath)
    try {
      const made = await new CreateAdfTool(new AgentNetworks()).execute({
        name: 'child', tools: ['msg_send', 'compute_exec', 'sys_update_config', 'mcp_box_run'].map(OPEN), code_execution: { restricted_methods: [] },
        files: [{ parent_path: 'lib/plain.ts', child_path: 'lib/x.ts' }],
      }, ws)
      expect(made.isError, made.content).toBe(false)
    } finally { ws.close() }
    const child = read(join(dir, 'child.adf'), c => ({ config: c.getAgentConfig(), authorized: c.listFiles().filter(f => f.authorized) }))
    for (const name of ['msg_send', 'compute_exec', 'sys_update_config', 'sys_fetch', 'mcp_box_run']) expect(toolIsRestricted(name, child.config), name).toBe(true)
    expect(restrictedMethods(child.config)).toContain('task_resolve')
    expect(child.config.compute?.host_access).not.toBe(true)
    expect(child.authorized).toEqual([])
  })

  it('by a start: the file reads the same after a load, a reload and a second open', async () => {
    const { runtime, filePath } = await limited({ mcp: { servers: [] }, compute: undefined })
    const before = state(filePath)
    for (let i = 0; i < 2; i++) {
      const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: true })
      const { config } = runtime.getAgentConfig(id)
      for (const name of ['msg_send', 'compute_exec', 'sys_update_config']) expect(toolIsRestricted(name, config), name).toBe(true)
      await runtime.unloadAgent(id, { mode: 'immediate' })
    }
    const after = state(filePath)
    expect(after).toMatchObject(LIMITED)
    expect(after.config.tools).toEqual(before.config.tools)
  })

  it('one approval of a config change does not approve the next ones', async () => {
    const { runtime, call, filePath } = await limited({ mcp: { servers: [] }, compute: undefined })
    const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: true })
    const { agent } = (runtime as unknown as { requireAgent(id: string): { agent: { executor: AgentExecutor } } }).requireAgent(id)
    void agent.executor.requestHilApproval('sys_update_config', { path: 'description', value: 'x' })
    const taskId = agent.executor.getPendingApprovals()[0].requestId
    await expect(runtime.alwaysApproveAgentTask(id, taskId)).rejects.toThrow()
    expect(toolIsRestricted('sys_update_config', runtime.getAgentConfig(id).config)).toBe(true)
    expect((await call('POST', `/agents/${id}/tasks/${taskId}/resolve`, { action: 'deny' })).status).toBe(200)
  })
})

describe('adf review and adf limit-access', () => {
  it('shows the review and both ways to accept it, suggesting limited access for the agent of someone else', async () => {
    const { cli } = await makeDaemon()
    const filePath = file('agent-1')
    const { code, out } = await cli('review', filePath)
    expect(code).toBe(1)
    expect(out).toContain('Authorized code: lib/job.ts')
    expect(out).toContain('Code in this file can use tools without asking you, including the ones that need your approval. Limited access removes this authorization')
    expect(out).toContain('Limited access changes:')
    expect(out).toMatch(/With limited access: .*--limited {2}\(suggested/)
    expect(out).toMatch(/As it is: .*--as-is/)
    expect(state(filePath).authorized).toEqual(['lib/job.ts'])
  })

  it('accepts what it showed, one way or the other', async () => {
    const { cli, review } = await makeDaemon()
    for (const [name, flag, authorized] of [['agent-1', '--limited', []], ['agent-2', '--as-is', ['lib/job.ts']]] as const) {
      const filePath = file(name)
      const revision = (await review(filePath)).summary.digest!
      expect((await cli('review', filePath, 'accept', revision)).out).toContain('--limited (with limited access) or --as-is')
      expect((await cli('review', filePath, 'accept', 'older', flag)).code).toBe(1)
      expect((await review(filePath)).reviewed).toBe(false)
      expect(await cli('review', filePath, 'accept', revision, flag)).toMatchObject({ code: 0 })
      expect((await review(filePath)).reviewed).toBe(true)
      expect(state(filePath).authorized).toEqual(authorized)
    }
  })

  it('limits an accepted agent by name, after it showed the changes', async () => {
    const { cli, accept } = await makeDaemon()
    const remaining = 'Still connects at each start: MCP server web (http://127.0.0.1:9/)'
    const filePath = file('agent-1', { mcp: { servers: [{ name: 'web', transport: 'http', url: 'http://127.0.0.1:9/' }] } })
    expect((await cli('limit-access', filePath)).out).toContain('not reviewed yet')
    await accept(filePath)
    const shown = await cli('limit-access', 'agent-1')
    expect(shown.code).toBe(1)
    expect(shown.out).toContain('Code no longer authorized: lib/job.ts')
    expect(shown.out).toContain('You can change each one later in ADF Studio or with PUT /agents/:id/config.')
    expect(state(filePath).authorized).toEqual(['lib/job.ts'])
    expect(await cli('limit-access', 'agent-1', '--yes')).toMatchObject({ code: 0, out: expect.stringContaining(remaining) })
    expect(state(filePath)).toMatchObject(LIMITED)
    expect((await cli('limit-access', 'agent-1')).out).toContain(remaining)
    expect((await cli('limit-access', 'nobody')).out).toMatch(/Unknown agent.*name its file with the full path/)
  })

  it('finds an agent by name or id also before its review', async () => {
    const { cli } = await makeDaemon()
    const { id } = state(file('agent-1')).config
    for (const wanted of ['agent-1', id, relative(process.cwd(), join(dir, 'agent-1.adf'))]) expect((await cli('review', wanted)).out).toContain('Authorized code: lib/job.ts')
  })

  it('never guesses between two files', async () => {
    const { cli } = await makeDaemon()
    const filePath = file('agent-1')
    copyFileSync(filePath, join(dir, 'copy.adf'))
    const { code, out } = await cli('review', 'agent-1')
    expect(code).toBe(1)
    expect(out).toContain('More than one agent file answers to')
    expect(out).toContain('copy.adf')
  })

  it('names some of many authorized files, and how to see all', async () => {
    const { cli } = await makeDaemon()
    const filePath = file('agent-1')
    read(filePath, ws => { for (let i = 0; i < 12; i++) { ws.writeFile(`lib/more-${i}.ts`, 'export {}'); ws.setFileAuthorized(`lib/more-${i}.ts`, true) } })
    const { out } = await cli('review', filePath)
    expect(out).toMatch(/Authorized code: .* and 3 more\n/)
    expect(out).toContain('All files with authorized code: adf --json review')
    const all = JSON.parse((await cli('--json', 'review', filePath)).out) as { summary: AgentConfigSummary }
    expect(all.summary.authorizedFiles).toHaveLength(13)
  })

  it('says what an older daemon neither shows nor offers', async () => {
    const summary = { name: 'agent-1', description: '', digest: 'd1', identity: { scenario: 'foreign', needsClaim: true }, tools: [], mcpServers: [], triggers: [], messaging: { mode: 'proactive' }, network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] } }
    const run = async (...args: string[]) => {
      let out = ''
      const sent: string[] = []
      const io = {
        stdout: (t: string) => { out += t }, stderr: (t: string) => { out += t }, env: {},
        fetch: async (url: string | URL, init?: RequestInit) => {
          const { searchParams, pathname } = new URL(String(url))
          if (init?.method === 'POST') { sent.push(pathname); return Response.json({}) }
          return searchParams.get('filePath') ? Response.json({ filePath: '/a/agent-1.adf', reviewed: false, summary }) : Response.json({ error: 'filePath is required' }, { status: 400 })
        },
      } as unknown as CliIo
      const code = await runCli(['--url', 'http://127.0.0.1:7999', ...args], io)
      return { code, out, sent }
    }
    const older = 'This runtime is older: it does not show which code is authorized, and it does not offer limited access.'
    const shown = await run('review', '/a/agent-1.adf')
    expect(shown.out).toContain(older)
    expect(shown.out).not.toContain('--limited')
    expect(await run('review', '/a/agent-1.adf', 'accept', 'd1', '--limited')).toMatchObject({ code: 1, out: expect.stringContaining(older), sent: [] })
    expect(await run('review', '/a/agent-1.adf', 'accept', 'd1', '--as-is')).toMatchObject({ code: 0, sent: ['/agents/review/accept'] })
    expect((await run('review', 'agent-1')).out).toContain('It finds a file by its full path only.')
  })
})
