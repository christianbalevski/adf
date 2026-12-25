/**
 * One agent file with a config ADF cannot use, next to a good one: the lists
 * keep the good agent and say what is wrong with the other, and nothing takes
 * the bad config for a usable, reviewed one or writes to its file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentNetworks } from '../src/main/services/agent-network'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { runCompute } from '../src/main/cli/compute'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'

const TOO_DEEP = "This agent's config can't be read: it is nested more than 200 levels deep."
let root: string
let dir: string
const closers: Array<() => unknown> = []

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-unreadable-')))
  dir = join(root, 'agents')
  mkdirSync(join(root, 'userData'))
  mkdirSync(dir)
  process.env.ADF_USER_DATA_DIR = join(root, 'userData')
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0).reverse()) await close()
  RuntimeGate._resetForTests()
  clearPeekCache()
  delete process.env.ADF_USER_DATA_DIR
  rmSync(root, { recursive: true, force: true })
})

function agent(name: string, config: Partial<AgentConfig> = {}): string {
  const path = join(dir, `${name}.adf`)
  const ws = AdfWorkspace.create(path, { name })
  ws.setAgentConfig({ ...ws.getAgentConfig(), ...config })
  ws.close()
  return path
}

/** The config as another program could have written it. */
function rewriteConfig(path: string, edit: (json: string) => string): void {
  const db = new Database(path)
  const { json } = db.prepare('SELECT config_json AS json FROM adf_config').get() as { json: string }
  db.prepare('UPDATE adf_config SET config_json = ?').run(edit(json))
  db.close()
}
const nest = (depth: number) => (json: string) => `${json.slice(0, -1)},"extra":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}}`
const edit = (change: (config: Record<string, unknown>) => unknown) => (json: string) => JSON.stringify(change(JSON.parse(json)))

function daemon(settings: Record<string, unknown> = {}) {
  const store = new FileSettingsStore(join(root, 'userData', 'adf-settings.json'))
  for (const [key, value] of Object.entries({ providerChecksEnabled: false, trackedDirectories: [dir], ...settings })) store.set(key, value)
  const runtime = new RuntimeService({ networks: new AgentNetworks(), settings: store, providerFactory: () => new MockLLMProvider() })
  const server = createDaemonHttpApi(runtime, {
    settingsStore: store,
    computeService: { getStatus: () => ({ status: 'running' }), listContainers: async () => [], ensureRunning: async () => {}, stop: async () => {} } as never,
  })
  closers.push(() => runtime.shutdownAll(), () => server.close())
  const call = async (method: string, url: string, payload?: unknown) => {
    const res = await server.inject({ method: method as 'GET', url, ...(payload !== undefined && { payload: payload as object }) })
    return { status: res.statusCode, body: res.json() }
  }
  const request = async (method: string, url: string, body?: unknown) => {
    const answer = await call(method, url, body)
    if (answer.status !== 200) throw new Error(answer.body.error)
    return answer.body
  }
  return { runtime, call, request }
}

const names = (agents: Array<{ name: string }> = []) => agents.map(a => a.name).sort()

describe('an agent file with a config that is nested too deep', () => {
  it.each([300, 5_000, 100_000])('is listed as unreadable next to the others (%i levels)', async depth => {
    agent('good')
    const bad = agent('bad')
    rewriteConfig(bad, nest(depth))
    const before = readFileSync(bad)
    const { call, request } = daemon()

    const inventory = await call('GET', '/compute/containers?inventory=1')
    expect(inventory.status).toBe(200)
    expect(names(inventory.body.agents)).toEqual(['good'])
    expect(inventory.body).toMatchObject({ uncheckedAgents: 1, unreadableAgents: [{ name: 'bad', filePath: bad, problem: TOO_DEEP }] })
    await expect(runCompute(['agents'], request)).resolves.toMatchObject([{ name: 'good' }, { name: 'bad', state: 'unreadable', problem: TOO_DEEP }])

    const folder = (await call('GET', `/tracked-dirs/agents?path=${encodeURIComponent(dir)}`)).body.agents
    expect(folder).toContainEqual(expect.objectContaining({ name: 'bad', status: 'unreadable', reviewed: false, error: TOO_DEEP }))
    expect(folder).toContainEqual(expect.objectContaining({ name: 'good', status: 'needs_review' }))
    const q = encodeURIComponent(bad)
    for (const answer of [
      await call('GET', `/agents/review?filePath=${q}`),
      await call('POST', '/agents/review/accept', { filePath: bad, digest: 'x' }),
      await call('POST', '/agents/load', { filePath: bad }),
      await call('GET', `/files/agent/config?path=${q}`),
    ]) expect(answer).toEqual({ status: 422, body: { error: TOO_DEEP, code: 'config_unreadable' } })
    expect(readFileSync(bad).equals(before)).toBe(true)
  })

  it('is refused when an agent saves it', () => {
    const { runtime } = daemon()
    runtime.createAgent({ name: 'live', filePath: join(dir, 'live.adf'), provider: new MockLLMProvider() })
    const { workspace } = runtime.listLiveAgents()[0]
    const deep = JSON.parse(nest(1_000)('{"x":1}'))
    expect(() => workspace.setAgentConfig({ ...workspace.getAgentConfig(), ...deep })).toThrow(TOO_DEEP)
  })

  it('does not break the list when another program wrote it to the file of a loaded agent', async () => {
    const { runtime, call } = daemon()
    const live = join(dir, 'live.adf')
    runtime.createAgent({ name: 'live', filePath: live, provider: new MockLLMProvider() })
    runtime.createAgent({ name: 'other', filePath: join(dir, 'other.adf'), provider: new MockLLMProvider() })
    rewriteConfig(live, nest(5_000))
    const { status, body } = await call('GET', '/compute/containers?inventory=1')
    expect(status).toBe(200)
    expect(names([...body.agents, ...body.unreadableAgents ?? []])).toEqual(['live', 'other'])
  })
})

it('a loaded agent with compute settings of the wrong type is listed as unreadable, without targets', async () => {
  const { runtime, call } = daemon()
  const live = join(dir, 'live.adf')
  const ref = runtime.createAgent({ name: 'live', filePath: live, provider: new MockLLMProvider() })
  runtime.createAgent({ name: 'other', filePath: join(dir, 'other.adf'), provider: new MockLLMProvider() })
  const agents = runtime.listLiveAgents().map(a => a.agentId !== ref.id ? a : {
    ...a, getConfig: () => ({ ...a.workspace.getAgentConfig(), compute: { enabled: true, host_access: true, allowed_targets: [5] } }) as unknown as AgentConfig,
  })
  vi.spyOn(runtime, 'listLiveAgents').mockReturnValue(agents)
  const { status, body } = await call('GET', '/compute/containers?inventory=1')
  expect(status).toBe(200)
  expect(names(body.agents)).toEqual(['other'])
  expect(body.unreadableAgents).toEqual([{ name: 'live', filePath: live, problem: "This agent's config can't be read." }])
})

describe('provider params that are not text', () => {
  const PROVIDER = { id: 'p', type: 'openai-compatible', name: 'P', baseUrl: 'https://models.example.org/v1', defaultModel: 'm' }
  const problem = "This agent's settings for the provider can't be read."

  it('every agent with the provider is listed, the odd one with its problem and without its settings', async () => {
    agent('good', { providers: [PROVIDER as never] })
    const bad = agent('bad')
    rewriteConfig(bad, edit(c => ({ ...c, providers: [null, { ...PROVIDER, params: [{ key: 5 }] }] })))
    const before = readFileSync(bad)
    const { call } = daemon({ providers: [PROVIDER] })
    const { body } = await call('GET', '/credentials/providers/files?providerId=p')
    expect(body.files).toEqual([
      { filePath: bad, fileName: 'bad.adf', hasCredentials: false, populatedKeys: [], problem },
      expect.objectContaining({ fileName: 'good.adf', providerConfig: { defaultModel: 'm' } }),
    ])
    const one = (await call('GET', `/files/agent/providers/p/credentials?path=${encodeURIComponent(bad)}`)).body
    expect(one).toMatchObject({ problem })
    expect(one).not.toHaveProperty('providerConfig')
    expect(readFileSync(bad).equals(before)).toBe(true)
    // Its review opens as for any other agent and leaves the entry as it is.
    expect((await call('GET', `/agents/review?filePath=${encodeURIComponent(bad)}`)).body).toMatchObject({ needsReview: true })
    rewriteConfig(bad, json => {
      expect(JSON.parse(json).providers).toEqual([null, { ...PROVIDER, params: [{ key: 5 }] }])
      return json
    })
  })

  it('the provider list of the CLI and the TUI still opens', async () => {
    const odd = [{ key: 5 }, null, { key: 'temperature', value: '1' }]
    const { call } = daemon({ providers: [{ ...PROVIDER, params: odd }, { ...PROVIDER, id: 'q', params: 5 }] })
    const { status, body } = await call('GET', '/runtime/providers')
    expect(status).toBe(200)
    expect(body.providers).toMatchObject([
      { id: 'p', params: [{ key: 'temperature', hasValue: true }] },
      { id: 'q', params: [] },
    ])
  })
})
