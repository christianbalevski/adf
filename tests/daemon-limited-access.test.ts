/**
 * Limited access of an agent file: given with the accept of its review or
 * later, whole or not at all, and kept by everything the agent itself can do.
 * An agent accepted as it is keeps what its file says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { AdfCallHandler } from '../src/main/runtime/adf-call-handler'
import type { AgentExecutor } from '../src/main/runtime/agent-executor'
import { withAuthorization } from '../src/main/runtime/authorization-context'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { setWorkspaceIdentityHooks } from '../src/main/runtime/identity-provisioner'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentNetworks } from '../src/main/services/agent-network'
import { KeychainSecretBackend } from '../src/main/services/owner-secret-store'
import { CreateAdfTool } from '../src/main/tools/built-in/sys-create-adf.tool'
import { SysUpdateConfigTool } from '../src/main/tools/built-in/sys-update-config.tool'
import type { AgentConfig, LoopConfig } from '../src/shared/types/adf-v02.types'
import type { AgentConfigSummary } from '../src/shared/types/ipc.types'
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

interface Body { filePath: string; code?: string; error?: string; reviewed: boolean; changes: string[]; limitedAccess?: { changes: string[] }; summary: AgentConfigSummary & { digest?: string } }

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
      expect(body.limitedAccess).toBeUndefined()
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
    expect(body.limitedAccess!.changes).toEqual(shown)
    const after = state(filePath)
    expect(after).toMatchObject(LIMITED)
    expectLimited(after.config)
    if (opened) expectLimited(runtime.getAgentWorkspace(opened.agentId)!.workspace.getAgentConfig())
    expect((await review(filePath))).toMatchObject({ reviewed: true, summary: { authorizedFiles: [], limitedAccess: { changes: [] } } })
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

describe('an agent that is accepted already', () => {
  it.each([false, true])('gets limited access when it does not run (open document: %s)', async (open) => {
    const { runtime, call, accept } = await makeDaemon()
    const filePath = file('agent-1')
    expect(await call('POST', '/agents/limit-access', { filePath })).toMatchObject({ status: 409, body: { code: 'review_required' } })
    await accept(filePath)
    const opened = open ? await runtime.openDocument(filePath, { holder: HOLDER }) : null
    const { status, body } = await call('POST', '/agents/limit-access', { filePath })
    expect(status).toBe(200)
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
    const filePath = file('agent-1')
    expect((await cli('limit-access', filePath)).out).toContain('not reviewed yet')
    await accept(filePath)
    const shown = await cli('limit-access', 'agent-1')
    expect(shown.code).toBe(1)
    expect(shown.out).toContain('Code no longer authorized: lib/job.ts')
    expect(state(filePath).authorized).toEqual(['lib/job.ts'])
    expect(await cli('limit-access', 'agent-1', '--yes')).toMatchObject({ code: 0 })
    expect(state(filePath)).toMatchObject(LIMITED)
    expect((await cli('limit-access', 'agent-1')).out).toContain('Nothing to change')
    expect((await cli('limit-access', 'nobody')).out).toContain('Unknown agent')
  })
})
