/**
 * Editing and removing MCP servers that really run (small stdio servers),
 * through the daemon's runtime builder: what stays callable, and which
 * version of an entry wins. mcp-server-edit.test.ts counts the connects.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { NETWORK_FILE } from '../../../src/shared/utils/agent-network'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { hostApprovalDigest } from '../../../src/shared/utils/mcp-host-approval'
import type { Tool } from '../../../src/main/tools/tool.interface'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'

// Each case starts and stops real processes.
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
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

/** Answers tools/list with one tool, `who`, which returns the label it was started with. */
const SERVER = `
const out = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') out({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'who', version: '1' } } })
  else if (method === 'tools/list') out({ id, result: { tools: [{ name: 'who', description: 'who', inputSchema: { type: 'object' } }] } })
  else if (method === 'tools/call') out({ id, result: { content: [{ type: 'text', text: process.argv[2] }] } })
  else out({ id, result: {} })
}).on('close', () => process.exit(0))
`

async function startAgent(entries: Array<(script: string, agentId: string) => McpServerConfig>, options: Record<string, unknown> = {}, compute?: AgentConfig['compute'], offline = false) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-live-'))
  const script = join(dir, 'server.cjs')
  writeFileSync(script, SERVER)
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'mcp-live', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  if (offline) {
    workspace.getDatabase().writeFile(NETWORK_FILE, Buffer.from('{"mode":"offline"}'), 'application/json', 'read_only')
  }
  workspace.setAgentConfig({ ...workspace.getAgentConfig(), mcp: { servers: entries.map(entry => entry(script, workspace.getAgentConfig().id)) }, ...(compute ? { compute } : {}) } as AgentConfig)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), ...options as never })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
  cleanups.push(async () => {
    await agent.disposeAsync()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may still hold a handle */ }
  })
  await agent.start()
  const manager = agent.mcpManager!
  const save = (change: (config: AgentConfig) => void) => {
    const next = workspace.getAgentConfig()
    change(next)
    workspace.setAgentConfig(next)
    agent.applyConfigChange(workspace.getAgentConfig())
  }
  const who = async (server: string) => {
    const tool = agent.registry.get(`mcp_${server}_who`)
    return tool ? (await tool.execute({}, workspace)).content : 'no such tool'
  }
  /** By the answer, not the status: a server being closed still says connected. */
  const answers = async (server: string, label: string) => {
    const started = Date.now()
    while (await who(server) !== label) {
      if (Date.now() - started > 15_000) throw new Error(`"${server}" never answered "${label}": ${await who(server)}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  const tool = (name: string) => agent.registry.get(name) as Tool
  return { workspace, manager, save, who, answers, tool, script, status: (name: string) => manager.getServerState(name)?.status }
}

const server = (name: string, label = name, extra: Partial<McpServerConfig> = {}) => (script: string): McpServerConfig =>
  ({ name, transport: 'stdio', command: process.execPath, args: [script, label], source: 'manual', ...extra })
/** Starts, and never answers the handshake. */
const silent = (name: string): McpServerConfig =>
  ({ name, transport: 'stdio', command: process.execPath, args: ['-e', 'process.stdin.on("end", () => process.exit(0)).resume()'], source: 'manual' })
const remove = (config: AgentConfig, name: string) => { config.mcp!.servers = config.mcp!.servers.filter(s => s.name !== name) }
const edit = (config: AgentConfig, name: string, next: McpServerConfig) => { config.mcp!.servers = config.mcp!.servers.map(s => s.name === name ? next : s) }

it('a removed server is not callable while another one is still connecting', async () => {
  const env = await startAgent([server('two')])
  expect(await env.who('two')).toBe('two')
  env.save(c => { c.mcp!.servers.push(silent('slow')) })
  await waitFor(() => env.status('slow') === 'connecting')
  env.save(c => remove(c, 'two'))
  expect(await env.who('two')).toBe('no such tool')
  await waitFor(() => env.manager.getServerState('two') === null)
  expect(env.status('slow')).toBe('connecting')
})

it('an edited server does not run on with its old entry while another one is still connecting', async () => {
  const env = await startAgent([server('two', 'old')])
  env.save(c => { c.mcp!.servers.push(silent('slow')) })
  await waitFor(() => env.status('slow') === 'connecting')
  env.save(c => edit(c, 'two', server('two', 'new')(env.script)))
  expect(await env.who('two')).toContain('is not connected')
  // Restored before the queue got to it: it must come back, not stay closed.
  env.save(c => edit(c, 'two', server('two', 'old')(env.script)))
  env.save(c => remove(c, 'slow'))
  await env.answers('two', 'old')
})

it('moved from this computer to a container that cannot start: the old process stops, and the status says why', async () => {
  const podman = new Proxy({ ensureRunning: async () => {}, findPodman: async () => null } as Record<string, unknown>, {
    get: (target, key) => key in target ? target[key as string] : () => undefined,
  })
  const compute = { hostAccessEnabled: true, hostApproved: ['one'], hostApprovedCommands: { one: {} as Record<string, string> } }
  const env = await startAgent([(script, agentId) => {
    const entry = server('one', 'host', { run_location: 'host' })(script)
    compute.hostApprovedCommands.one[agentId] = hostApprovalDigest(entry)
    return entry
  }], {
    podmanService: podman,
    settings: { get: (key: string) => key === 'compute' ? compute : undefined },
  })
  expect(await env.who('one')).toBe('host')
  env.save(c => { c.mcp!.servers[0].run_location = 'shared' })
  await waitFor(() => env.status('one') === 'needs_compute')
  expect(env.manager.getServerState('one')?.error).toContain('Podman is not installed')
  expect(await env.who('one')).toContain('is not connected')
})

it('an offline template blocks shared, host and HTTP servers before connection even with host grants', async () => {
  const ensureRunning = vi.fn()
  const mcpAuthPreflight = vi.fn()
  const install = vi.fn()
  const podman = new Proxy({ ensureRunning } as Record<string, unknown>, {
    get: (target, key) => key in target ? target[key as string] : () => undefined,
  })
  const compute = { hostAccessEnabled: true, mcpOnHost: true, hostApproved: ['one'], hostApprovedCommands: { one: {} as Record<string, string> } }
  const env = await startAgent([
    (script, agentId) => {
      const entry = server('one', 'host', { run_location: 'host' })(script)
      compute.hostApprovedCommands.one[agentId] = hostApprovalDigest(entry)
      return entry
    },
    server('two', 'shared', { run_location: 'shared' }),
    () => ({ name: 'three', transport: 'http', url: 'https://example.org', source: 'manual' }),
  ], {
    podmanService: podman, mcpAuthPreflight, codeSandboxService: new CodeSandboxService(),
    sandboxPackagesService: { install, getInstalledPackages: () => [] },
    settings: { get: (key: string) => key === 'compute' ? compute : undefined },
  }, { enabled: false, host_access: true }, true)
  for (const name of ['one', 'two', 'three']) {
    expect(env.manager.getServerState(name)?.error).toContain('network limit (Offline)')
  }
  expect(ensureRunning).not.toHaveBeenCalled()
  // Signing in would run a browser and a port on this computer.
  const signIn = await env.tool('mcp_install').execute({ package: 'some-server', name: 'four', type: 'npm', args: [], auth: true }, env.workspace)
  expect(signIn.content).toContain('cannot sign in to an MCP server')
  expect(mcpAuthPreflight).not.toHaveBeenCalled()
  env.save(c => { c.tools.push({ name: 'npm_install', enabled: true, visible: true } as never) })
  const npm = await env.tool('npm_install').execute({ name: 'left-pad' }, env.workspace)
  expect(npm).toMatchObject({ isError: true, content: expect.stringContaining('cannot install packages on this computer') })
  expect(install).not.toHaveBeenCalled()
})

it('a server copied from an agent stays in the own container of an isolated agent, and in the shared one of others', async () => {
  const start = async (enabled: boolean) => {
    const started: string[] = []
    const podman = new Proxy({
      ensureRunning: async () => { started.push('shared') },
      ensureIsolatedRunning: async () => { started.push('isolated') },
      findPodman: async () => null,
    } as Record<string, unknown>, { get: (target, key) => key in target ? target[key as string] : () => undefined })
    const settings: Record<string, unknown> = {
      compute: { hostAccessEnabled: true, mcpOnHost: true, hostApproved: [] },
      mcpServers: [{ id: 'mcp:1', name: 'one', type: 'custom', command: 'node', runLocation: 'shared', keepsOwnContainer: true }],
    }
    const env = await startAgent([server('one', 'x', { run_location: 'host' })], { podmanService: podman, settings: { get: (key: string) => settings[key] } }, { enabled })
    await waitFor(() => env.status('one') === 'needs_compute')
    return started
  }
  expect(await start(true)).toEqual(['isolated'])
  expect(await start(false)).toEqual(['shared'])
})

it('an edit during a restart that is still preparing ends on the new entry', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let preparing = 0
  const env = await startAgent([server('one', 'old')], { uvManager: { ensureUv: async () => { preparing++; await gate; return process.execPath } } })
  // The entry the restart reads is a uv package; getting uv is slow.
  const stored = env.workspace.getAgentConfig()
  edit(stored, 'one', server('one', 'old', { pypi_package: 'old' })(env.script))
  env.workspace.setAgentConfig(stored)
  const restart = env.tool('mcp_restart').execute({ name: 'one' }, env.workspace)
  await waitFor(() => preparing === 1)
  env.save(c => edit(c, 'one', server('one', 'new')(env.script)))
  await env.answers('one', 'new')
  release()
  expect((await restart).content).toContain('was edited or removed')
  expect(env.status('one')).toBe('connected')
  expect(await env.who('one')).toBe('new')
})

for (const how of ['a save', 'mcp_uninstall'] as const) {
  it(`removing server "git" through ${how} keeps the tools of "git_hub"`, async () => {
    const env = await startAgent([server('git'), server('git_hub')])
    expect(await env.who('git_hub')).toBe('git_hub')
    if (how === 'a save') env.save(c => remove(c, 'git'))
    else await env.tool('mcp_uninstall').execute({ name: 'git' }, env.workspace)
    await waitFor(() => env.manager.getServerState('git') === null)
    expect(await env.who('git_hub')).toBe('git_hub')
    expect(env.workspace.getAgentConfig().tools.find(t => t.name === 'mcp_git_hub_who')?.enabled).toBe(true)
  })
}
