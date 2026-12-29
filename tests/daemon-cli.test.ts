import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli, type CliIo } from '../src/main/cli'
import { ensureDaemonToken } from '../src/main/daemon/daemon-token'

// The CLI reads the local daemon token file: point it at a temp settings dir
// (never the user's real one) and clear any token from the environment.
const saved = { settings: process.env.ADF_DAEMON_SETTINGS, token: process.env.ADF_DAEMON_TOKEN, url: process.env.ADF_DAEMON_URL }
const settingsDir = mkdtempSync(join(tmpdir(), 'adf-cli-token-'))
beforeAll(() => {
  process.env.ADF_DAEMON_SETTINGS = join(settingsDir, 'adf-settings.json')
  delete process.env.ADF_DAEMON_TOKEN
  delete process.env.ADF_DAEMON_URL
})
afterAll(() => {
  for (const [key, value] of [['ADF_DAEMON_SETTINGS', saved.settings], ['ADF_DAEMON_TOKEN', saved.token], ['ADF_DAEMON_URL', saved.url]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(settingsDir, { recursive: true, force: true })
})

describe('daemon access token', () => {
  function authOf(init?: RequestInit): string | undefined {
    return (init?.headers as Record<string, string> | undefined)?.Authorization
  }

  it('sends the local token file to the local daemon, --token wins, never the local token to a remote one or a tunnel', async () => {
    const { token } = ensureDaemonToken(settingsDir)
    const seen: Array<[string, string | undefined]> = []
    const io = fakeIo(async (url, init) => { seen.push([url, authOf(init)]); return jsonResponse([]) })

    expect(await runCli(['agents'], io)).toBe(0)
    expect(await runCli(['--url', 'http://localhost:7385', 'agents'], io)).toBe(0)
    expect(await runCli(['--url', 'http://127.0.0.1:7386', 'agents'], io)).toBe(0)
    expect(await runCli(['--url', 'http://127.0.0.1:7386', '--token', 'tunnel-token', 'agents'], io)).toBe(0)
    expect(await runCli(['--url', 'http://daemon.example:7385', 'agents'], io)).toBe(0)
    expect(await runCli(['--url', 'http://daemon.example:7385', '--token', 'remote-token', 'agents'], io)).toBe(0)
    expect(await runCli(['--token=explicit', 'agents'], io)).toBe(0)
    expect(seen).toEqual([
      ['http://127.0.0.1:7385/agents', `Bearer ${token}`],
      ['http://localhost:7385/agents', `Bearer ${token}`],
      ['http://127.0.0.1:7386/agents', undefined],
      ['http://127.0.0.1:7386/agents', 'Bearer tunnel-token'],
      ['http://daemon.example:7385/agents', undefined],
      ['http://daemon.example:7385/agents', 'Bearer remote-token'],
      ['http://127.0.0.1:7385/agents', 'Bearer explicit'],
    ])
  })

  it('adf mcp says in full how to allow a server that waits', async () => {
    const error = `${'x'.repeat(120)} with "adf mcp-access"`
    const io = fakeIo(async () => jsonResponse({ configured: [], states: [{ name: 'files', status: 'needs_approval', error }] }))
    expect(await runCli(['mcp', 'a'], io)).toBe(0)
    expect(io.output()).toContain(error)
  })

  it('adf mcp-access of an agent that cannot be checked says only why, and fails', async () => {
    const io = fakeIo(async () => jsonResponse({ servers: [], unchecked: [{ filePath: '/a/bad.adf', reason: 'not a database' }] }))
    expect(await runCli(['mcp-access', '/a/bad.adf'], io)).toBe(1)
    expect(io.output()).toContain('/a/bad.adf: not a database')
    expect(io.output()).not.toContain('No agent uses')
  })

  it('adf mcp says in full why a server is not on the host', async () => {
    const hostDenied = `${'x'.repeat(120)} adf compute approve a files`
    const io = fakeIo(async () => jsonResponse({ configured: [], states: [{ name: 'files', status: 'connected', hostDenied }, { name: 'other', status: 'connected' }] }))
    expect(await runCli(['mcp', 'a'], io)).toBe(0)
    expect(io.output()).toContain(`files is not on the host: ${hostDenied}`)
    expect(io.output()).not.toContain('other is not')
  })

  it('adf mcp calls a server that waits for its first call idle; --json keeps the API status', async () => {
    const io = () => fakeIo(async () => jsonResponse({ configured: [], states: [{ name: 'files', status: 'stopped', toolCount: 2 }] }))
    const table = io()
    expect(await runCli(['mcp', 'a'], table)).toBe(0)
    expect(table.output()).toMatch(/files\s+idle\s+2/)
    expect(table.output()).not.toContain('stopped')
    const json = io()
    expect(await runCli(['--json', 'mcp', 'a'], json)).toBe(0)
    expect(JSON.parse(json.output()).states[0].status).toBe('stopped')
  })

  it('adf mcp <agent> restart <server> restarts it and says what came of it', async () => {
    const seen: string[] = []
    const answering = (body: unknown, status = 200) => fakeIo(async (url, init) => { seen.push(`${init?.method} ${url}`); return jsonResponse(body, status) })
    const connected = answering({ agentId: 'a', serverName: 'my files', success: true, toolsDiscovered: 2, location: 'host' })
    expect(await runCli(['mcp', 'a', 'restart', 'my files'], connected)).toBe(0)
    expect(seen).toEqual(['POST http://127.0.0.1:7385/agents/a/mcp/servers/my%20files/restart'])
    expect(connected.output()).toBe('my files is connected: 2 tools, runs in: host.\n')

    const result = { agentId: 'a', serverName: 'files', success: false, toolsDiscovered: 0, error: 'Connection closed', stderrTail: ['no licence'], hostDenied: 'Host access is off.' }
    const failed = answering(result)
    expect(await runCli(['mcp', 'a', 'restart', 'files'], failed)).toBe(1)
    expect(failed.output()).toBe('')
    expect(failed.errorOutput()).toBe('files did not connect: Connection closed\n  no licence\nfiles is not on the host: Host access is off.\n')
    const json = answering(result)
    expect(await runCli(['--json', 'mcp', 'a', 'restart', 'files'], json)).toBe(1)
    expect(JSON.parse(json.output())).toEqual(result)

    const unknown = answering({ error: 'Agent has no MCP server "x".' }, 404)
    expect(await runCli(['mcp', 'a', 'restart', 'x'], unknown)).toBe(1)
    expect(unknown.errorOutput()).toContain('Agent has no MCP server "x".')
  })

  it('adf mcp refuses an unknown action without a request', async () => {
    for (const args of [['restart'], ['start', 'files'], ['restart', 'files', 'extra']]) {
      const io = fakeIo(async () => { throw new Error('no request expected') })
      expect(await runCli(['mcp', 'a', ...args], io)).toBe(2)
      expect(io.errorOutput()).toBe('Usage: adf mcp [agent] [restart <server> | approval <server> on|off]\n')
    }
  })

  it('adf mcp shows and switches the approval of an MCP server as a whole', async () => {
    const puts: Array<{ url: string; body: { tools: unknown; mcp: { servers: Array<{ name: string; restricted?: boolean }> } } }> = []
    const config = { name: 'a', tools: [{ name: 'mcp_box_run', restricted: true }, { name: 'mcp_box_a_run', restricted: true }],
      mcp: { servers: [{ name: 'box', restricted: true }, { name: 'box_a' }] } }
    const run = async (...args: string[]) => {
      const io = fakeIo(async (url, init) => {
        if (init?.method === 'PUT') { puts.push({ url, body: JSON.parse(String(init.body)) }); return jsonResponse({ config }) }
        return jsonResponse(url.endsWith('/runtime/mcp') ? { configured: [{ name: 'box', restricted: true, toolCount: 1 }, { name: 'box_a', toolCount: 1 }], states: [] } : { config, revision: 7 })
      })
      return { code: await runCli(['mcp', 'a', ...args], io), out: io.output(), err: io.errorOutput() }
    }
    expect((await run()).out).toMatch(/box .*each call\s*\n.*box_a .*per tool/)
    expect(await run('approval', 'box', 'off')).toMatchObject({ code: 0, out: 'MCP server box no longer needs approval as a whole; 1 of its tools still does (see /tools in the terminal app)\n' })
    expect(puts[0].url).toContain('/agents/a/config?baseRevision=7')
    expect(puts[0].body).toEqual({ ...config, mcp: { servers: [{ name: 'box' }, { name: 'box_a' }] } })
    expect((await run('approval', 'box_a', 'on')).out).toContain('each call of its tools waits for you')
    expect(puts[1].body.mcp.servers.map(s => s.restricted)).toEqual([true, true])
    expect((await run('approval', 'box_a', 'off')).out).toBe('MCP server box_a no longer needs approval as a whole, but its tools still do: MCP server box does, which covers every tool named mcp_box_…\n')
    expect(await run('approval', 'nope', 'on')).toMatchObject({ code: 1, err: expect.stringContaining('It has: box, box_a.') })
    expect((await run('approval', 'box')).code).toBe(2)
    expect((await run('start', 'box')).code).toBe(2)
    expect(puts).toHaveLength(3)
  })

  it('--token is a one-shot option, not a TUI flag', async () => {
    const launched: string[][] = []
    const io = { ...fakeIo(async () => jsonResponse([])), launchTui: async (argv: string[]) => { launched.push(argv); return 0 } }
    expect(await runCli(['--token', 'x', 'agents'], io)).toBe(0)
    expect(launched).toEqual([])
    expect(await runCli(['--token', 'x'], io)).toBe(0)
    expect(launched).toEqual([['--token', 'x']])
  })

  it('events sends the token too', async () => {
    const { token } = ensureDaemonToken(settingsDir)
    let auth: string | undefined
    const io = fakeIo(async (_url, init) => {
      auth = authOf(init)
      return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    })
    expect(await runCli(['events'], io)).toBe(0)
    expect(auth).toBe(`Bearer ${token}`)
  })

  it('surfaces the daemon 401 message (what an outdated client sees too)', async () => {
    const io = fakeIo(async () => jsonResponse({ error: 'This ADF daemon requires its access token (Authorization: Bearer). … Print the token on the daemon host with: adf daemon token', code: 'unauthorized' }, 401))
    expect(await runCli(['--url', 'http://daemon.example:7385', 'agents'], io)).toBe(1)
    expect(io.errorOutput()).toContain('adf daemon token')
  })

  it('a 401 through a tunnel (loopback, another port) explains why no token was sent', async () => {
    const unauthorized = async () => jsonResponse({ error: 'This ADF daemon requires its access token.', code: 'unauthorized' }, 401)
    const io = fakeIo(unauthorized)
    expect(await runCli(['--url', 'http://127.0.0.1:7386', 'agents'], io)).toBe(1)
    expect(io.errorOutput()).toMatch(/not this machine's daemon port \(7385; e\.g\. an SSH tunnel\)[\s\S]*--token or set ADF_DAEMON_TOKEN[\s\S]*adf daemon token/)
    // With a token (wrong or not) there is nothing to explain.
    const withToken = fakeIo(unauthorized)
    expect(await runCli(['--url', 'http://127.0.0.1:7386', '--token', 'x', 'agents'], withToken)).toBe(1)
    expect(withToken.errorOutput()).not.toMatch(/SSH tunnel/)
  })

  it('a down tunnel says so instead of suggesting adf daemon start', async () => {
    const io = fakeIo(async () => { throw new TypeError('fetch failed') })
    expect(await runCli(['--url', 'http://127.0.0.1:7386', 'agents'], io)).toBe(1)
    expect(io.errorOutput()).toMatch(/not this machine's daemon port[\s\S]*check the SSH tunnel/)
  })
})

describe('text from agents and senders in the terminal', () => {
  const HOSTILE = 'a\u001b[2J\u001b]8;;https://attacker.example\u0007b\r\u202ec'
  // eslint-disable-next-line no-control-regex
  const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/
  const FAMILY = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'

  it('prints lists without sequences; --json stays exact', async () => {
    const timers = { timers: [{ id: HOSTILE, payload: HOSTILE }, { id: `\u06cc\u200c${FAMILY}`, payload: 'x' }] }
    const io = fakeIo(async () => jsonResponse(timers))
    expect(await runCli(['timers', 'agent-1'], io)).toBe(0)
    expect(io.output()).not.toMatch(UNSAFE)
    expect(io.output()).toContain('abc')
    expect(io.output()).toContain(FAMILY)
    const json = fakeIo(async () => jsonResponse(timers))
    expect(await runCli(['--json', 'timers', 'agent-1'], json)).toBe(0)
    expect(json.output()).toBe(`${JSON.stringify(timers, null, 2)}\n`)
  })

  it('a cell is as wide as what is printed of it', async () => {
    const files = { files: [{ path: `${HOSTILE}.md`, size: 1 }, { path: 'longer-name.md', size: 2 }] }
    const io = fakeIo(async () => jsonResponse(files))
    expect(await runCli(['files', 'agent-1'], io)).toBe(0)
    const lines = io.output().replace(/\n$/, '').split('\n')
    expect(lines).toHaveLength(4)
    expect(io.output()).not.toMatch(UNSAFE)
    expect(new Set(lines.map(line => line.length)).size).toBe(1)
  })

  it('prints events, errors and configs without sequences', async () => {
    const event = { seq: 1, event: { type: HOSTILE, agentId: HOSTILE, payload: { text: HOSTILE } } }
    const stream = fakeIo(async () => new Response(`data: ${JSON.stringify(event)}\n\ndata: not json ${HOSTILE.replace('\r', '')}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
    expect(await runCli(['events'], stream)).toBe(0)
    expect(stream.output()).toContain('not json abc')
    expect(stream.output()).not.toMatch(UNSAFE)

    const failed = fakeIo(async () => jsonResponse({ error: HOSTILE }, 500))
    expect(await runCli(['timers', 'agent-1'], failed)).toBe(1)
    expect(failed.errorOutput()).toContain('abc')
    expect(failed.errorOutput()).not.toMatch(UNSAFE)

    const config = fakeIo(async () => jsonResponse({ name: 'x\u009b2J\u202ey' }))
    expect(await runCli(['config', 'agent-1'], config)).toBe(0)
    expect(config.output()).not.toMatch(UNSAFE)
    expect(JSON.parse(config.output())).toEqual({ name: 'x\u009b2J\u202ey' })
  })

  it('adf file: exact in a pipe, without sequences in a terminal', async () => {
    const content = `${HOSTILE}\r\n\u001b[31mred\u001b[0m`
    const read = async (tty: boolean) => {
      const own = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
      Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true })
      try {
        const io = fakeIo(async () => jsonResponse({ encoding: 'utf-8', content }))
        expect(await runCli(['file', 'agent-1', 'a.txt'], io)).toBe(0)
        return io.output()
      } finally {
        if (own) Object.defineProperty(process.stdout, 'isTTY', own)
        else delete (process.stdout as { isTTY?: boolean }).isTTY
      }
    }
    expect(await read(false)).toBe(content)
    expect(await read(true)).toBe('ab\u202ec\n\u001b[31mred\u001b[0m')
  })
})

describe('adf start with a name the daemon does not know', () => {
  const HOW = 'Unknown agent "helper". Pass the id, handle or name of an agent that is loaded (adf agents) or in a tracked folder, or the full path of its .adf file.'
  const daemon = (agents: unknown, folders: unknown) => fakeIo(async (url, init) => {
    if (init?.method === 'POST') return jsonResponse({ error: 'Unknown agent "helper"' }, 404)
    if (url.endsWith('/agents')) return jsonResponse(agents)
    if (url.endsWith('/tracked-dirs/agents/all')) return folders === null ? jsonResponse({ error: 'Settings store is not configured.' }, 503) : jsonResponse({ folders })
    throw new Error(url)
  })

  it('says what it takes and lists the similar agents, with why one cannot be opened', async () => {
    const io = daemon(
      [{ id: 'id-1', handle: 'my-helper', name: 'my-helper', filePath: '/agents/my-helper.adf' }, { id: 'id-2', handle: 'other', name: 'other', filePath: '/agents/other.adf' }],
      [{ path: '/agents', agents: [
        { filePath: '/agents/my-helper.adf', name: 'my-helper', status: 'loaded' },
        { filePath: '/agents/Helper Bot.adf', name: 'Bot\u001b[2J', status: 'stopped' },
        { filePath: '/agents/helper.adf', name: 'helper', status: 'unreadable', error: 'Not a readable .adf: file is not a database' },
      ] }],
    )
    expect(await runCli(['start', 'helper'], io)).toBe(1)
    expect(io.errorOutput()).toContain([
      HOW,
      'Agent files with this or a similar name:',
      '  my-helper  /agents/my-helper.adf',
      '  Bot  /agents/Helper Bot.adf',
      '  helper  /agents/helper.adf  Not a readable .adf: file is not a database',
    ].join('\n'))
    expect(io.errorOutput()).not.toContain('other')
  })

  it('says what it takes when nothing is similar or the lists cannot be read', async () => {
    const io = daemon([], null)
    expect(await runCli(['start', 'helper'], io)).toBe(1)
    expect(io.errorOutput()).toContain(HOW)
    expect(io.errorOutput()).not.toContain('similar name')
  })

  it('for a path, says that no file is there', async () => {
    const io = daemon([], [{ path: '/agents', agents: [{ filePath: '/agents/helper.adf', name: 'helper', status: 'stopped' }] }])
    expect(await runCli(['start', '/old/helper.adf'], io)).toBe(1)
    expect(io.errorOutput()).toContain("The daemon found no agent file at this path. Use the full path.\nAgent files with this or a similar name:\n  helper  /agents/helper.adf")
    expect(io.errorOutput()).not.toContain('Unknown agent')
  })
})

describe('daemon CLI', () => {
  it('lists agents from the daemon API', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/agents')
      return jsonResponse([
        { id: '00000000-0000-0000-0000-000000000001', handle: 'agent-1', name: 'agent-1', autostart: true },
      ])
    })

    const code = await runCli(['agents'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('agent-1')
    expect(io.output()).toContain('agent-1')
  })

  it('supports daemon URL override and JSON output', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://localhost:9999/agents/agent-1/status')
      return jsonResponse({ id: '00000000-0000-0000-0000-000000000001', handle: 'agent-1', runtimeState: 'idle', loopCount: 12 })
    })

    const code = await runCli(['--url', 'http://localhost:9999/', '--json', 'status', 'agent-1'], io)

    expect(code).toBe(0)
    expect(JSON.parse(io.output())).toEqual({
      id: '00000000-0000-0000-0000-000000000001',
      handle: 'agent-1',
      runtimeState: 'idle',
      loopCount: 12,
    })
  })

  it('status says which saved model is not in use; config retry saves the config again, never over someone else\'s change', async () => {
    const modelNotInEffect = [{ loop: 'main', text: 'The saved model new (P) is not in use: no key. Requests still go to old (P).', fix: 'retry', inUse: { provider: 'p', model_id: 'old' } }]
    const sentence = `${modelNotInEffect[0].text} Fix the provider, then: adf config agent-1 retry\n`
    const config = { name: 'agent-1', model: { provider: 'p', model_id: 'new' } }
    let state: unknown[] | undefined = modelNotInEffect
    let stale = false
    const saved: Array<[string, unknown]> = []
    const io = () => fakeIo(async (url, init) => {
      if (init?.method === 'PUT' && stale) return jsonResponse({ error: 'revision 5', code: 'stale_revision', revision: 5 }, 409)
      if (init?.method === 'PUT') saved.push([url, JSON.parse(String(init.body))])
      return jsonResponse(url.endsWith('/status') ? { handle: 'agent-1', runtimeState: 'idle', modelNotInEffect: state } : { agentId: 'a', config, revision: 4, modelNotInEffect: state })
    })
    const run = async (...args: string[]) => { const i = io(); return { code: await runCli(args, i), out: i.output(), err: i.errorOutput() } }

    expect(await run('status', 'agent-1')).toMatchObject({ code: 0, out: expect.stringContaining(sentence) })
    const shown = await run('config', 'agent-1')
    expect(JSON.parse(shown.out)).toMatchObject({ config, modelNotInEffect })
    expect(shown).toMatchObject({ code: 0, err: '' })
    expect(saved).toEqual([])

    expect(await run('config', 'agent-1', 'retry')).toEqual({ code: 1, out: '', err: sentence })
    expect(saved).toEqual([['http://127.0.0.1:7385/agents/agent-1/config?baseRevision=4', config]])
    state = [{ loop: 'main', text: 'The provider does not exist.', fix: 'provider' }]
    expect((await run('config', 'agent-1', 'retry')).err).toBe('The provider does not exist. Choose a provider again with /model in adf tui.\n')
    stale = true
    const refused = await run('config', 'agent-1', 'retry')
    expect(refused).toMatchObject({ code: 1, out: '' })
    expect(refused.err).toContain('Not saved: someone else changed the config just now. Try again.')
    stale = false
    state = undefined
    expect(await run('config', 'agent-1', 'retry')).toEqual({ code: 0, out: 'The saved models are in use.\n', err: '' })
    expect(await run('status', 'agent-1')).toMatchObject({ out: expect.not.stringContaining('The saved model') })
    expect((await run('config', 'agent-1', 'bogus')).code).toBe(2)
  })

  it('prints global provider diagnostics', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/runtime/providers')
      return jsonResponse({
        providers: [{ id: 'openai-main', type: 'openai', name: 'OpenAI', defaultModel: 'gpt-test', hasApiKey: true }],
        agentUsage: [{ handle: 'agent-1', providerId: 'openai-main', modelId: 'gpt-test', source: 'app' }],
      })
    })

    const code = await runCli(['providers'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('openai-main')
    expect(io.output()).toContain('agent-1')
  })

  it('lists the built-in local provider only when it can run an agent', async () => {
    const local = { id: 'local', type: 'openai-compatible', name: 'Local models', defaultModel: '', hasApiKey: false }
    let enabled = true
    const run = async (...args: string[]) => {
      const io = fakeIo(async (url) => jsonResponse(url.endsWith('/settings/localModels')
        ? { key: 'localModels', value: { enabled } }
        : { providers: [local], agentUsage: [] }))
      expect(await runCli(args, io)).toBe(0)
      return io.output()
    }
    expect(await run('providers')).toContain('Providers: none.')
    expect(await run('auth', 'status')).toContain('Provider credentials: none')
    local.defaultModel = 'org-1/model-1-GGUF:Q8_0'
    expect(await run('providers')).toContain('Local models')
    enabled = false
    expect(await run('providers')).toContain('Providers: none.')
    expect(await run('providers', '--json')).toContain('Local models')
  })

  it('prints global network diagnostics', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/runtime/network')
      return jsonResponse({
        mesh: { enabledSetting: true, lan: false, port: 7295 },
        websocket: { activeConnections: 2, inboundConnections: 1, outboundConnections: 1 },
        agents: [{ handle: 'agent-1', receive: true, sendMode: 'proactive', wsConnectionsConfigured: 1, servingRoutes: 2 }],
      })
    })

    const code = await runCli(['network'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('wsActive')
    expect(io.output()).toContain('agent-1')
  })

  it('controls mesh admin endpoints through network subcommands', async () => {
    const calls: string[] = []
    const io = fakeIo(async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      return jsonResponse({ success: true, running: true, port: 7295, host: '127.0.0.1' })
    })

    const meshCode = await runCli(['network', 'mesh', 'enable'], io)
    const serverCode = await runCli(['network', 'server', 'restart'], io)
    const lanCode = await runCli(['network', 'lan'], io)

    expect(meshCode).toBe(0)
    expect(serverCode).toBe(0)
    expect(lanCode).toBe(0)
    expect(calls).toEqual([
      'POST http://127.0.0.1:7385/network/mesh/enable',
      'POST http://127.0.0.1:7385/network/server/restart',
      'GET http://127.0.0.1:7385/network/mesh/lan-addresses',
    ])
  })

  it('prints runtime usage diagnostics', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/runtime/usage')
      return jsonResponse({
        source: 'token-usage-service',
        totals: { input: 10, output: 20, total: 30 },
        byModel: [{ provider: 'mock', model: 'mock-v1', input: 10, output: 20, total: 30, days: 1 }],
      })
    })

    const code = await runCli(['usage'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('token-usage-service')
    expect(io.output()).toContain('mock-v1')
  })

  it('prints agent usage diagnostics', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/usage')
      return jsonResponse({
        agentId: '00000000-0000-0000-0000-000000000001',
        source: 'adf_loop',
        loopRows: 4,
        usageRows: 2,
        totals: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, total: 37 },
        byModel: [{ model: 'gpt-test', input: 10, output: 20, cacheRead: 3, cacheWrite: 4, total: 37, rows: 2 }],
      })
    })

    const code = await runCli(['usage', 'agent-1'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('adf_loop')
    expect(io.output()).toContain('gpt-test')
  })

  it('starts agents through the daemon API', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/start')
      expect(init?.method).toBe('POST')
      return jsonResponse({ success: true, startupTriggered: true })
    })

    const code = await runCli(['start', 'agent-1'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Started agent-1\n')
  })

  it('prints when start had to load an unloaded agent', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/start')
      expect(init?.method).toBe('POST')
      return jsonResponse({ success: true, loaded: true, startupTriggered: true })
    })

    const code = await runCli(['start', 'agent-1'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Started agent-1 (loaded)\n')
  })

  it('stops and unloads agents through the daemon API', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/stop')
      expect(init?.method).toBe('POST')
      return jsonResponse({ success: true })
    })

    const code = await runCli(['stop', 'agent-1'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Stopped agent-1\n')
  })

  it('aborts current turns without unloading agents', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/abort')
      expect(init?.method).toBe('POST')
      return jsonResponse({ success: true })
    })

    const code = await runCli(['abort', 'agent-1'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Aborted current turn for agent-1\n')
  })

  it('interrupts one loop without stopping it', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/interrupt?loop=researcher')
      expect(init?.method).toBe('POST')
      return jsonResponse({ success: true, interrupted: true, loop: 'researcher' })
    })

    const code = await runCli(['interrupt', 'agent-1', '--loop', 'researcher'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Interrupted agent-1 researcher: the loop is idle and keeps accepting work\n')
  })

  it('lists an agent’s loops and chats with an inner loop', async () => {
    const calls: string[] = []
    const io = fakeIo(async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`.trim())
      if (url.endsWith('/loops')) {
        return jsonResponse({
          agentId: 'agent-1',
          loops: [
            { name: 'main', isMain: true, enabled: true, status: 'idle', entryCount: 12, goal: '' },
            { name: 'consolidator', isMain: false, enabled: true, status: 'running', entryCount: 3, goal: 'Consolidate memories into mind.md every night' },
          ],
        })
      }
      return jsonResponse({ accepted: true, turnId: 'turn-1' }, 202)
    })

    expect(await runCli(['loops', 'agent-1'], io)).toBe(0)
    expect(io.output()).toContain('consolidator')
    expect(io.output()).toContain('inner')
    expect(io.output()).toContain('Consolidate memories')

    expect(await runCli(['chat', 'agent-1', '--loop', 'consolidator', 'tidy', 'up'], io)).toBe(0)
    expect(calls).toContain('POST http://127.0.0.1:7385/agents/agent-1/chat {"text":"tidy up","loop":"consolidator"}')
  })

  it('lists and resolves tasks through the daemon API', async () => {
    const calls: string[] = []
    const io = fakeIo(async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/tasks')) {
        return jsonResponse({
          agentId: '00000000-0000-0000-0000-000000000001',
          tasks: [{ id: 'task_1', status: 'pending_approval', tool: 'fs_write', origin: 'hil:test', requires_authorization: true, approval_meta: { reason: 'restricted', description: 'Run a command on local container "web". Folder: "/app"' } }],
        })
      }
      if (url.endsWith('/tasks/task_1')) {
        return jsonResponse({ task: { id: 'task_1', status: 'pending_approval', tool: 'compute_exec', args: '{"command":"id\u202e"}', approval_meta: { reason: 'restricted', description: 'Run a command on local container "web".\nFolder: "/app"\u001b[2J' } } })
      }
      expect(JSON.parse(String(init?.body))).toEqual({ action: 'approve' })
      return jsonResponse({
        agentId: '00000000-0000-0000-0000-000000000001',
        taskId: 'task_1',
        resolution: { task_id: 'task_1', status: 'approved' },
        task: { id: 'task_1', status: 'running' },
      })
    })

    const listCode = await runCli(['tasks', 'agent-1'], io)
    const approveCode = await runCli(['approve', 'agent-1', 'task_1'], io)

    expect(listCode).toBe(0)
    expect(approveCode).toBe(0)
    expect(calls).toEqual([
      'GET http://127.0.0.1:7385/agents/agent-1/tasks',
      'GET http://127.0.0.1:7385/agents/agent-1/tasks/task_1',
      'POST http://127.0.0.1:7385/agents/agent-1/tasks/task_1/resolve',
    ])
    expect(io.output()).toContain('Approving:\nRun a command on local container "web".\\nFolder: "/app"\\u{1b}[2J\nTool: compute_exec\ncommand: id\\u{202e}\nApproved task_1')
    expect(io.output()).toContain('task_1 asks for approval:\n  Run a command on local container "web". Folder: "/app"\n  Tool: fs_write\n  The arguments of this call are not here.\n')
    expect(io.output()).toContain('Approved task_1')
  })

  it('shows what a host process question would start, without environment values', async () => {
    const task = {
      id: 'task_1', status: 'pending_approval', tool: 'stream_bind', args: JSON.stringify({ a: { kind: 'process', env: { API_KEY: 's3cret' } }, b: {} }),
      approval_meta: { protection: { kind: 'host_process', description: 'Start a program on this computer\nCommand: node x.js\nSends to: TCP h:1' } },
    }
    const io = fakeIo(async url => jsonResponse(url.endsWith('/tasks') ? { tasks: [task] } : { task }))
    expect(await runCli(['tasks', 'agent-1'], io)).toBe(0)
    expect(io.output()).toContain('task_1 asks for approval:\n  Start a program on this computer\n    Command: node x.js\n    Sends to: TCP h:1\n  Tool: stream_bind\n')
    expect(await runCli(['approve', 'agent-1', 'task_1', '--yes'], io)).toBe(0)
    expect(await runCli(['task', 'agent-1', 'task_1'], io)).toBe(0)
    expect(io.output()).toContain('API_KEY')
    expect(io.output()).not.toContain('s3cret')
  })

  it('exits with 1 when host-bindings on only showed the binding', async () => {
    const row = { agentId: 'a', agentName: 'agent-1', filePath: '/a/agent-1.adf', bindingId: 'pipe', allowed: false, changed: false, requested: true, status: 'waiting', details: [{ label: 'Command', value: 'node x.js' }], revision: 'abc' }
    const io = fakeIo(async (_url, init) => jsonResponse(init?.method === 'PUT' ? { binding: { ...row, allowed: true } } : { bindings: [row], unchecked: [] }))
    expect(await runCli(['host-bindings', 'on', 'agent-1', 'pipe'], io)).toBe(1)
    expect(io.output()).toContain('adf host-bindings on /a/agent-1.adf pipe abc --yes')
    expect(await runCli(['host-bindings', 'on', 'agent-1', 'pipe', 'abc', '--yes'], io)).toBe(0)
    expect(await runCli(['host-bindings', '--show-env'], io)).toBe(0)
  })

  it('shows the question of a protection override in tasks and approve', async () => {
    const task = { id: 'task_1', status: 'pending_approval', tool: 'fs_transfer', args: '{}', approval_meta: { reason: 'protection', protection: { kind: 'compute', target: 'web', level: 'x', description: 'Copy to local container "web".' } } }
    const io = fakeIo(async (url) => jsonResponse(url.endsWith('/tasks') ? { tasks: [task] } : { task }))
    expect(await runCli(['tasks', 'agent-1'], io)).toBe(0)
    expect(io.output()).toContain('task_1 asks for approval:\n  Copy to local container "web".\n  Tool: fs_transfer\n  No arguments.\n')
    expect(await runCli(['approve', 'agent-1', 'task_1', '--yes'], io)).toBe(0)
    expect(io.output()).toContain('Approving:\nCopy to local container "web".\nTool: fs_transfer\nNo arguments.\n')
  })

  it('approve asks once in a terminal, and not with --yes or without a terminal', async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    const run = async (isTTY: boolean, answer: string, ...more: string[]) => {
      Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true })
      const sent: unknown[] = []
      const asked: string[] = []
      const io = { ...fakeIo(async (_url, init) => {
        if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)))
        return jsonResponse({ task: { id: 'task_1', status: 'pending_approval', tool: 'compute_exec', args: '{}' } })
      }), prompt: async (question: string) => { asked.push(question); return answer } }
      return { code: await runCli(['approve', 'agent-1', 'task_1', ...more], io), asked: asked.length, sent, error: io.errorOutput() }
    }
    try {
      expect(await run(true, 'y')).toMatchObject({ code: 0, asked: 1, sent: [{ action: 'approve' }] })
      for (const answer of ['', 'n']) expect(await run(true, answer)).toMatchObject({ code: 1, asked: 1, sent: [], error: expect.stringMatching(/Nothing was approved\..*--yes/) })
      expect(await run(true, 'n', '--yes')).toMatchObject({ code: 0, asked: 0, sent: [{ action: 'approve' }] })
      expect(await run(false, 'n')).toMatchObject({ code: 0, asked: 0, sent: [{ action: 'approve' }] })
    } finally {
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty)
      else delete (process.stdin as { isTTY?: boolean }).isTTY
    }
  })

  it('answers with the bare text as a one-entry form', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/asks/ask_1/respond')
      expect(JSON.parse(String(init?.body))).toEqual({ answers: ['yes please'] })
      return jsonResponse({ agentId: '00000000-0000-0000-0000-000000000001', requestId: 'ask_1', loop: 'main', answered: true })
    })

    const code = await runCli(['answer', 'agent-1', 'ask_1', 'yes', 'please'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Answered ask_1\n')
  })

  it('answers a form with --answers, passing --loop through', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/asks/ask_1/respond')
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({ answers: ['eu-west', ['a', 'b'], null], loop: 'scout' })
      return jsonResponse({ agentId: 'a1', requestId: 'ask_1', loop: 'scout', answered: true })
    })

    const code = await runCli(['answer', 'agent-1', 'ask_1', '--loop', 'scout', '--answers', '["eu-west", ["a", "b"], null]'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Answered ask_1\n')
  })

  it('refuses --answers that is not JSON', async () => {
    const io = fakeIo(async () => { throw new Error('no request expected') })
    expect(await runCli(['answer', 'agent-1', 'ask_1', '--answers', 'yes'], io)).not.toBe(0)
    expect(io.errorOutput()).toContain('--answers is not valid JSON')
  })

  it('lists pending asks through the daemon API', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/asks')
      return jsonResponse({ agentId: '00000000-0000-0000-0000-000000000001', asks: [{ requestId: 'ask_1', question: 'Proceed?' }] })
    })

    const code = await runCli(['asks', 'agent-1'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('ask_1')
    expect(io.output()).toContain('Proceed?')
  })

  it('prints text file content directly', async () => {
    const io = fakeIo(async (url) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/files/content?path=notes.md')
      return jsonResponse({ path: 'notes.md', encoding: 'utf-8', content: 'hello file' })
    })

    const code = await runCli(['file', 'agent-1', 'notes.md'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('hello file')
  })

  it('posts chat messages and prints the turn id', async () => {
    const io = fakeIo(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:7385/agents/agent-1/chat')
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({ text: 'hello daemon' })
      return jsonResponse({ accepted: true, turnId: 'turn_123' }, 202)
    })

    const code = await runCli(['chat', 'agent-1', 'hello', 'daemon'], io)

    expect(code).toBe(0)
    expect(io.output()).toBe('Accepted turn turn_123\n')
  })

  it('chat --attach uploads the file to loop-upload/ and sends a reference to it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-cli-attach-'))
    const file = join(dir, 'cat photo.png')
    writeFileSync(file, Buffer.from('89504e47', 'hex'))
    const calls: Array<{ method: string; url: string; body: unknown }> = []
    const io = fakeIo(async (url, init) => {
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body })
      if (url.includes('/files/raw')) return jsonResponse({ agentId: 'agent-1', success: true, path: 'loop-upload/cat-photo-2.png', size: 4 })
      return jsonResponse({ accepted: true, turnId: 'turn_9' }, 202)
    })
    try {
      expect(await runCli(['chat', 'agent-1', '--attach', file, 'what', 'is', 'this'], io)).toBe(0)
      expect(calls[0]).toMatchObject({ method: 'PUT', url: 'http://127.0.0.1:7385/agents/agent-1/files/raw?path=loop-upload%2Fcat-photo.png&unique=true' })
      expect(Buffer.from(calls[0].body as Uint8Array).toString('hex')).toBe('89504e47')
      expect(calls[1].method).toBe('POST')
      expect(JSON.parse(String(calls[1].body))).toEqual({ content: [
        { type: 'text', text: 'what is this' },
        { type: 'file_ref', file_ref: { path: 'loop-upload/cat-photo-2.png', mime_type: '', size: 4 } },
      ] })
      expect(io.output()).toBe('Accepted turn turn_9\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns a non-zero exit code for daemon errors', async () => {
    const io = fakeIo(async () => jsonResponse({ error: 'Unknown agent "agent-1"' }, 404))

    const code = await runCli(['status', 'agent-1'], io)

    expect(code).toBe(1)
    expect(io.errorOutput()).toContain('Unknown agent "agent-1"')
  })

  it('signs in to Grok with the device code and polls until approved', async () => {
    const calls: string[] = []
    let polls = 0
    const io = {
      ...fakeIo(async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`)
        if (url.endsWith('/auth/grok/start')) {
          return jsonResponse({
            started: true,
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://x.ai/device',
            verificationUriComplete: 'https://x.ai/device?code=ABCD-EFGH',
            expiresIn: 900,
          })
        }
        polls += 1
        return jsonResponse(polls < 2
          ? { authenticated: false }
          : { authenticated: true, email: 'user@example.com', expiresAt: Date.now() + 3600_000 })
      }),
      sleep: async () => {},
      openBrowser: () => {},
    }

    const code = await runCli(['auth', 'login', 'grok'], io)

    expect(code).toBe(0)
    expect(io.output()).toContain('ABCD-EFGH')
    expect(io.output()).toContain('https://x.ai/device?code=ABCD-EFGH')
    expect(io.output()).toContain('Signed in to Grok as user@example.com')
    expect(calls[0]).toBe('POST http://127.0.0.1:7385/auth/grok/start')
    expect(calls[1]).toBe('GET http://127.0.0.1:7385/auth/grok/status')
  })

  it('reports a failed Grok sign-in from the status flowError', async () => {
    const io = {
      ...fakeIo(async (url) => url.endsWith('/auth/grok/start')
        ? jsonResponse({ started: true, userCode: 'X', verificationUri: 'https://x.ai/device', expiresIn: 900 })
        : jsonResponse({ authenticated: false, flowError: 'Sign-in was denied' })),
      sleep: async () => {},
      openBrowser: () => {},
    }

    const code = await runCli(['auth', 'login', 'grok'], io)

    expect(code).toBe(1)
    expect(io.errorOutput()).toContain('Sign-in was denied')
  })

  describe('Claude sign-in (Claude Code on the daemon host)', () => {
    const CLAUDE_URL = 'https://claude.ai/oauth/authorize?code=true&state=s'
    const signedOut = { authenticated: false, installed: true, version: '2.1.250' }

    it('shows the fallback URL, relays a pasted code, and polls until signed in', async () => {
      const calls: string[] = []
      let polls = 0
      let typeLine: ((line: string) => void) | null = null
      let linesStopped = false
      const opened: string[] = []
      const io = {
        ...fakeIo(async (url, init) => {
          calls.push(`${init?.method ?? 'GET'} ${url.replace('http://127.0.0.1:7385', '')}${init?.body ? ` ${String(init.body)}` : ''}`)
          if (url.endsWith('/auth/claude/start')) return jsonResponse({ started: true, url: CLAUDE_URL })
          if (url.endsWith('/auth/claude/code')) return jsonResponse({ success: true })
          if (calls.length === 1) return jsonResponse(signedOut)
          polls += 1
          if (polls === 1) { typeLine?.('  abc#def  '); return jsonResponse({ ...signedOut, flowPending: true, flowUrl: CLAUDE_URL }) }
          return jsonResponse(polls < 3
            ? { ...signedOut, flowPending: true, flowUrl: CLAUDE_URL }
            : { authenticated: true, installed: true, version: '2.1.250', email: 'user@example.com', plan: 'max' })
        }),
        sleep: async () => {},
        openBrowser: (url: string) => { opened.push(url) },
        readLines: (onLine: (line: string) => void) => { typeLine = onLine; return () => { linesStopped = true } },
        onInterrupt: () => () => {},
      }

      const code = await runCli(['auth', 'login', 'claude'], io)

      expect(code).toBe(0)
      expect(io.output()).toContain('Opening Claude sign-in in your browser')
      expect(io.output()).toContain(CLAUDE_URL)
      expect(io.output()).toContain('If the page shows a code, paste it here (or wait):')
      expect(io.output()).toContain('Signed in to Claude as user@example.com (max plan).')
      expect(calls.slice(0, 2)).toEqual(['GET /auth/claude/status', 'POST /auth/claude/start'])
      expect(calls).toContain('POST /auth/claude/code {"code":"abc#def"}')
      // Claude Code opens the browser on the daemon host, not the CLI.
      expect(opened).toEqual([])
      expect(linesStopped).toBe(true)
    })

    it('prints the install URL and fails when Claude Code is not installed', async () => {
      const calls: string[] = []
      const io = {
        ...fakeIo(async (url, init) => {
          calls.push(`${init?.method ?? 'GET'} ${url}`)
          return jsonResponse({ authenticated: false, installed: false, installUrl: 'https://code.claude.com/docs/en/setup' })
        }),
        sleep: async () => {},
        readLines: () => () => {},
        onInterrupt: () => () => {},
      }

      const code = await runCli(['auth', 'login', 'claude-code'], io)

      expect(code).toBe(1)
      expect(io.errorOutput()).toContain('not installed')
      expect(io.errorOutput()).toContain('https://code.claude.com/docs/en/setup')
      expect(calls).toEqual(['GET http://127.0.0.1:7385/auth/claude/status'])
    })

    it('Ctrl-C cancels the daemon-side sign-in', async () => {
      const calls: string[] = []
      let interrupt: (() => void) | null = null
      const io = {
        ...fakeIo(async (url, init) => {
          calls.push(`${init?.method ?? 'GET'} ${url.replace('http://127.0.0.1:7385', '')}`)
          if (url.endsWith('/auth/claude/start')) return jsonResponse({ started: true, url: CLAUDE_URL })
          if (url.endsWith('/auth/claude/cancel')) return jsonResponse({ success: true })
          if (calls.length > 2) interrupt?.()
          return jsonResponse({ ...signedOut, flowPending: calls.length > 1 })
        }),
        sleep: async () => {},
        readLines: () => () => {},
        onInterrupt: (fn: () => void) => { interrupt = fn; return () => { interrupt = null } },
      }

      const code = await runCli(['auth', 'login', 'claude'], io)

      expect(code).toBe(130)
      expect(io.errorOutput()).toContain('Claude sign-in cancelled')
      expect(calls.at(-1)).toBe('POST /auth/claude/cancel')
      expect(interrupt).toBeNull()
    })

    it('--json prints the start answer and leaves the daemon-side sign-in running', async () => {
      const calls: string[] = []
      const io = {
        ...fakeIo(async (url, init) => {
          calls.push(`${init?.method ?? 'GET'} ${url.replace('http://127.0.0.1:7385', '')}`)
          if (url.endsWith('/auth/claude/start')) return jsonResponse({ started: true, url: CLAUDE_URL })
          return jsonResponse(signedOut)
        }),
        sleep: async () => {},
        readLines: () => () => {},
        onInterrupt: () => () => {},
      }

      const code = await runCli(['auth', 'login', 'claude', '--json'], io)

      expect(code).toBe(0)
      expect(JSON.parse(io.output())).toEqual({ started: true, url: CLAUDE_URL })
      expect(calls).toEqual(['GET /auth/claude/status', 'POST /auth/claude/start'])
    })

    it('a failed re-sign-in reports the failure, not the earlier account', async () => {
      const old = { authenticated: true, installed: true, version: '2.1.250', email: 'old@example.com', plan: 'max' }
      let polls = 0
      const io = {
        ...fakeIo(async (url) => {
          if (url.endsWith('/auth/claude/start')) return jsonResponse({ started: true, url: CLAUDE_URL })
          polls += 1
          if (polls === 1) return jsonResponse(old)
          if (polls === 2) return jsonResponse({ ...old, flowPending: true, flowUrl: CLAUDE_URL })
          return jsonResponse({ ...old, flowError: 'Claude sign-in was cancelled.' })
        }),
        sleep: async () => {},
        readLines: () => () => {},
        onInterrupt: () => () => {},
      }

      const code = await runCli(['auth', 'login', 'claude'], io)

      expect(code).toBe(1)
      expect(io.output()).not.toContain('Signed in to Claude')
      expect(io.errorOutput()).toContain('Sign-in failed: Claude sign-in was cancelled.')
    })

    it('shows Claude in auth status and signs out', async () => {
      const calls: string[] = []
      const io = fakeIo(async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url.replace('http://127.0.0.1:7385', '')}`)
        if (url.endsWith('/runtime/auth')) {
          return jsonResponse({
            chatgpt: { authenticated: false },
            grok: { authenticated: false },
            claude: { authenticated: true, installed: true, version: '2.1.250', email: 'user@example.com', plan: 'max' },
            providers: [],
          })
        }
        return jsonResponse({ success: true })
      })

      expect(await runCli(['auth', 'status'], io)).toBe(0)
      expect(io.output()).toMatch(/Claude:[\s\S]*user@example\.com[\s\S]*max/)
      expect(await runCli(['auth', 'logout', 'claude'], io)).toBe(0)
      expect(io.output()).toContain('Signed out of Claude.')
      expect(calls).toContain('POST /auth/claude/logout')
    })

    it('auth status says when Claude Code is not installed', async () => {
      const io = fakeIo(async () => jsonResponse({
        chatgpt: { authenticated: false },
        grok: { authenticated: false },
        claude: { authenticated: false, installed: false, installUrl: 'https://code.claude.com/docs/en/setup' },
        providers: [],
      }))
      expect(await runCli(['auth', 'status'], io)).toBe(0)
      expect(io.output()).toContain('not installed (https://code.claude.com/docs/en/setup)')
    })
  })

  it('uses relay mode for ChatGPT when the daemon is remote', async () => {
    const bodies: unknown[] = []
    const io = {
      ...fakeIo(async (url, init) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : null)
        if (url.endsWith('/auth/chatgpt/start')) {
          return jsonResponse({ started: true, mode: 'relay', flowId: 'flow-1', authUrl: 'https://auth.openai.com/x', state: 's1' })
        }
        return jsonResponse({ success: true, status: { authenticated: true, email: 'user@example.com' } })
      }),
      openBrowser: () => {},
      startCallbackServer: async () => ({
        port: 1455,
        waitForCallback: async () => ({ code: 'the-code', state: 's1' }),
        close: () => {},
      }),
    }

    const code = await runCli(['--url', 'http://10.0.0.5:7385', 'auth', 'login', 'chatgpt'], io)

    expect(code).toBe(0)
    expect(bodies[0]).toEqual({ mode: 'relay', redirectUri: 'http://localhost:1455/auth/callback' })
    expect(bodies[1]).toEqual({ flowId: 'flow-1', code: 'the-code', state: 's1' })
    expect(io.output()).toContain('Signed in to ChatGPT as user@example.com')
  })

  it('uses loopback mode for ChatGPT when the daemon is local', async () => {
    const bodies: unknown[] = []
    const io = {
      ...fakeIo(async (url, init) => {
        if (url.endsWith('/auth/chatgpt/start')) {
          bodies.push(JSON.parse(String(init?.body)))
          return jsonResponse({ started: true, mode: 'loopback', authUrl: 'https://auth.openai.com/y', callbackPort: 1455 })
        }
        return jsonResponse({ authenticated: true, email: 'user@example.com' })
      }),
      sleep: async () => {},
      openBrowser: () => {},
      startCallbackServer: async () => { throw new Error('should not run a local callback server') },
    }

    const code = await runCli(['auth', 'login', 'chatgpt'], io)

    expect(code).toBe(0)
    expect(bodies[0]).toEqual({ mode: 'loopback' })
    expect(io.output()).toContain('https://auth.openai.com/y')
    expect(io.output()).toContain('Signed in to ChatGPT as user@example.com')
  })

  it('honours an explicit --relay override against a local daemon', async () => {
    const bodies: unknown[] = []
    const io = {
      ...fakeIo(async (url, init) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : null)
        return url.endsWith('/auth/chatgpt/start')
          ? jsonResponse({ started: true, mode: 'relay', flowId: 'f', authUrl: 'https://auth.openai.com/z', state: 's' })
          : jsonResponse({ success: true, status: { authenticated: true } })
      }),
      openBrowser: () => {},
      startCallbackServer: async () => ({
        port: 9999,
        waitForCallback: async () => ({ code: 'c', state: 's' }),
        close: () => {},
      }),
    }

    const code = await runCli(['auth', 'login', 'chatgpt', '--relay'], io)

    expect(code).toBe(0)
    expect(bodies[0]).toMatchObject({ mode: 'relay', redirectUri: 'http://localhost:9999/auth/callback' })
  })

  it('signs out of a subscription provider', async () => {
    const calls: string[] = []
    const io = fakeIo(async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      return jsonResponse({ success: true })
    })

    const code = await runCli(['auth', 'logout', 'chatgpt'], io)

    expect(code).toBe(0)
    expect(calls).toEqual(['POST http://127.0.0.1:7385/auth/chatgpt/logout'])
    expect(io.output()).toBe('Signed out of ChatGPT.\n')
  })

  it('opens the TUI with no command, `tui`, or a TUI-only flag, and keeps one-shot commands', async () => {
    const launched: string[][] = []
    const io = { ...fakeIo(async () => jsonResponse([])), launchTui: async (argv: string[]) => { launched.push(argv); return 0 } }

    expect(await runCli([], io)).toBe(0)
    expect(await runCli(['--url', 'http://localhost:9999', 'tui', '--view', 'loops'], io)).toBe(0)
    expect(await runCli(['--agent', 'agent-1', '--loop', 'consolidator'], io)).toBe(0)
    expect(launched).toEqual([
      [],
      ['--url', 'http://localhost:9999', 'tui', '--view', 'loops'],
      ['--agent', 'agent-1', '--loop', 'consolidator'],
    ])

    expect(await runCli(['--help'], io)).toBe(0)
    expect(io.output()).toContain('adf [tui]')
    expect(await runCli(['agents'], io)).toBe(0)
    expect(launched).toHaveLength(3)
  })

  it('rejects an unknown auth provider', async () => {
    const io = fakeIo(async () => jsonResponse({}))

    const code = await runCli(['auth', 'login', 'gemini'], io)

    expect(code).toBe(1)
    expect(io.errorOutput()).toContain('chatgpt, grok or claude')
  })

  describe('owner identity + new agent', () => {
    const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima']
    const ready = { status: 'ready', ownerDid: 'did:key:zOwner', runtimeDid: 'did:key:zRuntime', storage: 'keychain', backupConfirmed: false, passphraseRequired: false, message: 'Owner identity ready.' }

    it('shows identity status', async () => {
      const io = fakeIo(async (url) => {
        expect(url).toBe('http://127.0.0.1:7385/identity')
        return jsonResponse({ ...ready, status: 'none', ownerDid: null, message: 'No owner identity yet.' })
      })
      expect(await runCli(['identity'], io)).toBe(0)
      expect(io.output()).toContain('none')
      expect(io.output()).toContain('No owner identity yet.')
    })

    it('identity new prints the words once and confirms the backup the Studio way', async () => {
      const calls: string[] = []
      const io = withPrompts(fakeIo(async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url.replace('http://127.0.0.1:7385', '')}`)
        if (url.endsWith('/identity')) return jsonResponse({ ...ready, status: 'none', ownerDid: null })
        if (url.endsWith('/identity/create')) return jsonResponse({ mnemonic: WORDS.join(' '), words: WORDS, identity: ready }, 201)
        return jsonResponse({ identity: { ...ready, backupConfirmed: true } })
      }), ['yes'])

      expect(await runCli(['identity', 'new'], io)).toBe(0)
      expect(calls).toEqual(['GET /identity', 'POST /identity/create', 'POST /identity/confirm-backup'])
      expect(io.output()).toContain(' 1. alpha')
      expect(io.output()).toContain('12. lima')
      expect(io.output()).toContain('will NOT be shown again')
      expect(io.prompts[0]).toEqual({ question: expect.stringContaining('written the words down'), hidden: false })
    })

    it('identity new asks for a passphrase twice on file storage and does not confirm without "yes"', async () => {
      const bodies: unknown[] = []
      const io = withPrompts(fakeIo(async (url, init) => {
        if (init?.body) bodies.push(JSON.parse(String(init.body)))
        if (url.endsWith('/identity')) return jsonResponse({ ...ready, status: 'none', storage: 'file', passphraseRequired: true })
        return jsonResponse({ mnemonic: WORDS.join(' '), words: WORDS, identity: ready }, 201)
      }), ['a long passphrase', 'a long passphrase', 'no'])

      expect(await runCli(['identity', 'new'], io)).toBe(0)
      expect(bodies).toEqual([{ passphrase: 'a long passphrase' }])
      expect(io.prompts.slice(0, 2).every(p => p.hidden)).toBe(true)
      expect(io.output()).toContain('Backup not confirmed')
    })

    it('identity restore reads the phrase from a hidden prompt, never argv', async () => {
      const bodies: unknown[] = []
      const io = withPrompts(fakeIo(async (url, init) => {
        if (init?.body) bodies.push(JSON.parse(String(init.body)))
        if (url.endsWith('/identity')) return jsonResponse({ ...ready, status: 'restore-needed' })
        return jsonResponse({ identity: ready })
      }), [WORDS.join(' ')])

      expect(await runCli(['identity', 'restore'], io)).toBe(0)
      expect(bodies).toEqual([{ mnemonic: WORDS.join(' ') }])
      expect(io.prompts[0].hidden).toBe(true)
      expect(io.output()).toContain('Owner identity restored')
      expect(io.output()).not.toContain('alpha')
    })

    it('identity restore surfaces an owner mismatch', async () => {
      const io = withPrompts(fakeIo(async (url) => {
        if (url.endsWith('/identity')) return jsonResponse({ ...ready, status: 'restore-needed' })
        return jsonResponse({ error: 'That phrase belongs to did:key:zOther', code: 'owner_mismatch' }, 409)
      }), [WORDS.join(' ')])

      expect(await runCli(['identity', 'restore'], io)).toBe(1)
      expect(io.errorOutput()).toContain('belongs to did:key:zOther')
    })

    it('identity import asks before switching owners and re-posts with switchOwner', async () => {
      const calls: Array<{ url: string; body?: unknown }> = []
      const io = withPrompts(fakeIo(async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ url: url.replace('http://127.0.0.1:7385', ''), body })
        if (url.endsWith('/identity')) return jsonResponse(ready)
        if (!(body as { switchOwner?: boolean }).switchOwner) {
          return jsonResponse({ error: 'That phrase belongs to did:key:zNew, not this machine\'s owner did:key:zOwner.', code: 'switch_unconfirmed' }, 409)
        }
        return jsonResponse({
          identity: { ...ready, ownerDid: 'did:key:zNew' },
          ownerDid: 'did:key:zNew',
          previousOwnerDid: 'did:key:zOwner',
          switched: true,
          restamp: { restamped: 2, attested: 2, failures: [] },
          reloaded: [],
          reloadFailures: [],
        })
      }), [WORDS.join(' '), 'switch'])

      expect(await runCli(['identity', 'import'], io)).toBe(0)
      expect(calls.map(c => c.url)).toEqual(['/identity', '/identity/import', '/identity/import'])
      expect(calls[1].body).toEqual({ mnemonic: WORDS.join(' ') })
      expect(calls[2].body).toEqual({ mnemonic: WORDS.join(' '), switchOwner: true })
      expect(io.prompts[0].hidden).toBe(true)
      expect(io.output()).toContain('belongs to did:key:zNew')
      expect(io.output()).toContain('Owner switched from did:key:zOwner')
      expect(io.output()).toContain('Restamped 2 agent file(s)')
      expect(io.output()).not.toContain('alpha')
    })

    it('identity import --i-have-a-backup states the previous phrase is backed up; unknown options are refused', async () => {
      const bodies: unknown[] = []
      const io = withPrompts(fakeIo(async (url, init) => {
        if (init?.body) bodies.push(JSON.parse(String(init.body)))
        if (url.endsWith('/identity')) return jsonResponse(ready)
        return jsonResponse({ identity: ready, ownerDid: 'did:key:zOwner', previousOwnerDid: 'did:key:zOwner', switched: false, restamp: { restamped: 0, attested: 0, failures: [] }, reloaded: [], reloadFailures: [] })
      }), [WORDS.join(' ')])
      expect(await runCli(['identity', 'import', '--i-have-a-backup'], io)).toBe(0)
      expect(bodies).toEqual([{ mnemonic: WORDS.join(' '), previousOwnerBackupConfirmed: true }])
      expect(await runCli(['identity', 'import', '--yolo'], withPrompts(fakeIo(async () => jsonResponse(ready)), []))).toBe(1)
    })

    it('identity import changes nothing unless "switch" is typed', async () => {
      let posts = 0
      const io = withPrompts(fakeIo(async (url) => {
        if (url.endsWith('/identity')) return jsonResponse(ready)
        posts++
        return jsonResponse({ error: 'That phrase belongs to did:key:zNew', code: 'switch_unconfirmed' }, 409)
      }), [WORDS.join(' '), 'no'])
      expect(await runCli(['identity', 'import'], io)).toBe(1)
      expect(posts).toBe(1)
      expect(io.output()).toContain('Nothing was changed.')
    })

    it('identity unlock posts the hidden passphrase', async () => {
      const bodies: unknown[] = []
      const io = withPrompts(fakeIo(async (_url, init) => {
        if (init?.body) bodies.push(JSON.parse(String(init.body)))
        return jsonResponse({ identity: ready })
      }), ['secret pass'])
      expect(await runCli(['identity', 'unlock'], io)).toBe(0)
      expect(bodies).toEqual([{ passphrase: 'secret pass' }])
      expect(io.prompts[0].hidden).toBe(true)
    })

    it('new creates an agent with template/provider/model flags', async () => {
      const io = fakeIo(async (url, init) => {
        expect(`${init?.method} ${url}`).toBe('POST http://127.0.0.1:7385/agents/create')
        expect(JSON.parse(String(init?.body))).toEqual({ name: 'agent-1', template: 'standard', provider: 'openai-main', model: 'gpt-test', start: true })
        return jsonResponse({ agentId: 'abc', name: 'agent-1', filePath: '/agents/agent-1.adf', did: 'did:key:zAgent', started: true }, 201)
      })
      expect(await runCli(['new', 'agent-1', '--template', 'standard', '--provider=openai-main', '--model', 'gpt-test', '--start'], io)).toBe(0)
      expect(io.output()).toContain('did:key:zAgent')
    })

    it('new explains a missing identity', async () => {
      const io = fakeIo(async () => jsonResponse({ error: 'Set up the owner identity first. No owner identity yet. Create one (adf identity new)', code: 'identity_not_ready' }, 409))
      expect(await runCli(['new', 'agent-1'], io)).toBe(1)
      expect(io.errorOutput()).toContain('adf identity new')
    })

    it('lists templates', async () => {
      const io = fakeIo(async (url) => {
        expect(url).toBe('http://127.0.0.1:7385/templates')
        return jsonResponse({ defaultId: 'standard', templates: [{ id: 'standard', name: 'Standard', templateDescription: 'A general agent' }] })
      })
      expect(await runCli(['templates'], io)).toBe(0)
      expect(io.output()).toContain('standard')
      expect(io.output()).toContain('yes')
    })
  })
})

function withPrompts<T extends CliIo>(io: T, answers: string[]): T & { prompts: Array<{ question: string; hidden: boolean }> } {
  const prompts: Array<{ question: string; hidden: boolean }> = []
  return Object.assign(io, {
    prompts,
    prompt: async (question: string, opts?: { hidden?: boolean }) => {
      prompts.push({ question, hidden: !!opts?.hidden })
      return answers.shift() ?? ''
    },
  })
}

function fakeIo(handler: (url: string, init?: RequestInit) => Promise<Response>): CliIo & {
  output(): string
  errorOutput(): string
} {
  let stdout = ''
  let stderr = ''
  return {
    fetch: handler as typeof fetch,
    stdout: text => { stdout += text },
    stderr: text => { stderr += text },
    output: () => stdout,
    errorOutput: () => stderr,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}
