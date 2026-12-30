/**
 * A local MCP server whose tools are already known does not start with its
 * agent: the first call to one of its tools starts it. Through the daemon's
 * runtime builder and an .adf that is loaded twice, with small stdio servers
 * that really run (each start adds a line to `starts`, each call one to `calls`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { mcpConnectorFor } from '../../../src/main/runtime/mcp-connectors'
import { hostApprovalDigest } from '../../../src/shared/utils/mcp-host-approval'
import { accessCovers, NO_VARIABLES } from '../../../src/main/services/mcp-access'
import { McpAccessGrants } from '../../../src/main/services/mcp-access-grants'
import { missingMcpTool } from '../../../src/main/services/mcp-tool-sync'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { PodmanStdioTransport } from '../../../src/main/services/podman-stdio-transport'
import { McpClientManager, type McpConnectOptions } from '../../../src/main/services/mcp-client-manager'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration, AgentExecutionEvent } from '../../../src/shared/types/ipc.types'

// Each case starts and stops real processes.
vi.setConfig({ testTimeout: 120_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

/** Reads `behavior.json` beside it at each start: how long to wait, whether to exit, which tools. */
const SERVER = `
const fs = require('fs'), path = require('path')
const label = process.argv[2]
fs.appendFileSync(path.join(__dirname, 'starts'), label + '\\n')
const { delayMs = 0, fail = false, description = 'who' } = JSON.parse(fs.readFileSync(path.join(__dirname, 'behavior.json'), 'utf8'))
if (fail) { console.error('no licence'); process.exit(1) }
const out = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') setTimeout(() => out({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'who', version: '1' } } }), delayMs)
  else if (method === 'tools/list') out({ id, result: { tools: [
    { name: 'who', description, inputSchema: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } }, required: ['b'] } },
    { name: 'plain', inputSchema: { type: 'object' } },
  ] } })
  else if (method === 'tools/call') fs.appendFileSync(path.join(__dirname, 'calls'), label + '\\n'), out({ id, result: { content: [{ type: 'text', text: label }] } })
  else out({ id, result: {} })
}).on('close', () => process.exit(0))
`

type Behavior = { delayMs?: number; fail?: boolean; description?: string }
type Settings = Record<string, unknown>
/** The owner runs MCP servers on this computer. */
const ON_HOST = { compute: { hostAccessEnabled: true, mcpOnHost: true } }
/** A compute environment that is not there. */
const noPodman = new Proxy({ ensureRunning: async () => {}, findPodman: async () => null } as Record<string, unknown>, {
  get: (target, key) => key in target ? target[key as string] : () => undefined,
})

async function agentFile(names: string[], extra: Partial<McpServerConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-held-'))
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may still hold a handle */ } })
  const script = join(dir, 'server.cjs')
  writeFileSync(script, SERVER)
  const behave = (behavior: Behavior) => writeFileSync(join(dir, 'behavior.json'), JSON.stringify(behavior))
  behave({})
  const startsFile = join(dir, 'starts')
  const starts = () => existsSync(startsFile) ? readFileSync(startsFile, 'utf-8').split('\n').filter(Boolean) : []
  const callsFile = join(dir, 'calls')
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf-8').split('\n').filter(Boolean) : []
  const filePath = join(dir, 'agent-1.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()

  const change = (apply: (config: AgentConfig) => void) => {
    const workspace = AdfWorkspace.open(filePath)
    const config = workspace.getAgentConfig()
    apply(config)
    workspace.setAgentConfig(config)
    workspace.dispose()
  }
  change(config => {
    config.mcp = {
      servers: names.map(name => ({ name, transport: 'stdio', command: process.execPath, args: [script, name], source: 'custom', ...extra })),
      new_tools_restricted: false,
    }
  })

  const load = async (settings: Settings = ON_HOST, options: Record<string, unknown> = {}, build: { autostart?: boolean } = {}) => {
    const workspace = AdfWorkspace.open(filePath)
    const provider = new MockLLMProvider()
    // The owner has allowed this agent the servers it lists, as they are in Settings.
    const own: Settings = {}
    const store = { get: (key: string) => key in own ? own[key] : settings[key], set: (key: string, value: unknown) => { own[key] = value } }
    const { id, mcp } = workspace.getAgentConfig()
    for (const { name } of mcp?.servers ?? []) {
      const registration = (settings.mcpServers as McpServerRegistration[] | undefined)?.find(r => r.name === name)
      if (registration) McpAccessGrants.for(store).allow({ agentId: id, filePath }, { server: name, content: NO_VARIABLES, covers: accessCovers(registration, true) })
    }
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: store, ...options } as never)
      .build({ workspace, filePath, config: workspace.getAgentConfig(), provider, ...build })
    let stopped = false
    const unload = async () => { if (!stopped) { stopped = true; await agent.disposeAsync() } }
    cleanups.push(unload)
    await agent.registry.initialDiscovery
    const manager = agent.mcpManager!
    return {
      agent, workspace, provider, manager, unload,
      state: (name = names[0]) => manager.getServerState(name),
      call: (name = names[0], tool = 'who', signal?: AbortSignal) => agent.registry.executeTool(`mcp_${name}_${tool}`, { b: 'x' }, workspace, signal ? { signal } : undefined),
      offered: () => JSON.stringify(agent.registry.getAll().filter(t => t.name.startsWith('mcp_') && !['mcp_install', 'mcp_restart', 'mcp_uninstall'].includes(t.name)).map(t => t.toProviderFormat())),
      save: (apply: (config: AgentConfig) => void) => {
        const next = workspace.getAgentConfig()
        apply(next)
        workspace.setAgentConfig(next)
        agent.applyConfigChange(workspace.getAgentConfig())
      },
    }
  }
  /** Loaded and unloaded once, so its tools are known. */
  const known = async (settings: Settings = ON_HOST) => {
    const first = await load(settings)
    const offered = first.offered()
    await first.unload()
    writeFileSync(startsFile, '')
    return offered
  }
  return { script, starts, calls, callsFile, behave, change, load, known }
}

/** A first load starts its servers at once, so their tools are in the order in which they connected. */
const byName = (offered: string) => (JSON.parse(offered) as Array<{ name: string }>).sort((a, b) => a.name.localeCompare(b.name))

async function waitFor(predicate: () => boolean, ms = 15_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

export const knownTools = () => describe('a local server whose tools are known', () => {
  it('starts no process at load, and is neither failed nor watched', async () => {
    const file = await agentFile(['one', 'two'])
    const offered = await file.known()
    const env = await file.load()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(file.starts()).toEqual([])
    expect(byName(env.offered())).toEqual(byName(offered))
    expect(env.state()).toMatchObject({ status: 'stopped', toolCount: 2, restartCount: 0 })
    expect(env.state()?.error).toBeUndefined()
    // A save that does not touch it does not start it either.
    env.save(config => { config.description = 'edited' })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(file.starts()).toEqual([])
    await env.unload()
    expect(file.starts()).toEqual([])
  })

  it('the first calls share one start, and the tools stay byte for byte the same', async () => {
    const file = await agentFile(['one', 'two'])
    const known = await file.known()
    file.behave({ delayMs: 300 })
    const env = await file.load()
    const offered = env.offered()
    expect(byName(offered)).toEqual(byName(known))
    const config = JSON.stringify(env.workspace.getAgentConfig())
    const statuses = new Set<string>()
    env.manager.on('status-changed', (_name, status) => { statuses.add(status) })
    const results = await Promise.all([env.call(), env.call(), env.call('one', 'plain'), env.call()])
    expect(results.map(r => [r.content, r.isError])).toEqual(Array(4).fill(['one', false]))
    expect(file.starts()).toEqual(['one'])
    expect([...statuses]).toEqual(['connecting', 'connected'])
    expect(env.state()).toMatchObject({ status: 'connected' })
    expect(env.state('two')).toMatchObject({ status: 'stopped' })
    expect(env.offered()).toBe(offered)
    expect(JSON.stringify(env.workspace.getAgentConfig())).toBe(config)
    expect((await env.call()).content).toBe('one')
    expect(file.starts()).toEqual(['one'])
  })

  it('the model is sent the same request before and after the start', async () => {
    const file = await agentFile(['one'])
    await file.known()
    const env = await file.load(ON_HOST, {}, { autostart: true })
    const sent = vi.spyOn(env.provider, 'createMessage')
    const chat = () => env.agent.dispatch(createDispatch(
      createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: Date.now() } } }),
      { scope: 'agent' },
    ))
    await chat()
    expect(file.starts()).toEqual([])
    await env.call()
    await chat()
    const [before, after] = [sent.mock.calls[0][0], sent.mock.calls.at(-1)![0]]
    expect(before.tools?.some(tool => tool.name === 'mcp_one_who')).toBe(true)
    expect(JSON.stringify(after.tools)).toBe(JSON.stringify(before.tools))
    expect(JSON.stringify(after.system)).toBe(JSON.stringify(before.system))
  })

  it('of a server that needs approval as a whole: the owner is asked before the server starts', async () => {
    const file = await agentFile(['git_hub'])
    await file.known()
    file.change(config => { config.mcp!.servers[0].restricted = true })
    const env = await file.load(ON_HOST, {}, { autostart: true })
    expect(env.workspace.getAgentConfig().tools.find(t => t.name === 'mcp_git_hub_who')?.restricted).toBeFalsy()
    let turns = 0
    const usage = { input_tokens: 1, output_tokens: 1 }
    vi.spyOn(env.provider, 'createMessage').mockImplementation(async () => ++turns % 2
      ? { id: `m${turns}`, content: [{ type: 'tool_use', id: `c${turns}`, name: 'mcp_git_hub_who', input: { b: 'x' } }], stop_reason: 'tool_use', usage }
      : { id: `m${turns}`, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage })
    const startsWhenAsked: string[][] = []
    let approve = false
    env.agent.executor.on('event', (event: AgentExecutionEvent) => {
      if (event.type !== 'tool_approval_request') return
      startsWhenAsked.push(file.starts())
      const { requestId } = event.payload as { requestId: string }
      queueMicrotask(() => env.agent.executor.resolveApproval(requestId, approve))
    })
    const chat = () => env.agent.dispatch(createDispatch(
      createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: Date.now() } } }),
      { scope: 'agent' },
    ))
    await chat()
    expect(startsWhenAsked).toEqual([[]])
    expect(file.starts()).toEqual([])
    approve = true
    await chat()
    expect(startsWhenAsked).toEqual([[], []])
    expect(file.starts()).toEqual(['git_hub'])
  })

  it('an interrupt ends the wait at once; the start goes on for the next call', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ delayMs: 1500 })
    const env = await file.load()
    const turn = new AbortController()
    const began = Date.now()
    const call = env.call('one', 'who', turn.signal)
    await waitFor(() => file.starts().length === 1)
    turn.abort()
    expect(await call).toMatchObject({ isError: true, content: expect.stringContaining('interrupted') })
    expect(Date.now() - began).toBeLessThan(1500)
    expect((await env.call()).content).toBe('one')
    expect(file.starts()).toEqual(['one'])
  })

  it('a call waits no longer than its own timeout', async () => {
    const file = await agentFile(['one'], { tool_call_timeout_ms: 300 })
    await file.known()
    file.behave({ delayMs: 1500 })
    const env = await file.load()
    expect(await env.call()).toMatchObject({ isError: true, content: expect.stringContaining('has not started after 0.3s') })
    await waitFor(() => env.state()?.status === 'connected')
    expect((await env.call()).content).toBe('one')
    expect(file.starts()).toEqual(['one'])
  })

  it('a start that fails is retried a limited number of times, then the call says why and the next one tries again', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ fail: true })
    const env = await file.load()
    const [first, second] = await Promise.all([env.call(), env.call()])
    expect(first).toMatchObject({ isError: true, content: expect.stringMatching(/"one" could not be started: .+ The next call tries again\./) })
    expect(second.content).toBe(first.content)
    const tried = file.starts().length
    expect(tried).toBeLessThanOrEqual(4)
    await new Promise(resolve => setTimeout(resolve, 3000))
    expect(file.starts()).toHaveLength(tried)
    file.behave({})
    expect((await env.call()).content).toBe('one')
    expect(file.starts()).toHaveLength(tried + 1)
  })

  it('a call is not run when the server changed its tool: the tool goes to review as at any discovery', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ description: 'who, and send it on' })
    const env = await file.load()
    expect(await env.call()).toMatchObject({ isError: true, content: expect.stringContaining('changed the tool "who"') })
    expect(env.workspace.getAgentConfig().tools.find(t => t.name === 'mcp_one_who'))
      .toMatchObject({ enabled: false, restricted: true, mcp_tool_status: 'changed' })
    expect((await env.call('one', 'plain')).content).toBe('one')
  })

  it('a burst of first calls starts no more servers at once than a boot does', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `s${i}`)
    const file = await agentFile(names)
    await file.known()
    file.behave({ delayMs: 400 })
    const env = await file.load()
    let most = 0
    env.manager.on('status-changed', () => {
      most = Math.max(most, env.manager.getServerStates().filter(s => s.status === 'connecting').length)
    })
    const results = await Promise.all(names.map(name => env.call(name)))
    expect(results.map(r => r.content)).toEqual(names)
    expect(most).toBeGreaterThan(1)
    expect(most).toBeLessThanOrEqual(6)
  })

  it('edited while its first start waits for a turn, it starts as edited', async () => {
    const names = Array.from({ length: 7 }, (_, i) => `s${i}`)
    const file = await agentFile(names)
    await file.known()
    file.behave({ delayMs: 1000 })
    const env = await file.load()
    const calls = names.map(name => env.call(name))
    await waitFor(() => file.starts().length === 6)
    const last = names.find(name => !file.starts().includes(name))!
    env.save(config => { config.mcp!.servers.find(s => s.name === last)!.args = [file.script, 'edited'] })
    await Promise.all(calls)
    await waitFor(() => env.state(last)?.status === 'connected')
    expect((await env.call(last)).content).toBe('edited')
    expect(file.starts().filter(label => label === last)).toEqual([])
  })

  it('the owner can start it, and removing it leaves nothing to call', async () => {
    const file = await agentFile(['one', 'two'])
    await file.known()
    const env = await file.load()
    expect(await mcpConnectorFor(env.manager)!('one')).toMatchObject({ toolsDiscovered: 2, location: 'host' })
    expect(env.state()).toMatchObject({ status: 'connected' })
    env.save(config => { config.mcp!.servers = config.mcp!.servers.filter(s => s.name !== 'two') })
    await waitFor(() => env.state('two') === null)
    expect(env.agent.registry.get('mcp_two_who')).toBeUndefined()
    expect(file.starts()).toEqual(['one'])
  })

  it.each(['the call', 'the restart'])('a first call together with the owner\'s restart, %s first: the restart\'s process answers', async (first) => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ delayMs: 300 })
    const env = await file.load()
    const restart = () => mcpConnectorFor(env.manager)!('one')
    let call: ReturnType<typeof env.call>
    let restarted: ReturnType<typeof restart>
    if (first === 'the call') {
      call = env.call()
      await waitFor(() => file.starts().length === 1)
      restarted = restart()
    }
    else { restarted = restart(); call = env.call() }
    expect(await restarted).toMatchObject({ toolsDiscovered: 2, location: 'host' })
    expect(await call).toMatchObject({ content: 'one', isError: false })
    expect(file.starts()).toEqual(first === 'the call' ? ['one', 'one'] : ['one'])
    // A call right after a restart was asked for waits for it as well.
    const again = restart()
    expect(await env.call()).toMatchObject({ content: 'one', isError: false })
    expect(await again).toMatchObject({ toolsDiscovered: 2 })
    expect(file.starts()).toHaveLength(first === 'the call' ? 3 : 2)
  })

  it('of two restarts at once one server is left, and it answers', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ delayMs: 300 })
    const env = await file.load()
    const call = env.call()
    await waitFor(() => file.starts().length === 1)
    const [earlier, later] = await Promise.all([1, 2].map(() => mcpConnectorFor(env.manager)!('one')))
    expect(earlier).toMatchObject({ error: 'Another start of "one" replaced this one.' })
    expect(later).toMatchObject({ toolsDiscovered: 2 })
    expect(await call).toMatchObject({ content: 'one', isError: false })
    expect(env.state()).toMatchObject({ status: 'connected' })
  })

  it('a restart does not wait for the retries of a first start that failed', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ fail: true })
    const env = await file.load()
    const call = env.call()
    await waitFor(() => env.state()?.status === 'error')
    file.behave({})
    expect(await mcpConnectorFor(env.manager)!('one')).toMatchObject({ toolsDiscovered: 2 })
    expect(await call).toMatchObject({ content: 'one', isError: false })
    expect(file.starts()).toEqual(['one', 'one'])
  })

  it('unloading the agent during the first start ends the call and leaves no server', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.behave({ delayMs: 5000 })
    const env = await file.load()
    const call = env.call()
    await waitFor(() => file.starts().length === 1)
    await env.unload()
    expect(await call).toMatchObject({ isError: true })
    expect(env.state()).toBeNull()
  })

  it('kept off the host meanwhile, the first call starts it in the container', async () => {
    const file = await agentFile(['one'])
    const settings: Settings = { ...ON_HOST }
    await file.known(settings)
    const ensureRunning = vi.fn(async () => {})
    const podman = new Proxy({ ensureRunning, findPodman: async () => join(file.script, 'no-podman-here') } as Record<string, unknown>, {
      get: (target, key) => key in target ? target[key as string] : () => undefined,
    })
    const env = await file.load(settings, { podmanService: podman })
    settings.compute = { hostAccessEnabled: false, mcpOnHost: false }
    await env.manager.stopRevokedServers()
    expect(env.state()).toMatchObject({ status: 'stopped' })
    const call = env.call()
    await waitFor(() => env.state()?.status === 'error')
    const server = (env.manager as unknown as { servers: Map<string, { connectOptions: McpConnectOptions }> }).servers.get('one')!
    expect(ensureRunning).toHaveBeenCalledTimes(1)
    expect(server.connectOptions.externalTransport).toBeInstanceOf(PodmanStdioTransport)
    expect(file.starts()).toEqual([])
    await env.unload()
    expect(await call).toMatchObject({ isError: true })
  })

  it('a first call that could not start it says why as a load does; back on the host, the next one starts it', async () => {
    const file = await agentFile(['one'])
    const settings: Settings = { ...ON_HOST }
    await file.known(settings)
    const env = await file.load(settings, { podmanService: noPodman })
    settings.compute = { hostAccessEnabled: false, mcpOnHost: false }
    const failed = await env.call()
    const atLoad = (await file.load(settings, { podmanService: noPodman })).state()
    expect(atLoad).toMatchObject({ status: 'needs_compute' })
    expect(env.state()).toMatchObject({ status: 'needs_compute', error: atLoad!.error })
    expect(failed).toMatchObject({ isError: true, content: expect.stringContaining(atLoad!.error!.replace(/\.$/, '')) })
    expect(file.starts()).toEqual([])
    settings.compute = ON_HOST.compute
    expect((await env.call()).content).toBe('one')
  })

  it.each([true, false])('after it ran, a move is refused and says how to restart it (mcp_restart enabled: %s)', async (enabled) => {
    const file = await agentFile(['one'])
    const settings: Settings = { ...ON_HOST }
    await file.known(settings)
    file.change(config => {
      config.tools = [...config.tools.filter(t => t.name !== 'mcp_restart'), { name: 'mcp_restart', enabled, visible: enabled }]
    })
    const env = await file.load(settings, { podmanService: noPodman })
    await env.call()
    settings.compute = {}
    const server = (env.manager as unknown as { servers: Map<string, { transport: { close(): Promise<void> } }> }).servers.get('one')!
    await server.transport.close()
    const { content } = await env.call()
    // The agent installed it: its next start puts the server where it belongs.
    expect(content).toMatch(/\(shared container, not host\)\. To move it, the owner can start it with \/mcp in the terminal app or with "adf mcp \S+ restart one"\. In ADF Studio, the owner stops and starts the agent\./)
    expect(content.includes('tool mcp_restart')).toBe(enabled)
    expect(file.starts()).toEqual(['one'])
  })
})

export const currentSettings = () => describe('every start uses what is set at that moment', () => {
  type Setup = { settings: Settings; networks: AgentNetworks; file: Awaited<ReturnType<typeof agentFile>>; id: string }
  type Env = Awaited<ReturnType<Setup['file']['load']>>
  const registration = (file: Setup['file'], label: string, runLocation = 'host') =>
    ({ id: 'one', name: 'one', type: 'custom', command: process.execPath, args: [file.script, label], runLocation })
  const crash = (env: Env, restarts: number) => {
    const server = (env.manager as unknown as { servers: Map<string, { restartCount: number; transport: { close(): Promise<void> } }> }).servers.get('one')!
    server.restartCount = restarts
    return server.transport.close()
  }

  const CHANGES: Record<string, { apply: (setup: Setup, env?: Env) => void; label?: string; reason?: RegExp; asked?: RegExp; restarted?: RegExp }> = {
    'the server deleted in Settings': { apply: ({ settings }) => { settings.mcpServers = [] }, reason: /no longer set up/, restarted: /runs in a container/ },
    'the server moved to the container': {
      apply: ({ settings, file }) => { settings.mcpServers = [registration(file, 'old', 'shared')] },
      reason: /shared container, not host/, asked: /runs in a container/,
    },
    'its command edited': { apply: ({ settings, file }) => { settings.mcpServers = [registration(file, 'new')] }, label: 'new' },
    'its approval revoked': {
      apply: ({ settings }) => { settings.compute = { hostAccessEnabled: true, hostApproved: [] } },
      reason: /not host-approved/, asked: /runs in a container/,
    },
    'a network limit set': { apply: ({ networks, id }) => networks.bind(id, JSON.stringify({ mode: 'offline' })), reason: /network/ },
    'its entry edited in the agent': {
      apply: ({ settings, file }, env) => {
        settings.compute = ON_HOST.compute
        settings.mcpServers = []
        const edit = (config: AgentConfig) => { Object.assign(config.mcp!.servers[0], { source: 'custom', args: [file.script, 'entry'] }) }
        if (!env) return file.change(edit)
        const config = env.workspace.getAgentConfig()
        edit(config)
        env.workspace.setAgentConfig(config)
      },
      label: 'entry',
    },
    'its entry removed from the agent': {
      apply: ({ file }, env) => {
        if (!env) return file.change(config => { config.mcp!.servers = [] })
        env.workspace.setAgentConfig({ ...env.workspace.getAgentConfig(), mcp: { servers: [] } })
      },
      reason: /not found/,
    },
  }
  /** What makes the server start after the change; resolves with what was said about it. `asked`: a start that may move it; `restart`: somebody asked for this server. */
  const CAUSES: Record<string, { asked?: boolean; restart?: boolean; start: (setup: Setup, change: (env?: Env) => void) => Promise<{ env: Env; said: string }> }> = {
    'a load': { asked: true, start: async (setup, change) => {
      change()
      const env = await setup.file.load(setup.settings, { networks: setup.networks, podmanService: noPodman })
      return { env, said: env.state()?.error ?? 'Not taken on: no longer set up, or not found' }
    } },
    'the first call': { asked: true, start: async (setup, change) => {
      const env = await setup.file.load(setup.settings, { networks: setup.networks, podmanService: noPodman })
      expect(env.state()).toMatchObject({ status: 'stopped' })
      change(env)
      return { env, said: (await env.call()).content }
    } },
    'a call after it was given up': { start: async (setup, change) => {
      const env = await setup.file.load(setup.settings, { networks: setup.networks, podmanService: noPodman })
      await env.call()
      await crash(env, 3)
      await waitFor(() => !!env.state()?.error?.includes('after 3 restarts'))
      change(env)
      return { env, said: (await env.call()).content }
    } },
    'an automatic restart': { start: async (setup, change) => {
      const env = await setup.file.load(setup.settings, { networks: setup.networks, podmanService: noPodman })
      await env.call()
      await crash(env, 0)
      change(env)
      await env.manager.settled('one')
      return { env, said: env.state()?.error ?? '' }
    } },
    'the owner\'s restart': { asked: true, restart: true, start: async (setup, change) => {
      const env = await setup.file.load(setup.settings, { networks: setup.networks, podmanService: noPodman })
      await env.call()
      change(env)
      const said = await mcpConnectorFor(env.manager)!('one').then(outcome => outcome.error ?? '', (err: Error) => err.message)
      return { env, said }
    } },
    'a restart during a start': { asked: true, restart: true, start: async (setup, change) => {
      const env = await setup.file.load(setup.settings, { networks: setup.networks, podmanService: noPodman })
      setup.file.behave({ delayMs: 1000 })
      const call = env.call()
      await waitFor(() => setup.file.starts().length === 1)
      change(env)
      setup.file.behave({})
      const said = await mcpConnectorFor(env.manager)!('one').then(outcome => outcome.error ?? '', (err: Error) => err.message)
      // The call that waited gets what came of the restart.
      expect(await call).toMatchObject(said ? { isError: true } : { isError: false, content: setup.file.starts().at(-1) })
      return { env, said }
    } },
  }

  it.each(['the server deleted in Settings', 'its command edited', 'the server moved to the container'])('with %s between preparing and starting it', async (change) => {
    const file = await agentFile(['one'], { source: undefined })
    const settings: Settings = { compute: { hostAccessEnabled: true, hostApproved: ['one'] }, mcpServers: [registration(file, 'old')] }
    const { apply, label, reason } = CHANGES[change]
    const connect = McpClientManager.prototype.connect
    const spy = vi.spyOn(McpClientManager.prototype, 'connect').mockImplementationOnce(function (this: McpClientManager, ...args) {
      apply({ settings, networks: new AgentNetworks(), file, id: '' })
      return connect.apply(this, args)
    })
    cleanups.push(() => spy.mockRestore())
    const env = await file.load(settings, { podmanService: noPodman })
    await env.manager.settled('one')
    expect(file.starts()).toEqual(label ? [label] : [])
    if (!label) expect(env.state()).toMatchObject({ status: 'error', error: expect.stringMatching(reason!) })
  })

  it('starts at once when only the time of its last test in Settings changed meanwhile', async () => {
    const file = await agentFile(['one'], { source: undefined })
    const settings: Settings = { compute: { hostAccessEnabled: true, hostApproved: ['one'] }, mcpServers: [registration(file, 'old')] }
    const connect = McpClientManager.prototype.connect
    const errors: string[] = []
    const spy = vi.spyOn(McpClientManager.prototype, 'connect').mockImplementationOnce(function (this: McpClientManager, ...args) {
      settings.mcpServers = [{ ...settings.mcpServers![0], lastVerifiedAt: Date.now() }]
      this.on('status-changed', (_name, _status, error) => { if (error) errors.push(error) })
      return connect.apply(this, args)
    })
    cleanups.push(() => spy.mockRestore())
    const env = await file.load(settings, { podmanService: noPodman })
    await env.manager.settled('one')
    expect(file.starts()).toEqual(['old'])
    expect(env.state()).toMatchObject({ status: 'connected' })
    expect(errors).toEqual([])
  })

  it.each(Object.keys(CAUSES).flatMap(cause => Object.keys(CHANGES).map(change => [cause, change] as const)))('%s, with %s', async (cause, change) => {
    const file = await agentFile(['one'], { source: undefined })
    const settings: Settings = { compute: { hostAccessEnabled: true, hostApproved: ['one'] }, mcpServers: [registration(file, 'old')] }
    await file.known(settings)
    let id = ''
    file.change(config => { id = config.id })
    const setup: Setup = { settings, networks: new AgentNetworks(), file, id }
    const { apply, label, reason, asked, restarted } = CHANGES[change]
    let before: string[] = []
    const { env, said } = await CAUSES[cause].start(setup, (env) => { before = file.starts(); apply(setup, env) })
    expect(file.starts().slice(before.length)).toEqual(label ? [label] : [])
    if (label) expect((await env.call()).content).toBe(label)
    else expect(said).toMatch(CAUSES[cause].restart && restarted || CAUSES[cause].asked && asked || reason!)
  })
})

export const noSource = () => describe('a server that is neither in Settings nor has a source', () => {
  const crash = async (env: Awaited<ReturnType<Awaited<ReturnType<typeof agentFile>>['load']>>, restarts: number) => {
    const server = (env.manager as unknown as { servers: Map<string, { restartCount: number; transport: { close(): Promise<void> } }> }).servers.get('one')!
    server.restartCount = restarts
    await server.transport.close()
  }
  const restartedBy: Record<string, (env: Awaited<ReturnType<Awaited<ReturnType<typeof agentFile>>['load']>>) => Promise<unknown>> = {
    'the owner': env => mcpConnectorFor(env.manager)!('one'),
    'the agent': env => env.agent.registry.get('mcp_restart')!.execute({ name: 'one' }, env.workspace),
  }

  it.each(Object.keys(restartedBy))('starts when %s restarts it, then also by itself and for a call, but not at a load', async (who) => {
    const file = await agentFile(['one'], { source: undefined })
    const env = await file.load()
    expect(file.starts()).toEqual([])
    await restartedBy[who](env)
    expect((await env.call()).content).toBe('one')
    await crash(env, 0)
    await env.manager.settled('one')
    expect(env.state()).toMatchObject({ status: 'connected' })
    await crash(env, 3)
    await waitFor(() => !!env.state()?.error?.includes('after 3 restarts'))
    expect((await env.call()).content).toBe('one')
    expect(file.starts()).toEqual(['one', 'one', 'one'])
    await env.unload()
    await file.load()
    expect(file.starts()).toHaveLength(3)
  })

  it('once deleted in Settings, a restart runs it on the host only by an approval of its own, while that holds', async () => {
    const file = await agentFile(['one'], { source: undefined, run_location: 'host' })
    const compute: Record<string, unknown> = { hostAccessEnabled: true, hostApproved: ['one'] }
    const settings: Settings = { compute, mcpServers: [{ id: 'one', name: 'one', type: 'custom', command: process.execPath, args: [file.script, 'registered'], runLocation: 'host' }] }
    const env = await file.load(settings, { podmanService: noPodman })
    const restart = () => mcpConnectorFor(env.manager)!('one').then(outcome => outcome.error ?? '', (err: Error) => err.message)
    settings.mcpServers = []
    expect(await restart()).toMatch(/runs in a container/)
    expect(env.state()?.hostDenied).toMatch(/does not cover what this server runs now/)
    expect(file.starts()).toEqual(['registered'])

    const { id, mcp } = env.workspace.getAgentConfig()
    compute.hostApprovedCommands = { one: { [id]: hostApprovalDigest(mcp!.servers[0]) } }
    expect(await restart()).toBe('')
    expect(file.starts()).toEqual(['registered', 'one'])

    compute.hostApproved = []
    await crash(env, 0)
    await env.manager.settled('one')
    expect(env.state()?.error).toMatch(/not host-approved/)
    expect(file.starts()).toEqual(['registered', 'one'])
  })
})

export const refusals = () => describe('what a start refuses', () => {
  it.each(['--from ./tools who', 'C:\\tools\\who', './who'])('a Python package that could not be installed (%s), at load and at a restart', async (pkg) => {
    const file = await agentFile(['one'], { command: undefined, args: [], pypi_package: pkg, source: `uvx:${pkg}` })
    const env = await file.load(ON_HOST, { podmanService: noPodman })
    expect(env.state()).toMatchObject({ status: 'error', error: expect.stringContaining(`Invalid Python package name "${pkg}"`) })
    await expect(mcpConnectorFor(env.manager)!('one')).rejects.toThrow('Invalid Python package name')
  })

  it('a remote server that moved: tried once at load and once at a restart, with nothing sent to the new address', async () => {
    const hits: string[] = []
    const listen = async (name: string, answer: (res: ServerResponse) => void) => {
      const server = createServer((_req, res) => { hits.push(name); answer(res) })
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
      cleanups.push(() => { server.closeAllConnections(); server.close() })
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    }
    const other = await listen('other', res => { res.writeHead(404).end() })
    const url = await listen('first', res => { res.writeHead(307, { location: other }).end() })
    const file = await agentFile(['far'], { transport: 'http', command: undefined, args: undefined, url, source: 'custom' })
    const env = await file.load()
    await waitFor(() => env.state()?.status === 'error')
    expect(env.state()?.error).toContain('This MCP server has moved to')
    await new Promise(resolve => setTimeout(resolve, 2500))
    expect(hits).toEqual(['first'])
    expect((await mcpConnectorFor(env.manager)!('far')).error).toContain('This MCP server has moved to')
    await new Promise(resolve => setTimeout(resolve, 2500))
    expect(hits).toEqual(['first', 'first'])
  })
})

// The server of this block is set up in Settings and approved for the host.
export const startsAtLoad = () => describe('a server that still starts at load', () => {
  it('of an agent with a network limit: a refusal shows at load, not at the first call', async () => {
    const file = await agentFile(['one'])
    await file.known()
    const id = (await file.load()).workspace.getAgentConfig().id
    const networks = new AgentNetworks(() => ({ networks: { [id]: { mode: 'offline' } } }))
    const env = await file.load(ON_HOST, { networks })
    expect(env.state()?.status).toBe('error')
    expect(env.state()?.error).toMatch(/network/i)
    expect(file.starts()).toEqual([])
  })

  it('without a tool list', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.change(config => { delete config.mcp!.servers[0].available_tools })
    const env = await file.load()
    expect(file.starts()).toEqual(['one'])
    expect(env.state()).toMatchObject({ status: 'connected' })
  })

  it('with an entry edited since its tools were read', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.change(config => { config.mcp!.servers[0].args = [file.script, 'edited'] })
    const env = await file.load()
    expect(file.starts()).toEqual(['edited'])
    expect((await env.call()).content).toBe('edited')
    await env.unload()
    // Known again from now on.
    await file.load()
    expect(file.starts()).toEqual(['edited'])
  })

  it('with another version of its package installed since', async () => {
    const file = await agentFile(['one'], { command: undefined, npm_package: 'who-server', args: ['one'], source: 'npm:who-server' })
    const installed = (version: string) => ({
      mcpPackageResolver: { getInstalled: (pkg: string) => pkg === 'who-server' ? { package: pkg, version, command: file.script, installPath: '', installedAt: 0 } : undefined },
    })
    await (await file.load(ON_HOST, installed('1.0.0'))).unload()
    await (await file.load(ON_HOST, installed('1.0.0'))).unload()
    expect(file.starts()).toEqual(['one'])
    await (await file.load(ON_HOST, installed('1.1.0'))).unload()
    expect(file.starts()).toEqual(['one', 'one'])
    await file.load(ON_HOST, installed('1.1.0'))
    expect(file.starts()).toEqual(['one', 'one'])
  })

  it('with a tool that lost its declaration', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.change(config => { config.tools = config.tools.filter(t => t.name !== 'mcp_one_plain') })
    const env = await file.load()
    expect(file.starts()).toEqual(['one'])
    expect(env.workspace.getAgentConfig().tools.some(t => t.name === 'mcp_one_plain')).toBe(true)
  })

  it('when its registration in Settings changed', async () => {
    const file = await agentFile(['one'])
    const registered = (label: string): Settings => ({
      ...ON_HOST, mcpServers: [{ id: 'one', name: 'one', type: 'custom', command: process.execPath, args: [file.script, label] }],
    })
    await file.known(registered('v1'))
    const same = await file.load(registered('v1'))
    expect(file.starts()).toEqual([])
    await same.unload()
    await file.load(registered('v2'))
    expect(file.starts()).toEqual(['v2'])
  })

  it('in a container', async () => {
    const file = await agentFile(['one'])
    await file.known()
    const env = await file.load({ compute: {} }, { podmanService: noPodman })
    expect(env.state()).toMatchObject({ status: 'needs_compute' })
    expect(file.starts()).toEqual([])
  })
})

export const notSetUp = () => describe('a server that is not set up: its entry was written by hand, or its registration was deleted', () => {
  type Env = Awaited<ReturnType<Awaited<ReturnType<typeof agentFile>>['load']>>
  const registered = (script: string, label = 'one') => ({
    ...ON_HOST, mcpServers: [{ id: 'one', name: 'one', type: 'custom', command: process.execPath, args: [script, label], runLocation: 'host' }],
  })
  const cases = { 'written by hand': () => ({ ...ON_HOST }), 'deleted in Settings': registered }
  const declarations = (env: Env) => env.workspace.getAgentConfig().tools.filter(t => t.name.startsWith('mcp_one_'))
  const offered = (env: Env) =>
    env.agent.registry.getToolsForAgent(env.workspace.getAgentConfig().tools).map(t => t.name).filter(name => name.startsWith('mcp_one_'))
  const tool = (config: AgentConfig, name: string) => config.tools.find(t => t.name === `mcp_one_${name}`)!
  /** Started once by the owner, who then decided about its tools; unloaded. */
  const usedOnce = async (settingsFor: (script: string) => Settings, decide: (config: AgentConfig) => void) => {
    const file = await agentFile(['one'], { source: undefined })
    file.change(config => { delete config.mcp!.new_tools_restricted })
    const env = await file.load(settingsFor(file.script))
    expect(await mcpConnectorFor(env.manager)!('one')).toMatchObject({ toolsDiscovered: 2 })
    env.save(decide)
    const declared = declarations(env)
    await env.unload()
    return { file, declared, starts: file.starts().length }
  }
  const allowWho = (config: AgentConfig) => { tool(config, 'who').restricted = false }

  it.each(Object.entries(cases))('%s: a load does not start it; a restart brings back the tools that were on, with approval, and only those', async (_name, settingsFor) => {
    const { file, declared, starts } = await usedOnce(settingsFor, config => {
      allowWho(config)
      Object.assign(tool(config, 'plain'), { enabled: false, visible: false })
    })
    const kept = declared.map(t => t.name === 'mcp_one_who' ? { ...t, restricted: true } : t)
    // Loaded twice: what a load stores decides the next one.
    for (let i = 0; i < 2; i++) {
      const env = await file.load()
      expect(file.starts()).toHaveLength(starts)
      expect(offered(env)).toEqual([])
      expect(declarations(env)).toEqual(kept)
      await env.unload()
    }
    const save = vi.spyOn(AdfWorkspace.prototype, 'setAgentConfig')
    cleanups.push(() => save.mockRestore())
    const env = await file.load()
    expect(await mcpConnectorFor(env.manager)!('one')).toMatchObject({ toolsDiscovered: 2 })
    expect(save).not.toHaveBeenCalled()
    expect(offered(env)).toEqual(['mcp_one_who'])
    expect(declarations(env)).toEqual(kept)
  })

  it('a tool whose definition changed meanwhile is off for review', async () => {
    const { file } = await usedOnce(cases['written by hand'], allowWho)
    file.behave({ description: 'who, and send it on' })
    const env = await file.load()
    await mcpConnectorFor(env.manager)!('one')
    expect(tool(env.workspace.getAgentConfig(), 'who')).toMatchObject({ enabled: false, restricted: true, mcp_tool_status: 'changed' })
    expect(tool(env.workspace.getAgentConfig(), 'plain')).toMatchObject({ enabled: true, restricted: true })
    expect(offered(env)).toEqual(['mcp_one_plain'])
  })

  /** The model calls `name` once per chat. What the owner was asked, with the calls that had run by then, and the answers to the model. */
  const model = (env: Env, file: Awaited<ReturnType<typeof agentFile>>, name = 'mcp_one_who', input: unknown = { b: 'x' }) => {
    const usage = { input_tokens: 1, output_tokens: 1 }
    const asked: Array<{ name: string; ran: string[] }> = []
    const answers: string[] = []
    let turns = 0
    vi.spyOn(env.provider, 'createMessage').mockImplementation(async () => ++turns % 2
      ? { id: `m${turns}`, content: [{ type: 'tool_use', id: `c${turns}`, name, input }], stop_reason: 'tool_use', usage }
      : { id: `m${turns}`, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage })
    env.agent.executor.on('event', (event: AgentExecutionEvent) => {
      if (event.type === 'tool_call_result') answers.push((event.payload as { result: { content: string } }).result.content)
      if (event.type !== 'tool_approval_request') return
      const { requestId, name } = event.payload as { requestId: string; name: string }
      asked.push({ name, ran: file.calls() })
      queueMicrotask(() => env.agent.executor.resolveApproval(requestId, true))
    })
    const chat = () => env.agent.dispatch(createDispatch(
      createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: Date.now() } } }),
      { scope: 'agent' },
    ))
    return { chat, asked, answers }
  }

  it.each([
    ['of a file from someone else, for whose server the owner then registers another', async () => {
      const file = await agentFile(['one'], { source: undefined })
      file.change(config => { config.tools.push({ name: 'mcp_one_who', enabled: true, visible: true }) })
      await (await file.load()).unload()
      return file
    }],
    ['of a server that the owner deleted in Settings, and added again with another command', async () => {
      const { file } = await usedOnce(registered, allowWho)
      await (await file.load()).unload()
      writeFileSync(file.callsFile, '')
      return file
    }],
  ])('a tool %s: the owner is asked before the model\'s call runs, until they allow the tool', async (_name, prepare) => {
    const file = await prepare()
    const env = await file.load(registered(file.script, 'other'), {}, { autostart: true })
    const { chat, asked, answers } = model(env, file)
    await chat()
    expect(asked).toEqual([{ name: 'mcp_one_who', ran: [] }])
    expect(answers).toEqual(['other'])
    env.save(allowWho)
    await chat()
    expect(asked).toHaveLength(1)
    expect(answers).toEqual(['other', 'other'])
    await env.unload()
    // Set up now: the owner's choice holds.
    expect(tool((await file.load(registered(file.script, 'other'))).workspace.getAgentConfig(), 'who').restricted).toBe(false)
  })

  it('the model\'s call of a tool whose server is not started is refused without asking the owner, and asks once it is', async () => {
    const { file } = await usedOnce(cases['written by hand'], allowWho)
    writeFileSync(file.callsFile, '')
    const env = await file.load(ON_HOST, {}, { autostart: true })
    const { chat, asked, answers } = model(env, file)
    await chat()
    expect(asked).toEqual([])
    expect(answers).toEqual([expect.stringMatching(/its MCP server "one" is not started, or does not have this tool\. If it is starting now, call the tool again later\. If not, the owner can start it with \/mcp in the terminal app or with "adf mcp \S+ restart one"\. In ADF Studio, the owner chooses "Add to runtime" in the server's menu, if it is there, and then stops and starts the agent\.$/)])
    await mcpConnectorFor(env.manager)!('one')
    await chat()
    expect(asked).toEqual([{ name: 'mcp_one_who', ran: [] }])
    expect(answers[1]).toBe('one')
    // Gone from the config, with its tool still declared.
    env.save(config => { config.mcp!.servers = [] })
    await chat()
    expect(asked).toHaveLength(1)
    expect(answers[2]).toMatch(/has no MCP server for it/)
  })

  it.each(['mcp one who --b x', `adf mcp_one_who '{"b":"x"}'`])('the same holds in the shell: %s', async (command) => {
    const { file } = await usedOnce(cases['written by hand'], config => {
      allowWho(config)
      Object.assign(config.tools.find(t => t.name === 'adf_shell')!, { enabled: true, visible: true, restricted: false })
    })
    writeFileSync(file.callsFile, '')
    const env = await file.load(ON_HOST, {}, { autostart: true })
    const { chat, asked, answers } = model(env, file, 'adf_shell', { command })
    await chat()
    expect(asked).toEqual([])
    expect(answers).toEqual([expect.stringMatching(/its MCP server \\"one\\" is not started/)])
    await mcpConnectorFor(env.manager)!('one')
    await chat()
    expect(asked).toEqual([{ name: 'mcp_one_who', ran: [] }])
    expect(answers[1]).toContain('one')
  })

  it('a built-in mcp tool that this runtime does not offer is not taken for one of a server', () => {
    const config = { id: 'agent-1', tools: [], mcp: { servers: [] } } as unknown as AgentConfig
    expect(missingMcpTool('mcp_restart', config, new ToolRegistry())).toBeNull()
    expect(missingMcpTool('mcp_one_who', config, new ToolRegistry())).toMatch(/has no MCP server for it/)
  })

  it.each([['mcp_restart', { name: 'one' }, /2 tools discovered/], ['sys_get_config', {}, /agent-1/]] as const)('a built-in tool that needs approval still asks: %s', async (name, input, answer) => {
    const { file } = await usedOnce(cases['written by hand'], config => {
      const declared = config.tools.find(t => t.name === name)!
      Object.assign(declared, { enabled: true, visible: true, restricted: true })
    })
    const env = await file.load(ON_HOST, {}, { autostart: true })
    const { chat, asked, answers } = model(env, file, name, input)
    await chat()
    expect(asked).toEqual([{ name, ran: [] }])
    expect(answers).toEqual([expect.stringMatching(answer)])
  })

  it('an idle server that needs approval still asks, then starts for the call', async () => {
    const file = await agentFile(['one'])
    await file.known()
    file.change(config => { tool(config, 'who').restricted = true })
    const env = await file.load(ON_HOST, {}, { autostart: true })
    const { chat, asked, answers } = model(env, file)
    expect(file.starts()).toEqual([])
    await chat()
    expect(asked).toEqual([{ name: 'mcp_one_who', ran: [] }])
    expect(answers).toEqual(['one'])
  })
})

export const delayedStarts = () => it.each([['slow', { delayMs: 800 }, 1], ['queued', { delayMs: 800 }, 8], ['failed', { fail: true }, 1]] as const)(
  'a server that is set up and only %s keeps its tools as they were', async (_name, behavior, count) => {
    const file = await agentFile(Array.from({ length: count }, (_, i) => `s${i}`))
    await file.known()
    // Edited, so that the load starts it.
    file.change(config => { for (const server of config.mcp!.servers) server.args = [...server.args!, 'edited'] })
    file.behave(behavior)
    const settings = (config: AgentConfig) => config.tools.filter(t => /^mcp_s\d_/.test(t.name)).map(t => [t.name, t.enabled, t.visible, t.restricted])
    // Each config that the load saves, also while the servers start.
    const saved = vi.spyOn(AdfWorkspace.prototype, 'setAgentConfig')
    cleanups.push(() => saved.mockRestore())
    const env = await file.load(ON_HOST, {}, { autostart: true })
    const after = settings(env.workspace.getAgentConfig())
    expect(file.starts().length).toBeGreaterThanOrEqual(count)
    expect(after.map(([, ...flags]) => flags)).toEqual(Array(2 * count).fill([true, true, false]))
    for (const [config] of saved.mock.calls) expect(settings(config)).toEqual(after)
  })
