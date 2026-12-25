/** Which agent may use which MCP server of the settings: the routes, `adf mcp-access`, and servers that really run. */
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { runMcpAccess } from '../src/main/cli/mcp-access'
import { AgentNetworks } from '../src/main/services/agent-network'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi, type DaemonHttpApiOptions } from '../src/main/daemon/http-api'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { invalidateAdfFileScans } from '../src/main/utils/adf-file-scan'
import type { AgentConfig, McpServerConfig } from '../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../src/shared/types/ipc.types'
import type { McpAccessRow } from '../src/shared/types/mcp-access.types'

vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => Promise<unknown> | unknown> = []
beforeEach(() => { for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {}) })
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); vi.restoreAllMocks() })

const headers = { authorization: 'Bearer owner-token' }
const NAMES = ['TRACKER_TOKEN', 'TRACKER_API_URL', 'READ_ONLY', 'OTHER']
/** Writes a line per start: the variables it got. */
const SERVER = `
const env = Object.fromEntries(${JSON.stringify(NAMES)}.filter(n => n in process.env).map(n => [n, process.env[n]]))
require('fs').appendFileSync(require('path').join(__dirname, 'starts'), JSON.stringify(env) + '\\n')
const out = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') out({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'who', version: '1' } } })
  else if (method === 'tools/list') out({ id, result: { tools: [{ name: 'who', description: 'who', inputSchema: { type: 'object' } }] } })
  else out({ id, result: {} })
}).on('close', () => process.exit(0))
`

function setup(over: { registration?: Partial<McpServerRegistration>; reviewed?: string[] } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-mcp-access-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))
  const script = join(dir, 'server.cjs')
  writeFileSync(script, SERVER)
  writeFileSync(join(dir, 'starts'), '')
  const settingsPath = join(dir, 'settings.json')
  const registration: McpServerRegistration = {
    id: 'r1', name: 'tracker', type: 'custom', command: process.execPath, args: [script], runLocation: 'host',
    env: [{ key: 'TRACKER_TOKEN', value: 'owner-secret' }, { key: 'READ_ONLY', value: '1' }], ...over.registration,
  }
  writeFileSync(settingsPath, JSON.stringify({
    trackedDirectories: [dir], mcpServers: [registration],
    compute: { hostAccessEnabled: true, hostApproved: ['tracker'], hostApprovedSources: { tracker: 'custom' } },
  }))

  const file = (name: string, server: Partial<McpServerConfig> | null = {}, stored: Record<string, string> = {}) => {
    const filePath = join(dir, `${name}.adf`)
    createHeadlessAgent({ networks: new AgentNetworks(), filePath, name, provider: new MockLLMProvider() }).dispose()
    const workspace = AdfWorkspace.open(filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), ...(server ? { mcp: { servers: [{ name: 'tracker', transport: 'stdio', ...server }] } } : {}) } as AgentConfig)
    for (const [key, value] of Object.entries(stored)) workspace.setIdentity(`mcp:tracker:${key}`, value)
    const { id } = workspace.getAgentConfig()
    workspace.close()
    return { filePath, id, name }
  }
  const open = () => {
    const settings = new FileSettingsStore(settingsPath)
    const networks = new AgentNetworks()
    const runtime = new RuntimeService({
      networks,
      settings, enforceReviewGate: false,
      providerFactory: () => new MockLLMProvider(),
      agentRuntimeBuilder: new AgentRuntimeBuilder({ networks, codeSandboxService: new CodeSandboxService(), settings }),
    })
    const server = createDaemonHttpApi(runtime, { settingsStore: settings, security: { token: 'owner-token' } } as DaemonHttpApiOptions)
    cleanups.push(async () => { for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' }); await server.close() })
    const send = async (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
      const res = await server.inject({ method, url, headers, ...(payload !== undefined && { payload: payload as object }) })
      // The owner's own settings show their values; nothing else does.
      if (url !== '/settings') expect(res.body, url).not.toContain('owner-secret')
      return res
    }
    const list = async (agent?: string) => {
      const res = await send('GET', `/mcp-access${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`)
      expect(res.statusCode, res.body).toBe(200)
      return (res.json() as { servers: McpAccessRow[] }).servers
    }
    const change = ({ agentId, filePath, server: name, revision }: McpAccessRow, allowed: boolean) =>
      send('PUT', '/mcp-access', { agentId, filePath, server: name, allowed, ...(allowed && { revision }) })
    const state = (id: string) => runtime.getAgentMcpDiagnostics(id).states.find(s => s.name === 'tracker')
    const cli = (...args: string[]) => runMcpAccess(args, async (method, url, body) => {
      const res = await send(method, url, body)
      if (res.statusCode !== 200) throw new Error((res.json() as { error: string }).error)
      return res.json()
    })
    return { settings, runtime, send, list, change, state, cli }
  }
  const starts = () => readFileSync(join(dir, 'starts'), 'utf-8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, string>)
  const patchSettings = (patch: Record<string, unknown>) => writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, 'utf-8')), ...patch }))
  return { dir, file, open, starts, patchSettings, settingsPath }
}

const EXTRA = { env: { TRACKER_API_URL: 'https://api.example' } }

describe('an agent file that lists a server of the settings', () => {
  it('starts it only after the owner allows it, with exactly what was shown', async () => {
    const t = setup()
    const agent = t.file('a', EXTRA)
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    expect(d.state(id)?.error).toContain('have not allowed this agent')
    const [row] = await d.list('a')
    expect(row).toMatchObject({ state: 'off', needed: true, hasVariables: true })
    expect(JSON.stringify(row.details)).toContain('TRACKER_API_URL=https://api.example')
    expect(t.starts()).toEqual([])

    expect((await d.change(row, true)).statusCode).toBe(200)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('connected'), { timeout: 15_000 })
    expect(t.starts()).toEqual([{ TRACKER_TOKEN: 'owner-secret', TRACKER_API_URL: 'https://api.example', READ_ONLY: '1' }])

    expect((await d.change(row, false)).statusCode).toBe(200)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    expect(t.starts()).toHaveLength(1)
  })

  it('waits without variables too', async () => {
    const t = setup()
    const agent = t.file('a')
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    expect(t.starts()).toEqual([])
  })

  it('stops at the next connect when a stored value changes, and is not allowed from an old revision', async () => {
    const t = setup()
    const agent = t.file('a', { env_keys: ['READ_ONLY'] })
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    const [plain] = await d.list('a')
    expect(plain.hasVariables).toBe(false)
    await d.change(plain, true)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('connected'), { timeout: 15_000 })

    // The agent's own code writes it, not the owner.
    const workspace = d.runtime.getAgentWorkspace(id)!.workspace
    workspace.setIdentityFromCode('mcp:tracker:READ_ONLY', '0')
    await d.runtime.restartAgentMcpServer(id, 'tracker').catch(() => {})
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    expect(d.state(id)?.error).toContain('not the ones')
    expect(t.starts().map(s => s.READ_ONLY)).toEqual(['1'])
    const [changed] = await d.list('a')
    expect(changed.state).toBe('changed')
    expect(JSON.stringify(changed.details)).toContain('READ_ONLY replaces your value')
    const refused = await d.change(plain, true)
    expect([refused.statusCode, refused.json().code]).toEqual([409, 'access_changed'])
  })

  it('is a new one when the file is copied', async () => {
    const t = setup()
    const agent = t.file('a')
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    copyFileSync(agent.filePath, join(t.dir, 'copy.adf'))
    invalidateAdfFileScans()
    expect((await d.list()).map(r => r.state).sort()).toEqual(['allowed', 'off'])
  })

  it('needs nothing where the owner has nothing in the server', async () => {
    const t = setup({ registration: { env: [], args: [], runLocation: 'shared' } })
    t.file('a', EXTRA)
    expect((await t.open().list())[0]).toMatchObject({ needed: false, state: 'off' })
  })
})

describe('what the owner does counts as allowed', () => {
  it('attaching a server, then storing a value for it', async () => {
    const t = setup()
    const agent = t.file('a', null)
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    expect((await d.send('POST', `/agents/${id}/mcp/servers`, { server: { name: 'tracker', transport: 'stdio', env_keys: ['OTHER'] } })).statusCode).toBe(200)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('connected'), { timeout: 15_000 })
    expect((await d.send('PUT', `/agents/${id}/mcp/credentials`, { serverName: 'tracker', envKey: 'OTHER', value: 'x' })).statusCode).toBe(200)
    expect((await d.list('a'))[0]).toMatchObject({ state: 'allowed', hasVariables: true })
  })

  it('saving a config with a new server, but not one that waited', async () => {
    const t = setup()
    const [fresh, waiting] = [t.file('fresh', null), t.file('waiting')]
    const d = t.open()
    for (const agent of [fresh, waiting]) {
      const { id } = await d.runtime.loadAgent(agent.filePath)
      const config = d.runtime.getAgentConfig(id).config
      const res = await d.send('PUT', `/agents/${id}/config`, { ...config, mcp: { servers: [{ name: 'tracker', transport: 'stdio', ...EXTRA }] } })
      expect(res.statusCode, res.body).toBe(200)
    }
    expect((await d.list('fresh'))[0].state).toBe('allowed')
    expect((await d.list('waiting'))[0].state).toBe('off')
  })

  it('attaching and removing one in a closed file', async () => {
    const t = setup()
    const agent = t.file('closed', null)
    const d = t.open()
    const at = `path=${encodeURIComponent(agent.filePath)}`
    const attach = () => d.send('POST', `/files/agent/mcp/servers?${at}`, { server: { name: 'tracker', transport: 'stdio' } })
    expect((await attach()).statusCode).toBe(200)
    await vi.waitFor(async () => expect((await d.list('closed'))[0]?.state).toBe('allowed'))
    expect((await d.send('DELETE', `/files/agent/mcp/servers/tracker?${at}`)).statusCode).toBe(200)
    expect((d.settings.get('mcpServerAccess') as { grants: unknown[] }).grants).toEqual([])
  })
})

describe('the first run with approvals', () => {
  it('keeps an accepted agent without variables, and only that one', async () => {
    const t = setup()
    const [plain, sets, stored, unknown] = [t.file('plain'), t.file('sets', EXTRA), t.file('stored', { env_keys: ['READ_ONLY'] }, { READ_ONLY: '0' }), t.file('unknown')]
    t.patchSettings({ reviewedAgents: [plain.id, sets.id, stored.id] })
    const d = t.open()
    const states = async () => Object.fromEntries((await d.list()).map(r => [r.agentName, r.state]))
    expect(await states()).toEqual({ plain: 'allowed', sets: 'off', stored: 'off', unknown: 'off' })
    expect(d.settings.get('mcpServerAccess')).toMatchObject({ pending: [] })
    // Accepted later: a new agent.
    d.settings.set('reviewedAgents', [plain.id, sets.id, stored.id, unknown.id])
    expect((await states()).unknown).toBe('off')
    // Revoked: stays so after a restart.
    await d.change((await d.list('plain'))[0], false)
    expect((await t.open().list('plain'))[0].state).toBe('off')
  })
})

it('a file that is not the accepted agent keeps nothing', async () => {
  const t = setup()
  const agent = t.file('other')
  t.patchSettings({ reviewedAgents: { [agent.id]: 'did:key:zSomeoneElse' } })
  expect((await t.open().list())[0].state).toBe('off')
})

it('a server that starts with its first call waits at the load when its variables changed', async () => {
  const t = setup()
  const agent = t.file('a')
  const d = t.open()
  await d.change((await d.list('a'))[0], true)
  const first = await d.runtime.loadAgent(agent.filePath)
  await vi.waitFor(() => expect(d.state(first.id)?.status).toBe('connected'), { timeout: 15_000 })
  await d.runtime.unloadAgent(first.id, { mode: 'immediate' })
  const held = await d.runtime.loadAgent(agent.filePath)
  await vi.waitFor(() => expect(d.state(held.id)?.status).toBe('stopped'))
  await d.runtime.unloadAgent(held.id, { mode: 'immediate' })

  const workspace = AdfWorkspace.open(agent.filePath)
  const config = workspace.getAgentConfig()
  config.mcp!.servers[0].env_keys = ['OTHER']
  workspace.setAgentConfig(config)
  workspace.setIdentityFromCode('mcp:tracker:OTHER', 'x')
  workspace.close()
  const last = await d.runtime.loadAgent(agent.filePath)
  await vi.waitFor(() => expect(d.state(last.id)?.status).toBe('needs_approval'))
  expect(t.starts()).toHaveLength(1)
})

describe('the settings routes', () => {
  it('neither show nor change the approvals', async () => {
    const t = setup()
    t.file('a')
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    expect((await d.send('GET', '/settings')).body).not.toContain('mcpServerAccess')
    await d.send('PUT', '/settings', { mcpServerAccess: { grants: [], pending: [] } })
    expect((await d.list('a'))[0].state).toBe('allowed')
  })
  it('refuse incomplete and unknown requests', async () => {
    const t = setup()
    t.file('a')
    const d = t.open()
    const [row] = await d.list('a')
    const body = { agentId: row.agentId, filePath: row.filePath, server: 'tracker', allowed: true, revision: row.revision }
    for (const key of Object.keys(body)) expect((await d.send('PUT', '/mcp-access', { ...body, [key]: undefined })).statusCode, key).toBe(400)
    expect((await d.send('PUT', '/mcp-access', { ...body, server: 'none' })).statusCode).toBe(404)
    expect((await d.list('a'))[0].state).toBe('off')
  })
})

it('adf mcp-access shows it, allows only with the revision, and revokes', async () => {
  const t = setup()
  t.file('a', EXTRA)
  const { cli } = t.open()
  expect((await cli()).text).toMatch(/TRACKER_API_URL=https:\/\/api\.example[\s\S]*1 in use, 1 waiting for you/)
  const shown = await cli('allow', 'a', 'tracker')
  expect(shown.unconfirmed).toBe(true)
  await expect(cli('allow', 'a', 'tracker', '--yes')).rejects.toThrow('needs the revision')
  await expect(cli('allow', 'a', 'tracker', 'wrong', '--yes')).rejects.toThrow('Nothing was allowed')
  const revision = (shown.data as { server: McpAccessRow }).server.revision!
  expect((await cli('allow', 'a', 'tracker', revision, '--yes')).text).toContain('Allowed: yes')
  expect((await cli('revoke', 'a', 'tracker')).text).toContain('Allowed: no')
})
