/**
 * One agent file with a config ADF cannot use, next to a good one: the lists
 * keep the good agent and say what is wrong with the other, and nothing takes
 * the bad config for a usable, reviewed one or writes to its file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentNetworks } from '../src/main/services/agent-network'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { readTemplateFile } from '../src/main/adf/adf-template'
import { instantiateTemplateFile } from '../src/main/adf/agent-templates'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { readVitalsCheapPart } from '../src/main/services/agent-vitals'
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
/** The config text in the file now. */
function storedConfig(path: string): string {
  let stored = ''
  rewriteConfig(path, json => (stored = json))
  return stored
}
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

  it('makes no template and no agent from one', async () => {
    const bad = agent('bad')
    rewriteConfig(bad, nest(300))
    expect(() => readTemplateFile(bad)).toThrow(TOO_DEEP)
    const copy = join(dir, 'copy.adf')
    await expect(instantiateTemplateFile({ templateFile: bad, destPath: copy, name: 'copy', appProviders: [] })).rejects.toThrow(TOO_DEEP)
    expect(existsSync(copy)).toBe(false)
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

describe('an id, name, icon or handle that is not text', () => {
  const load = { requireReview: false }

  it.each([['name', 5], ['name', {}], ['id', 5]])('%s: %j is refused with the reason, everywhere', async (field, value) => {
    const bad = agent('bad')
    rewriteConfig(bad, edit(c => ({ ...c, [field]: value })))
    const before = readFileSync(bad)
    const { call } = daemon()
    const error = `This agent's config can't be read: its ${field} is not text.`
    const { folders } = (await call('GET', '/tracked-dirs/agents/all')).body
    expect(folders[0].agents).toEqual([expect.objectContaining({ name: 'bad', status: 'unreadable', error })])
    expect((await call('GET', '/compute/containers?inventory=1')).body.unreadableAgents).toEqual([{ name: 'bad', filePath: bad, problem: error }])
    expect(await call('POST', '/agents/load', { filePath: bad, ...load })).toEqual({ status: 422, body: { error, code: 'config_unreadable' } })
    expect(readFileSync(bad).equals(before)).toBe(true)
  })

  it('in one file, or missing there, leaves adf start of another agent alone', async () => {
    agent('good')
    const odd: Array<Record<string, unknown>> = [{ name: 5 }, { id: {} }, { handle: 5 }, { name: undefined }, { id: undefined }, { handle: undefined }]
    odd.forEach((change, i) => rewriteConfig(agent(`a-${i}`), edit(c => ({ ...c, ...change }))))
    const { call } = daemon()
    expect(await call('POST', '/agents/good/start')).toMatchObject({ status: 403, body: { filePath: join(dir, 'good.adf') } })
    expect((await call('POST', '/agents/nobody/start')).status).toBe(404)
  })

  it('a missing name or id, or an odd icon or handle, does not keep a file from opening', async () => {
    const files = Object.entries({ 'no-name': { name: undefined }, 'null-name': { name: null }, 'no-id': { id: undefined }, 'odd-icon': { icon: 5 }, 'odd-handle': { handle: {} } }).map(([name, change]) => {
      const path = agent(name)
      rewriteConfig(path, edit(c => ({ ...c, ...change })))
      return { name, path }
    })
    const { call } = daemon()
    const listed = (await call('GET', '/compute/containers?inventory=1')).body
    expect(names(listed.agents)).toEqual(['no-name', 'null-name', 'odd-handle', 'odd-icon'])
    expect(listed.unreadableAgents).toEqual([expect.objectContaining({ name: 'no-id', problem: "This agent's config has no id." })])
    for (const { name, path } of files) {
      expect(await call('POST', '/agents/load', { filePath: path, ...load }), name).toMatchObject({ status: 200, body: { config: { name } } })
    }
  })

  it('an odd icon or handle reaches no screen, and stays in the file', async () => {
    const odd = agent('odd')
    rewriteConfig(odd, edit(c => ({ ...c, icon: 5, handle: {} })))
    const { call } = daemon()
    const tree = (await call('GET', `/tracked-dirs/tree?path=${encodeURIComponent(dir)}`)).body
    expect(tree.files).toEqual([expect.objectContaining({ agentName: 'odd' })])
    expect(tree.files[0]).not.toHaveProperty('icon')
    expect(AdfDatabase.peekFleetMeta(odd)).toMatchObject({ icon: null, handle: 'odd' })
    expect(AdfDatabase.peek(odd, db => readVitalsCheapPart(sql => db.prepare(sql).all())).meta).toMatchObject({ icon: null })
    const { id } = (await call('POST', '/agents/load', { filePath: odd, ...load })).body
    const { config } = (await call('GET', `/agents/${id}/config`)).body
    expect(config).not.toHaveProperty('icon')
    expect(config).not.toHaveProperty('handle')
    expect(JSON.parse(storedConfig(odd))).toMatchObject({ icon: 5, handle: {} })
  })
})

describe('a running agent whose file another program made unreadable', () => {
  const broken: Array<[string, (json: string) => string, string]> = [
    ['nested too deep', nest(300), TOO_DEEP],
    ['invalid JSON', json => json.slice(0, -1), "This agent's config can't be read: it is not valid JSON."],
    ['no list of tools', edit(c => ({ ...c, tools: null })), "This agent's config can't be read: it has no list of tools."],
  ]
  function live() {
    const { runtime, call } = daemon()
    const path = join(dir, 'live.adf')
    const { id } = runtime.createAgent({ name: 'live', filePath: path, provider: new MockLLMProvider() })
    return { runtime, call, path, id }
  }

  it.each(broken)('can still be stopped, aborted and unloaded (%s)', async (_what, breakIt) => {
    for (const action of ['stop', 'abort', 'unload']) {
      const { runtime, call, path, id } = live()
      rewriteConfig(path, breakIt)
      const after = storedConfig(path)
      expect(await call('GET', `/agents/${id}`), action).toMatchObject({ status: 200 })
      expect(await call('POST', `/agents/${id}/${action}`), action).toMatchObject({ status: 200 })
      expect(storedConfig(path), action).toBe(after)
      await runtime.shutdownAll()
      RuntimeGate._resetForTests()
      rmSync(path)
    }
  })

  it.each(broken)('answers 422 with the reason, and a saved config replaces the broken one (%s)', async (_what, breakIt, error) => {
    const { call, path, id } = live()
    const { config } = (await call('GET', `/agents/${id}/config`)).body
    expect(await call('PUT', `/agents/${id}/providers/p/credential`, { value: 'key-1' })).toMatchObject({ status: 200 })
    rewriteConfig(path, breakIt)
    const after = storedConfig(path)
    const refused = { status: 422, body: { error, code: 'config_unreadable' } }
    expect(await call('GET', `/agents/${id}/config`)).toEqual(refused)
    // A change of one part would drop what the rest of the file holds.
    expect(await call('POST', `/agents/${id}/providers`, { provider: { id: 'p', type: 'openai', name: 'P' } })).toEqual(refused)
    expect(await call('DELETE', `/agents/${id}/providers/p`)).toEqual(refused)
    expect((await call('GET', `/agents/${id}/providers/p/credentials`)).body.credentials).toMatchObject({ apiKey: { present: true } })
    expect(await call('PUT', `/agents/${id}/config?baseRevision=1`, config)).toEqual(refused)
    expect(storedConfig(path)).toBe(after)

    expect(await call('PUT', `/agents/${id}/config`, { ...config, description: 'repaired' })).toMatchObject({ status: 200 })
    expect(JSON.parse(storedConfig(path))).toMatchObject({ description: 'repaired' })
    expect((await call('GET', `/agents/${id}/config`)).body.config).toMatchObject({ description: 'repaired' })
  })

  it('the same for one that is open but does not run', async () => {
    const path = agent('open')
    const { runtime, call } = daemon()
    const { agentId } = await runtime.openDocument(path, { holder: randomUUID() })
    const { config } = (await call('GET', `/agents/${agentId}/config`)).body
    rewriteConfig(path, nest(300))
    expect(await call('GET', `/agents/${agentId}/config`)).toEqual({ status: 422, body: { error: TOO_DEEP, code: 'config_unreadable' } })
    expect(await call('PUT', `/agents/${agentId}/config`, { ...config, description: 'repaired' })).toMatchObject({ status: 200 })
    expect(JSON.parse(storedConfig(path))).toMatchObject({ description: 'repaired' })
  })
})

it.each([false, true])('a file with an unreadable config is not renamed (open here: %s)', async open => {
  const path = agent('bad')
  const { runtime, call } = daemon()
  if (open) await runtime.openDocument(path, { holder: randomUUID() })
  rewriteConfig(path, nest(300))
  expect(await call('POST', '/files/rename', { path, newName: 'other' })).toEqual({ status: 422, body: { error: TOO_DEEP, code: 'config_unreadable' } })
  expect(existsSync(path)).toBe(true)
  expect(existsSync(join(dir, 'other.adf'))).toBe(false)
})

it('an agent whose compute target is not text can be reviewed, and the target is not usable', async () => {
  const path = agent('odd')
  rewriteConfig(path, edit(c => ({ ...c, compute: { enabled: true, host_access: true, target: 5 } })))
  const { status, body } = await daemon().call('GET', `/agents/review?filePath=${encodeURIComponent(path)}`)
  expect(status, JSON.stringify(body)).toBe(200)
  const text = JSON.stringify(body)
  expect(text).toContain('{"name":"5","nameFromFile":true,"kind":"external","status":"missing","detail":"Not usable: not the ID of a target"}')
  expect(text).not.toContain('Its own container')
})

describe('compute.enabled and compute.host_access that are not true or false', () => {
  const odd = { enabled: 'yes', host_access: 'yes' }

  it.each([['yes'], ['false'], [1], [{}], [['host']]])('%j counts as not set, for every reader, and stays in the file', async value => {
    const path = agent('odd')
    const compute = { enabled: value, host_access: value }
    rewriteConfig(path, edit(c => ({ ...c, compute })))
    const { runtime, call } = daemon()
    expect((await call('GET', '/compute/containers?inventory=1')).body.agents).toEqual([expect.objectContaining({ name: 'odd', targets: ['shared'], host: false, compute: { enabled: false } })])
    expect(AdfDatabase.peekAgentMeta(path)).toMatchObject({ hostAccess: false })
    expect(readTemplateFile(path).config.compute).toEqual({})
    expect((await call('GET', `/files/agent/config?path=${encodeURIComponent(path)}`)).body.config.compute).toEqual({})
    const { agentId } = await runtime.openDocument(path, { holder: randomUUID() })
    expect((await call('GET', `/agents/${agentId}/config`)).body.config.compute).toEqual({})
    expect(JSON.parse(storedConfig(path)).compute).toEqual(compute)
  })

  // Opening a file without the newest built-in tools saves it with them: that keeps the values too.
  it.each([['of this version', 1000], ['of an older version', 3]])('the review of a file %s says so', async (_what, tools) => {
    const path = agent('odd')
    rewriteConfig(path, edit(c => ({ ...c, tools: (c.tools as unknown[]).slice(0, tools), compute: odd })))
    const { status, body } = await daemon({ compute: { hostAccessEnabled: true } }).call('GET', `/agents/review?filePath=${encodeURIComponent(path)}`)
    expect(status, JSON.stringify(body)).toBe(200)
    const unusable = { nameFromFile: true, kind: 'external', status: 'missing', detail: 'Not usable: not true or false, so it counts as not set' }
    expect(body.summary).toMatchObject({ computeTier: 'shared', computeTargets: [
      expect.objectContaining({ name: 'shared', status: 'available' }),
      { name: 'compute.enabled: "yes"', ...unusable }, { name: 'compute.host_access: "yes"', ...unusable },
    ] })
  })

  it('a saved config takes effect without them', async () => {
    const { runtime, call } = daemon()
    const path = join(dir, 'live.adf')
    const { id } = runtime.createAgent({ name: 'live', filePath: path, provider: new MockLLMProvider() })
    const { config } = (await call('GET', `/agents/${id}/config`)).body
    const saved = await call('PUT', `/agents/${id}/config`, { ...config, compute: odd })
    expect(saved).toMatchObject({ status: 200 })
    expect(saved.body.config.compute).toEqual({})
    expect(runtime.listLiveAgents()[0].getConfig().compute).toEqual({})
    expect(JSON.parse(storedConfig(path)).compute).toEqual({})
    await call('PUT', `/agents/${id}/config`, { ...config, compute: { enabled: true, host_access: true } })
    expect(runtime.listLiveAgents()[0].getConfig().compute).toEqual({ enabled: true, host_access: true })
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
  expect(body.unreadableAgents).toEqual([{ name: 'live', filePath: live, problem: "This agent's compute settings can't be used." }])
})

describe('provider params that are not text', () => {
  const PROVIDER = { id: 'p', type: 'openai-compatible', name: 'P', baseUrl: 'https://models.example.org/v1', defaultModel: 'm' }
  const problem = "ADF can't show this agent's settings for the provider: one of them has the wrong type."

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

  it('a loaded agent answers the same', async () => {
    const path = agent('live')
    rewriteConfig(path, edit(c => ({ ...c, providers: [{ ...PROVIDER, params: [{ key: 5 }] }, { ...PROVIDER, id: 'q', params: [{ key: 'k', value: '1' }] }] })))
    const { call } = daemon()
    const { id } = (await call('POST', '/agents/load', { filePath: path, requireReview: false })).body
    const odd = (await call('GET', `/agents/${id}/providers/p/credentials`)).body
    expect(odd).toMatchObject({ problem })
    expect(odd).not.toHaveProperty('providerConfig')
    expect((await call('GET', `/agents/${id}/providers/q/credentials`)).body).toMatchObject({ providerConfig: { defaultModel: 'm', params: [{ key: 'k', value: '1' }] } })
  })

  it.each([[[null, PROVIDER]], [[5, { id: 5 }, PROVIDER]], [{}]])('entries that are no provider (%j) are skipped: the agent loads and a provider can be removed', async providers => {
    const loaded = agent('loaded')
    const closed = agent('closed')
    for (const path of [loaded, closed]) rewriteConfig(path, edit(c => ({ ...c, providers })))
    const { runtime, call } = daemon()
    expect(await call('POST', '/agents/load', { filePath: loaded, requireReview: false })).toMatchObject({ status: 200 })
    expect(JSON.parse(storedConfig(loaded)).providers).toEqual(providers)
    expect(await call('DELETE', `/files/agent/providers/p?path=${encodeURIComponent(closed)}`)).toMatchObject({ status: 200, body: { success: true } })
    expect(storedConfig(closed)).not.toContain('"id":"p"')
    // Its review as an open document, which also lists its own providers.
    rewriteConfig(closed, edit(c => ({ ...c, providers })))
    await runtime.openDocument(closed, { holder: randomUUID() })
    expect(await call('GET', `/agents/review?filePath=${encodeURIComponent(closed)}`)).toMatchObject({ status: 200, body: { needsReview: true } })
  })

  it('the provider list of the CLI and the TUI still opens', async () => {
    const odd = [{ key: 5 }, null, { key: 'temperature', value: '1' }]
    const { call } = daemon({ providers: [{ ...PROVIDER, params: odd }, { ...PROVIDER, id: 'q', params: 5 }] })
    const { status, body } = await call('GET', '/runtime/providers')
    expect(status).toBe(200)
    expect(body.providers).toMatchObject([
      { id: 'p', params: [{ key: 'temperature', hasValue: true }] },
      { id: 'q', params: [] },
      { id: 'local' },
    ])
  })
})
