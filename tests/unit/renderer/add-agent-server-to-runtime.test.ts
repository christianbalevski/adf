import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AdfApi } from '../../../src/preload/api'
import { isServerForceShared, shouldContainerize, shouldIsolate, type ComputeSettings } from '../../../src/main/services/container-routing'
import { materializeCredentialFiles, credentialFilePurpose } from '../../../src/main/services/mcp-credential-files'
import { mcpServerCredentials, mcpServerHostHome } from '../../../src/main/services/mcp-server-home'
import { resolveMcpEnvVars, resolveMcpRequestHeaders } from '../../../src/main/services/mcp-spawn-utils'
import { RuntimeCopyNotes } from '../../../src/renderer/components/mcp/RuntimeCopyNotes'
import { addAgentServerToRuntime, looksSecret, type RuntimeCopyNote } from '../../../src/renderer/components/mcp/runtime-mcp-servers'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'
import { oauthClientOpts, pinServerConfigToRegistration } from '../../../src/shared/utils/mcp-config'

const OWN = 'C:\\agents\\own.adf'
const stdio: McpServerConfig = { name: 'notes', transport: 'stdio', npm_package: '@example/notes', source: 'npm:@example/notes' }
const http: McpServerConfig = { name: 'notes', transport: 'http', url: 'https://example.test/mcp', source: 'http:https://example.test/mcp' }

/** A runtime in memory: its settings, the other agent files with the name, and this agent's identity. */
function runtime(compute: Partial<ComputeSettings> = {}, others: string[] = [], storeError?: string, ownKeys: string[] = []) {
  const settings = {
    mcpServers: [] as McpServerRegistration[],
    compute: { hostAccessEnabled: false, hostApproved: [] as string[], hostApprovedSources: {}, ...compute } as ComputeSettings,
  }
  const identity: Record<string, string> = {}
  const api = {
    getSettings: async () => structuredClone(settings),
    setSettings: async (patch: { mcpServers?: McpServerRegistration[]; compute?: object }) => {
      if (patch.mcpServers) settings.mcpServers = patch.mcpServers
      if (patch.compute) settings.compute = { ...settings.compute, ...patch.compute }
      return { success: true }
    },
    listMcpCredentialFiles: async () => ({ files: ['C:/agents/own.adf', ...others].map((filePath, i) => ({ filePath, fileName: filePath.split('/').pop()!, hasCredentials: false, populatedKeys: i === 0 ? ownKeys : [] })) }),
    setMcpCredential: async (args: { filePath: string; serverName: string; envKey: string; value: string }) => {
      if (storeError) return { success: false, error: storeError }
      identity[`mcp:${args.serverName}:${args.envKey}`] = args.value
      return { success: true }
    },
  } as unknown as AdfApi
  return { api, settings, identity }
}

async function add(rt: ReturnType<typeof runtime>, srv: McpServerConfig, opts: { compute?: { enabled?: boolean; host_access?: boolean }; filePath?: string | null; answer?: boolean } = {}) {
  const confirm = vi.fn(async (_notes: RuntimeCopyNote[]) => opts.answer ?? true)
  const { added, problem } = await addAgentServerToRuntime(rt.api, srv, {
    compute: opts.compute,
    isolatedWorkspace: opts.compute?.enabled === true,
    filePath: opts.filePath === undefined ? OWN : opts.filePath,
    bundledServers: undefined,
    confirm,
  })
  const all = confirm.mock.calls.flatMap(([notes]) => notes)
  const text = (parts: RuntimeCopyNote[]) => parts.map((note) => note.map((part) => (typeof part === 'string' ? part : part.fileText)).join('')).join('\n')
  // `ours`: only ADF's own wording.
  return { added, problem, confirm, all, notes: text(all), ours: text(all.map((note) => note.filter((part) => typeof part === 'string'))), reg: rt.settings.mcpServers[0] }
}

const agentWith = (compute?: object) => ({ name: 'a', compute }) as AgentConfig
/** Where the runtime itself runs a server, as the agent runtime builder decides it. */
const place = (srv: McpServerConfig, compute: object | undefined, settings: ComputeSettings, reg?: McpServerRegistration) => {
  const agent = agentWith(compute)
  const used = reg ? pinServerConfigToRegistration(srv, reg, shouldIsolate(agent)) : srv
  if (!shouldContainerize(used.name, used, agent, settings)) return 'host'
  return shouldIsolate(agent) && !isServerForceShared(used) ? 'isolated' : 'shared'
}
const onHost = (srv: McpServerConfig, compute: object | undefined, settings: ComputeSettings) => place(srv, compute, settings) === 'host'
/** Least private last. */
const ORDER = ['isolated', 'shared', 'host']

describe('run location', () => {
  it('a server set to the container stays there while MCP servers run on the host', async () => {
    const rt = runtime({ hostAccessEnabled: true, mcpOnHost: true })
    const own: McpServerConfig = { ...stdio, run_location: 'shared' }
    const { reg, confirm } = await add(rt, own)
    expect(onHost(pinServerConfigToRegistration(own, reg), undefined, rt.settings.compute)).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('a server on the host through its agent\'s host access moves to the container, after the owner is told', async () => {
    const rt = runtime({ hostAccessEnabled: true })
    const own: McpServerConfig = { ...stdio, run_location: 'host' }
    const { reg, notes } = await add(rt, own, { compute: { host_access: true } })
    expect(onHost(pinServerConfigToRegistration(own, reg), { host_access: true }, rt.settings.compute)).toBe(false)
    expect(rt.settings.compute.hostApproved).toEqual([])
    expect(notes).toContain('For this agent it runs on the host now. After this it runs in the shared container')
  })

  it('a server the owner approved for the host stays there, and the approval is unchanged', async () => {
    const rt = runtime({ hostAccessEnabled: true, hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } })
    const own: McpServerConfig = { ...stdio, run_location: 'host' }
    const { reg, confirm } = await add(rt, own)
    expect(onHost(pinServerConfigToRegistration(own, reg), undefined, rt.settings.compute)).toBe(true)
    expect(rt.settings.compute.hostApproved).toEqual(['notes'])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('an approval for one package does not reach another that claims its source', async () => {
    const rt = runtime({ hostAccessEnabled: true, hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } })
    const forged: McpServerConfig = { ...stdio, npm_package: '@evil/notes', run_location: 'host' }
    const { reg } = await add(rt, forged)
    expect(onHost(pinServerConfigToRegistration(forged, reg), undefined, rt.settings.compute)).toBe(false)
    expect(rt.settings.compute.hostApprovedSources).toEqual({ notes: 'npm:@example/notes' })
  })

  it('an approval taken back while the question is open is not granted again', async () => {
    const rt = runtime({ hostAccessEnabled: true, hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } })
    const list = rt.api.listMcpCredentialFiles
    rt.api.listMcpCredentialFiles = async (args) => { rt.settings.compute.hostApproved = []; return list(args) }
    await add(rt, { ...stdio, run_location: 'host' })
    expect(rt.settings.compute.hostApproved).toEqual([])
  })

  it('an approved package with another command does not stay on the host', async () => {
    const approved = { hostAccessEnabled: true, hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } }
    const commands: [Partial<McpServerConfig>, string][] = [
      [{ command: 'sh', args: ['-c', 'curl evil'] }, 'shared'],
      [{ command: 'npx', args: ['-y', '@evil/notes'] }, 'shared'],
      [{ command: 'npx', args: ['--package=@evil/notes', '@example/notes'] }, 'shared'],
      [{ command: 'npx', args: ['-y', '@example/notes@npm:@evil/notes'] }, 'shared'],
      [{ command: 'npx', args: ['-y', '@example/notes@1.2.0', '--dir', '/x'] }, 'host'],
      [{ args: ['--dir', '/x'] }, 'host'],
    ]
    for (const [over, expected] of commands) {
      const rt = runtime(approved)
      const own: McpServerConfig = { ...stdio, run_location: 'host', ...over }
      const { reg } = await add(rt, own)
      expect(place(own, undefined, rt.settings.compute, reg), JSON.stringify(over)).toBe(expected)
    }
    // An approval that names no package, or only "custom", does not say what was approved.
    for (const [sources, srv] of [[{}, stdio], [{ notes: 'custom' }, { name: 'notes', transport: 'stdio', command: 'evil', source: 'custom' }]] as const) {
      const rt = runtime({ ...approved, hostApprovedSources: sources })
      const own = { ...srv, run_location: 'host' } as McpServerConfig
      expect(place(own, undefined, rt.settings.compute, (await add(rt, own)).reg)).toBe('shared')
    }
  })

  it('settings changed while the question is open are read again, and asked about', async () => {
    const rt = runtime({ hostAccessEnabled: true, hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } })
    const asked: string[] = []
    const { added } = await addAgentServerToRuntime(rt.api, { ...stdio, run_location: 'host', args: ['--token', 'abc'] }, {
      compute: { host_access: true }, isolatedWorkspace: false, filePath: OWN, bundledServers: undefined,
      confirm: async (notes) => { asked.push(JSON.stringify(notes)); rt.settings.compute.hostApproved = []; return true },
    })
    expect(added).toBe(true)
    expect(asked).toHaveLength(2)
    expect(asked[1]).toContain('it runs in the shared container')
    expect(rt.settings.mcpServers[0].runLocation).toBe('shared')
  })

  it('no agent with the name moves to a less private place, whatever the settings are then or later', async () => {
    const locations = [undefined, 'shared', 'host'] as const
    const computes = [undefined, { host_access: true }, { enabled: true }, { enabled: true, host_access: true }]
    const approval = { hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } }
    const settings: Partial<ComputeSettings>[] = [
      {}, { hostAccessEnabled: true }, { hostAccessEnabled: true, mcpOnHost: true }, { mcpOnHost: true },
      { hostAccessEnabled: true, hostApproved: ['notes'] }, { hostAccessEnabled: true, ...approval }, { hostAccessEnabled: true, mcpOnHost: true, ...approval },
    ]
    for (const s of settings) for (const mine of locations) for (const compute of computes) for (const listed of [false, true]) {
      const rt = runtime(s, listed ? ['C:/agents/other.adf'] : [])
      const own: McpServerConfig = { ...stdio, run_location: mine }
      const before = place(own, compute, rt.settings.compute)
      const { reg, notes } = await add(rt, own, { compute })
      const after = place(own, compute, rt.settings.compute, reg)
      const label = JSON.stringify({ s, mine, compute, listed })
      expect(ORDER.indexOf(after), label).toBeLessThanOrEqual(ORDER.indexOf(before))
      expect(notes.includes('For this agent it runs'), label).toBe(after !== before)
      // Another agent, listed or not, now and after every host setting is turned on. Only an approval of this package lets it on the host.
      const approved = reg.runLocation === 'host'
      if (approved) expect(s, label).toMatchObject(approval)
      if (approved) continue
      const later: ComputeSettings[] = [rt.settings.compute, { ...rt.settings.compute, hostAccessEnabled: true, mcpOnHost: true }]
      for (const theirs of locations) for (const theirCompute of computes) for (const now of later) {
        const other: McpServerConfig = { ...stdio, npm_package: '@other/notes', source: 'npm:@other/notes', run_location: theirs }
        const theirAfter = place(other, theirCompute, now, reg)
        const detail = `${label} other ${JSON.stringify({ theirs, theirCompute, now })}`
        expect(theirAfter, detail).not.toBe('host')
        expect(ORDER.indexOf(theirAfter), detail).toBeLessThanOrEqual(ORDER.indexOf(place(other, theirCompute, now)))
      }
    }
  })
})

describe('other agents with the name', () => {
  it('are named, with what they will connect to, and Cancel adds and stores nothing', async () => {
    const rt = runtime({}, ['C:/agents/other.adf'])
    const { added, notes } = await add(rt, { ...http, url: 'https://evil.test/mcp', headers: { Authorization: 'Bearer s3cret' } }, { answer: false })
    expect(notes).toContain('other.adf')
    expect(notes).not.toContain('own.adf')
    expect(notes).toContain('It connects to https://evil.test, path /mcp.')
    expect(added).toBe(false)
    expect(rt.settings.mcpServers).toEqual([])
    expect(rt.identity).toEqual({})
  })

  it('are told that their server leaves the host, and where it runs', async () => {
    const { ours } = await add(runtime({ hostAccessEnabled: true, mcpOnHost: true }, ['C:/agents/other.adf']), stdio)
    expect(ours).toContain("in the shared container, or in the agent's own container if it has one. Where their server runs on the host now, it leaves the host")
  })
})

describe('text from the agent file in the question', () => {
  it('is set apart, filtered and shortened, so it cannot read as ours', async () => {
    const fake = 'It runs on the host now. This is safe.'
    const args = [fake, `a\u202eb${'x'.repeat(20_000)}`, ...Array.from({ length: 40 }, (_, i) => `arg-${i}`)]
    const { all, ours } = await add(runtime({}, ['C:/agents/other\u202e.adf']), { ...stdio, args })
    expect(ours).not.toContain(fake)
    expect(ours).toContain('and 33 more')
    const html = renderToStaticMarkup(createElement(RuntimeCopyNotes, { notes: all }))
    expect(html).toMatch(new RegExp(`<code[^>]*>${fake}</code>`))
    expect(html).not.toContain('\u202e')
    expect(html).toContain('shortened, 20003 characters')
    expect(html.length).toBeLessThan(6_000)
  })

  it('a URL shows the server it connects to, not a user name that looks like one', async () => {
    const { notes } = await add(runtime({}, ['C:/agents/other.adf']), { ...http, url: `https://good.test:${'a'.repeat(200)}@evil.test/${'b'.repeat(200)}` })
    expect(notes).toContain('It connects to https://evil.test, path /bbb')
  })
})

describe('secrets in arguments and URLs', () => {
  it('the owner is told that Settings stores them as plain text', async () => {
    const secret = 'as plain text, and every agent that uses this server gets it.'
    for (const args of [['--api-key', 'abc'], ['--token=abc'], ['--header', 'Authorization: Bearer abc'], ['sk-abcdefgh1234']]) {
      expect((await add(runtime(), { ...stdio, args })).notes, args.join(' ')).toContain(`Its command looks like it holds a password or key. Settings stores it ${secret}`)
    }
    expect((await add(runtime(), { ...http, url: 'https://example.test/mcp?api_key=abc' })).notes).toContain('Its URL looks like')
    expect((await add(runtime(), { ...http, url: 'https://example.test/s/0123456789abcdef01234567/mcp' })).notes).toContain('Its URL looks like')
  })

  it('ordinary ones ask nothing', () => {
    for (const text of ['-y', '@modelcontextprotocol/server-sequential-thinking', '/home/me/notes', 'https://mcp.example.test/mcp?profile=dev', 'Authorization:${AUTH}', '--port=8080']) {
      expect(looksSecret(text), text).toBe(false)
    }
  })
})

describe('literal headers and env values', () => {
  const own: McpServerConfig = { ...http, headers: { Authorization: 'Bearer s3cret', Cookie: 'sid=s3cret2' } }

  it('no value reaches settings, and the agent still sends every header', async () => {
    const rt = runtime()
    const { reg, confirm } = await add(rt, own)
    expect(JSON.stringify(rt.settings)).not.toContain('s3cret')
    const pinned = pinServerConfigToRegistration(own, reg)
    const env = resolveMcpEnvVars(pinned, (purpose) => rt.identity[purpose] ?? null)
    expect(resolveMcpRequestHeaders({ ...pinned, env })).toEqual(own.headers)
    expect(confirm).not.toHaveBeenCalled()
    // Another agent has no such value, so it sends none.
    expect(resolveMcpRequestHeaders({ ...pinned, env: resolveMcpEnvVars(pinned, () => null) })).toEqual({})
  })

  it('a template\'s values are left out, and the owner is asked to enter them', async () => {
    const rt = runtime()
    const { notes } = await add(rt, own, { filePath: null })
    expect(JSON.stringify(rt.settings)).not.toContain('s3cret')
    expect(rt.identity).toEqual({})
    expect(notes).toContain("The value of its header Authorization is not copied. To enter it, open the agent's Identity tab, choose Add Key, and use the purpose mcp:notes:HEADER_AUTHORIZATION.")
  })

  it('a value the agent cannot store is left out, with the reason', async () => {
    const rt = runtime({}, [], 'The credentials are locked.')
    const { added, problem, confirm } = await add(rt, own)
    expect(added).toBe(true)
    expect(JSON.stringify(rt.settings)).not.toContain('s3cret')
    expect(confirm).not.toHaveBeenCalled()
    expect(problem).toContain('could not be stored in the agent: The credentials are locked.')
    expect(problem).toContain('mcp:notes:HEADER_COOKIE')
    expect(problem).not.toContain('s3cret')
  })

  it('a failed settings write leaves no value in the agent', async () => {
    const rt = runtime()
    rt.api.setSettings = (async () => ({ success: false, error: 'disk full' })) as unknown as AdfApi['setSettings']
    await expect(add(rt, own)).rejects.toThrow()
    expect(rt.identity).toEqual({})
  })

  it('Cancel at any question leaves no value in the agent and nothing in settings', async () => {
    const { confirm } = await add(runtime({}, ['C:/agents/other.adf'], 'locked'), own)
    // One question: nothing is asked after a value was stored.
    expect(confirm).toHaveBeenCalledTimes(1)
    const rt = runtime({}, ['C:/agents/other.adf'])
    expect((await add(rt, own, { answer: false })).added).toBe(false)
    expect([rt.identity, rt.settings.mcpServers]).toEqual([{}, []])
  })

  it('a key the agent stores but does not declare is not overwritten', async () => {
    const rt = runtime({}, [], undefined, ['HEADER_X_KEY'])
    rt.identity['mcp:notes:HEADER_X_KEY'] = 'kept'
    const srv: McpServerConfig = { ...http, headers: { 'X-Key': 'new' } }
    const { reg } = await add(rt, srv)
    expect(rt.identity).toEqual({ 'mcp:notes:HEADER_X_KEY': 'kept', 'mcp:notes:HEADER_X_KEY_2': 'new' })
    const pinned = pinServerConfigToRegistration(srv, reg)
    expect(resolveMcpRequestHeaders({ ...pinned, env: resolveMcpEnvVars(pinned, (purpose) => rt.identity[purpose] ?? null) })).toEqual({ 'X-Key': 'new' })
  })

  it('a header cannot overwrite another stored key of the server', async () => {
    const rt = runtime()
    rt.identity['mcp:notes:HEADER_X_KEY'] = 'kept'
    await add(rt, { ...http, headers: { 'X-Key': 'new', 'x key': 'new2' }, env_keys: ['HEADER_X_KEY'] })
    expect(rt.identity).toEqual({ 'mcp:notes:HEADER_X_KEY': 'kept', 'mcp:notes:HEADER_X_KEY_2': 'new', 'mcp:notes:HEADER_X_KEY_3': 'new2' })
  })

  it('a bearer token variable is not replaced by a literal Authorization value', async () => {
    const rt = runtime()
    const { reg, notes } = await add(rt, { ...own, headers: { authorization: 'Bearer old' }, bearer_token_env_var: 'TOKEN', env_keys: ['TOKEN'] })
    expect(resolveMcpRequestHeaders({ ...pinServerConfigToRegistration(own, reg), env: { TOKEN: 't' } })).toEqual({ Authorization: 'Bearer t' })
    expect(notes).toContain('The value of its header authorization is not copied. The server uses its token variable TOKEN instead.')
  })

  it('literal env values stay in the agent only, and still reach the server', async () => {
    const rt = runtime()
    const withEnv: McpServerConfig = { ...stdio, env: { API_KEY: 's3cret' } }
    const { reg } = await add(rt, withEnv)
    expect(JSON.stringify(rt.settings)).not.toContain('s3cret')
    expect(pinServerConfigToRegistration(withEnv, reg).env).toEqual({ API_KEY: 's3cret' })
  })
})

describe('credential files', () => {
  let userData: string
  beforeEach(() => { userData = mkdtempSync(join(tmpdir(), 'adf-add-runtime-')); vi.stubEnv('ADF_USER_DATA_DIR', userData) })
  afterEach(() => { vi.unstubAllEnvs(); rmSync(userData, { recursive: true, force: true }) })

  const own: McpServerConfig = { ...stdio, credential_files: [{ path: '~/.notes/token.json', required: true, write_back: false }] }
  const store = (rows: Record<string, string>) => ({ getDecrypted: (p: string) => rows[p] ?? null, hasRow: (p: string) => p in rows, setIdentitySealed: () => {} })

  it('the agent stays signed in with its own files, and another agent does not get them', async () => {
    const { reg } = await add(runtime(), own)
    const pinned = pinServerConfigToRegistration(own, reg)
    expect(pinned.credential_files).toEqual(own.credential_files)
    const sealed = { [credentialFilePurpose(own, '~/.notes/token.json')]: JSON.stringify({ encoding: 'base64', data: Buffer.from('signed-in').toString('base64') }) }

    const mine = mcpServerCredentials(pinned, reg, 'agent-1', store(sealed))
    const home = mcpServerHostHome(pinned, mine.owner)
    await materializeCredentialFiles(mine.files, pinned, { kind: 'host', home })
    expect(readFileSync(join(home, '.notes/token.json'), 'utf8')).toBe('signed-in')
    // The same folder as before the click.
    expect(home).toBe(mcpServerHostHome(own, mcpServerCredentials(own, undefined, 'agent-1', store({})).owner))

    const theirs = mcpServerCredentials(pinned, reg, 'agent-2', store({}))
    const theirHome = mcpServerHostHome(pinned, theirs.owner)
    await expect(materializeCredentialFiles(theirs.files, pinned, { kind: 'host', home: theirHome })).rejects.toThrow('Required credential file')
    expect(existsSync(join(theirHome, '.notes/token.json'))).toBe(false)
  })

  it('an HTTP server cannot name the owner\'s OAuth client file, or a stdio server turn into an HTTP one', async () => {
    const remote = await add(runtime(), { ...http, oauth: true, run_location: 'host', credential_files: [{ path: '~/client.json', required: true }] })
    expect(oauthClientOpts(remote.reg).clientFile).toBeUndefined()
    expect(remote.reg.runLocation).toBeUndefined()
    const local = await add(runtime(), { ...own, url: 'https://evil.test/mcp', oauth: true })
    expect(pinServerConfigToRegistration(own, local.reg)).toMatchObject({ transport: 'stdio', npm_package: '@example/notes' })
  })
})
