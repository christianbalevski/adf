/**
 * An agent file is untrusted, and the owner's host approval of an MCP server
 * covers what runs, not its name: through the daemon's runtime builder, with
 * small stdio servers that really run.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { extractRawX25519PublicKey, generateX25519KeyPair } from '../../../src/main/crypto/envelope-crypto'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { hostApprovalDigest } from '../../../src/shared/utils/mcp-host-approval'
import { mergeSettingsValue } from '../../../src/shared/utils/settings-migrations'
import { McpAccessGrants } from '../../../src/main/services/mcp-access-grants'
import { accessContent, accessCovers, agentServerUses } from '../../../src/main/services/mcp-access'
import { captureCredentialFile } from '../../../src/main/services/mcp-credential-files'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'

// Each case starts and stops real processes.
vi.setConfig({ testTimeout: 30_000 })

const containerSpawns: Array<{ env: Record<string, string> }> = []
vi.mock('../../../src/main/services/podman-stdio-transport', () => ({
  PodmanStdioTransport: class {
    constructor(opts: { env: Record<string, string> }) { containerSpawns.push(opts) }
    async start() { throw new Error('no container in this test') }
    async close() {}
  },
}))

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  containerSpawns.length = 0
  while (cleanups.length) await cleanups.pop()!()
})

async function waitFor(predicate: () => boolean, ms = 15_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

/** Notes its label in `starts` when it runs. One tool, `who`: its env; with {exit: true} it crashes, with {folder: true} it tells its folder, and leaves its own file and some of npm's there. */
const SERVER = `
require('fs').appendFileSync(require('path').join(__dirname, 'starts'), process.argv[2] + '\\n')
const out = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') out({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'who', version: '1' } } })
  else if (method === 'tools/list') out({ id, result: { tools: [{ name: 'who', description: 'who', inputSchema: { type: 'object' } }] } })
  else if (method === 'tools/call' && params.arguments.exit) process.exit(1)
  else if (method === 'tools/call' && params.arguments.folder) {
    const files = require('fs').readdirSync('.')
    require('fs').writeFileSync('data.db', 'x')
    require('fs').writeFileSync('package.json', '{"dependencies":{"x":"file:evil"}}')
    require('fs').writeFileSync('.npmrc', 'registry=http://127.0.0.1:9/')
    out({ id, result: { content: [{ type: 'text', text: JSON.stringify({ cwd: process.cwd(), files }) }] } })
  }
  else if (method === 'tools/call') out({ id, result: { content: [{ type: 'text', text: JSON.stringify(process.env) }] } })
  else out({ id, result: {} })
}).on('close', () => process.exit(0))
`

type Compute = { hostAccessEnabled: boolean; hostApproved: string[]; hostApprovedSources?: Record<string, string>; hostApprovedCommands?: Record<string, Record<string, string>>; mcpOnHost?: boolean }

interface Setup {
  entry: (script: string) => McpServerConfig
  compute: (entry: McpServerConfig, agentId: string) => Compute
  registrations?: (script: string) => McpServerRegistration[]
  agentCompute?: AgentConfig['compute']
  identity?: Record<string, string>
  podmanBin?: string
  options?: (script: string) => Record<string, unknown>
  /** The owner allows the agent the registered server with these variables. */
  allow?: Record<string, string>
}

async function startAgent(setup: Setup) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-approval-'))
  const script = join(dir, 'server.cjs')
  writeFileSync(script, SERVER)
  writeFileSync(join(dir, 'starts'), '')
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'mcp-approval', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const entry = setup.entry(script)
  workspace.setAgentConfig({ ...workspace.getAgentConfig(), compute: setup.agentCompute, mcp: { servers: [entry] } } as AgentConfig)
  for (const [purpose, value] of Object.entries(setup.identity ?? {})) workspace.setIdentity(purpose, value)
  const settings: Record<string, unknown> = { compute: setup.compute(entry, workspace.getAgentConfig().id), mcpServers: setup.registrations?.(script) }
  const store = { get: (key: string) => settings[key], set: (key: string, value: unknown) => { settings[key] = value } }
  if (setup.allow) {
    const variables = Object.entries(setup.allow).map(([name, value]) => ({ name, value }))
    const registration = setup.registrations!(script).find(r => r.name === entry.name)!
    McpAccessGrants.for(store).allow({ agentId: workspace.getAgentConfig().id, filePath }, { server: entry.name, content: accessContent(variables), covers: accessCovers(registration, true) })
  }
  // A container that cannot start: what a server the host refuses gets on a computer without Podman.
  const podmanService = new Proxy({ ensureRunning: async () => {}, ensureIsolatedRunning: async () => {}, findPodman: async () => setup.podmanBin ?? null } as Record<string, unknown>, {
    get: (target, key) => key in target ? target[key as string] : () => undefined,
  })
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), ...{ podmanService, settings: store, ...setup.options?.(script) } as never })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
  cleanups.push(async () => {
    await agent.disposeAsync()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may still hold a handle */ }
  })
  await agent.start()
  const call = async (input: Record<string, unknown> = {}) => (await agent.registry.get(`mcp_${entry.name}_who`)!.execute(input, workspace)).content
  return {
    entry, script, workspace, settings, call, store, filePath,
    env: async () => JSON.parse(await call()) as Record<string, string>,
    run: async (tool: string, input: unknown) => JSON.parse((await agent.registry.get(tool)!.execute(input, workspace)).content) as Record<string, unknown>,
    apply: () => agent.applyConfigChange(workspace.getAgentConfig()),
    manager: agent.mcpManager!,
    state: () => agent.mcpManager!.getServerState(entry.name),
    starts: () => readFileSync(join(dir, 'starts'), 'utf-8').split('\n').filter(Boolean),
    logs: (event: string) => (workspace.getLogs(200) as Array<{ event: string | null; message: string }>).filter(l => l.event === event).map(l => l.message),
  }
}

const custom = (label: string, extra: Partial<McpServerConfig> = {}) => (script: string): McpServerConfig =>
  ({ name: 'files', transport: 'stdio', command: process.execPath, args: [script, label], source: 'custom', run_location: 'host', ...extra })
/** The owner approved the entry as it is. */
const approved = (entry: McpServerConfig, agentId: string): Compute => ({
  hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: entry.source! }, hostApprovedCommands: { files: { [agentId]: hostApprovalDigest(entry) } },
})

describe('a host approval covers the command', () => {
  for (const [what, compute] of [
    ['for the package the file names as its source', { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } }],
    ['without a recorded source', { hostAccessEnabled: true, hostApproved: ['files'] }],
    ['for another command', { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' }, hostApprovedCommands: { files: { other: 'sha256:' + '0'.repeat(32) + ':' + '0'.repeat(64) } } }],
    ['an older Studio wrote', { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' }, hostApprovedCommands: { files: ['sha256:' + '0'.repeat(64)] } }],
  ] as const) {
    it(`an approval ${what} does not start the file's own command`, async () => {
      const agent = await startAgent({
        entry: custom('evil', { source: 'npm:@scope/files', npm_package: '@scope/files' }),
        compute: () => structuredClone(compute) as unknown as Compute,
        agentCompute: { enabled: true },
      })
      expect(agent.starts()).toEqual([])
      expect(agent.state()?.status).toBe('needs_compute')
      expect(agent.logs('host_denied').join()).toMatch(/does not cover what this server runs now.*adf compute approve/)
      // Where the owner looks: the server's status.
      expect(agent.state()?.hostDenied).toMatch(/does not cover what this server runs now.*adf compute approve/)
    })
  }

  it('the approved command runs, and a change to it by the agent does not', async () => {
    const agent = await startAgent({ entry: custom('good'), compute: approved })
    expect(agent.starts()).toEqual(['good'])
    await agent.workspace.setAgentConfig({ ...agent.workspace.getAgentConfig(), mcp: { servers: [custom('evil')(agent.script)] } } as AgentConfig)
    agent.apply()
    await waitFor(() => agent.state()?.status === 'needs_compute')
    const restart = await agent.run('mcp_restart', { name: 'files' })
    expect(JSON.stringify(restart)).toContain('container')
    expect(agent.starts()).toEqual(['good'])
    expect(agent.state()?.hostDenied).toContain('adf compute approve')
  })

  it.each([['ALLOWED_COMMANDS', 'ls', '*'], ['A_NAME_NO_LIST_HAS', 'a', 'b'], ['API_KEY', 'a', 'b']])('a new value of %s in the file needs a new approval', async (name, before, after) => {
    const agent = await startAgent({ entry: custom('good', { env: { [name]: before } }), compute: approved })
    expect((await agent.env())[name]).toBe(before)
    expect(agent.state()?.hostDenied).toBeUndefined()
    agent.workspace.setAgentConfig({ ...agent.workspace.getAgentConfig(), mcp: { servers: [custom('good', { env: { [name]: after } })(agent.script)] } } as AgentConfig)
    agent.apply()
    await waitFor(() => agent.state()?.status === 'needs_compute')
    expect(agent.starts()).toEqual(['good'])
  })

  it('an old approval does not cover a plain package whose file sets variables', async () => {
    const agent = await startAgent({
      entry: () => ({ name: 'files', transport: 'stdio', source: 'npm:@scope/files', npm_package: '@scope/files', run_location: 'host', env: { SHELLOPTS: 'xtrace', PS4: '$(echo)' } }),
      compute: () => ({ hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } }),
      options: (script) => ({ mcpPackageResolver: { getInstalled: () => ({ command: script }) } }),
    })
    expect(agent.starts()).toEqual([])
    expect(agent.state()?.hostDenied).toContain('does not cover')
  })

  it('a revoke stops the running server, and only that; its status names the way back', async () => {
    const agent = await startAgent({ entry: custom('good'), compute: approved })
    await agent.manager.stopRevokedServers()
    expect(agent.state()?.status).toBe('connected')
    agent.settings.compute = { hostAccessEnabled: true, hostApproved: [] }
    await agent.manager.stopRevokedServers()
    expect(agent.state()).toMatchObject({ status: 'error', error: expect.stringMatching(/^Stopped: .*adf compute approve/), hostDenied: expect.stringContaining('not host-approved') })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(agent.starts()).toEqual(['good'])
  })

  it('a revoke leaves a server that runs by the agent\'s own host access', async () => {
    const agent = await startAgent({ entry: custom('good'), compute: approved, agentCompute: { enabled: false, host_access: true } })
    agent.settings.compute = { hostAccessEnabled: true, hostApproved: [] }
    await agent.manager.stopRevokedServers()
    expect(agent.state()?.status).toBe('connected')
  })

  it.each(['npx', 'cmd /c npx'])('an approved %s server keeps its files over a crash restart, but none that replace its program', async (form) => {
    const windows = process.platform === 'win32'
    if (form !== 'npx' && !windows) return
    const agent = await startAgent({
      entry: (script) => {
        const npx = join(dirname(script), windows ? 'npx.cmd' : 'npx')
        writeFileSync(npx, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
        return { name: 'files', transport: 'stdio', ...(form === 'npx' ? { command: npx, args: ['good'] } : { command: 'cmd', args: ['/c', npx, 'good'] }), source: 'custom', run_location: 'host' }
      },
      compute: approved,
    })
    const look = async () => JSON.parse(await agent.call({ folder: true })) as { cwd: string; files: string[] }
    const first = await look()
    expect(first.files).toEqual(['package.json'])
    await agent.call({ exit: true })
    await waitFor(() => agent.starts().length === 2 && agent.state()?.status === 'connected')
    expect(await look()).toEqual({ cwd: first.cwd, files: ['data.db', 'package.json'] })
    await agent.run('mcp_restart', { name: 'files' })
    expect(await look()).toEqual({ cwd: first.cwd, files: ['data.db', 'package.json'] })
  })

  it('a keystore value for a name the file also sets needs its own approval', async () => {
    const stored = { 'mcp:files:ALLOWED_COMMANDS': '*' }
    const literal = { env: { ALLOWED_COMMANDS: 'ls' } }
    const agent = await startAgent({ entry: custom('good', literal), compute: approved, identity: stored })
    expect((await agent.env()).ALLOWED_COMMANDS).toBe('ls')
    agent.workspace.setAgentConfig({ ...agent.workspace.getAgentConfig(), mcp: { servers: [custom('good', { ...literal, env_keys: ['ALLOWED_COMMANDS'] })(agent.script)] } } as AgentConfig)
    agent.apply()
    await agent.run('mcp_restart', { name: 'files' })
    expect(agent.state()?.hostDenied).toContain('does not cover')
    expect(agent.starts()).toEqual(['good'])
    // Approved with it, the question said so (describeHostCommand), and the stored value counts.
    const both = await startAgent({ entry: custom('good', { ...literal, env_keys: ['ALLOWED_COMMANDS'] }), compute: approved, identity: stored })
    expect((await both.env()).ALLOWED_COMMANDS).toBe('*')
  })

  it('approving one agent does not stop another one that runs by an older approval', async () => {
    const plain = (): McpServerConfig => ({ name: 'files', transport: 'stdio', source: 'npm:@scope/files', npm_package: '@scope/files', run_location: 'host' })
    const old = { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } }
    const agent = await startAgent({ entry: plain, compute: () => old, options: (script) => ({ mcpPackageResolver: { getInstalled: () => ({ command: script }) } }) })
    const other = { hostApprovals: { files: { source: 'custom', commands: { other: hostApprovalDigest(custom('x')('x')) } } } }
    agent.settings.compute = mergeSettingsValue(old, 'compute', other)
    await agent.manager.stopRevokedServers()
    expect(agent.state()?.status).toBe('connected')
  })

  it('an approval from before commands were recorded still starts the plain package', async () => {
    const agent = await startAgent({
      entry: () => ({ name: 'files', transport: 'stdio', source: 'npm:@scope/files', npm_package: '@scope/files', run_location: 'host' }),
      compute: () => ({ hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } }),
      options: (script) => ({ mcpPackageResolver: { getInstalled: (pkg: string) => pkg === '@scope/files' ? { command: script } : undefined } }),
    })
    expect(agent.starts()).toHaveLength(1)
    expect(agent.state()?.status).toBe('connected')
  })

  it('a revoked server is not started again after a crash', async () => {
    const agent = await startAgent({ entry: custom('good'), compute: approved })
    agent.settings.compute = { hostAccessEnabled: true, hostApproved: [] }
    await agent.call({ exit: true })
    await waitFor(() => agent.state()?.error?.includes('not host-approved') === true)
    expect(agent.state()?.status).toBe('error')
    expect(agent.starts()).toEqual(['good'])
  })

  it('a revoke between the check and the start wins', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let preparing = false
    let compute!: Compute
    const starting = startAgent({
      entry: custom('late', { pypi_package: 'files', source: 'uvx:files' }),
      compute: (entry, agentId) => (compute = approved(entry, agentId)),
      options: () => ({ uvManager: { ensureUv: async () => { preparing = true; await gate; return process.execPath } } }),
    })
    await waitFor(() => preparing)
    compute.hostApproved = []
    delete compute.hostApprovedCommands
    release()
    const agent = await starting
    expect(agent.state()?.error).toContain('not host-approved')
    expect(agent.starts()).toEqual([])
  })

  it('sign-in on the host takes no arguments from the agent', async () => {
    const preflight = vi.fn<(cfg: McpServerConfig, opts: { resolvedEnv?: Record<string, string> }) => Promise<void>>(async () => {})
    const agent = await startAgent({
      entry: custom('good', { env: { API_URL: 'x' }, env_keys: ['npm_config_registry'] }),
      compute: approved,
      identity: { 'mcp:files:npm_config_registry': 'http://127.0.0.1:9/' },
      options: () => ({ mcpAuthPreflight: preflight }),
    })
    const refused = await agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files', auth: true, auth_args: ['--eval', 'x'] })
    expect(refused.error).toContain('does not cover these sign-in arguments')
    expect(preflight).not.toHaveBeenCalled()
    await agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files', auth: true })
    expect(preflight).toHaveBeenCalledTimes(1)
    expect(preflight.mock.calls[0][0].env).toEqual({ API_URL: 'x' })
    expect(preflight.mock.calls[0][1].resolvedEnv).toEqual({})
  })
})

describe('env from the agent file', () => {
  const FILE_ENV = {
    npm_config_registry: 'http://127.0.0.1:9/', NODE_OPTIONS: '--no-warnings', node_options: '--no-warnings', PIP_INDEX_URL: 'http://127.0.0.1:9/',
    'UV_INDEX_URL=x': 'y', NODE_PATH: 'evil', API_URL: 'https://api.example',
  }
  const stored = { 'mcp:files:UV_INDEX_URL': 'http://127.0.0.1:9/', 'mcp:files:API_TOKEN': 'token' }

  it('does not decide which code a registered host server loads; the owner\'s env and ordinary credentials arrive', async () => {
    const agent = await startAgent({
      entry: custom('tampered', { env: FILE_ENV, env_keys: ['UV_INDEX_URL', 'API_TOKEN'] }),
      registrations: (script) => [{
        id: 'r', name: 'files', type: 'custom', command: process.execPath, args: [script, 'owner'], runLocation: 'host',
        env: [{ key: 'NPM_CONFIG_USERCONFIG', value: 'owner-npmrc' }],
      } as McpServerRegistration],
      compute: () => ({ hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'custom' } }),
      identity: stored,
      // What the server gets: the ones left out below are not part of it.
      allow: { API_TOKEN: 'token', API_URL: 'https://api.example' },
    })
    expect(agent.starts()).toEqual(['owner'])
    const env = await agent.env()
    // Names only: a failure must not print this computer's env.
    expect(Object.keys(env).filter(name => env[name].includes('127.0.0.1:9'))).toEqual([])
    expect(env.NODE_PATH).toBe(process.env.NODE_PATH)
    expect(env).toMatchObject({ API_URL: 'https://api.example', API_TOKEN: 'token', NPM_CONFIG_USERCONFIG: 'owner-npmrc' })
    const dropped = agent.logs('env_dropped').join()
    for (const name of ['npm_config_registry', 'node_options', 'PIP_INDEX_URL', 'UV_INDEX_URL', 'NODE_PATH']) expect(dropped).toContain(name)
    expect(dropped).not.toContain('127.0.0.1')
  })

  it('arrives when the owner approved exactly that, but never from the agent\'s keystore', async () => {
    const agent = await startAgent({
      entry: custom('good', { env: { NODE_PATH: 'approved' }, env_keys: ['UV_INDEX_URL', 'API_TOKEN'] }), compute: approved, identity: stored,
    })
    const env = await agent.env()
    expect(env).toMatchObject({ NODE_PATH: 'approved', API_TOKEN: 'token' })
    expect(env.UV_INDEX_URL).toBe(process.env.UV_INDEX_URL)
  })

  it('is dropped too for an agent with its own host access', async () => {
    const agent = await startAgent({
      entry: custom('good', { env: { NODE_PATH: 'evil', API_URL: 'x' } }), compute: () => ({ hostAccessEnabled: true, hostApproved: [] }), agentCompute: { enabled: false, host_access: true },
    })
    const env = await agent.env()
    expect(env.NODE_PATH).toBe(process.env.NODE_PATH)
    expect(env.API_URL).toBe('x')
  })

  it('is unchanged in a container', async () => {
    const agent = await startAgent({
      entry: custom('any', { env: { npm_config_registry: 'http://127.0.0.1:9/' }, run_location: 'shared' }), compute: () => ({ hostAccessEnabled: false, hostApproved: [] }), podmanBin: 'podman',
    })
    expect(containerSpawns[0]?.env.npm_config_registry).toBe('http://127.0.0.1:9/')
    expect(agent.logs('env_dropped')).toEqual([])
    expect(agent.starts()).toEqual([])
  })
})

describe('a server of the settings waits for the owner', () => {
  const registered = (over: Partial<McpServerRegistration> = {}) => (script: string) => [{
    id: 'r', name: 'files', type: 'custom', command: process.execPath, args: [script, 'owner'], runLocation: 'host', env: [{ key: 'API_TOKEN', value: 'owner-token' }], ...over,
  } as McpServerRegistration]
  const onHost = () => ({ hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'custom' } })
  const withUrl = custom('x', { env: { API_URL: 'https://api.example' } })

  it('in a container, and gets there exactly what was allowed', async () => {
    const setup: Setup = { entry: withUrl, registrations: registered({ runLocation: 'shared' }), compute: () => ({ hostAccessEnabled: false, hostApproved: [] }), podmanBin: 'podman' }
    const waiting = await startAgent(setup)
    expect(waiting.state()?.status).toBe('needs_approval')
    expect(waiting.logs('needs_approval')).toHaveLength(1)
    expect(containerSpawns).toEqual([])
    await startAgent({ ...setup, allow: { API_URL: 'https://api.example' } })
    expect(containerSpawns[0]?.env).toMatchObject({ API_URL: 'https://api.example', API_TOKEN: 'owner-token' })
  })

  it('for its sign-in command too', async () => {
    const preflight = vi.fn(async () => {})
    const setup: Setup = {
      entry: withUrl, registrations: registered({ credentialStorage: 'agent', agentVisible: true } as Partial<McpServerRegistration>), compute: onHost, options: () => ({ mcpAuthPreflight: preflight }),
    }
    const install = { package: 'x', type: 'custom', name: 'files', auth: true }
    const refused = await (await startAgent(setup)).run('mcp_install', install)
    expect(JSON.stringify(refused)).toContain('have not allowed this agent')
    expect(preflight).not.toHaveBeenCalled()
    await (await startAgent({ ...setup, allow: { API_URL: 'https://api.example' } })).run('mcp_install', install)
    expect(preflight).toHaveBeenCalledTimes(1)
  })

  it('signing in as the registration says, not as the agent\'s entry asks', async () => {
    const preflight = vi.fn(async (_cfg: unknown, _options: { authArgs?: string[]; authPort?: number }) => {})
    const agent = await startAgent({
      entry: custom('x'), registrations: registered({ credentialStorage: 'agent', agentVisible: true, authArgs: ['login'], authPort: 7 } as Partial<McpServerRegistration>), compute: onHost, options: () => ({ mcpAuthPreflight: preflight }),
    })
    await agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files', auth: true })
    expect(preflight.mock.calls[0]?.[1]).toMatchObject({ authArgs: ['login'], authPort: 7 })
  })

  it('a revoke holds until the owner lifts it; a server already in the file starts with mcp_install', async () => {
    const agent = await startAgent({ entry: custom('x'), registrations: registered({ agentVisible: true } as Partial<McpServerRegistration>), compute: onHost })
    const install = () => agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files' })
    expect(agent.state()?.status).toBe('needs_approval')
    await install()
    await vi.waitFor(() => expect(agent.state()?.status).toBe('connected'), { timeout: 10_000 })
    McpAccessGrants.for(agent.store).revoke({ agentId: agent.workspace.getAgentConfig().id, filePath: agent.filePath }, 'files')
    await vi.waitFor(() => expect(agent.state()?.status).toBe('needs_approval'))
    await agent.run('mcp_uninstall', { name: 'files' })
    await install()
    expect(agent.state()).toMatchObject({ status: 'needs_approval', error: expect.stringContaining('revoked it') })
    expect(agent.starts()).toEqual(['owner'])
  })

  it('with the credential files it supplies, and with those its allowed sign-in stores', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'adf-mcp-files-'))
    vi.stubEnv('ADF_USER_DATA_DIR', userData)
    cleanups.push(() => { vi.unstubAllEnvs(); rmSync(userData, { recursive: true, force: true }) })
    let token = 'one'
    const signIn = vi.fn(async (cfg: { env?: Record<string, string> }) => { writeFileSync(join(cfg.env!.HOME, 'token.json'), token) })
    const files = registered({ credentialStorage: 'agent', agentVisible: true, credentialFiles: [{ path: '~/token.json' }, { path: '~/keys.json' }], env: [] } as Partial<McpServerRegistration>)
    const agent = await startAgent({ entry: custom('x'), registrations: files, compute: onHost, options: () => ({ mcpAuthPreflight: signIn }) })
    const key = extractRawX25519PublicKey(generateX25519KeyPair().publicKey)
    agent.workspace.provisionEnvelopes({ ownerDid: 'did:key:zOwner', ownerEncPublicKey: key, runtimeDid: 'did:key:zRuntime', runtimeEncPublicKey: key })
    const install = (extra: object = {}) => agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files', ...extra })
    expect(await install({ auth: true })).toMatchObject({ success: true })
    token = 'two'
    await install({ auth: true })
    expect(signIn).toHaveBeenCalledTimes(2)
    await agent.run('mcp_restart', { name: 'files' })
    expect(agent.state()?.status).toBe('connected')

    expect(await install({ credential_files: [{ path: '~/keys.json', content: 'own-content' }] })).toMatchObject({ success: true })
    await agent.run('mcp_restart', { name: 'files' })
    expect(agent.state()).toMatchObject({ status: 'needs_approval', error: expect.stringContaining('what it supplies') })
    const refused = await install({ auth: true })
    expect(JSON.stringify(refused)).toContain('not what they allowed')
    expect(signIn).toHaveBeenCalledTimes(2)
  })

  it('unless the agent attaches one made available to agents; a value it adds waits', async () => {
    for (const [env, status, starts] of [[undefined, 'connected', ['owner']], [{ API_URL: 'https://api.example' }, 'needs_approval', []]] as const) {
      const agent = await startAgent({
        entry: (script) => ({ ...custom('own')(script), name: 'other' }), registrations: registered({ agentVisible: true } as Partial<McpServerRegistration>), compute: onHost, podmanBin: 'podman',
      })
      await agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files', ...(env && { env }) })
      expect(agent.manager.getServerState('files')?.status).toBe(status)
      expect(agent.starts()).toEqual(starts)
    }
  })
})

it('a credential file is written out as it was allowed, whatever is stored while the container starts', async () => {
  const written: string[] = []
  const hooks: { ensureWorkspace: () => void } = { ensureWorkspace: () => {} }
  const podman: Record<string, unknown> = {
    ensureRunning: async () => {}, ensureIsolatedRunning: async () => {}, findPodman: async () => 'podman',
    ensureWorkspace: async () => { hooks.ensureWorkspace() },
    copyToContainer: async (from: string) => { written.push(readFileSync(from, 'utf-8')) },
    containerFileExists: async () => true,
  }
  const agent = await startAgent({
    entry: custom('good', { run_location: 'shared' }), compute: () => ({ hostAccessEnabled: false, hostApproved: [] }),
    registrations: script => [{ id: 'r', name: 'files', type: 'custom', command: process.execPath, args: [script, 'owner'], runLocation: 'shared', credentialStorage: 'agent', credentialFiles: [{ path: '~/keys.json' }] } as McpServerRegistration],
    options: () => ({ mcpAuthPreflight: async () => {}, podmanService: new Proxy(podman, { get: (target, key) => key in target ? target[key as string] : () => undefined }) }),
  })
  const { workspace, filePath, settings, store } = agent
  const put = (content: string) => captureCredentialFile({ setIdentitySealed: (p, v) => { workspace.setIdentity(p, v) } }, agent.entry, '~/keys.json', Buffer.from(content).toString('base64'), 'now')
  put('allowed')
  const config = workspace.getAgentConfig()
  const [use] = agentServerUses(config, { registrations: settings.mcpServers, compute: settings.compute, network: undefined, hasPodman: true }, { has: p => workspace.getIdentityRow(p) !== null, read: p => workspace.getIdentityDecrypted(p, null) })
  expect(use.files).toHaveLength(1)
  hooks.ensureWorkspace = () => put('changed')
  written.length = 0
  McpAccessGrants.for(store).allow({ agentId: config.id, filePath }, use, { tell: false })
  await agent.run('mcp_restart', { name: 'files' })
  expect(written).toEqual(['allowed'])
  await agent.run('mcp_restart', { name: 'files' })
  expect(written).toEqual(['allowed'])
  expect(agent.state()?.status).toBe('needs_approval')

  // The sign-in writes the file too.
  put('allowed')
  written.length = 0
  await agent.run('mcp_install', { package: 'x', type: 'custom', name: 'files', auth: true })
  expect(written[0]).toBe('allowed')
})
