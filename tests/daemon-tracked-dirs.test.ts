import { AgentNetworks } from '../src/main/services/agent-network'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-daemon-tracked-dirs-${process.pid}`)
  return {
    app: {
      getPath: () => dir,
      on: () => {},
      getName: () => 'adf-daemon-tracked-dirs-test',
      getVersion: () => '0.0.0-test',
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf-8'),
      decryptString: (b: Buffer) => b.toString('utf-8'),
    },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'

const servers: Array<{ close: () => Promise<unknown> }> = []
const runtimes: RuntimeService[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  // unloadAgent, not shutdownAll: shutdownAll latches the process-wide RuntimeGate teardown.
  for (const runtime of runtimes.splice(0)) {
    for (const agent of runtime.listAgents()) await runtime.unloadAgent(agent.id, { mode: 'immediate' })
  }
})

/** An agent file on disk; returns its id. */
function seedAgent(dir: string, name: string, autostart = true): string {
  const created = createHeadlessAgent({ networks: new AgentNetworks(),
    filePath: join(dir, `${name}.adf`),
    name,
    provider: new MockLLMProvider(),
    createOptions: { handle: name, autostart },
  })
  const id = created.workspace.getAgentConfig().id
  created.dispose()
  return id
}

/** In-memory settings store — never the user's real settings file. */
function memorySettings(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial }
  return {
    data,
    store: {
      get: (key: string) => data[key],
      set: (key: string, value: unknown) => { data[key] = value },
      getAll: () => ({ ...data }),
      update: (values: Record<string, unknown>) => { Object.assign(data, values) },
    },
  }
}

function setup(initial: Record<string, unknown> = {}) {
  const settings = memorySettings(initial)
  const runtime = new RuntimeService({ networks: new AgentNetworks(),
    settings: settings.store,
    providerFactory: () => new MockLLMProvider({ tokensPerResponse: 40 }),
  })
  runtimes.push(runtime)
  const changes: string[][] = []
  const server = createDaemonHttpApi(runtime, { settingsStore: settings.store, onTrackedDirectoriesChanged: dirs => changes.push(dirs) })
  servers.push(server)
  return { runtime, server, settings, changes }
}

describe('daemon tracked folders API', () => {
  it('yields to other requests during a large tracked-folder scan, preserving depth and skip rules', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-large-')))
    for (let dir = 0; dir < 100; dir++) {
      const folder = join(root, `folder-${dir}`)
      mkdirSync(folder)
      for (let file = 0; file < 100; file++) writeFileSync(join(folder, `agent-${file}.adf`), '')
    }
    for (const name of ['.hidden', 'node_modules']) {
      mkdirSync(join(root, name))
      writeFileSync(join(root, name, 'ignored.adf'), '')
    }
    mkdirSync(join(root, 'folder-0', 'deep'))
    writeFileSync(join(root, 'folder-0', 'deep', 'too-deep.adf'), '')
    const { runtime, server } = setup({ trackedDirectories: [root], maxDirectoryScanDepth: 1 })
    let yielded = false
    const started = performance.now()
    let timerDelay = 0
    let completed = false
    const scan = server.inject({ method: 'GET', url: '/tracked-dirs' }).then(response => { completed = true; return response })
    setTimeout(() => { yielded = true; timerDelay = performance.now() - started }, 0)
    const health = await server.inject({ method: 'GET', url: '/health' })
    expect(health.statusCode).toBe(200)
    expect(completed).toBe(false)
    const response = await scan
    expect(response.statusCode).toBe(200)
    expect(response.json().directories[0].agentCount).toBe(10000)
    expect(yielded).toBe(true)
    process.stdout.write(`[tracked scan] 10000 files: scan=${(performance.now() - started).toFixed(2)}ms timer=${timerDelay.toFixed(2)}ms\n`)
    const scanned = await runtime.scanAdfFilesAsync([root, root], 1)
    expect(scanned).toHaveLength(10000)
    expect(scanned.some(path => /ignored|too-deep/.test(path))).toBe(false)
  }, 60_000) // Windows scans each of the 10,000 files as it is written.

  it('autostart: false (what Studio sends) tracks without starting its agents (W5-D2)', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-')))
    const reviewedId = seedAgent(root, 'agent-1')
    const { runtime, server, settings, changes } = setup({ reviewedAgents: [reviewedId] })
    expect((await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root, autostart: 'no' } })).statusCode).toBe(400)
    const tracked = await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root, autostart: false } })
    expect(tracked.statusCode).toBe(201)
    expect(tracked.json()).toMatchObject({ directories: [root], autostart: { scanned: 0, started: [], skipped: [], failed: [] }, needsReview: [] })
    expect(tracked.json().entry).toEqual({ path: root, exists: true, agentCount: 1, loadedCount: 0 })
    expect(settings.data.trackedDirectories).toEqual([root])
    expect(changes).toEqual([[root]])
    expect(runtime.listAgents()).toEqual([])
  })

  it('tracks a folder now: persists, notifies the live daemon, autostarts reviewed agents and reports the rest', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-')))
    const reviewedId = seedAgent(root, 'agent-1')
    mkdirSync(join(root, 'sub'))
    const unreviewedId = seedAgent(join(root, 'sub'), 'agent-2')
    writeFileSync(join(root, 'not-a-dir.txt'), 'x')

    const { runtime, server, settings, changes } = setup({ reviewedAgents: [reviewedId] })

    expect((await server.inject({ method: 'GET', url: '/tracked-dirs' })).json()).toEqual({ maxDepth: 5, directories: [] })

    const bad = async (path: unknown) => (await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path } })).statusCode
    expect(await bad(undefined)).toBe(400)
    expect(await bad('relative/dir')).toBe(400)
    expect(await bad(join(root, 'missing'))).toBe(400)
    expect(await bad(join(root, 'not-a-dir.txt'))).toBe(400)
    expect(changes).toEqual([])

    const tracked = await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root } })
    expect(tracked.statusCode).toBe(201)
    const body = tracked.json()
    expect(body.directories).toEqual([root])
    expect(body.absorbed).toEqual([])
    expect(body.entry).toEqual({ path: root, exists: true, agentCount: 2, loadedCount: 1 })
    expect(body.autostart.started).toEqual([expect.objectContaining({ agentId: reviewedId })])
    expect(body.needsReview).toEqual([expect.objectContaining({ agentId: unreviewedId, reason: 'unreviewed' })])
    expect(settings.data.trackedDirectories).toEqual([root])
    expect(changes).toEqual([[root]])
    expect(runtime.listAgents().map(a => a.id)).toEqual([reviewedId])

    // Same folder under another spelling, or a folder already covered → 409.
    const again = await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: `${process.platform === 'win32' ? root.toUpperCase() : root}${sep}` } })
    expect(again.statusCode).toBe(409)
    expect(again.json().coveredBy).toBe(root)
    const covered = await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: join(root, 'sub') } })
    expect(covered.statusCode).toBe(409)

    const listed = (await server.inject({ method: 'GET', url: '/tracked-dirs' })).json()
    expect(listed.directories).toEqual([{ path: root, exists: true, agentCount: 2, loadedCount: 1 }])
  })

  it('reports every agent in the folder and where it stands, with load errors (POST result + GET /tracked-dirs/agents)', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-agents-')))
    const readyId = seedAgent(root, 'agent-1')
    seedAgent(root, 'agent-2') // autostart, never reviewed
    const own = AdfDatabase.open(join(root, 'agent-2.adf'))
    own.setMeta('adf_owner_did', 'did:key:owner-1')
    own.close()
    const manualId = seedAgent(root, 'agent-3', false) // reviewed, not autostart
    const failingId = seedAgent(root, 'agent-4') // reviewed, its provider fails to build
    writeFileSync(join(root, 'broken.adf'), 'not a sqlite file')

    const settings = memorySettings({ reviewedAgents: [readyId, manualId, failingId], ownerDid: 'did:key:owner-1' })
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: settings.store,
      providerFactory: (config: { name?: string }) => {
        if (config.name === 'agent-4') throw new Error('Provider "anthropic" not found. Configure it in Settings → Providers.')
        return new MockLLMProvider({ tokensPerResponse: 40 })
      },
    })
    runtimes.push(runtime)
    const server = createDaemonHttpApi(runtime, { settingsStore: settings.store })
    servers.push(server)

    const res = await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root } })
    expect(res.statusCode).toBe(201)
    const byName = (list: Array<{ name: string }>) => Object.fromEntries(list.map(a => [a.name, a]))
    const tracked = byName(res.json().agents)
    expect(tracked['agent-1']).toEqual(expect.objectContaining({ status: 'loaded', agentId: readyId, autostart: true, reviewed: true }))
    expect(tracked['agent-2']).toEqual(expect.objectContaining({ status: 'needs_review', autostart: true, reviewed: false }))
    expect(tracked['agent-3']).toEqual(expect.objectContaining({ status: 'not_autostart', autostart: false, reviewed: true }))
    expect(tracked['agent-4']).toEqual(expect.objectContaining({ status: 'stopped', error: expect.stringContaining('Provider "anthropic" not found') }))
    expect(tracked.broken).toEqual(expect.objectContaining({ status: 'unreadable', error: expect.any(String) }))

    // The same list on demand.
    const listed = await server.inject({ method: 'GET', url: `/tracked-dirs/agents?path=${encodeURIComponent(root + sep)}` })
    expect(listed.statusCode).toBe(200)
    expect(listed.json().path).toBe(root)
    const now = byName(listed.json().agents)
    expect(Object.keys(now).sort()).toEqual(['agent-1', 'agent-2', 'agent-3', 'agent-4', 'broken'])
    expect(now['agent-2'].status).toBe('needs_review')
    expect(now['agent-4']).toEqual(expect.objectContaining({ status: 'stopped' }))
    // The autostart pass's load error is remembered until the agent loads.
    expect(now['agent-4'].error).toContain('Provider "anthropic" not found')

    // Review + accept, then load: it lists as loaded.
    const { digest } = (await server.inject({ method: 'GET', url: `/agents/review?filePath=${encodeURIComponent(join(root, 'agent-2.adf'))}` })).json().summary
    expect((await server.inject({ method: 'POST', url: '/agents/review/accept', payload: { filePath: join(root, 'agent-2.adf'), digest } })).statusCode).toBe(200)
    expect((await server.inject({ method: 'POST', url: '/agents/load', payload: { filePath: join(root, 'agent-2.adf'), requireReview: true } })).statusCode).toBe(200)
    const after = byName((await server.inject({ method: 'GET', url: `/tracked-dirs/agents?path=${encodeURIComponent(root)}` })).json().agents)
    expect(after['agent-2']).toEqual(expect.objectContaining({ status: 'loaded', reviewed: true }))

    expect((await server.inject({ method: 'GET', url: '/tracked-dirs/agents' })).statusCode).toBe(400)
    expect((await server.inject({ method: 'GET', url: `/tracked-dirs/agents?path=${encodeURIComponent(join(root, 'nope'))}` })).statusCode).toBe(404)
  })

  it('a new parent absorbs tracked subfolders', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-parent-')))
    const sub = join(root, 'team')
    mkdirSync(sub)
    const { server, settings } = setup({ trackedDirectories: [sub] })
    const res = await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root } })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual(expect.objectContaining({ absorbed: [sub], directories: [root] }))
    expect(settings.data.trackedDirectories).toEqual([root])
  })

  it('untracks without touching files; unload=true also unloads the folder\'s agents', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-untrack-')))
    const id = seedAgent(root, 'agent-1')
    const gone = join(tmpdir(), `adf-untrack-missing-${process.pid}`)
    const { runtime, server, settings, changes } = setup({ reviewedAgents: [id], trackedDirectories: [gone] })

    // A folder that no longer exists still lists (exists:false) and untracks by its stored string.
    expect((await server.inject({ method: 'GET', url: '/tracked-dirs' })).json().directories)
      .toEqual([{ path: gone, exists: false, agentCount: 0, loadedCount: 0 }])
    expect((await server.inject({ method: 'DELETE', url: `/tracked-dirs?path=${encodeURIComponent(gone)}` })).json())
      .toEqual({ removed: gone, directories: [], unloaded: [] })

    await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root } })
    expect(runtime.listAgents()).toHaveLength(1)

    const kept = await server.inject({ method: 'DELETE', url: `/tracked-dirs?path=${encodeURIComponent(root)}` })
    expect(kept.statusCode).toBe(200)
    expect(kept.json()).toEqual({ removed: root, directories: [], unloaded: [] })
    expect(runtime.listAgents()).toHaveLength(1)

    await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: root } })
    const unloaded = await server.inject({ method: 'DELETE', url: `/tracked-dirs?path=${encodeURIComponent(root + sep)}&unload=true` })
    expect(unloaded.statusCode).toBe(200)
    expect(unloaded.json()).toEqual({ removed: root, directories: [], unloaded: [expect.objectContaining({ agentId: id, name: 'agent-1' })] })
    expect(runtime.listAgents()).toHaveLength(0)
    expect(settings.data.trackedDirectories).toEqual([])
    expect(changes.at(-1)).toEqual([])
    expect(realpathSync.native(join(root, 'agent-1.adf'))).toBeTruthy()

    expect((await server.inject({ method: 'DELETE', url: `/tracked-dirs?path=${encodeURIComponent(root)}` })).statusCode).toBe(404)
    expect((await server.inject({ method: 'DELETE', url: '/tracked-dirs' })).statusCode).toBe(400)
    expect((await server.inject({ method: 'DELETE', url: `/tracked-dirs?path=${encodeURIComponent(root)}&unload=yes` })).statusCode).toBe(400)
  })

  it('GET /tracked-dirs/agents/all: every folder with its agents, peeks cached by mtime, load errors remembered', async () => {
    const a = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-all-a-')))
    const b = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-tracked-all-b-')))
    const readyId = seedAgent(a, 'agent-1')
    const failingId = seedAgent(a, 'agent-2')
    const stoppedId = seedAgent(b, 'agent-3', false)
    seedAgent(b, 'agent-4') // never reviewed
    clearPeekCache()

    const settings = memorySettings({ reviewedAgents: [readyId, failingId, stoppedId] })
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: settings.store,
      providerFactory: (config: { name?: string }) => {
        if (config.name === 'agent-2') throw new Error('Provider "anthropic" not found.')
        return new MockLLMProvider({ tokensPerResponse: 40 })
      },
    })
    runtimes.push(runtime)
    const server = createDaemonHttpApi(runtime, { settingsStore: settings.store })
    servers.push(server)

    // Nothing tracked yet.
    expect((await server.inject({ method: 'GET', url: '/tracked-dirs/agents/all' })).json()).toEqual({ maxDepth: 5, folders: [] })

    expect((await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: a } })).statusCode).toBe(201)
    expect((await server.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: b } })).statusCode).toBe(201)

    const peek = vi.spyOn(AdfDatabase, 'peekBootStatusDetailed')
    const listAgents = vi.spyOn(runtime, 'listAgents')
    try {
      const res = await server.inject({ method: 'GET', url: '/tracked-dirs/agents/all' })
      expect(res.statusCode).toBe(200)
      expect(listAgents).toHaveBeenCalledTimes(1)
      const body = res.json()
      expect(body.folders.map((f: { path: string }) => f.path)).toEqual([a, b])
      expect(body.folders[0]).toEqual(expect.objectContaining({ exists: true, agentCount: 2, loadedCount: 1 }))
      const byName = Object.fromEntries(body.folders.flatMap((f: { agents: Array<{ name: string }> }) => f.agents).map((x: { name: string }) => [x.name, x]))
      expect(byName['agent-1']).toEqual(expect.objectContaining({ status: 'loaded', agentId: readyId }))
      // The track's autostart failure is remembered for later listings.
      expect(byName['agent-2']).toEqual(expect.objectContaining({ status: 'stopped', error: expect.stringContaining('Provider "anthropic" not found') }))
      expect(byName['agent-3']).toEqual(expect.objectContaining({ status: 'not_autostart' }))
      expect(byName['agent-4']).toEqual(expect.objectContaining({ status: 'needs_review' }))
      // Every file was peeked when tracked: a steady poll opens none of them again.
      expect(peek).not.toHaveBeenCalled()
      await server.inject({ method: 'GET', url: '/tracked-dirs/agents/all' })
      expect(peek).not.toHaveBeenCalled()
    } finally {
      peek.mockRestore()
      listAgents.mockRestore()
    }
    // Reading never leaves sidecars next to a file that is not loaded.
    expect(existsSync(join(b, 'agent-3.adf-wal'))).toBe(false)
  })

  it('answers 503 without a settings store and 405 for a read-only one', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    runtimes.push(runtime)
    const none = createDaemonHttpApi(runtime)
    servers.push(none)
    expect((await none.inject({ method: 'GET', url: '/tracked-dirs' })).statusCode).toBe(503)
    const readOnly = createDaemonHttpApi(runtime, { settingsStore: { get: () => undefined } })
    servers.push(readOnly)
    expect((await readOnly.inject({ method: 'POST', url: '/tracked-dirs', payload: { path: tmpdir() } })).statusCode).toBe(405)
  })
})
