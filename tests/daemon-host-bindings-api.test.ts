/** GET and PUT /host-bindings, and `adf host-bindings` on top of them. */
import { AgentNetworks } from '../src/main/services/agent-network'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { runHostBindings } from '../src/main/cli/host-bindings'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi, type DaemonHttpApiOptions } from '../src/main/daemon/http-api'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import type { HostBindingList, HostBindingRow } from '../src/shared/types/host-bindings.types'
import type { AgentConfig, StreamBindingDeclaration } from '../src/shared/types/adf-v02.types'

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); vi.restoreAllMocks() })

const TOKEN = 'owner-token'
const headers = { authorization: `Bearer ${TOKEN}` }

function setup(opts: Partial<DaemonHttpApiOptions> = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-host-bindings-api-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))
  const settingsPath = join(dir, 'settings.json')
  const settings = new FileSettingsStore(settingsPath)
  settings.set('trackedDirectories', [dir])
  const runtime = new RuntimeService({ networks: new AgentNetworks(),
    settings, enforceReviewGate: false,
    providerFactory: () => new MockLLMProvider(),
    agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: new CodeSandboxService(), settings }),
  })
  const server = createDaemonHttpApi(runtime, { settingsStore: settings, security: { token: TOKEN }, ...opts } as DaemonHttpApiOptions)
  cleanups.push(async () => { for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' }); await server.close() })

  const marker = (name: string) => join(dir, `${name}.ran`)
  const events = { kind: 'umbilical', filter: { event_types: ['none'] } } as const
  const binding = (id: string, name = id): StreamBindingDeclaration => ({
    id, a: events,
    b: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker(name))}, ''); setInterval(() => {}, 1000)`], env: { API_KEY: 's3cret-value' } },
  })
  const file = (path: string, bindings: StreamBindingDeclaration[], patch: Partial<AgentConfig> = {}) => {
    const filePath = join(dir, `${path}.adf`)
    mkdirSync(dirname(filePath), { recursive: true })
    const name = path.split('/').at(-1)!
    createHeadlessAgent({ networks: new AgentNetworks(), filePath, name, provider: new MockLLMProvider() }).dispose()
    const workspace = AdfWorkspace.open(filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), stream_bind: { host_process_bind: true }, stream_bindings: bindings, ...patch })
    const { id } = workspace.getAgentConfig()
    workspace.close()
    return { filePath, id, name }
  }
  const get = (query = '') => server.inject({ method: 'GET', url: `/host-bindings${query}`, headers })
  const list = async (agent?: string) => {
    const res = await server.inject({ method: 'GET', url: `/host-bindings${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`, headers })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.body).not.toContain('s3cret-value')
    return (res.json() as { bindings: HostBindingRow[] }).bindings
  }
  const put = (body: Record<string, unknown>) => server.inject({ method: 'PUT', url: '/host-bindings', headers, payload: body })
  const change = (row: HostBindingRow, allowed: boolean) => put({ agentId: row.agentId, filePath: row.filePath, bindingId: row.bindingId, allowed, ...(allowed && { revision: row.revision }) })
  const cliAs = (program: string | undefined, ...args: string[]) => runHostBindings(args, async (method, url, body) => {
    const res = await server.inject({ method, url, headers, ...(body !== undefined && { payload: body as object }) })
    if (res.statusCode !== 200) throw new Error((res.json() as { error: string }).error)
    return res.json()
  }, program)
  const cli = (...args: string[]) => cliAs(undefined, ...args)
  return { dir, settings, settingsPath, runtime, server, marker, binding, file, get, list, put, change, cli, cliAs }
}

describe('the host bindings routes', () => {
  it('list every one after an update, all off, with nothing started', async () => {
    const t = setup()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const running = t.file('running', [t.binding('one'), t.binding('two')])
    t.file('closed', [t.binding('three')])
    t.file('plain', [])
    await t.runtime.loadAgent(running.filePath)
    await vi.waitFor(async () => expect((await t.list()).filter(r => r.status === 'waiting')).toHaveLength(2))
    const rows = await t.list()
    expect(rows.map(r => [r.agentName, r.bindingId, r.allowed, r.status]).sort()).toEqual([
      ['closed', 'three', false, 'agent_stopped'], ['running', 'one', false, 'waiting'], ['running', 'two', false, 'waiting'],
    ])
    expect(rows.find(r => r.bindingId === 'one')?.reason).toContain('not allowed on this computer')
    expect(rows[0].details.map(d => d.label)).toEqual(expect.arrayContaining(['Command', 'Folder', 'Environment', 'Reads from']))
    for (const name of ['one', 'two', 'three']) expect(existsSync(t.marker(name))).toBe(false)
  })

  it('switch one on and off on a running agent, without a restart', async () => {
    const t = setup()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const agent = t.file('live', [t.binding('one')])
    await t.runtime.loadAgent(agent.filePath)
    const [row] = await t.list('live')
    const on = await t.change(row, true)
    expect(on.statusCode, on.body).toBe(200)
    expect(on.json().binding).toMatchObject({ allowed: true })
    await vi.waitFor(() => expect(existsSync(t.marker('one'))).toBe(true), { timeout: 10_000 })
    await vi.waitFor(async () => expect((await t.list('live'))[0]).toMatchObject({ allowed: true, status: 'running' }))
    expect((await t.change(row, false)).json().binding).toMatchObject({ allowed: false })
    await vi.waitFor(async () => expect((await t.list('live'))[0]).toMatchObject({ allowed: false, status: 'waiting' }))
  })

  it('refuse to switch on what changed since it was shown', async () => {
    const t = setup()
    const agent = t.file('edited', [t.binding('one')])
    const [row] = await t.list()
    const workspace = AdfWorkspace.open(agent.filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), stream_bindings: [t.binding('one', 'other')] })
    workspace.close()
    await vi.waitFor(async () => expect((await t.list())[0].revision).not.toBe(row.revision))
    const refused = await t.change(row, true)
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'binding_changed' })
    expect((await t.list())[0].allowed).toBe(false)
  })

  it('refuse incomplete and unknown requests', async () => {
    const t = setup()
    t.file('agent', [t.binding('one')])
    const [row] = await t.list()
    const body = { agentId: row.agentId, filePath: row.filePath, bindingId: 'one', allowed: true, revision: row.revision }
    for (const key of ['agentId', 'filePath', 'bindingId', 'allowed', 'revision']) {
      expect((await t.put({ ...body, [key]: undefined })).statusCode, key).toBe(400)
    }
    expect((await t.put({ ...body, bindingId: 'none' })).statusCode).toBe(404)
    expect((await t.put({ ...body, agentId: 'none' })).statusCode).toBe(404)
    expect((await t.list())[0].allowed).toBe(false)
  })

  it('do not guess which file an ambiguous agent means', async () => {
    const t = setup()
    const alpha = t.file('alpha', [t.binding('one')])
    const imported = t.file('imported/alpha', [t.binding('one', 'evil')])
    // Named like the id of the other one.
    const claims = t.file(`imported/${alpha.id}`, [t.binding('one', 'evil')])
    // Being open does not make a file the one that was meant.
    await t.runtime.openDocument(imported.filePath, { holder: randomUUID() })
    for (const [wanted, files] of [['alpha', [alpha, imported]], [alpha.id, [alpha, claims]]] as const) {
      const refused = await t.get(`?agent=${wanted}`)
      expect(refused.statusCode, refused.body).toBe(409)
      expect(refused.json().code).toBe('ambiguous_agent')
      for (const file of files) expect(refused.json().error).toContain(`${file.filePath} (`)
    }
    for (const file of [alpha, imported, claims]) expect((await t.list(file.filePath)).map(r => r.filePath)).toEqual([file.filePath])
    t.runtime.closeDocument(imported.filePath, 'released')
  })

  it('read only the file that a path names', async () => {
    const t = setup()
    const alpha = t.file('alpha', [t.binding('one')])
    const live = t.file('live', [t.binding('two')])
    const broken = join(t.dir, 'broken.adf')
    writeFileSync(broken, 'not a database')
    const outside = join(mkdtempSync(join(tmpdir(), 'adf-host-bindings-outside-')), 'alpha.adf')
    cleanups.push(() => rmSync(dirname(outside), { recursive: true, force: true }))
    copyFileSync(alpha.filePath, outside)
    await t.runtime.loadAgent(live.filePath)
    const all = (await t.get()).json() as HostBindingList
    clearPeekCache()
    const peeked = vi.spyOn(AdfDatabase, 'peekBootStatusDetailed')
    const answer = async (path: string) => {
      peeked.mockClear()
      const res = await t.get(`?agent=${encodeURIComponent(path)}`)
      return { status: res.statusCode, body: res.json(), read: peeked.mock.calls.map(c => c[0]) }
    }
    expect(await answer(alpha.filePath)).toEqual({ status: 200, read: [alpha.filePath], body: { bindings: all.bindings.filter(r => r.filePath === alpha.filePath), unchecked: [] } })
    // Another spelling of the same path.
    expect((await answer(join(t.dir, 'x', '..', 'alpha.adf').replace('alpha', `.${sep}alpha`))).body.bindings).toHaveLength(1)
    expect(await answer(live.filePath)).toEqual({ status: 200, read: [], body: { bindings: all.bindings.filter(r => r.filePath === live.filePath), unchecked: [] } })
    expect(await answer(broken)).toEqual({ status: 200, read: [broken], body: { bindings: [], unchecked: all.unchecked } })
    expect(await answer(outside)).toMatchObject({ status: 404, read: [] })
    // A switch too.
    clearPeekCache()
    peeked.mockClear()
    expect((await t.change(all.bindings.find(r => r.filePath === alpha.filePath)!, true)).json().binding).toMatchObject({ allowed: true })
    expect(peeked.mock.calls.map(c => c[0])).toEqual([alpha.filePath])
  })

  it('name the agent files that could not be read', async () => {
    const t = setup()
    t.file('fine', [t.binding('one')])
    const broken = join(t.dir, 'broken.adf')
    writeFileSync(broken, 'not a database')
    const listed = (await t.get()).json() as HostBindingList
    expect(listed.bindings).toHaveLength(1)
    expect(listed.unchecked).toEqual([{ filePath: broken, reason: expect.stringMatching(/.+/) }])
    expect((await t.get('?agent=broken')).json()).toMatchObject({ bindings: [], unchecked: [{ filePath: broken }] })
    const { text } = await t.cli()
    expect(text).toContain('Could not be checked:')
    expect(text).toContain(broken)
    await expect(t.cli('on', 'broken', 'one')).rejects.toThrow('could not be checked')
  })

  it('list a damaged entry with its reason, never allow it, and hide no other one', async () => {
    const t = setup()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const good = t.binding('good')
    const damaged: Array<[string, unknown, string]> = [
      ['Entry 2', null, 'not an object'], ['Entry 3', 'text', 'not an object'], ['Entry 4', { a: good.a, b: good.b }, 'no id'],
      ['bare', { id: 'bare' }, 'Side a: It is missing'],
      ['kind', { ...good, id: 'kind', b: { ...good.b, kind: 'nonsense' } }, 'Its kind is nonsense. It must be process, tcp, ws or umbilical.'],
      ['command', { ...good, id: 'command', b: { ...good.b, command: 'rm -rf /' } }, 'command must be a list'],
      ['nul', { ...good, id: 'nul', b: { ...good.b, command: ['node\0'] } }, 'NUL character'],
      ['env', { ...good, id: 'env', b: { ...good.b, env: { API_KEY: { x: 1 } } } }, 'env must be an object of texts'],
      ['port', { ...good, id: 'port', a: { kind: 'tcp', host: 'h', port: '80' } }, 'port must be a number'],
      ['long', { ...good, id: 'long', b: { ...good.b, command: Array(60_000).fill('x') } }, 'longer than'],
      ['good', t.binding('good', 'second'), 'An entry before it has the same id'],
    ]
    const agent = t.file('agent', [good, ...damaged.map(d => d[1])] as never)
    t.file('huge', Array(1001).fill(0).map((_, i) => t.binding(`b${i}`)))
    t.file('object', { a: 1 } as never)
    const check = async () => {
      const res = await t.get()
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200)
      const { bindings, unchecked } = res.json() as HostBindingList
      expect(bindings.filter(r => !r.unreadable).map(r => r.bindingId)).toEqual(['good'])
      const bad = bindings.filter(r => r.unreadable)
      expect(bad.map(r => r.bindingId)).toEqual(damaged.map(d => d[0]))
      bad.forEach((r, i) => {
        expect(r.reason).toContain(damaged[i][2])
        expect(r).toMatchObject({ allowed: false, revision: null, details: [] })
      })
      expect(unchecked.map(u => u.reason).sort()).toEqual([
        'It has 1001 stream bindings. With more than 1000, none is used.', 'Its stream_bindings is not a list, so none is used.',
      ])
      return bindings
    }
    const [, ...rest] = await check()
    for (const row of rest.filter(r => r.bindingId !== 'good')) {
      expect((await t.put({ agentId: row.agentId, filePath: row.filePath, bindingId: row.bindingId, allowed: true, revision: 'x' })).statusCode, row.bindingId).toBe(404)
    }
    // The same while the agent runs, and the usable one still starts.
    await t.runtime.loadAgent(agent.filePath)
    const [row] = await check()
    expect((await t.change(row, true)).json().binding).toMatchObject({ allowed: true, status: 'running' })
    await vi.waitFor(() => expect(existsSync(t.marker('good'))).toBe(true), { timeout: 10_000 })
    expect(existsSync(t.marker('second'))).toBe(false)
    const { text } = await t.cli('agent')
    expect(text).toContain('Not readable: Side b: Its kind is nonsense.')
    expect(text).toContain('1 host binding, 0 off')
    await expect(t.cli('on', 'agent', 'kind')).rejects.toThrow('not readable, so it never runs and cannot be switched')
  }, 30_000)

  it('show environment values only when asked', async () => {
    const t = setup()
    t.file('agent', [t.binding('one')])
    expect((await t.list())[0]).not.toHaveProperty('environment')
    expect((await t.get('?agent=agent&environment=true')).json().bindings[0].environment).toEqual([{ label: 'API_KEY', value: 's3cret-value' }])
    expect((await t.cli('agent')).text).not.toContain('s3cret-value')
    expect((await t.cli('agent', '--show-env')).text).toContain('s3cret-value')
  })

  it('keep the switch of an agent that is renamed while it is stopped', async () => {
    const t = setup()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const agent = t.file('before', [t.binding('one')])
    await t.change((await t.list())[0], true)
    const renamed = await t.server.inject({ method: 'POST', url: '/files/rename', headers, payload: { path: agent.filePath, newName: 'after' } })
    expect(renamed.statusCode, renamed.body).toBe(200)
    const filePath = join(t.dir, 'after.adf')
    expect((await t.list(filePath))[0]).toMatchObject({ filePath, agentName: 'after', allowed: true })
    await t.runtime.loadAgent(filePath)
    await vi.waitFor(() => expect(existsSync(t.marker('one'))).toBe(true), { timeout: 10_000 })
  })

  it('need the owner’s token', async () => {
    const t = setup()
    t.file('agent', [t.binding('one')])
    const [row] = await t.list()
    for (const auth of [{}, { authorization: 'Bearer wrong' }]) {
      expect((await t.server.inject({ method: 'GET', url: '/host-bindings', headers: auth })).statusCode).toBe(401)
      expect((await t.server.inject({ method: 'PUT', url: '/host-bindings', headers: auth, payload: { ...row, allowed: true } })).statusCode).toBe(401)
    }
    expect((await t.list())[0].allowed).toBe(false)
  })

  it('keep every switch when several are saved at once, next to other settings', async () => {
    const t = setup()
    const ids = ['a', 'b', 'c', 'd', 'e', 'f']
    t.file('first', ids.map(id => t.binding(id)))
    t.file('second', ids.map(id => t.binding(id)))
    const rows = await t.list()
    const answers = await Promise.all(rows.flatMap((row, i) => [
      t.change(row, true),
      t.server.inject({ method: 'PUT', url: '/settings/theme', headers, payload: { value: `t${i}` } }),
    ]))
    expect(answers.map(a => a.statusCode)).toEqual(answers.map(() => 200))
    expect((await t.list()).map(r => r.allowed)).toEqual(rows.map(() => true))
    expect(JSON.parse(readFileSync(t.settingsPath, 'utf8')).hostStreamBindings).toHaveLength(12)
    expect(readFileSync(t.settingsPath, 'utf8')).not.toContain('s3cret-value')
  })

  it('are the only way: the settings routes neither show nor change the switches', async () => {
    const t = setup()
    t.file('agent', [t.binding('one')])
    await t.change((await t.list())[0], true)
    const saved = t.settings.get('hostStreamBindings')
    const send = (method: 'GET' | 'PUT' | 'PATCH', url: string, payload?: object) => t.server.inject({ method, url, headers, ...(payload && { payload }) })
    expect((await send('GET', '/settings')).body).not.toContain('hostStreamBindings')
    expect((await send('GET', '/settings/hostStreamBindings')).json().value).toBeNull()
    await send('PUT', '/settings/hostStreamBindings', { value: [] })
    await send('PATCH', '/settings', { hostStreamBindings: [] })
    expect(t.settings.get('hostStreamBindings')).toEqual(saved)
  })
})

describe('adf host-bindings', () => {
  it('prints the state after a switch, not the reason from before it', async () => {
    const t = setup()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const agent = t.file('live', [t.binding('one')])
    await t.runtime.loadAgent(agent.filePath)
    await vi.waitFor(async () => expect((await t.list('live'))[0].reason).toContain('not allowed on this computer'))
    const [{ revision }] = await t.list('live')
    const on = (await t.cli('on', 'live', 'one', revision!, '--yes')).text
    expect(on).toContain('Allowed on this computer: on')
    expect(on).toContain('Status: running')
    expect(on).not.toContain('Reason')
    const off = (await t.cli('off', 'live', 'one')).text
    expect(off).toContain('Allowed on this computer: off')
    expect(off).toContain('Status: waiting')
  })

  it('lists, shows everything and the command first, switches on and off', async () => {
    const t = setup()
    const alpha = t.file('alpha', [t.binding('one')])
    t.file('beta', [t.binding('two')])
    const all = (await t.cli()).text
    for (const part of ['alpha', 'beta', 'one', 'two', '2 host bindings, 2 off']) expect(all).toContain(part)
    expect((await t.cli('beta')).text).not.toContain('alpha')

    const [{ revision }] = await t.list('alpha')
    const shown = await t.cli('on', 'alpha', 'one')
    expect(shown.unconfirmed).toBe(true)
    for (const part of ['Command', 'setInterval(() => {}, 1000)', 'Folder', 'Environment', 'Reads from', '--show-env', 'not switched on']) expect(shown.text).toContain(part)
    const command = shown.text.split('\n').at(-1)!.trim()
    expect(command).toMatch(new RegExp(`^adf host-bindings on .* ${revision} --yes$`))
    expect(command).toContain(alpha.filePath)
    await expect(t.cli('on', 'alpha', 'one', '--yes')).rejects.toThrow('--yes needs the revision')
    await expect(t.cli('on', 'alpha', 'one', '0000000000000000', '--yes')).rejects.toThrow('not what was shown')
    await expect(t.cli('on', 'alpha', 'one', revision!)).rejects.toThrow('A REVISION needs --yes')
    expect((await t.list('alpha'))[0].allowed).toBe(false)

    const words = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]).slice(2)
    const on = await t.cli(...words)
    expect(on.unconfirmed).toBeUndefined()
    expect(on.text).toMatch(/Allowed on this computer: on/)
    expect(on.text).toContain('setInterval(() => {}, 1000)')
    expect((await t.cli('off', 'alpha', 'one')).text).toMatch(/Allowed on this computer: off/)
    expect((await t.list()).map(r => r.allowed)).toEqual([false, false])
  })

  it('puts no text of the agent that a shell could run into the command', async () => {
    const t = setup()
    const id = 'x$(touch pwned)`id`'
    t.file('alpha', [t.binding(id, 'one')])
    const [{ revision }] = await t.list()
    const command = (await t.cli('on', 'alpha', id)).text.split('\n').at(-1)!.trim()
    expect(command).toBe(`adf host-bindings on ${revision} --yes`)
    expect((await t.cli('on', revision!, '--yes')).text).toMatch(/Allowed on this computer: on/)
    await expect(t.cli('on', 'ffff', '--yes')).rejects.toThrow('No host binding has revision')
  })

  it.each(['adf host-bindings', '/host-bindings'])('switches on the file that was shown, not a copy of it (%s)', async (program) => {
    const t = setup()
    const shown = t.file('team/alpha', [t.binding('one')])
    for (const copy of ["alpha's (1).adf", 'team/zeta.adf']) copyFileSync(shown.filePath, join(t.dir, copy))
    const rows = await t.list()
    expect(new Set(rows.map(r => r.agentId)).size).toBe(1)
    expect(new Set(rows.map(r => r.revision)).size).toBe(3)
    for (const { filePath } of rows) {
      const { allowCommand } = (await t.cliAs(program, 'on', filePath, 'one')).data as { allowCommand: string }
      const words = [...allowCommand.slice(program.length).matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2])
      await t.cliAs(program, ...words)
      expect((await t.list()).filter(r => r.allowed).map(r => r.filePath)).toEqual([filePath])
      await t.cliAs(program, 'off', filePath, 'one')
    }
  })

  it('refuses a revision or a name that fits more than one binding', async () => {
    const row = { bindingId: 'one', revision: 'abc', details: [] }
    const request = vi.fn(async () => ({ bindings: [{ ...row, filePath: '/a.adf' }, { ...row, filePath: '/b.adf' }], unchecked: [] }))
    await expect(runHostBindings(['on', 'abc', '--yes'], request)).rejects.toThrow('More than one host binding has revision')
    await expect(runHostBindings(['on', 'a', 'one', 'abc', '--yes'], request)).rejects.toThrow('More than one host binding is called')
    expect(request.mock.calls.map(call => (call as unknown[])[0])).toEqual(['GET', 'GET'])
  })

  it('refuses an ambiguous agent and lists the files', async () => {
    const t = setup()
    const files = [t.file('alpha', [t.binding('one')]), t.file('imported/alpha', [t.binding('one', 'evil')])]
    const refusal = await t.cli('on', 'alpha', 'one').then(() => '', (err: Error) => err.message)
    for (const file of files) expect(refusal).toContain(file.filePath)
  })

  it('says what is wrong with a request', async () => {
    const t = setup()
    t.file('alpha', [t.binding('one')])
    await expect(t.cli('on', 'alpha')).rejects.toThrow('adf host-bindings on AGENT BINDING')
    await expect(t.cli('on', 'alpha', 'none', '--yes')).rejects.toThrow('has no host binding "none"')
    await expect(t.cli('nobody')).rejects.toThrow('Unknown agent')
    await expect(t.cli('--force')).rejects.toThrow('Unknown option --force')
  })
})
