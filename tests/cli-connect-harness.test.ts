/**
 * `adf connect --tools` and `--record`: real MCP clients over one real daemon
 * (RuntimeService + HTTP API).
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(process.env.ADF_USER_DATA_DIR ?? '.', 'electron')
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-cli-connect', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createConnectServer, runConnect, type ConnectOptions } from '../src/main/cli/connect'
import type { AppIo } from '../src/main/cli/connect-apps'
import { LoadedSessions, RECORD_TOOL, TurnRecorder } from '../src/main/cli/connect-record'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { DaemonClient } from '../src/shared/daemon-client/client'
import { DaemonError } from '../src/shared/daemon-client/types'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'
import type { AgentExecutor } from '../src/main/runtime/agent-executor'
import type { AgentExecutionEvent } from '../src/shared/types/ipc.types'

vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  RuntimeGate._resetForTests()
})

const harness = { name: 'claude-code', version: '1' }
const tool = (name: string, patch: object) => (config: AgentConfig): AgentConfig => ({
  ...config,
  tools: config.tools.some((t) => t.name === name)
    ? config.tools.map((t) => (t.name === name ? { ...t, ...patch } : t))
    : [...config.tools, { name, enabled: true, visible: true, ...patch }],
})

async function setup(seed: { config?: Array<(config: AgentConfig) => AgentConfig>; files?: Record<string, string>; chats?: string[] } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'harness-')))
  const filePath = join(dir, 'agent-1.adf')
  const provider = new MockLLMProvider()
  const model = vi.spyOn(provider, 'createMessage')
  /** What the model was sent last, once it was asked `count` times. */
  const seen = async (count: number) => { await vi.waitFor(() => expect(model.mock.calls.length).toBeGreaterThanOrEqual(count), 5_000); return JSON.stringify(model.mock.calls.at(-1)![0].messages) }
  const created = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider,
    createOptions: { handle: 'agent-1', autostart: false, start_in_state: 'idle' } })
  const { workspace } = created
  for (const change of seed.config ?? []) workspace.setAgentConfig(change(workspace.getAgentConfig()))
  for (const [path, content] of Object.entries(seed.files ?? {})) workspace.writeFile(path, content)
  for (const text of seed.chats ?? []) workspace.appendToLoop('user', [{ type: 'text', text }])
  const agentId = workspace.getAgentConfig().id
  created.dispose()

  const data: Record<string, unknown> = { reviewedAgents: [agentId], trackedDirectories: [dir] }
  const settings = {
    get: (key: string) => data[key],
    set: (key: string, value: unknown) => { data[key] = value },
    getAll: () => ({ ...data }),
    update: (values: Record<string, unknown>) => { Object.assign(data, values) },
  }
  const codeSandboxService = new CodeSandboxService()
  cleanups.push(() => codeSandboxService.destroyAll())
  const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, providerFactory: () => provider,
    agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService }) })
  cleanups.push(async () => {
    for (const agent of runtime.listAgents()) await runtime.unloadAgent(agent.id, { mode: 'immediate' })
    for (const doc of runtime.listOpenDocuments()) runtime.closeDocument(doc.filePath, 'released')
  })
  const server = createDaemonHttpApi(runtime, { settingsStore: settings })
  await server.listen({ host: '127.0.0.1', port: 0 })
  cleanups.push(() => server.close())
  const client = new DaemonClient({ baseUrl: `http://127.0.0.1:${(server.server.address() as AddressInfo).port}` })
  const sessionsDir = join(dir, 'sessions')

  const app = async (options: Partial<ConnectOptions> = {}) => {
    const mcp = new Client({ name: 'claude-code', version: '1' })
    const connect = await createConnectServer({ agent: filePath, client, version: '0', sessionsDir, ...options })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([connect.connect(a), mcp.connect(b)])
    cleanups.push(() => mcp.close())
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await mcp.callTool({ name, arguments: args })
      return { text: (result.content as Array<{ text: string }>)[0].text, error: result.isError === true }
    }
    const hook = async (event: string, session: string, text: string, model = 'model-1') =>
      (JSON.parse((await call(RECORD_TOOL, { event, session, text, model })).text) as { systemMessage?: string }).systemMessage ?? null
    return { mcp, call, hook }
  }
  /** What the loop holds, as `role: text`. */
  const history = async () => {
    const { sessionId } = await client.createClientSession({ client: 'test', version: '0' })
    await client.holdClientSessionDocument(sessionId, { filePath })
    const { entries } = await client.request<{ entries: Array<{ role: string; content_json: Array<{ type: string; text?: string }> }> }>('GET', `/agents/${agentId}/loop`, { query: { limit: 200 } })
    await client.endClientSession(sessionId)
    return entries.map((e) => `${e.role}: ${e.content_json.map((b) => b.text ?? b.type).join('|')}`)
  }
  return { filePath, agentId, runtime, client, model, seen, app, history }
}

describe('adf connect --tools', () => {
  it('adds two tools, and only with the flag', async () => {
    const { app } = await setup()
    const names = async (options: Partial<ConnectOptions>) => (await (await app(options)).mcp.listTools()).tools.map((t) => t.name)
    const plain = ['load_agent', 'list_files', 'read_file', 'write_file', 'read_history']
    expect(await names({})).toEqual(plain)
    expect(await names({ tools: true })).toEqual([...plain, 'list_agent_tools', 'use_agent_tool'])
    // The hooks' tool is never offered to the model.
    expect(await names({ record: true })).toEqual(plain)
  })

  it('never starts the agent', async () => {
    const { app, runtime } = await setup()
    const { call } = await app({ tools: true })
    for (const [name, args] of [['list_agent_tools', {}], ['use_agent_tool', { name: 'fs_list' }]] as const) {
      expect(await call(name, args)).toMatchObject({ error: true, text: expect.stringContaining('is not running in ADF') })
    }
    expect((await call('load_agent')).text).toContain('it is not running now')
    expect(runtime.listAgents()).toEqual([])
  })

  it('calls the agent\'s tools under the owner\'s rules', async () => {
    const { app, runtime, filePath, agentId } = await setup({
      config: [tool('fs_list', { enabled: true, restricted: false }), tool('fs_write', { enabled: false }), tool('fs_delete', { enabled: true, restricted: true })],
      files: { 'notes.md': 'hello' },
    })
    await runtime.loadAgent(filePath)
    const { call } = await app({ tools: true })
    const listed = (await call('list_agent_tools')).text
    expect(listed).toContain('fs_list: ')
    for (const name of ['fs_write', 'fs_delete', 'say', 'ask', 'loop_compact', 'loop_clear', 'sys_code']) expect(listed, name).not.toMatch(new RegExp(`^${name}: `, 'm'))
    expect((await call('list_agent_tools', { name: 'fs_list' })).text).toContain('Input schema:')

    expect(await call('use_agent_tool', { name: 'fs_list', input: {} })).toMatchObject({ error: false, text: expect.stringContaining('notes.md') })
    expect(await call('use_agent_tool', { name: 'fs_write', input: { path: 'a.md', content: 'secret-input', _authorized: true } })).toMatchObject({ error: true, text: expect.stringContaining('disabled') })
    expect(await call('use_agent_tool', { name: 'fs_delete', input: { path: 'notes.md', _authorized: true } })).toMatchObject({ error: true, text: expect.stringContaining('approval for each call') })
    // Methods of code that are not tools of the agent.
    for (const name of ['get_identity', 'model_invoke', 'loop_inject', 'authorize_file', 'nothing']) {
      expect((await call('use_agent_tool', { name })).error, name).toBe(true)
    }
    const { workspace } = runtime.getAgentWorkspace(agentId)!
    expect(workspace.readFile('notes.md')).toBe('hello')
    expect(workspace.readFile('a.md')).toBeNull()
    const rows = workspace.getLogs(50).filter((row) => row.origin === 'harness')
    expect(rows.map((row) => row.target).reverse()).toEqual(['fs_list', 'fs_write', 'fs_delete', 'get_identity', 'model_invoke', 'loop_inject', 'authorize_file', 'nothing'])
    expect(rows.at(-1)).toMatchObject({ event: 'tool_call', message: 'claude-code called fs_list' })
    expect(JSON.stringify(rows)).not.toContain('secret-input')
  })

  it.each([[{ enabled: false, restricted: false }, 'disabled'], [{ enabled: true, restricted: true }, 'approval for each call']])('sys_lambda follows the owner\'s switches: %j', async (patch, reason) => {
    const { runtime, filePath, agentId, client } = await setup({ config: [tool('sys_lambda', patch)], files: { 'lib/a.ts': 'export function main() { return "ran" }' } })
    await runtime.loadAgent(filePath)
    expect(await client.callTool(agentId, 'sys_lambda', { harness, input: { source: 'lib/a.ts:main' } })).toMatchObject({ isError: true, content: expect.stringContaining(reason) })
  })

  it('says that a call without an answer can still run', async () => {
    const { app, runtime, filePath, client } = await setup()
    await runtime.loadAgent(filePath)
    const { call } = await app({ tools: true })
    vi.spyOn(client, 'callTool').mockRejectedValueOnce(new DaemonError('Cannot reach daemon: fetch failed', null))
    expect(await call('use_agent_tool', { name: 'fs_write' })).toMatchObject({ error: true, text: expect.stringContaining('The call can still run') })
  })

  it('forged privilege flags do not pass file protection', async () => {
    const { runtime, filePath, agentId, client } = await setup({ config: [tool('fs_write', { enabled: true, restricted: false })], files: { 'fixed.md': 'keep' } })
    await runtime.loadAgent(filePath)
    const { workspace } = runtime.getAgentWorkspace(agentId)!
    workspace.setFileProtection('fixed.md', 'read_only')
    const call = client.callTool(agentId, 'fs_write', { harness, input: { mode: 'write', path: 'fixed.md', content: 'x', _authorized: true, _protection_override: true } })
    // It waits for the owner; the file stays as it is.
    const first = await Promise.race([call.then(() => 'answered', () => 'failed'), new Promise((done) => setTimeout(() => done('waiting'), 700))])
    expect(first).toBe('waiting')
    expect(workspace.readFile('fixed.md')).toBe('keep')
    call.catch(() => {})
  })
})

describe('POST /agents/{id}/turns/record', () => {
  const turn = (key: string, text = 'hi') => ({ key, harness, model: 'model-1', messages: [{ role: 'user' as const, text }, { role: 'assistant' as const, text: `re ${text}` }] })

  it('adds a turn once, and the next ADF turn sees it', async () => {
    const { runtime, filePath, agentId, client, model, seen, history } = await setup({ chats: ['before'] })
    await runtime.loadAgent(filePath)
    await runtime.sendChat(agentId, 'first')
    await seen(1)
    const { executor } = (runtime as unknown as { requireAgent(id: string): { agent: { executor: AgentExecutor } } }).requireAgent(agentId).agent
    await vi.waitFor(() => expect(executor.isTurnActive()).toBe(false))
    const events: AgentExecutionEvent[] = []
    executor.on('event', (event: AgentExecutionEvent) => events.push(event))
    const recorded = await client.recordTurn(agentId, turn('k1'))
    expect(recorded).toMatchObject({ duplicate: false })
    expect(await client.recordTurn(agentId, turn('k1'))).toEqual({ duplicate: true })
    expect((await history()).filter((line) => line.endsWith('hi'))).toEqual(['user: hi', 'assistant: re hi'])
    expect(model).toHaveBeenCalledTimes(1)
    // An open transcript shows the turn at once.
    expect(events.map((e) => e.type)).toEqual(['chat_updated'])
    expect(JSON.stringify(events[0].payload)).toContain('re hi')
    await runtime.sendChat(agentId, 'second')
    expect(await seen(2)).toContain('re hi')
  })

  it('refuses a malformed turn', async () => {
    const { runtime, filePath, agentId, client } = await setup()
    await runtime.loadAgent(filePath)
    for (const bad of [{}, { ...turn('k'), key: 'a b' }, { ...turn('k'), messages: [] }, { ...turn('k'), harness: {} }, { ...turn('k'), messages: [{ role: 'system', text: 'x' }] }, { ...turn('k'), messages: [{ role: 'user', text: ' ' }] }]) {
      await expect(client.recordTurn(agentId, bad as never)).rejects.toMatchObject({ status: 400 })
    }
    await expect(client.recordTurn(agentId, { ...turn('k'), loop: 'nope' })).rejects.toMatchObject({ status: 404 })
  })

  it('waits for a running turn, then gives up without writing', async () => {
    const { runtime, filePath, agentId, history } = await setup()
    await runtime.loadAgent(filePath)
    const { executor } = (runtime as unknown as { requireAgent(id: string): { agent: { executor: { isTurnActive(): boolean } } } }).requireAgent(agentId).agent
    const active = vi.spyOn(executor, 'isTurnActive').mockReturnValue(true)
    await expect(runtime.recordHarnessTurn(agentId, turn('k'), 120)).rejects.toMatchObject({ statusCode: 409, code: 'loop_busy' })
    expect((await history()).some((line) => line.includes('hi'))).toBe(false)
    const late = runtime.recordHarnessTurn(agentId, turn('k'), 5_000)
    setTimeout(() => active.mockReturnValue(false), 150)
    expect(await late).toMatchObject({ duplicate: false })
  })
})

describe('adf connect --record', () => {
  const S = 'session-1'

  it('records from the turn that loads the agent, for an agent that does not run', async () => {
    const { app, history, runtime, filePath, seen, agentId } = await setup()
    const { call, hook } = await app({ record: true })
    await hook('prompt', S, 'unrelated')
    expect(await hook('stop', S, 'unrelated reply')).toBeNull()
    await hook('prompt', S, 'work with agent-1')
    expect((await call('load_agent')).text).toContain('This conversation is recorded')
    expect(await hook('stop', S, 'ready')).toContain('saved to agent-1')
    // An interrupted turn has no stop: its prompt is kept with the next turn.
    await hook('prompt', S, 'stopped')
    await hook('prompt', S, 'go on')
    expect(await hook('stop', S, 'done')).toBeNull()
    expect(runtime.listAgents()).toEqual([])
    const expected = ['user: work with agent-1', 'assistant: ready', 'user: stopped', 'user: go on', 'assistant: done']
    expect(await history()).toEqual(expected)
    await runtime.loadAgent(filePath)
    await runtime.sendChat(agentId, 'next')
    const sent = await seen(1)
    for (const line of expected) expect(sent).toContain(line.split(': ')[1])
  })

  it('keeps recording a resumed conversation, and not another one', async () => {
    const { app, history } = await setup()
    const first = await app({ record: true })
    await first.hook('prompt', S, 'one')
    await first.call('load_agent')
    await first.hook('stop', S, 'r1')
    const resumed = await app({ record: true })
    await resumed.hook('prompt', S, 'two')
    await resumed.hook('stop', S, 'r2')
    await resumed.hook('prompt', 'session-2', 'other')
    await resumed.hook('stop', 'session-2', 'other reply')
    expect(await history()).toEqual(['user: one', 'assistant: r1', 'user: two', 'assistant: r2'])
  })

  it('says so when nothing can be recorded', async () => {
    const { app } = await setup()
    expect((await (await app()).call('load_agent')).text).toContain('This conversation is not recorded')
  })

  it('records from the reply on when the agent was loaded before the first hook', async () => {
    const { app, history } = await setup()
    const { call, hook } = await app({ record: true })
    expect((await call('load_agent')).text).toContain('not known yet whether this conversation is recorded')
    expect(await hook('stop', S, 'r1')).toContain('saved to agent-1')
    await hook('prompt', S, 'two')
    await hook('stop', S, 'r2')
    expect(await history()).toEqual(['assistant: r1', 'user: two', 'assistant: r2'])
  })

  it('shows a failure, and sends the turn again with the next one', async () => {
    const { app, history, client } = await setup()
    const { call, hook } = await app({ record: true })
    await hook('prompt', S, 'one')
    await call('load_agent')
    const down = vi.spyOn(client, 'recordTurn').mockRejectedValueOnce(new Error('agent-1 is busy.'))
    expect(await hook('stop', S, 'r1')).toMatch(/last turn is not in agent-1's history: agent-1 is busy\. ADF tries again/)
    down.mockRestore()
    await hook('prompt', S, 'two')
    await hook('stop', S, 'r2')
    expect(await history()).toEqual(['user: one', 'assistant: r1', 'user: two', 'assistant: r2'])
  })
})

describe('TurnRecorder', () => {
  const S = 'session-1'
  const recorder = (send: (turn: { messages: Array<{ text: string }> }) => Promise<unknown>) => {
    const loaded = new Set<string>()
    const it = new TurnRecorder('agent-1', send, { has: (s) => loaded.has(s), add: (s) => { loaded.add(s) } })
    const turn = async (text: string) => { await it.hook({ event: 'prompt', session: S, text }); return it.hook({ event: 'stop', session: S, text: `re ${text}` }) }
    return { it, turn }
  }

  it('does not save a prompt that was interrupted before the agent was loaded', async () => {
    const sent: string[] = []
    const { it: rec, turn } = recorder(async (t) => { sent.push(...t.messages.map((m) => m.text)) })
    await rec.hook({ event: 'prompt', session: S, text: 'private' })
    await rec.hook({ event: 'prompt', session: S, text: 'work with agent-1' })
    rec.loaded()
    await rec.hook({ event: 'stop', session: S, text: 'ready' })
    await turn('next')
    expect(sent).toEqual(['work with agent-1', 'ready', 'next', 're next'])
  })

  it('sends each turn once and in order when hooks overlap', async () => {
    const sent: string[] = []
    const { it: rec } = recorder(async (t) => { await new Promise((done) => setTimeout(done, 20)); sent.push(t.messages[0].text) })
    rec.loaded()
    // Claude Code stopped waiting for a stop hook: the next ones arrive while it still sends.
    await Promise.all(['a', 'b', 'c'].map((text) => rec.hook({ event: 'stop', session: S, text })))
    expect(sent).toEqual(['a', 'b', 'c'])
  })

  it('drops a turn that the daemon will never take, and saves the next one', async () => {
    const sent: string[] = []
    const { it: rec, turn } = recorder(async (t) => { if (t.messages[0].text === 'big') throw new DaemonError('Request body is too large', 413); sent.push(t.messages[0].text) })
    rec.loaded()
    expect(await turn('big')).toMatch(/cannot be saved to agent-1's history: Request body is too large/)
    await turn('small')
    expect(sent).toEqual(['small'])
  })

  it('keeps the file of a conversation that is still used', () => {
    const dir = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'sessions-'))
    const sessions = new LoadedSessions(dir, 'a.adf')
    sessions.add(S)
    const file = join(dir, readdirSync(dir)[0])
    utimesSync(file, 1, 1)
    expect(sessions.has(S)).toBe(true)
    expect(Date.now() - statSync(file).mtimeMs).toBeLessThan(60_000)
  })

  it('never cuts an emoji in half', async () => {
    const { app, history } = await setup()
    const { call, hook } = await app({ record: true })
    await hook('prompt', S, 'x'.repeat(39_999) + '\u{1F600}' + 'y'.repeat(10))
    await call('load_agent')
    await hook('stop', S, 'r1')
    const [first] = await history()
    expect(first).toContain('[Cut at 40000 of 40011 characters.]')
    expect(first).not.toMatch(/[\uD800-\uDFFF]/)
  })
})

describe('adf connect --add claude --record', () => {
  const run = async (args: string[], client: DaemonClient, apps: AppIo, pluginDir: string) => {
    let out = '', err = ''
    const code = await runConnect(args, { stdout: (t) => { out += t }, stderr: (t) => { err += t } },
      { client, local: true, apps, version: '0', interactive: true, command: ['node', '/x/adf.js'], pluginDir }).catch((e: Error) => { err += e.message; return 1 })
    return { code, out, err }
  }
  const claude = (answer: (args: string[]) => { code: number; output: string } | undefined = () => undefined) => {
    const calls: string[] = []
    const apps: AppIo = { find: async (name) => [name], run: async (_command, args) => {
      calls.push(args.join(' '))
      return answer(args) ?? { code: args[1] === 'get' ? 1 : 0, output: '' }
    } }
    return { apps, calls }
  }

  it('adds one plugin with the server and its hooks, and can run again', async () => {
    const { client, filePath } = await setup()
    const dir = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'plugins-'))
    const { apps, calls } = claude()
    const added = await run([filePath, '--tools', '--add', 'claude', '--record'], client, apps, dir)
    expect(added).toMatchObject({ code: 0, err: '' })
    expect(added.out).toContain('claude plugin uninstall agent-1@adf')
    expect(added.out).toContain('Anyone who gets the file can read them.')
    expect(calls).toEqual(['mcp get agent-1', `plugin marketplace add ${dir}`, 'plugin marketplace update adf', 'plugin install agent-1@adf --scope user'])
    const plugin = JSON.parse(readFileSync(join(dir, 'agent-1', '.claude-plugin', 'plugin.json'), 'utf8'))
    expect(plugin.mcpServers['agent-1']).toEqual({ type: 'stdio', command: 'node', args: ['/x/adf.js', 'connect', filePath, '--tools', '--record'] })
    expect(plugin.hooks.Stop[0].hooks[0]).toMatchObject({ type: 'mcp_tool', server: 'plugin:agent-1:agent-1', tool: RECORD_TOOL })
    expect(JSON.parse(readFileSync(join(dir, '.claude-plugin', 'marketplace.json'), 'utf8')).plugins).toEqual([{ name: 'agent-1', source: './agent-1' }])
    expect((await run([filePath, '--add', 'claude', '--record'], client, apps, dir)).code).toBe(0)
  })

  it('never replaces another agent or a server that is there', async () => {
    const one = await setup(), two = await setup()
    const dir = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'plugins-'))
    await run([one.filePath, '--add', 'claude', '--record'], one.client, claude().apps, dir)
    const listed = claude((args) => (args[1] === 'list' ? { code: 0, output: 'agent-1@adf' } : undefined))
    expect((await run([two.filePath, '--add', 'claude', '--record'], two.client, listed.apps, dir)).err).toContain('claude plugin uninstall agent-1@adf')
    expect(readFileSync(join(dir, 'agent-1', '.claude-plugin', 'plugin.json'), 'utf8')).toContain(JSON.stringify(one.filePath))
    const taken = claude((args) => (args[1] === 'get' ? { code: 0, output: '' } : undefined))
    const empty = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'plugins-'))
    expect((await run([one.filePath, '--add', 'claude', '--record'], one.client, taken.apps, empty)).err).toContain('claude mcp remove --scope user agent-1')
    expect(existsSync(join(empty, 'agent-1'))).toBe(false)
  })

  it('does not add the server beside the plugin of the same agent', async () => {
    const { client, filePath } = await setup()
    const dir = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'plugins-'))
    await run([filePath, '--add', 'claude', '--record'], client, claude().apps, dir)
    const withPlugin = claude((args) => (args[1] === 'list' ? { code: 0, output: '  > agent-1@adf\n    Version: 1.0.0' } : undefined))
    expect((await run([filePath, '--add', 'claude'], client, withPlugin.apps, dir)).err).toContain('claude plugin uninstall agent-1@adf')
    expect(withPlugin.calls).toEqual(['plugin list'])
    // The plugin was removed, or the listed one is another agent's.
    const without = claude((args) => (args[1] === 'list' ? { code: 0, output: '  > my-agent-1@adf' } : undefined))
    expect((await run([filePath, '--add', 'claude'], client, without.apps, dir)).code).toBe(0)
  })

  it('is not refused for another plugin whose name ends the same way', async () => {
    const one = await setup(), two = await setup()
    const dir = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'plugins-'))
    await run([one.filePath, '--add', 'claude', '--record'], one.client, claude().apps, dir)
    const { apps } = claude((args) => (args[1] === 'list' ? { code: 0, output: '> my-agent-1@adf' } : undefined))
    expect((await run([two.filePath, '--add', 'claude', '--record'], two.client, apps, dir)).code).toBe(0)
    expect(readFileSync(join(dir, 'agent-1', '.claude-plugin', 'plugin.json'), 'utf8')).toContain(JSON.stringify(two.filePath))
  })

  it('--record needs --add claude; --tools reaches every app', async () => {
    const { client, filePath } = await setup()
    const { apps, calls } = claude()
    for (const args of [[filePath, '--record'], [filePath, '--record', '--add', 'codex']]) {
      expect(await run(args, client, apps, 'unused')).toMatchObject({ code: 2, err: expect.stringContaining('--add claude') })
    }
    expect(calls).toEqual([])
    const shown = await run([filePath, '--tools'], client, apps, 'unused')
    expect(shown.out).toMatch(/codex mcp add agent-1 "--" .*--tools/)
    expect(shown.out).toContain('what its tools return')
  })
})
