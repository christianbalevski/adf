/**
 * An edit to an existing mcp.servers entry reconnects that server on a
 * running agent, through the daemon's runtime builder and the same connect
 * as an added server. Proof is each connect attempt the MCP manager receives
 * (the servers here never start, so every attempt fails and is recorded).
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { McpClientManager } from '../../../src/main/services/mcp-client-manager'
import { createHeadlessAgent } from '../../../src/main/runtime/headless'
import { createDispatch, createEvent, type AdfEventDispatch } from '../../../src/shared/types/adf-event.types'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'
import type { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'

let script: LLMResponse[] = []
class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted'
  readonly providerId = 'anthropic'
  readonly modelId = 'scripted'
  async createMessage(): Promise<LLMResponse> {
    return script.shift() ?? text('ok')
  }
  async validateConfig(): Promise<{ valid: boolean }> { return { valid: true } }
}
const text = (t: string): LLMResponse => ({ id: `r-${Math.random()}`, content: [{ type: 'text', text: t }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
const toolUse = (name: string, input: Record<string, unknown>): LLMResponse => ({
  id: `t-${Math.random()}`,
  content: [{ type: 'tool_use', id: `tu-${Math.random().toString(36).slice(2)}`, name, input }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 1, output_tokens: 1 },
})
const chat = (message: string): AdfEventDispatch => createDispatch(createEvent({
  type: 'chat',
  source: 'mcp-edit-test',
  data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: message }], created_at: Date.now() } },
}), { scope: 'agent' })

// Saves through a real runtime builder are slow on a loaded machine.
vi.setConfig({ testTimeout: 20_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  script = []
})

async function waitFor(predicate: () => boolean, ms = 5000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const server = (name: string, extra: Partial<McpServerConfig> = {}): McpServerConfig =>
  ({ name, transport: 'stdio', command: `/nonexistent/adf-mcp-${name}`, args: [], source: 'manual', ...extra } as McpServerConfig)

async function startAgent(servers: McpServerConfig[], registrations: unknown[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-edit-'))
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'mcp-edit', provider: new ScriptedProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  config.mcp = { ...(config.mcp ?? {}), servers }
  workspace.setAgentConfig(config)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(),
    settings: { get: (key: string) => (key === 'mcpServers' ? registrations : undefined) } as never,
  }).build({ workspace, filePath, config, provider: new ScriptedProvider() })
  cleanups.push(() => agent.disposeAsync())
  await agent.start()
  const manager = agent.mcpManager!
  // Every configured server has been tried once at start.
  await waitFor(() => servers.every(s => !s.source && !registrations.length || !!manager.getServerState(s.name)))
  await sleep(50)
  const attempts: McpServerConfig[] = []
  const original = manager.connect.bind(manager)
  vi.spyOn(manager, 'connect').mockImplementation(async (cfg, opts) => {
    attempts.push(structuredClone(cfg))
    return original(cfg, opts)
  })
  const disconnects = vi.spyOn(manager, 'disconnect')
  const save = (change: (c: AgentConfig) => void) => {
    const next = workspace.getAgentConfig()
    change(next)
    workspace.setAgentConfig(next)
    return agent.applyConfigChange(workspace.getAgentConfig())
  }
  const sysUpdate = agent.registry.get('sys_update_config') as SysUpdateConfigTool
  const agentUpdate = async (path: string, value: unknown) => {
    const result = await sysUpdate.execute({ path, action: 'set', value }, workspace)
    expect(result.isError, JSON.stringify(result)).toBeFalsy()
  }
  const events: AgentExecutionEvent[] = []
  agent.executor.on('event', (e: AgentExecutionEvent) => events.push(e))
  const byName = (name: string) => attempts.filter(a => a.name === name)
  return { agent, workspace, manager, attempts, byName, disconnects, save, agentUpdate, events }
}

const entry = (c: AgentConfig, name: string) => c.mcp!.servers!.find(s => s.name === name)!

describe('mcp.servers edits on a running agent', () => {
  it('only the edited server reconnects, with the new entry', async () => {
    const env = await startAgent([server('one'), server('two')])
    env.save(c => { entry(c, 'one').command = '/nonexistent/edited' })
    await waitFor(() => env.byName('one').length === 1)
    await sleep(50)
    expect(env.byName('one')[0].command).toBe('/nonexistent/edited')
    expect(env.byName('two')).toEqual([])
  })

  it('an unrelated save, and the runtime writing available_tools and env_schema, reconnect nothing', async () => {
    const env = await startAgent([server('one')])
    env.save(c => { c.description = 'unrelated' })
    env.save(c => {
      entry(c, 'one').available_tools = ['a', 'b']
      entry(c, 'one').env_schema = [{ key: 'TOKEN', scope: 'agent' } as never]
      entry(c, 'one').env_keys = ['TOKEN']
      entry(c, 'one').restricted = true
    })
    await env.agentUpdate('description', 'again')
    await sleep(100)
    expect(env.attempts).toEqual([])
    expect(env.disconnects).not.toHaveBeenCalled()
  })

  it('an edit to a field pinned by the Settings registration reconnects nothing', async () => {
    const registration = { id: 'reg', name: 'pinned', type: 'custom', command: '/nonexistent/registered', args: [] }
    const env = await startAgent([server('pinned', { source: undefined })], [registration])
    env.save(c => { entry(c, 'pinned').command = '/nonexistent/agent-written' })
    await sleep(100)
    expect(env.attempts).toEqual([])
  })

  it('a broken edit is tried once and not again on an unrelated save', async () => {
    const env = await startAgent([server('one')])
    env.save(c => { entry(c, 'one').args = ['--broken'] })
    await waitFor(() => env.byName('one').length === 1)
    env.save(c => { c.description = 'unrelated' })
    await sleep(100)
    expect(env.byName('one')).toHaveLength(1)
  })

  it('two quick edits end on the second', async () => {
    const env = await startAgent([server('one')])
    env.save(c => { entry(c, 'one').command = '/nonexistent/first' })
    env.save(c => { entry(c, 'one').command = '/nonexistent/second' })
    await waitFor(() => env.byName('one').length >= 1)
    await sleep(150)
    expect(env.byName('one').at(-1)!.command).toBe('/nonexistent/second')
  })

  it('a restart by the agent counts as applied: the next unrelated save reconnects nothing', async () => {
    const env = await startAgent([server('one')])
    // What mcp_restart does after its own write: connect with the file's entry.
    env.workspace.setAgentConfig({ ...env.workspace.getAgentConfig(), mcp: { servers: [server('one', { command: '/nonexistent/restarted' })] } } as AgentConfig)
    const restart = env.agent.registry.get('mcp_restart')
    if (restart) {
      await restart.execute({ name: 'one' }, env.workspace).catch(() => {})
      await waitFor(() => env.byName('one').length === 1)
    }
    const before = env.attempts.length
    env.save(c => { c.description = 'unrelated' })
    await sleep(100)
    expect(env.attempts.length).toBe(before)
  }, 15_000)

  it('an install by the agent counts as applied: the next unrelated save reconnects nothing, also when its connect failed', async () => {
    const env = await startAgent([])
    // What mcp_install does: write the server into the file, then connect it.
    env.workspace.setAgentConfig({ ...env.workspace.getAgentConfig(), mcp: { servers: [server('installed')] } } as AgentConfig)
    const install = env.agent.registry.get('mcp_install') as unknown as { onServerInstalled: (name: string) => Promise<unknown> }
    await install.onServerInstalled('installed')
    expect(env.byName('installed')).toHaveLength(1)
    env.save(c => { c.description = 'unrelated' })
    await env.agentUpdate('description', 'again')
    await sleep(100)
    expect(env.byName('installed')).toHaveLength(1)
  })

  it('A: a server skipped at start connects once a save gives it a source', async () => {
    const env = await startAgent([server('late', { source: undefined })])
    expect(env.manager.getServerState('late')).toBeNull()
    env.save(c => { entry(c, 'late').source = 'manual' })
    await waitFor(() => env.byName('late').length === 1)
  })

  it('C: uninstalled, then added back by an owner save before any reconcile, it connects again', async () => {
    const env = await startAgent([server('one')])
    const uninstall = env.agent.registry.get('mcp_uninstall') as unknown as { onServerUninstalled?: (name: string) => unknown }
    const callback = Object.values(uninstall as unknown as Record<string, unknown>).find(v => typeof v === 'function') as (name: string) => unknown
    // What mcp_uninstall does: drop the entry from the file, then its callback.
    env.workspace.setAgentConfig({ ...env.workspace.getAgentConfig(), mcp: { servers: [] } } as AgentConfig)
    await callback('one')
    env.save(c => { c.mcp = { servers: [server('one')] } })
    await waitFor(() => env.byName('one').length === 1)
  })

  for (const [label, path, value, check] of [
    ['command', 'mcp.servers.one.command', '/nonexistent/approved', (s: McpServerConfig) => s.command === '/nonexistent/approved'],
    ['args', 'mcp.servers.one.args', ['--approved'], (s: McpServerConfig) => s.args?.[0] === '--approved'],
    ['env', 'mcp.servers.one.env', { MODE: 'approved' }, (s: McpServerConfig) => s.env?.MODE === 'approved'],
  ] as const) {
    it(`an edit of ${label} through sys_update_config waits for approval; denied changes nothing, approved reconnects`, async () => {
      const env = await startAgent([server('one')])
      for (const approve of [false, true]) {
        env.events.length = 0
        script = [toolUse('sys_update_config', { path, value }), text('done')]
        const turn = env.agent.dispatch(chat('edit'))
        await waitFor(() => env.events.some(e => e.type === 'tool_approval_request'))
        await sleep(50)
        expect(env.attempts).toEqual([])
        const request = env.events.find(e => e.type === 'tool_approval_request')!
        env.agent.executor.resolveHilTask((request.payload as { requestId: string }).requestId, approve)
        await turn
        await waitFor(() => !env.agent.executor.isTurnActive())
        if (!approve) {
          await sleep(100)
          expect(env.attempts).toEqual([])
        } else {
          await waitFor(() => env.byName('one').some(a => check(a)))
          expect(env.byName('one')).toHaveLength(1)
        }
      }
    }, 20_000)
  }
})

describe('an edit racing the initial connect', () => {
  it('B: the end state is the new entry only', async () => {
    const proto = McpClientManager.prototype
    const original = proto.connect
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const effective: string[] = []
    let first = true
    const spy = vi.spyOn(proto, 'connect').mockImplementation(async function (this: McpClientManager, cfg, opts) {
      if (cfg.name === 'one' && first) { first = false; await gate }
      if (!opts?.signal?.aborted) effective.push(cfg.command ?? '')
      return original.call(this, cfg, opts)
    })
    cleanups.push(() => spy.mockRestore())
    const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-race-'))
    const filePath = join(dir, 'agent.adf')
    createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'race', provider: new ScriptedProvider() }).dispose()
    const workspace = AdfWorkspace.open(filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), mcp: { servers: [server('one', { command: '/nonexistent/old' })] } } as AgentConfig)
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new ScriptedProvider(), autostart: true } as never)
    cleanups.push(() => agent.disposeAsync())
    const started = agent.start()
    await sleep(50)
    const next = workspace.getAgentConfig()
    next.mcp!.servers![0].command = '/nonexistent/new'
    workspace.setAgentConfig(next)
    agent.applyConfigChange(workspace.getAgentConfig())
    await sleep(100)
    release()
    await started
    await sleep(200)
    expect(effective.at(-1)).toBe('/nonexistent/new')
    expect(effective).not.toContain('/nonexistent/old')
  })
})
