/** Which agent may use which MCP server of the settings: the routes, `adf mcp-access`, and servers that really run. */
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { extractRawX25519PublicKey, generateX25519KeyPair } from '../src/main/crypto/envelope-crypto'
import { withOwnerChange } from '../src/main/daemon/mcp-access-owner'
import type { McpOAuthProviderFactory } from '../src/main/services/mcp-client-manager'
import type { ToolRegistry } from '../src/main/tools/tool-registry'
import type { McpOAuthRecord } from '../src/main/services/mcp-oauth.types'
import { setWorkspaceIdentityHooks } from '../src/main/runtime/identity-provisioner'
import { runMcpAccess } from '../src/main/cli/mcp-access'
import { AgentNetworks } from '../src/main/services/agent-network'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi, type DaemonHttpApiOptions } from '../src/main/daemon/http-api'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { McpAccessGrants } from '../src/main/services/mcp-access-grants'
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
  const open = (builder: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => {
    const settings = new FileSettingsStore(settingsPath)
    const networks = new AgentNetworks()
    const runtime = new RuntimeService({
      networks,
      settings, enforceReviewGate: false,
      providerFactory: () => new MockLLMProvider(),
      agentRuntimeBuilder: new AgentRuntimeBuilder({ networks, codeSandboxService: new CodeSandboxService(), settings, ...builder } as never),
    })
    const server = createDaemonHttpApi(runtime, { settingsStore: settings, security: { token: 'owner-token' }, ...options } as DaemonHttpApiOptions)
    cleanups.push(async () => { for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' }); await server.close() })
    const send = async (method: 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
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
    const change = ({ agentId, filePath, serverName, revision }: McpAccessRow, allowed: boolean) =>
      send('PUT', '/mcp-access', { agentId, filePath, serverName, allowed, ...(allowed && { revision }) })
    const state = (id: string) => runtime.getAgentMcpDiagnostics(id).states.find(s => s.name === 'tracker')
    const cli = (...args: string[]) => runMcpAccess(args, async (method, url, body) => {
      const res = await send(method, url, body)
      if (res.statusCode !== 200) throw new Error((res.json() as { error: string }).error)
      return res.json()
    })
    return { settings, runtime, server, send, list, change, state, cli }
  }
  const starts = () => readFileSync(join(dir, 'starts'), 'utf-8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, string>)
  const patchSettings = (patch: Record<string, unknown>) => writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, 'utf-8')), ...patch }))
  /** The server as the owner sets it up now. */
  const setServer = (d: ReturnType<typeof open>, patch: Partial<McpServerRegistration>) => d.settings.set('mcpServers', [{ ...registration, ...patch }])
  return { dir, file, open, starts, patchSettings, settingsPath, registration, setServer }
}

/** The file has envelopes that this runtime opens. */
function seal(filePath: string): void {
  const [owner, runtime] = [generateX25519KeyPair(), generateX25519KeyPair()]
  const workspace = AdfWorkspace.open(filePath)
  workspace.provisionEnvelopes({
    ownerDid: 'did:key:zOwner', ownerEncPublicKey: extractRawX25519PublicKey(owner.publicKey),
    runtimeDid: 'did:key:zRuntime', runtimeEncPublicKey: extractRawX25519PublicKey(runtime.publicKey),
  })
  workspace.close()
  setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: (ws) => { ws.unlockEnvelopes({ runtimeEncPrivateKey: runtime.privateKey }) } })
  cleanups.push(() => setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} }))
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
    expect(row).toMatchObject({ state: 'off', hasVariables: true })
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
    expect(d.state(id)?.error).toContain('not what they allowed')
    expect(t.starts().map(s => s.READ_ONLY)).toEqual(['1'])
    const [changed] = await d.list('a')
    expect(changed.state).toBe('changed')
    expect(JSON.stringify(changed.details)).toContain("The agent's READ_ONLY is used instead of yours")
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
    expect((await t.open().list())[0]).toMatchObject({ state: 'not_needed' })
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
    expect((await t.open().list('plain'))[0].state).toBe('revoked')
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
    expect((await d.send('PATCH', '/settings', { mcpServerAccess: { grants: [], pending: [] } })).statusCode).toBe(403)
    expect((await d.send('PUT', '/settings/mcpServerAccess', { value: { grants: [], pending: [] } })).statusCode).toBe(403)
    expect((await d.list('a'))[0].state).toBe('allowed')
  })
  it('refuse incomplete and unknown requests', async () => {
    const t = setup()
    t.file('a')
    const d = t.open()
    const [row] = await d.list('a')
    const body = { agentId: row.agentId, filePath: row.filePath, serverName: 'tracker', allowed: true, revision: row.revision }
    for (const key of Object.keys(body)) expect((await d.send('PUT', '/mcp-access', { ...body, [key]: undefined })).statusCode, key).toBe(400)
    expect((await d.send('PUT', '/mcp-access', { ...body, serverName: 'none' })).statusCode).toBe(404)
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

it('adf mcp-access rejects one that waits, and says how to allow it again', async () => {
  const t = setup()
  t.file('a')
  const { cli, list } = t.open()
  expect((await cli()).text).toContain('Keep one that waits off: adf mcp-access reject AGENT SERVER')
  expect((await cli()).text).not.toContain('revoke')
  expect((await cli('help')).text).toContain('adf mcp-access reject AGENT SERVER')
  const { text, done } = await cli('reject', 'a', 'tracker')
  expect(text).toContain('Allowed: no, you rejected or revoked it')
  expect(done).toBe('"tracker" is off for a.')
  expect((await list('a'))[0].state).toBe('revoked')
  expect((await cli()).text).toMatch(/0 waiting for you\.\nAllow one again that you rejected or revoked: adf mcp-access allow AGENT SERVER$/)
  const { data } = await cli('allow', 'a', 'tracker')
  await cli('allow', 'a', 'tracker', (data as { server: McpAccessRow }).server.revision!, '--yes')
  expect((await cli()).text).toMatch(/0 waiting for you\.\nEnd one that is allowed: adf mcp-access revoke AGENT SERVER$/)
})

it('adf mcp-access allow of a server that needs no approval says so', async () => {
  const t = setup({ registration: { env: [], args: [], runLocation: 'shared' } })
  t.file('a')
  const shown = await t.open().cli('allow', 'a', 'tracker')
  expect(shown.text).toMatch(/\n\nIt needs no approval\.$/)
  expect(shown.unconfirmed).toBeUndefined()
})

describe('a revoke of a server that needs no approval', () => {
  const NOTHING = { registration: { env: [], args: ['--headless'], runLocation: 'shared' as const } }

  it('stays through the first run with approvals', async () => {
    const t = setup(NOTHING)
    const agent = t.file('a')
    t.patchSettings({ reviewedAgents: [agent.id] })
    const d = t.open()
    McpAccessGrants.for(d.settings).revoke({ agentId: agent.id, filePath: agent.filePath }, 'tracker')
    expect((await d.list('a'))[0].state).toBe('revoked')
    expect(d.settings.get('mcpServerAccess')).toMatchObject({ pending: [], grants: [] })
  })
})

describe('what an approval covers', () => {
  it('the server it was given for, and no more of the owner than it held', async () => {
    const t = setup()
    t.file('a')
    const d = t.open()
    const state = async () => (await d.list('a'))[0].state
    await d.change((await d.list('a'))[0], true)
    const env = t.registration.env!
    for (const [patch, expected] of [
      [{ env: [{ key: 'TRACKER_TOKEN', value: 'renewed' }, env[1]] }, 'allowed'],
      [{ env: [env[0]] }, 'allowed'],
      [{ env: [...env, { key: 'OTHER', value: 'x' }] }, 'changed'],
      [{ credentialFiles: [{ path: '~/.x' }] }, 'changed'],
      [{ auth: true }, 'changed'],
      [{ id: 'r2' }, 'changed'],
      [{ type: 'npm', npmPackage: 'other' }, 'changed'],
    ] as Array<[Partial<McpServerRegistration>, string]>) {
      t.setServer(d, patch)
      expect(await state(), JSON.stringify(patch)).toBe(expected)
    }
  })

  it('not private arguments the owner adds to a server that had none', async () => {
    const t = setup({ registration: { args: [] } })
    t.file('a')
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    t.setServer(d, { args: [] })
    expect((await d.list('a'))[0].state).toBe('allowed')
    t.setServer(d, { args: ['--all'] })
    expect((await d.list('a'))[0].state).toBe('allowed')
    t.setServer(d, { args: ['--token=x'] })
    expect((await d.list('a'))[0].state).toBe('changed')
  })

  it('exactly what was shown: a stored value or a server changed since is refused', async () => {
    const t = setup()
    const agent = t.file('a', { env_keys: ['OTHER'] }, { OTHER: 'one' })
    const d = t.open()
    const [row] = await d.list('a')
    const workspace = AdfWorkspace.open(agent.filePath)
    workspace.setIdentity('mcp:tracker:OTHER', 'two')
    workspace.close()
    expect((await d.change(row, true)).statusCode).toBe(409)
    const [again] = await d.list('a')
    t.setServer(d, { id: 'another' })
    expect((await d.change(again, true)).json().code).toBe('access_changed')
    expect((await d.list('a'))[0].state).toBe('off')
  })

  it('not the host, when it was given for a container', async () => {
    const t = setup({ registration: { runLocation: 'shared' } })
    t.file('a')
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    expect((await d.list('a'))[0].state).toBe('allowed')
    t.setServer(d, { runLocation: 'host' })
    expect((await d.list('a'))[0].state).toBe('changed')
  })

  it('is not recorded while none is needed', async () => {
    const t = setup({ registration: { env: [], args: [], runLocation: 'shared' } })
    t.file('a')
    const d = t.open()
    expect((await d.change((await d.list('a'))[0], true)).json().server.state).toBe('not_needed')
    t.setServer(d, { env: [{ key: 'TRACKER_TOKEN', value: 'x' }] })
    expect((await d.list('a'))[0].state).toBe('off')
  })

  it('never shows a stored value, whatever its name', async () => {
    const t = setup()
    t.file('a', { env_keys: ['DATABASE_URL'] }, { DATABASE_URL: 'stored-value' })
    const d = t.open()
    const res = await d.send('GET', '/mcp-access')
    expect(res.body).toContain('DATABASE_URL (value hidden)')
    expect(res.body).not.toContain('stored-value')
    expect((await d.change((await d.list('a'))[0], true)).body).not.toContain('stored-value')
  })
})

describe('what the agent supplies', () => {
  const file = (content: string) => JSON.stringify({ encoding: 'base64', data: Buffer.from(content).toString('base64'), captured_at: String(Math.random()) })
  const write = (filePath: string, purpose: string, value: string) => {
    const workspace = AdfWorkspace.open(filePath)
    workspace.setIdentity(purpose, value)
    workspace.close()
  }

  it('includes its credential files: shown without content, and asked about again when one changes', async () => {
    const t = setup({ registration: { credentialStorage: 'agent', credentialFiles: [{ path: '~/keys.json' }] } })
    const agent = t.file('a', {}, { 'file:~/keys.json': file('first-content') })
    const d = t.open()
    const [row] = await d.list('a')
    expect(row).toMatchObject({ state: 'off', hasVariables: true })
    expect(JSON.stringify(row.details)).toContain('~/keys.json (content hidden)')
    expect(JSON.stringify(row.details)).not.toContain('your credential files')
    await d.change(row, true)
    write(agent.filePath, 'mcp:tracker:file:~/keys.json', file('first-content'))
    expect((await d.list('a'))[0].state).toBe('allowed')
    write(agent.filePath, 'mcp:tracker:file:~/keys.json', file('other'))
    expect((await d.list('a'))[0].state).toBe('changed')
  })

  it('leaves out Per-agent keys only while the server holds no value of the owner', async () => {
    for (const [value, hasVariables] of [['', false], ['kept', true]] as const) {
      const t = setup({ registration: { credentialStorage: 'agent', env: [{ key: 'TRACKER_TOKEN', value }, { key: 'OTHER', value: '' }] } })
      t.file('a', { env_keys: ['OTHER'] }, { OTHER: 'x' })
      expect((await t.open().list('a'))[0].hasVariables).toBe(hasVariables)
    }
  })

  it('goes with the command of a server without an id', async () => {
    const t = setup({ registration: { id: '' } })
    t.file('a')
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    t.setServer(d, { id: '' })
    expect((await d.list('a'))[0].state).toBe('allowed')
    t.setServer(d, { id: '', args: ['other.cjs'] })
    expect((await d.list('a'))[0].state).toBe('changed')
  })
})

describe('the owner\'s answer', () => {
  it('to allow what is allowed changes nothing, and a revoke stays until the owner lifts it', async () => {
    const t = setup()
    const agent = t.file('a')
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await d.change((await d.list('a'))[0], true)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('connected'), { timeout: 15_000 })
    const [row] = await d.list('a')
    expect((await d.change(row, true)).json().server.state).toBe('allowed')
    await new Promise(resolve => setTimeout(resolve, 300))
    expect([d.state(id)?.status, t.starts().length]).toEqual(['connected', 1])

    expect((await d.change(row, false)).json().server.state).toBe('revoked')
    await vi.waitFor(() => expect(d.state(id)?.error).toContain('your principal revoked it'))
    const config = d.runtime.getAgentConfig(id).config
    await d.send('DELETE', `/agents/${id}/mcp/servers/tracker`)
    d.runtime.getAgentWorkspace(id)!.workspace.setAgentConfig(config)
    expect((await t.open().list('a'))[0].state).toBe('revoked')
    await d.send('DELETE', `/agents/${id}/mcp/servers/tracker`)
    await d.send('POST', `/agents/${id}/mcp/servers`, { server: { name: 'tracker', transport: 'stdio' } })
    expect((await d.list('a'))[0].state).toBe('allowed')
  })

  it('is refused when it cannot be saved', async () => {
    const t = setup()
    t.file('a')
    const d = t.open()
    const [row] = await d.list('a')
    const saved = vi.spyOn(d.settings, 'isSaved').mockReturnValue(false)
    const refused = await d.change(row, true)
    expect([refused.statusCode, refused.json().error]).toEqual([500, expect.stringContaining('could not be saved')])
    saved.mockRestore()
    expect((await d.list('a'))[0].state).toBe('off')
    await d.change(row, true)
    vi.spyOn(d.settings, 'isSaved').mockReturnValue(false)
    expect((await d.change(row, false)).statusCode).toBe(500)
    expect((await d.list('a'))[0].state).toBe('revoked')
  })

  it('names an unknown agent with a code', async () => {
    const res = await setup().open().send('GET', '/mcp-access?agent=nobody')
    expect([res.statusCode, res.json().code]).toEqual([404, 'not_found'])
  })
})

describe('an owner\'s change of stored values', () => {
  it.each([['plain', false], ['sealed', true]])('in a closed file keeps the approval, one after another and at once: %s', async (_name, sealed) => {
    const t = setup()
    const agent = t.file('closed', null)
    if (sealed) {
      seal(agent.filePath)
    }
    const d = t.open()
    const at = `path=${encodeURIComponent(agent.filePath)}`
    const store = (envKey: string, value: string) => d.send('PUT', `/files/agent/mcp/credentials?${at}`, { serverName: 'tracker', envKey, value })
    expect((await d.send('POST', `/files/agent/mcp/servers?${at}`, { server: { name: 'tracker', transport: 'stdio', env_keys: ['OTHER', 'TRACKER_API_URL'] } })).statusCode).toBe(200)
    expect((await store('OTHER', 'one')).statusCode).toBe(200)
    expect((await store('OTHER', 'two')).statusCode).toBe(200)
    await Promise.all([store('OTHER', 'three'), store('TRACKER_API_URL', 'https://api.example')])
    invalidateAdfFileScans()
    expect((await d.list('closed'))[0].state).toBe('allowed')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('connected'), { timeout: 15_000 })
    expect(t.starts()[0]).toMatchObject({ OTHER: 'three', TRACKER_API_URL: 'https://api.example' })
    if (sealed) {
      const row = d.runtime.getAgentWorkspace(id)!.workspace.getIdentityRow('mcp:tracker:OTHER')
      expect(row!.encryption_algo).toBe('env:credentials')
    }
  })

  it('through the identity routes keeps it too', async () => {
    const t = setup()
    const agent = t.file('a', { env_keys: ['OTHER'] })
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await d.change((await d.list('a'))[0], true)
    const purpose = encodeURIComponent('mcp:tracker:OTHER')
    const put = () => d.send('PUT', `/agents/${id}/identity/${purpose}`, { value: 'x' })
    for (const step of [put, () => d.send('DELETE', `/agents/${id}/identity/${purpose}`), put, () => d.send('DELETE', `/agents/${id}/identity-prefix?prefix=${encodeURIComponent('mcp:tracker:')}`)]) {
      expect((await step()).statusCode).toBe(200)
      expect((await d.list('a'))[0].state).toBe('allowed')
    }
  })

  it('goes by what is stored when the change fails', async () => {
    const t = setup()
    const agent = t.file('a', null)
    const d = t.open()
    const { id } = await d.runtime.loadAgent(agent.filePath)
    const at = () => ({ config: d.runtime.getAgentConfig(id).config, filePath: agent.filePath })
    const servers = (names: string[]) => (config: AgentConfig) => ({ config: { ...config, mcp: { servers: names.map(name => ({ name, transport: 'stdio' as const })) } } })
    const change = (names: string[], stores: boolean) => withOwnerChange({ runtime: d.runtime, settings: d.settings }, at, servers(names), async () => {
      if (stores) await d.runtime.setAgentConfig(id, servers(names)(at().config).config)
      throw new Error('failed')
    })
    const grants = () => (d.settings.get('mcpServerAccess') as { grants: unknown[] }).grants.length
    await expect(change(['tracker'], false)).rejects.toThrow('failed')
    expect(grants()).toBe(0)
    await expect(change(['tracker'], true)).rejects.toThrow('failed')
    expect((await d.list('a'))[0].state).toBe('allowed')
    await expect(change([], false)).rejects.toThrow('failed')
    expect(grants()).toBe(1)
    await expect(change([], true)).rejects.toThrow('failed')
    expect(grants()).toBe(0)
  })

  it('does not allow what waits', async () => {
    const t = setup()
    const agent = t.file('a', { ...EXTRA, env_keys: ['OTHER'] })
    const d = t.open()
    await d.send('PUT', `/files/agent/mcp/credentials?path=${encodeURIComponent(agent.filePath)}`, { serverName: 'tracker', envKey: 'OTHER', value: 'x' })
    expect((await d.list('a'))[0].state).toBe('off')
  })
})

describe('agents accepted before approvals existed', () => {
  it('are gone through once, when the runtime listens; what turns up later waits', async () => {
    const t = setup()
    const [plain, empty, later] = [t.file('plain'), t.file('empty', null), t.file('later')]
    const away = join(t.dir, 'away')
    mkdirSync(away)
    copyFileSync(later.filePath, join(away, 'later.bak'))
    rmSync(later.filePath)
    t.patchSettings({ reviewedAgents: [plain.id, empty.id, later.id] })
    const d = t.open()
    await d.server.listen({ port: 0, host: '127.0.0.1' })
    await vi.waitFor(() => expect(d.settings.get('mcpServerAccess')).toMatchObject({ pending: [], grants: [{ agentId: plain.id }] }))

    copyFileSync(join(away, 'later.bak'), later.filePath)
    const workspace = AdfWorkspace.open(empty.filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), mcp: { servers: [{ name: 'tracker', transport: 'stdio' }] } } as AgentConfig)
    workspace.close()
    invalidateAdfFileScans()
    expect(Object.fromEntries((await d.list()).map(r => [r.agentName, r.state]))).toEqual({ plain: 'allowed', empty: 'off', later: 'off' })
  })

  it('keep nothing when several files answer to a record without an identity, and all when it names one', async () => {
    for (const [reviewed, expected] of [['accepted', ['off', 'off']], ['did:key:zAgent', ['allowed', 'allowed']]] as const) {
      const t = setup()
      const agent = t.file('a')
      copyFileSync(agent.filePath, join(t.dir, 'backup.adf'))
      t.patchSettings({ reviewedAgents: { [agent.id]: reviewed } })
      setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {}, ...(reviewed !== 'accepted' && { fileIdentity: () => ({ did: 'did:key:zAgent', opensWith: 'machine' }) as never }) })
      cleanups.push(() => setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} }))
      expect((await t.open().list()).map(r => r.state)).toEqual(expected)
    }
  })

  it('keep nothing when the file has another identity than the record', async () => {
    const t = setup()
    const agent = t.file('a')
    t.patchSettings({ reviewedAgents: { [agent.id]: 'did:key:zAgent' } })
    setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {}, fileIdentity: () => ({ did: 'did:key:zOther', opensWith: 'machine' }) as never })
    cleanups.push(() => setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} }))
    expect((await t.open().list()).map(r => r.state)).toEqual(['off'])
  })

  it.each(['its identity is locked', 'the file cannot be read'])('are gone through again after an unlock when %s, unless the identity is another one', async (what) => {
    for (const [did, expected] of [['did:key:zAgent', 'allowed'], ['did:key:zOther', 'off']] as const) {
      const t = setup()
      const agent = t.file('a')
      const content = readFileSync(agent.filePath)
      t.patchSettings({ reviewedAgents: { [agent.id]: 'did:key:zAgent', gone: 'did:key:zGone', byId: 'accepted' } })
      let identity: object | null = null
      setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {}, fileIdentity: () => identity as never })
      cleanups.push(() => setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} }))
      const unreadable = what === 'the file cannot be read'
      if (unreadable) writeFileSync(agent.filePath, 'not an agent file')
      invalidateAdfFileScans()
      let unlocked!: () => void
      const d = t.open({}, { identity: { onReady: (listener: () => void) => { unlocked = listener } } })
      const pending = () => (d.settings.get('mcpServerAccess') as { pending: string[] }).pending
      const listed = await d.list()
      if (!unreadable) expect(listed[0].state).toBe('off')
      expect(pending()).toEqual(unreadable ? [agent.id, 'gone'] : [agent.id])

      writeFileSync(agent.filePath, content)
      invalidateAdfFileScans()
      identity = { did, opensWith: 'machine' }
      unlocked()
      await vi.waitFor(() => expect(pending()).toEqual([]))
      expect((await d.list())[0].state).toBe(expected)
    }
  })

  it('are settled once the agent is found, also with another file of its id whose identity is not readable', async () => {
    const t = setup()
    const agent = t.file('a')
    copyFileSync(agent.filePath, join(t.dir, 'backup.adf'))
    t.patchSettings({ reviewedAgents: { [agent.id]: 'did:key:zAgent' } })
    setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {}, fileIdentity: path => (path.endsWith('backup.adf') ? null : { did: 'did:key:zAgent', opensWith: 'machine' }) as never })
    cleanups.push(() => setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} }))
    const stateOf = async (d: ReturnType<typeof t.open>, serverName: string) => (await d.list(agent.filePath)).find(r => r.serverName === serverName)?.state
    const first = t.open()
    expect(await stateOf(first, 'tracker')).toBe('allowed')
    expect(first.settings.get('mcpServerAccess')).toMatchObject({ pending: [] })

    first.settings.set('mcpServers', [t.registration, { ...t.registration, id: 'second', name: 'second' }])
    const workspace = AdfWorkspace.open(agent.filePath)
    const config = workspace.getAgentConfig()
    config.mcp!.servers.push({ name: 'second', transport: 'stdio' })
    workspace.setAgentConfig(config)
    workspace.close()
    invalidateAdfFileScans()
    expect(await stateOf(t.open(), 'second')).toBe('off')
  })

  it('stay revoked when they were revoked before they were gone through', async () => {
    const t = setup()
    const agent = t.file('a')
    t.patchSettings({ reviewedAgents: [agent.id] })
    const d = t.open()
    McpAccessGrants.for(d.settings).revoke({ agentId: agent.id, filePath: agent.filePath }, 'tracker')
    expect((await d.list('a'))[0].state).toBe('revoked')
    expect(d.settings.get('mcpServerAccess')).toMatchObject({ pending: [], grants: [] })
  })

  it('can be revoked at once', async () => {
    const t = setup()
    const agent = t.file('a')
    t.patchSettings({ reviewedAgents: [agent.id] })
    const res = await t.open().send('PUT', '/mcp-access', { agentId: agent.id, filePath: agent.filePath, serverName: 'tracker', allowed: false })
    expect(res.json().server.state).toBe('revoked')
  })
})

describe('the agent\'s file', () => {
  it('keeps the approval when it is renamed, and loses it when it is deleted', async () => {
    const t = setup()
    const agent = t.file('a')
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    const renamed = await d.send('POST', '/files/rename', { path: agent.filePath, newName: 'b' })
    expect(renamed.statusCode, renamed.body).toBe(200)
    invalidateAdfFileScans()
    const [row] = await d.list()
    expect([row.filePath.endsWith('b.adf'), row.state]).toEqual([true, 'allowed'])

    const backup = join(t.dir, 'b.bak')
    copyFileSync(row.filePath, backup)
    expect((await d.send('DELETE', `/files?path=${encodeURIComponent(row.filePath)}`)).statusCode).toBe(200)
    copyFileSync(backup, row.filePath)
    invalidateAdfFileScans()
    expect((await d.list())[0].state).toBe('off')
  })

  it.each(['allowed', 'revoked'] as const)('keeps the answer "%s" when the file is renamed, also by the name of a running agent', async (answer) => {
    const t = setup()
    const agent = t.file('a')
    const d = t.open()
    const [row] = await d.list('a')
    await d.change(row, true)
    if (answer === 'revoked') await d.change(row, false)
    expect((await d.send('POST', '/files/rename', { path: agent.filePath, newName: 'b' })).statusCode).toBe(200)
    invalidateAdfFileScans()
    const [renamed] = await d.list()
    expect([renamed.filePath.endsWith('b.adf'), renamed.state]).toEqual([true, answer])
    d.runtime.emit('agent-file-renamed', { agentId: agent.id, oldFilePath: renamed.filePath, filePath: join(t.dir, 'c.adf') })
    expect(McpAccessGrants.for(d.settings).state({ agentId: agent.id, filePath: renamed.filePath }, { server: 'tracker', content: '[]', covers: [] })).toBe('off')
    d.runtime.emit('agent-path-changed', { agentId: agent.id, oldFilePath: join(t.dir, 'c.adf'), filePath: renamed.filePath })
    expect((await d.list())[0].state).toBe(answer)
  })

  it.each(['allowed', 'revoked'] as const)('loses the answer "%s" when ADF replaces the file', async (answer) => {
    const t = setup()
    const [agent, other] = [t.file('a'), t.file('other')]
    const d = t.open()
    const [row] = await d.list('a')
    await d.change(row, true)
    if (answer === 'revoked') await d.change(row, false)
    const backup = join(t.dir, 'a.bak')
    copyFileSync(agent.filePath, backup)
    const saved = await d.send('POST', '/files/save-as', { path: other.filePath, destPath: agent.filePath, overwrite: true })
    expect(saved.statusCode, saved.body).toBe(200)
    copyFileSync(backup, agent.filePath)
    invalidateAdfFileScans()
    expect((await d.list(agent.filePath))[0].state).toBe('off')
  })

  it('locked: the last answer stands, nothing can be allowed, and the server says what to do', async () => {
    const t = setup()
    const agent = t.file('a', { env_keys: ['OTHER'] }, { OTHER: 'x' })
    const d = t.open()
    await d.change((await d.list('a'))[0], true)
    const owner = generateX25519KeyPair()
    const workspace = AdfWorkspace.open(agent.filePath)
    const key = extractRawX25519PublicKey(owner.publicKey)
    workspace.provisionEnvelopes({ ownerDid: 'did:key:zO', ownerEncPublicKey: key, runtimeDid: 'did:key:zR', runtimeEncPublicKey: key })
    workspace.setIdentity('mcp:tracker:OTHER', 'x')
    workspace.close()
    const [row] = await d.list('a')
    expect(row).toMatchObject({ state: 'allowed', revision: null, reason: expect.stringContaining('Open or start the agent to check it.') })
    expect(row.reason).not.toContain('nlock')
    expect((await d.send('PUT', '/mcp-access', { agentId: agent.id, filePath: agent.filePath, serverName: 'tracker', allowed: true, revision: 'x' })).json().code).toBe('not_checkable')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.error).toContain('Unlock the agent, then restart the server.'))
    expect((await d.list('a'))[0].reason).toContain('Unlock the agent, then restart the server.')
    expect(t.starts()).toEqual([])
  })
})

it('the settings route by key shows nothing, and the CLI quotes no unsafe name', async () => {
  const t = setup()
  t.file('a $(b)')
  const d = t.open()
  await d.change((await d.list())[0], true)
  expect((await d.send('GET', '/settings/mcpServerAccess')).body).not.toContain('digest')
  await d.change((await d.list())[0], false)
  const { text } = await d.cli('allow', 'a $(b)', 'tracker')
  expect(text).toMatch(/\n {2}adf mcp-access allow [0-9a-f]{16} --yes$/)
})

describe('a remote server of the settings', () => {
  const NAME = { transport: 'http' as const }
  const SECRETS = { token: 'owner-bearer', signIn: 'owner-access' }
  /** An MCP server over HTTP that notes the Authorization of each request. */
  const remote = async () => {
    const seen: Array<string | undefined> = []
    const headers: string[] = []
    const http = createServer((req, res) => {
      seen.push(req.headers.authorization)
      headers.push(JSON.stringify([req.url, req.headers]))
      let body = ''
      req.on('data', chunk => { body += chunk }).on('end', () => {
        const { id, method, params } = (body ? JSON.parse(body) : {}) as { id?: number; method?: string; params?: { protocolVersion: string } }
        if (req.method !== 'POST') { res.writeHead(405).end(); return }
        if (id === undefined) { res.writeHead(202).end(); return }
        const result = method === 'initialize' ? { protocolVersion: params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'r', version: '1' } }
          : { tools: [{ name: 'who', inputSchema: { type: 'object' } }] }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      })
    })
    await new Promise<void>(done => http.listen(0, '127.0.0.1', done))
    cleanups.push(() => new Promise<void>((done) => { http.closeAllConnections(); http.close(() => done()) }))
    return { seen, headers, url: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp` }
  }
  const signIn = (token: string, client: string, url: string): McpOAuthRecord =>
    ({ tokens: { access_token: token, token_type: 'Bearer' }, clientInformation: { client_id: client, redirect_uris: [] }, serverUrl: url, updatedAt: 1 })
  /** The owner's sign-in in Settings, as the owner changes it. */
  const owned = (url: string) => {
    const owner: { record?: McpOAuthRecord } = { record: signIn(SECRETS.signIn, 'owner-client', url) }
    return { owner, mcpOAuthAppStore: { forServer: () => ({ get: async () => owner.record, save: async () => {}, invalidate: async () => {} }) } }
  }
  const kinds: Record<'token' | 'signIn' | 'nothing', Partial<McpServerRegistration>> = {
    token: { bearerTokenEnvVar: 'R_TOKEN', env: [{ key: 'R_TOKEN', value: SECRETS.token }] }, signIn: { oauth: true, env: [] }, nothing: { env: [] },
  }
  const start = async (kind: keyof typeof kinds, over: Partial<McpServerRegistration> = {}, server: Partial<McpServerConfig> = NAME) => {
    const { seen, headers, url } = await remote()
    const t = setup({ registration: { type: 'http', url, command: undefined, args: undefined, runLocation: undefined, ...kinds[kind], ...over } })
    const agent = t.file('a', { url, ...server })
    seal(agent.filePath)
    const { owner, ...stores } = owned(url)
    const d = t.open(stores)
    const copy = (id: string) => d.runtime.getAgentWorkspace(id)!.workspace.getIdentityRow('mcp:tracker:oauth')
    /** The server leaves the settings, and with it the owner's sign-in; the agent keeps its own entry. */
    const leaveSettings = async (id: string, entry: Partial<McpServerConfig>) => {
      owner.record = undefined
      d.settings.set('mcpServers', [])
      const { config } = d.runtime.getAgentConfig(id)
      await d.runtime.setAgentConfig(id, { ...config, mcp: { servers: [{ name: 'tracker', transport: 'http', url, ...entry }] } } as AgentConfig)
      await d.send('POST', `/agents/${id}/mcp/servers/tracker/restart`)
    }
    const connected = (id: string) => vi.waitFor(() => expect(d.state(id)?.status).toBe('connected'), { timeout: 15_000 })
    return { t, d, agent, seen, headers, url, copy, connected, owner, leaveSettings }
  }

  it.each(['token', 'signIn'] as const)('with a %s of the owner sends nothing and stores nothing until it is allowed, and ends with a revoke', async (kind) => {
    const { d, agent, seen, copy, connected, url } = await start(kind, { agentVisible: false })
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    await d.send('POST', `/agents/${id}/mcp/servers/tracker/restart`)
    expect(seen).toEqual([])
    expect(copy(id)).toBeNull()

    const [row] = await d.list('a')
    expect(row.state).toBe('off')
    const details = row.details.map(l => `${l.label}: ${l.value}`)
    expect(details).toEqual(expect.arrayContaining([`Connects to: ${url}, from your settings`, kind === 'token' ? 'Uses: your token' : 'Uses: your sign-in, if you have signed in']))
    await d.change(row, true)
    await connected(id)
    expect(seen).toContain(`Bearer ${SECRETS[kind]}`)
    expect(copy(id) !== null).toBe(kind === 'signIn')

    await d.change(row, false)
    await vi.waitFor(() => expect(d.state(id)?.error).toContain('revoked it'))
    await vi.waitFor(() => expect(copy(id)).toBeNull())
    const sent = seen.length
    await d.send('POST', `/agents/${id}/mcp/servers/tracker/restart`)
    expect(seen).toHaveLength(sent)
  })

  it.each([[true, 'allowed'], [false, 'off']] as const)('attached by the agent, available to agents: %s', async (agentVisible, expected) => {
    const { t, d, seen, connected } = await start('token', { agentVisible })
    const agent = t.file('b', null)
    const { id } = await d.runtime.loadAgent(agent.filePath)
    const { registry } = (d.runtime as unknown as { agents: Map<string, { agent: { registry: ToolRegistry } }> }).agents.get(id)!.agent
    const result = await registry.get('mcp_install')!.execute({ package: 'tracker', type: 'custom', name: 'tracker' }, d.runtime.getAgentWorkspace(id)!.workspace)
    if (expected === 'allowed') {
      await connected(id)
      expect(seen).toContain('Bearer owner-bearer')
      expect((await d.list('b'))[0].state).toBe(expected)
    } else {
      expect(result.content).toContain('not made available to agents')
      expect(seen).toEqual([])
    }
  })

  it.each([
    ['as its sign-in', { oauth: true }],
    ['as a header', { env_keys: ['oauth'], header_env: [{ header: 'X-Key', env: 'oauth' }] }],
  ] as Array<[string, Partial<McpServerConfig>]>)('no longer in the settings gets no copy of the sign-in, %s', async (_, entry) => {
    const { d, agent, headers, copy, connected, leaveSettings } = await start('signIn')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await d.change((await d.list('a'))[0], true)
    await connected(id)
    expect(headers.join()).toContain(SECRETS.signIn)
    headers.length = 0
    await leaveSettings(id, entry)
    await vi.waitFor(() => expect(headers.length).toBeGreaterThan(0))
    await connected(id)
    expect(copy(id)).not.toBeNull()
    expect(headers.join()).not.toContain(SECRETS.signIn)
  })

  it('a copy stored without a mark is marked when the agent starts', async () => {
    const { d, agent, headers, url, connected, leaveSettings } = await start('signIn')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    d.runtime.getAgentWorkspace(id)!.workspace.setIdentitySealed('mcp:tracker:oauth', JSON.stringify(signIn('owner-refreshed', 'owner-client', url)))
    await d.runtime.unloadAgent(id, { mode: 'immediate' })
    await d.runtime.loadAgent(agent.filePath)
    const { workspace } = d.runtime.getAgentWorkspace(id)!
    await vi.waitFor(() => expect(workspace.getIdentityDecrypted('mcp:tracker:oauth', null)).toContain('"fromSettings":true'))
    await leaveSettings(id, { oauth: true })
    await vi.waitFor(() => expect(headers.length).toBeGreaterThan(0))
    await connected(id)
    expect(headers.join()).not.toContain('owner-refreshed')
  })

  it.each(['signed in again', 'signed out'])('a revoke removes the copy also after the owner %s', async (what) => {
    const { d, agent, url, copy, connected, owner } = await start('signIn')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    const [row] = await d.list('a')
    await d.change(row, true)
    await connected(id)
    expect(copy(id)).not.toBeNull()
    owner.record = what === 'signed out' ? undefined : signIn('owner-new', 'owner-client-2', url)
    await d.change(row, false)
    await vi.waitFor(() => expect(copy(id)).toBeNull())
  })

  it('with a key in its address waits, and the key is shown nowhere', async () => {
    const { t, d, agent, headers, url, connected } = await start('nothing')
    t.setServer(d, { url: `${url}?key=k-secret` })
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    expect(headers).toEqual([])
    const listed = await d.send('GET', '/mcp-access')
    expect(listed.body).toContain('your address, which can contain a key')
    const printed = (await d.cli()).text
    await d.change((await d.list('a'))[0], true)
    await connected(id)
    expect(headers.join()).toContain('key=k-secret')
    const logs = d.runtime.getAgentWorkspace(id)!.workspace.getLogs(200)
    expect(JSON.stringify([listed.body, printed, d.runtime.getAgentMcpDiagnostics(id), logs])).not.toContain('k-secret')
  })

  it('with nothing of the owner never asks', async () => {
    const { d, agent, connected } = await start('nothing')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await connected(id)
    expect((await d.list('a'))[0].state).toBe('not_needed')
  })

  it('that needs no approval stays off after a revoke, until the owner allows or attaches it', async () => {
    const { d, agent, seen, connected } = await start('nothing', { agentVisible: true })
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await connected(id)
    const refused = async () => {
      await vi.waitFor(() => expect(d.state(id)).toMatchObject({ status: 'needs_approval', error: expect.stringContaining('revoked it') }))
      expect((await d.list('a'))[0].state).toBe('revoked')
      expect(seen).toEqual([])
    }
    const revoke = async () => {
      expect((await d.change((await d.list('a'))[0], false)).json().server.state).toBe('revoked')
      await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
      seen.length = 0
    }
    await revoke()
    await d.send('POST', `/agents/${id}/mcp/servers/tracker/restart`)
    await refused()
    // The owner saves the agent with the server still in it.
    await d.send('PUT', `/agents/${id}/config`, d.runtime.getAgentConfig(id).config)
    await refused()
    await d.runtime.unloadAgent(id, { mode: 'immediate' })
    await d.runtime.loadAgent(agent.filePath)
    await refused()
    const agentRuns = (tool: string, input: unknown) => {
      const { registry } = (d.runtime as unknown as { agents: Map<string, { agent: { registry: ToolRegistry } }> }).agents.get(id)!.agent
      return registry.get(tool)!.execute(input, d.runtime.getAgentWorkspace(id)!.workspace)
    }
    await agentRuns('mcp_uninstall', { name: 'tracker' })
    expect((await agentRuns('mcp_install', { package: 'tracker', type: 'custom', name: 'tracker' })).content).toContain('revoked it')
    await refused()

    expect((await d.change((await d.list('a'))[0], true)).json().server.state).toBe('not_needed')
    await connected(id)
    await revoke()
    await d.send('DELETE', `/agents/${id}/mcp/servers/tracker`)
    expect((await d.send('POST', `/agents/${id}/mcp/servers`, { server: { name: 'tracker', ...NAME } })).statusCode).toBe(200)
    await connected(id)
    expect((await d.list('a'))[0].state).toBe('not_needed')
  })

  it('that waits and then needs no approval starts when the owner allows it, once and without a grant', async () => {
    const { t, d, agent, seen, connected, url } = await start('token')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.status).toBe('needs_approval'))
    t.setServer(d, { url, env: [], bearerTokenEnvVar: undefined })
    const allow = async () => {
      const shown = await d.cli('allow', 'a', 'tracker')
      expect(shown.text).toContain('It needs no approval.')
      expect(shown.unconfirmed).toBeUndefined()
    }
    await allow()
    await connected(id)
    expect(d.settings.get('mcpServerAccess')).toMatchObject({ grants: [] })
    const sent = seen.length
    await allow()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect([d.state(id)?.status, seen.length]).toEqual(['connected', sent])
  })

  it('asks again when the owner points it to another address', async () => {
    const { t, d, url } = await start('token')
    await d.change((await d.list('a'))[0], true)
    t.setServer(d, { url: `${url}/other` })
    expect((await d.list('a'))[0].state).toBe('changed')
  })

  it('is kept by an agent accepted before approvals existed, unless it supplies something', async () => {
    for (const [server, expected] of [[NAME, 'allowed'], [{ ...NAME, env: { MODE: 'x' } }, 'off']] as const) {
      const { t, agent, url } = await start('token', {}, server)
      t.patchSettings({ reviewedAgents: [agent.id], mcpServerAccess: undefined })
      expect((await t.open({ mcpOAuthAppStore: owned(url).mcpOAuthAppStore }).list('a'))[0].state).toBe(expected)
    }
  })

  it('a revoke leaves a sign-in the agent made itself', async () => {
    const { d, agent, copy, url } = await start('signIn')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    d.runtime.getAgentWorkspace(id)!.workspace.setIdentitySealed('mcp:tracker:oauth', JSON.stringify(signIn('own', 'own-client', url)))
    await d.change((await d.list('a'))[0], false)
    await vi.waitFor(() => expect(d.state(id)?.error).toContain('revoked it'))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(copy(id)).not.toBeNull()
  })

  it('a server the agent added itself, with its own sign-in, is not asked about', async () => {
    const { t, d, agent, seen, url, connected } = await start('signIn')
    d.settings.set('mcpServers', [])
    const { id } = await d.runtime.loadAgent(agent.filePath)
    d.runtime.getAgentWorkspace(id)!.workspace.setIdentitySealed('mcp:tracker:oauth', JSON.stringify(signIn('own', 'own-client', url)))
    const config = d.runtime.getAgentConfig(id).config
    await d.runtime.setAgentConfig(id, { ...config, mcp: { servers: [{ name: 'tracker', transport: 'http', url, oauth: true }] } } as AgentConfig)
    await d.send('POST', `/agents/${id}/mcp/servers/tracker/restart`)
    await connected(id)
    expect(seen).toContain('Bearer own')
    expect(await d.list('a')).toEqual([])
    expect(t.starts()).toEqual([])
  })

  it('the agent\'s own server keeps its sign-in when the app store holds the same one under that name', async () => {
    const { d, agent, seen, url, connected, owner } = await start('signIn')
    d.settings.set('mcpServers', [])
    const { id } = await d.runtime.loadAgent(agent.filePath)
    const { workspace } = d.runtime.getAgentWorkspace(id)!
    owner.record = signIn('own', 'own-client', url)
    workspace.setIdentitySealed('mcp:tracker:oauth', JSON.stringify(owner.record))
    const { config } = d.runtime.getAgentConfig(id)
    await d.runtime.setAgentConfig(id, { ...config, mcp: { servers: [{ name: 'tracker', transport: 'http', url, oauth: true }] } } as AgentConfig)
    await d.send('POST', `/agents/${id}/mcp/servers/tracker/restart`)
    await connected(id)
    expect(seen).toContain('Bearer own')
    expect(workspace.getIdentityDecrypted('mcp:tracker:oauth', null)).not.toContain('fromSettings')
  })

  it.each(['token', 'signIn'] as const)('with a user name in its address is refused without showing it (%s)', async (kind) => {
    const { t, d, agent, seen, url } = await start(kind)
    t.setServer(d, { url: url.replace('http://', 'http://me:k-secret@') })
    await d.change((await d.list('a'))[0], true)
    const { id } = await d.runtime.loadAgent(agent.filePath)
    await vi.waitFor(() => expect(d.state(id)?.error).toContain('contains a user name or password'))
    expect(seen).toEqual([])
    const logs = d.runtime.getAgentWorkspace(id)!.workspace.getLogs(200)
    expect(JSON.stringify([d.runtime.getAgentMcpDiagnostics(id), logs])).not.toContain('k-secret')
  })

  /** What the connection of now uses to store a refresh. */
  const refresher = (d: Awaited<ReturnType<typeof start>>['d'], id: string, url: string) => {
    const { mcpManager } = (d.runtime as unknown as { agents: Map<string, { agent: { mcpManager: unknown } }> }).agents.get(id)!.agent
    return (mcpManager as { oauthProviderFactory: McpOAuthProviderFactory }).oauthProviderFactory({ name: 'tracker', transport: 'http', url, oauth: true })!
  }
  const stored = (d: Awaited<ReturnType<typeof start>>['d'], id: string) => d.runtime.getAgentWorkspace(id)!.workspace.getIdentityDecrypted('mcp:tracker:oauth', null) ?? ''

  it.each(['left the settings', 'got a header'])('a refresh of the agent\'s own sign-in is stored after the server %s', async (what) => {
    const { t, d, agent, seen, url, connected, owner, leaveSettings } = await start('signIn')
    owner.record = undefined
    const { id } = await d.runtime.loadAgent(agent.filePath)
    d.runtime.getAgentWorkspace(id)!.workspace.setIdentitySealed('mcp:tracker:oauth', JSON.stringify(signIn('own', 'own-client', url)))
    await d.change((await d.list('a'))[0], true)
    await connected(id)
    expect(seen).toContain('Bearer own')
    const provider = refresher(d, id, url)
    if (what === 'got a header') t.setServer(d, { url, headers: [{ key: 'X-Team', value: 'a' }] })
    else d.settings.set('mcpServers', [])
    await provider.saveTokens({ access_token: 'own-2', token_type: 'Bearer', refresh_token: 'next' })
    expect(stored(d, id)).toContain('own-2')

    seen.length = 0
    if (what === 'got a header') await d.change((await d.list('a'))[0], true)
    else await leaveSettings(id, { oauth: true })
    await vi.waitFor(() => expect(seen).toContain('Bearer own-2'), { timeout: 15_000 })
    await connected(id)
  })

  it.each(['a revoke', 'the server left the settings'])('a refresh of the owner\'s sign-in is not stored after %s', async (what) => {
    const { d, agent, url, copy, connected } = await start('signIn')
    const { id } = await d.runtime.loadAgent(agent.filePath)
    const [row] = await d.list('a')
    await d.change(row, true)
    await connected(id)
    const provider = refresher(d, id, url)
    if (what === 'a revoke') {
      await d.change(row, false)
      await vi.waitFor(() => expect(copy(id)).toBeNull())
    } else d.settings.set('mcpServers', [])
    await provider.saveTokens({ access_token: 'refreshed-2', token_type: 'Bearer' })
    expect(stored(d, id)).not.toContain('refreshed-2')
  })
})
