import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AdfApi } from '../../../src/preload/api'
import { shouldContainerize, type ComputeSettings } from '../../../src/main/services/container-routing'
import { materializeCredentialFiles, credentialFilePurpose } from '../../../src/main/services/mcp-credential-files'
import { mcpServerCredentials, mcpServerHostHome } from '../../../src/main/services/mcp-server-home'
import { resolveMcpEnvVars, resolveMcpRequestHeaders } from '../../../src/main/services/mcp-spawn-utils'
import { addAgentServerToRuntime } from '../../../src/renderer/components/mcp/runtime-mcp-servers'
import type { AgentConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'
import { oauthClientOpts, pinServerConfigToRegistration } from '../../../src/shared/utils/mcp-config'

const OWN = 'C:\\agents\\own.adf'
const stdio: McpServerConfig = { name: 'notes', transport: 'stdio', npm_package: '@example/notes', source: 'npm:@example/notes' }
const http: McpServerConfig = { name: 'notes', transport: 'http', url: 'https://example.test/mcp', source: 'http:https://example.test/mcp' }

/** A runtime in memory: its settings, the other agent files with the name, and this agent's identity. */
function runtime(compute: Partial<ComputeSettings> = {}, others: string[] = [], storeError?: string) {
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
    listMcpCredentialFiles: async () => ({ files: ['C:/agents/own.adf', ...others].map((filePath) => ({ filePath, fileName: filePath.split('/').pop()!, hasCredentials: false, populatedKeys: [] })) }),
    setMcpCredential: async (args: { filePath: string; serverName: string; envKey: string; value: string }) => {
      if (storeError) return { success: false, error: storeError }
      identity[`mcp:${args.serverName}:${args.envKey}`] = args.value
      return { success: true }
    },
  } as unknown as AdfApi
  return { api, settings, identity }
}

async function add(rt: ReturnType<typeof runtime>, srv: McpServerConfig, opts: { compute?: { enabled?: boolean; host_access?: boolean }; filePath?: string | null; answer?: boolean } = {}) {
  const confirm = vi.fn(async (_notes: string[]) => opts.answer ?? true)
  const added = await addAgentServerToRuntime(rt.api, srv, {
    compute: opts.compute,
    isolatedWorkspace: opts.compute?.enabled === true,
    filePath: opts.filePath === undefined ? OWN : opts.filePath,
    bundledServers: undefined,
    confirm,
  })
  return { added, confirm, notes: confirm.mock.calls.flatMap(([notes]) => notes).join('\n'), reg: rt.settings.mcpServers[0] }
}

const agentWith = (compute?: object) => ({ name: 'a', compute }) as AgentConfig
const onHost = (srv: McpServerConfig, compute: object | undefined, settings: ComputeSettings) => !shouldContainerize(srv.name, srv, agentWith(compute), settings)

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
    expect(notes).toContain('It runs on the host now. After this it runs in the shared container')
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

  it('no agent with the name moves from a container onto the host, whatever the settings', async () => {
    const locations = [undefined, 'shared', 'host'] as const
    const computes = [undefined, { host_access: true }, { enabled: true }]
    const settings: Partial<ComputeSettings>[] = [
      { hostAccessEnabled: true }, { hostAccessEnabled: true, mcpOnHost: true }, { mcpOnHost: true },
      { hostAccessEnabled: true, hostApproved: ['notes'] },
      { hostAccessEnabled: true, mcpOnHost: true, hostApproved: ['notes'], hostApprovedSources: { notes: 'npm:@example/notes' } },
    ]
    for (const s of settings) for (const mine of locations) for (const compute of computes) for (const shared of [false, true]) {
      const rt = runtime(s, shared ? ['C:/agents/other.adf'] : [])
      const own: McpServerConfig = { ...stdio, run_location: mine }
      const before = onHost(own, compute, rt.settings.compute)
      const { reg } = await add(rt, own, { compute })
      const label = JSON.stringify({ s, mine, compute, shared })
      if (!before) expect(onHost(pinServerConfigToRegistration(own, reg), compute, rt.settings.compute), label).toBe(false)
      if (!shared) continue
      for (const theirs of locations) for (const theirCompute of computes) {
        const other: McpServerConfig = { ...stdio, run_location: theirs }
        if (onHost(other, theirCompute, rt.settings.compute)) continue
        expect(onHost(pinServerConfigToRegistration(other, reg), theirCompute, rt.settings.compute), `${label} other ${theirs} ${JSON.stringify(theirCompute)}`).toBe(false)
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
    expect(notes).toContain('https://evil.test/mcp')
    expect(added).toBe(false)
    expect(rt.settings.mcpServers).toEqual([])
    expect(rt.identity).toEqual({})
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
    expect(notes).toContain('The value of its Authorization header is not copied. Enter it in Settings')
  })

  it('a value the agent cannot store is left out, with the reason', async () => {
    const rt = runtime({}, [], 'The credentials are locked.')
    const { added, notes } = await add(rt, own)
    expect(added).toBe(true)
    expect(JSON.stringify(rt.settings)).not.toContain('s3cret')
    expect(notes).toContain('could not be stored in the agent: The credentials are locked.')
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
    expect(notes).toContain('authorization header is not copied')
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
