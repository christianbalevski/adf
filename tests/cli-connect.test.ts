/**
 * `adf connect`: an agent as an MCP server for other apps. Real MCP clients
 * talk to real servers over one real daemon (RuntimeService + HTTP API).
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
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
import { createConnectServer, daemonUrlArgs, historyLine, runConnect, setupText } from '../src/main/cli/connect'
import { addToApp, findCodex, type AppIo } from '../src/main/cli/connect-apps'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { DaemonClient } from '../src/shared/daemon-client/client'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'

vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  RuntimeGate._resetForTests()
})

type Seed = { config?: (config: AgentConfig) => AgentConfig; files?: Record<string, string>; reviewed?: boolean; chats?: string[] }

async function setup(seed: Seed = {}) {
  const dir = realpathSync.native(mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'connect-')))
  const filePath = join(dir, 'agent-1.adf')
  const created = createHeadlessAgent({ networks: new AgentNetworks(),
    filePath, name: 'agent-1', provider: new MockLLMProvider(),
    createOptions: { handle: 'agent-1', autostart: false, start_in_state: 'hibernate' },
  })
  const workspace = created.workspace
  if (seed.config) workspace.setAgentConfig(seed.config(workspace.getAgentConfig()))
  for (const [path, content] of Object.entries(seed.files ?? {})) workspace.writeFile(path, content)
  for (const text of seed.chats ?? []) workspace.appendToLoop('user', [{ type: 'text', text }])
  const agentId = workspace.getAgentConfig().id
  created.dispose()

  const data: Record<string, unknown> = { reviewedAgents: seed.reviewed === false ? [] : [agentId], trackedDirectories: [dir] }
  const settings = {
    get: (key: string) => data[key],
    set: (key: string, value: unknown) => { data[key] = value },
    getAll: () => ({ ...data }),
    update: (values: Record<string, unknown>) => { Object.assign(data, values) },
  }
  const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, providerFactory: () => new MockLLMProvider() })
  cleanups.push(async () => {
    for (const agent of runtime.listAgents()) await runtime.unloadAgent(agent.id, { mode: 'immediate' })
    for (const doc of runtime.listOpenDocuments()) runtime.closeDocument(doc.filePath, 'released')
  })
  const server = createDaemonHttpApi(runtime, { settingsStore: settings })
  await server.listen({ host: '127.0.0.1', port: 0 })
  cleanups.push(() => server.close())
  const client = new DaemonClient({ baseUrl: `http://127.0.0.1:${(server.server.address() as AddressInfo).port}` })

  /** One app with the agent added to it. */
  const app = async (agent = filePath) => {
    const mcp = new Client({ name: 'app', version: '0' })
    const connect = await createConnectServer({ agent, client, version: '0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([connect.connect(a), mcp.connect(b)])
    cleanups.push(() => mcp.close())
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await mcp.callTool({ name, arguments: args })
      return { text: (result.content as Array<{ text: string }>)[0].text, error: result.isError === true }
    }
    return { mcp, call }
  }
  return { filePath, agentId, runtime, client, app }
}

const setTool = (name: string, patch: object) => (config: AgentConfig): AgentConfig =>
  ({ ...config, tools: config.tools.map((t) => (t.name === name ? { ...t, ...patch } : t)) })

describe('adf connect', () => {
  it('what one app saves, another app knows, and nothing stays open in between', async () => {
    const { app, runtime } = await setup({ files: { 'mind.md': '# Memory\n' } })
    const [one, two] = [await app(), await app()]
    expect((await one.call('write_file', { path: 'mind.md', mode: 'append', content: 'The launch is on Friday.\n' })).error).toBe(false)
    const loaded = await two.call('load_agent')
    expect(loaded.error).toBe(false)
    expect(loaded.text).toContain('The launch is on Friday.')
    expect(runtime.listOpenDocuments()).toEqual([])
    expect(runtime.listAgents()).toEqual([])
  })

  it('load_agent gives the instructions with their files in place, the memory once, and the skills', async () => {
    const { app } = await setup({
      config: (config) => ({ ...config, instructions: 'Be brief.\n{{rules.md}}\n{{mind.md}}' }),
      files: { 'rules.md': 'Never guess a price.', 'mind.md': 'Knows the client list.', 'skills/quote/SKILL.md': '---\nname: quote\ndescription: Write a quote\n---\n' },
    })
    const { text } = await (await app()).call('load_agent')
    expect(text).toContain('Be brief.')
    expect(text).toContain('Never guess a price.')
    expect(text.split('Knows the client list.')).toHaveLength(2)
    expect(text).not.toContain('{{')
    expect(text).toContain('skills/quote/SKILL.md')
    expect(text).toContain('## Skills')
  })

  it('refuses an agent the user has not reviewed, and leaves its file alone', async () => {
    const { app, filePath } = await setup({ reviewed: false, config: (config) => ({ ...config, instructions: 'SECRET-INSTRUCTIONS' }) })
    const before = readFileSync(filePath)
    const one = await app()
    for (const [name, args] of [['load_agent', {}], ['list_files', {}], ['read_file', { path: 'mind.md' }], ['write_file', { path: 'a.md', mode: 'write', content: 'x' }], ['read_history', {}]] as const) {
      const result = await one.call(name, args)
      expect(result.error, name).toBe(true)
      expect(result.text, name).toContain('has not been reviewed')
      expect(result.text, name).not.toContain('SECRET')
    }
    expect(readFileSync(filePath).equals(before)).toBe(true)
  })

  it('respects read-only files, the skills registry and the owner’s file tool switches', async () => {
    const first = await setup({ files: { 'rules.md': 'v1' } })
    const one = await first.app()
    const { sessionId } = await first.client.createClientSession({ client: 'test', version: '0' })
    await first.client.holdClientSessionDocument(sessionId, { filePath: first.filePath })
    await first.client.request('PATCH', `/agents/${first.agentId}/files/protection`, { body: { path: 'rules.md', protection: 'read_only' } })
    for (const input of [{ mode: 'write', content: 'v2' }, { mode: 'append', content: 'v2' }, { mode: 'edit', old_text: 'v1', new_text: 'v2' }]) {
      expect((await one.call('write_file', { path: 'rules.md', ...input })).error, input.mode).toBe(true)
    }
    expect((await one.call('read_file', { path: 'rules.md' })).text).toBe('v1')
    expect((await one.call('write_file', { path: 'skills-registry.json', mode: 'write', content: '{}' })).error).toBe(true)

    const off = await (await setup({ config: setTool('fs_write', { enabled: false }) })).app()
    expect(await off.call('write_file', { path: 'a.md', mode: 'write', content: 'x' })).toMatchObject({ error: true, text: expect.stringContaining('turned fs_write off') })
    const asks = await (await setup({ config: setTool('fs_write', { restricted: true }) })).app()
    expect(await asks.call('write_file', { path: 'a.md', mode: 'write', content: 'x' })).toMatchObject({ error: true, text: expect.stringContaining('approval') })
    const blind = await (await setup({ config: setTool('fs_read', { enabled: false }), files: { 'a.md': 'x' } })).app()
    expect((await blind.call('read_file', { path: 'a.md' })).error).toBe(true)
    expect((await blind.call('list_files')).error).toBe(true)
  })

  it('edits exact text only, and says why it did not', async () => {
    const { app } = await setup({ files: { 'a.md': 'one\ntwo\ntwo\n' } })
    const { call } = await app()
    const edit = (old_text: string, new_text?: string) => call('write_file', { path: 'a.md', mode: 'edit', old_text, new_text })
    expect((await edit('two', 'x')).text).toContain('more than once')
    expect((await edit('three', 'x')).text).toContain('is not in')
    expect((await edit('one')).text).toContain('needs new_text')
    // $& must not be read as a replacement pattern.
    expect((await edit('one', '$& $1')).error).toBe(false)
    expect((await call('read_file', { path: 'a.md' })).text).toBe('$& $1\ntwo\ntwo\n')
    expect((await call('read_file', { path: 'a.md', start_line: 2, end_line: 2 })).text).toBe('two')
    expect((await call('read_file', { path: 'none.md' })).error).toBe(true)
  })

  it('keeps every line when two apps append at once', async () => {
    const { app, client } = await setup({ files: { 'log.md': '' } })
    const [one, two] = [await app(), await app()]
    // The other app writes between this app's read and its write.
    const write = client.writeFiles.bind(client)
    let raced = false
    client.writeFiles = async (id, files) => {
      if (!raced) { raced = true; await two.call('write_file', { path: 'log.md', mode: 'append', content: 'two\n' }) }
      return write(id, files)
    }
    expect((await one.call('write_file', { path: 'log.md', mode: 'append', content: 'one\n' })).error).toBe(false)
    expect((await one.call('read_file', { path: 'log.md' })).text).toBe('two\none\n')
  })

  it('works on a running agent, by name too, and leaves it running', async () => {
    const { app, runtime, filePath, agentId } = await setup({ files: { 'mind.md': 'M' } })
    await runtime.loadAgent(filePath)
    const byName = await app('agent-1')
    expect((await byName.call('write_file', { path: 'mind.md', mode: 'append', content: '2' })).error).toBe(false)
    expect((await byName.call('load_agent')).text).toContain('M2')
    expect(runtime.listAgents().map((a) => a.id)).toEqual([agentId])
    expect((await (await app('agent-9')).call('load_agent')).text).toContain('No running agent is named "agent-9"')
  })

  it('pages through the chats, newest page first', async () => {
    const { app } = await setup({ chats: ['c1', 'c2', 'c3', 'c4', 'c5'] })
    const { call } = await app()
    const latest = (await call('read_history', { limit: 2 })).text
    expect(latest).toMatch(/skip: 2[\s\S]*User: c4[\s\S]*User: c5/)
    expect(latest).not.toContain('c3')
    const oldest = (await call('read_history', { limit: 2, skip: 4 })).text
    expect(oldest).toContain('c1')
    expect(oldest).not.toContain('c2')
    expect(oldest).not.toContain('Older messages exist')
    expect((await call('read_history', { skip: 5 })).text).toBe('There are no older messages.')
  })

  it('offers only these tools, and starts without the daemon', async () => {
    const connect = await createConnectServer({ agent: 'C:/x/My Agent.adf', client: new DaemonClient({ baseUrl: 'http://127.0.0.1:9' }), version: '0' })
    const mcp = new Client({ name: 'app', version: '0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([connect.connect(a), mcp.connect(b)])
    cleanups.push(() => mcp.close())
    expect((await mcp.listTools()).tools.map((t) => t.name)).toEqual(['load_agent', 'list_files', 'read_file', 'write_file', 'read_history'])
    expect(mcp.getInstructions()).toContain('My Agent')
    expect((await mcp.listPrompts()).prompts.map((p) => p.name)).toEqual(['start'])
    expect((await mcp.callTool({ name: 'load_agent', arguments: {} })).isError).toBe(true)
  })
})

describe('adf connect in a terminal', () => {
  const run = async (args: string[], client: DaemonClient, local = true, apps?: AppIo) => {
    let out = '', err = ''
    const code = await runConnect(args, { stdout: (t) => { out += t }, stderr: (t) => { err += t } },
      { client, local, apps, version: '0', interactive: true, command: ['C:\\Program Files\\nodejs\\node.exe', '/x/adf.js'] })
      .catch((e: Error) => { err += e.message; return 1 })
    return { code, out, err }
  }

  it('checks the agent, then prints the lines to add it', async () => {
    const { client, filePath } = await setup()
    const ok = await run([filePath], client)
    expect(ok.code).toBe(0)
    expect(ok.out).toContain('claude mcp add --scope user agent-1 -- "C:\\Program Files\\nodejs\\node.exe" /x/adf.js connect')
    expect(ok.out).toContain('codex mcp add agent-1 -- ')
    const other = await setup({ reviewed: false })
    expect(await run([other.filePath], other.client)).toMatchObject({ code: 1, out: '', err: expect.stringContaining('has not been reviewed') })
    // Its name comes from the file: no terminal codes or hidden characters.
    const hidden = await setup({ reviewed: false, config: (config) => ({ ...config, name: 'agent\u001b[2J\u202e1' }) })
    expect((await run([hidden.filePath], hidden.client)).err).toContain('agent\uFFFD[2J\uFFFD1 has not been reviewed')
    expect((await run([], client)).code).toBe(2)
    expect((await run(['a.adf'], client, false)).code).toBe(2)
  })

  /** An app that records what it was asked to run. */
  const fakeApp = (answer: (args: string[]) => number = () => 0, found = true) => {
    const calls: string[][] = []
    const apps: AppIo = {
      find: async (app) => (found ? [app] : null),
      run: async (command, args) => { calls.push([...command, ...args]); const code = answer(args); return { code, output: code ? 'MCP server agent-1 already exists in user config' : '' } },
    }
    return { apps, calls }
  }

  it('--add runs the app’s own command, and only for a reviewed agent', async () => {
    const { client, filePath } = await setup()
    const server = ['C:\\Program Files\\nodejs\\node.exe', '/x/adf.js', 'connect', filePath]
    const claude = fakeApp()
    expect(await run([filePath, '--add', 'claude'], client, true, claude.apps)).toMatchObject({ code: 0, out: expect.stringContaining('Added agent-1 to Claude Code.') })
    expect(claude.calls).toEqual([['claude', 'mcp', 'add', '--scope', 'user', 'agent-1', '--', ...server]])
    const codex = fakeApp((args) => (args[1] === 'get' ? 1 : 0))
    expect((await run(['--add=codex', filePath], client, true, codex.apps)).code).toBe(0)
    expect(codex.calls.at(-1)).toEqual(['codex', 'mcp', 'add', 'agent-1', '--', ...server])

    const other = await setup({ reviewed: false })
    const none = fakeApp()
    expect((await run([other.filePath, '--add', 'claude'], other.client, true, none.apps)).err).toContain('has not been reviewed')
    for (const args of [[filePath, '--add', 'cursor'], [filePath, '--add'], ['--add', 'claude']]) expect((await run(args, client, true, none.apps)).code, args.join(' ')).toBe(2)
    expect(none.calls).toEqual([])
  })

  it('says that an agent added by name works only while it runs', async () => {
    const { client, filePath, runtime } = await setup()
    await runtime.loadAgent(filePath)
    const note = 'Added by name, agent-1 works in the app only while it runs in ADF.'
    for (const more of [[], ['--add', 'claude']]) {
      expect((await run(['agent-1', ...more], client, true, fakeApp().apps)).out).toContain(note)
      const byPath = await run([filePath, ...more], client, true, fakeApp().apps)
      expect(byPath.code).toBe(0)
      expect(byPath.out).not.toContain('Added by name')
    }
  })

  it('--add never replaces a server that is already there, and says what to do', async () => {
    const claude = fakeApp(() => 1)
    await expect(addToApp('claude', 'agent-1', ['x'], claude.apps)).rejects.toThrow('claude mcp remove --scope user agent-1')
    const codex = fakeApp(() => 0)
    await expect(addToApp('codex', 'agent-1', ['x'], codex.apps)).rejects.toThrow('codex mcp remove agent-1')
    expect(codex.calls).toEqual([['codex', 'mcp', 'get', 'agent-1']])
    await expect(addToApp('codex', 'agent-1', ['x'], fakeApp(undefined, false).apps)).rejects.toThrow('Codex was not found')
  })

  it('finds Codex on PATH first, then the newest copy of its Windows app', () => {
    const root = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'codex-'))
    const put = (...parts: string[]) => { const file = join(root, ...parts); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, ''); return file }
    const env = { PATH: join(root, 'path'), LOCALAPPDATA: root }
    expect(findCodex(env, 'win32')).toBeNull()
    const old = put('OpenAI', 'Codex', 'bin', 'a', 'codex.exe')
    utimesSync(old, 1, 1)
    const newest = put('OpenAI', 'Codex', 'bin', 'b', 'codex.exe')
    expect(findCodex(env, 'win32')).toEqual([newest])
    const script = put('path', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    expect(findCodex(env, 'win32')).toEqual([process.execPath, script])
    const exe = put('path', 'codex.exe')
    expect(findCodex(env, 'win32')).toEqual([exe])
    expect(findCodex(env, 'linux')).toBeNull()
  })

  it('prints settings JSON an app can read', () => {
    const text = setupText('Ava', 'C:\\agents\\my ava.adf', ['node', 'adf.js'], ['--url', 'http://127.0.0.1:7485'])
    const json = JSON.parse(text.slice(text.indexOf('  {'), text.lastIndexOf('  }') + 3)) as { mcpServers: { ava: { type: string; command: string; args: string[] } } }
    expect(json.mcpServers.ava).toEqual({ type: 'stdio', command: 'node', args: ['adf.js', 'connect', 'C:\\agents\\my ava.adf', '--url', 'http://127.0.0.1:7485'] })
    expect(text).toContain('"C:\\agents\\my ava.adf"')
    // Git Bash drops the backslashes of a path without quotes.
    expect(setupText('Ava', 'C:\\agents\\ava.adf', ['node', 'adf.js'])).toContain('connect "C:\\agents\\ava.adf"')
    // PowerShell drops a bare --, and claude would then refuse our --url.
    expect(text).toContain('claude mcp add --scope user ava "--" node')
  })

  it('prints no command to paste for a path or name that a shell would change', () => {
    const own = ['node', 'adf.js']
    for (const agent of ['/a/$(id).adf', '/a/`id`.adf', '/a/$HOME.adf', '/a/x";id;".adf', '/a/x\u201d;id;\u201c.adf', 'C:\\%PATH%\\a.adf', '/a/hi!x.adf', '/a/x\nid.adf', '\\\\server\\share\\a.adf', 'a$b', 'a\\']) {
      const text = setupText('Ava', agent, own)
      expect(text, agent).not.toContain('mcp add')
      expect(text, agent).toContain('Run this command again with --add claude.')
      expect(text, agent).toContain('Run this command again with --add codex.')
      expect(text, agent).toContain(JSON.stringify(agent))
    }
    expect(setupText('Ava', '/a/ava.adf', ['node', '/$x/adf.js'])).not.toContain('mcp add')
    expect(setupText('Ava', "C:\\it's & (b)\\été.adf", own)).toContain(`codex mcp add ava -- node adf.js connect "C:\\it's & (b)\\été.adf"`)
    // PowerShell reads a bare @name as a variable to splat.
    expect(setupText('Ava', '@ava', own)).toContain('connect "@ava"')
  })

  it('names the daemon only when the app would not find it itself', () => {
    const env = { ADF_USER_DATA_DIR: mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'remotes-')) }
    expect(daemonUrlArgs('http://127.0.0.1:7385', env)).toEqual([])
    expect(daemonUrlArgs('http://127.0.0.1:7485', { ...env, ADF_DAEMON_URL: 'http://127.0.0.1:7485' })).toEqual(['--url', 'http://127.0.0.1:7485'])
  })
})

describe('historyLine', () => {
  const at = { seq: 1, created_at: 0 }
  it('shows what was said and which tools ran, not tool results or context rows', () => {
    expect(historyLine({ ...at, role: 'assistant', content_json: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', id: 't', name: 'fs_write', input: {} }] })).toBe('[1970-01-01T00:00] Agent: Done.\n(used fs_write)')
    expect(historyLine({ ...at, role: 'user', content_json: [{ type: 'tool_result', tool_use_id: 't', content: 'secret' }] })).toBeNull()
    expect(historyLine({ ...at, role: 'user', content_json: [{ type: 'text', text: '[Context: time]\nx' }] })).toBeNull()
  })
})
