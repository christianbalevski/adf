import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { TrackedDirWatcher } from '../src/main/daemon/dir-watcher'
import { createProvider, resolveAgentProviderConfig } from '../src/main/providers/provider-factory'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { setWorkspaceIdentityHooks } from '../src/main/runtime/identity-provisioner'

// Removing the provider an agent uses: the daemon has no provider of that id,
// so the rebuild after the save fails. The stored key must be gone anyway.

const servers: Array<{ close: () => Promise<unknown> }> = []
const runtimes: RuntimeService[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  for (const runtime of runtimes.splice(0)) {
    for (const agent of runtime.listAgents()) await runtime.unloadAgent(agent.id, { mode: 'immediate' })
  }
  setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} })
  clearPeekCache()
})

const entry = (id: string) => ({ id, type: 'openai-compatible' as const, name: id, baseUrl: 'http://127.0.0.1:1/v1' })

/** An agent whose selected provider is its own "acme" entry with a stored key; "acme-2" and "other" have keys too. */
function seed(): { root: string; filePath: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-detach-key-')))
  const filePath = join(root, 'agent-1.adf')
  createHeadlessAgent({
    filePath,
    name: 'agent-1',
    provider: new MockLLMProvider(),
    createOptions: { handle: 'agent-1', autostart: false, start_in_state: 'hibernate' },
  }).dispose()
  const ws = AdfWorkspace.open(filePath)
  const config = ws.getAgentConfig()
  config.providers = [entry('acme'), entry('acme-2'), entry('other')]
  config.model = { ...config.model, provider: 'acme', model_id: 'm' }
  ws.setAgentConfig(config)
  for (const id of ['acme', 'acme-2', 'other']) ws.setIdentity(`provider:${id}:apiKey`, `sk-${id}`)
  ws.close()
  return { root, filePath }
}

/** The daemon's wiring (src/main/daemon/index.ts): real createProvider, no app provider "acme" unless given. */
function setup(root: string, appProviders: Array<ReturnType<typeof entry> & { apiKey?: string }> = []) {
  const data: Record<string, unknown> = { trackedDirectories: [root], providers: appProviders }
  const settings = {
    get: (key: string) => data[key],
    set: (key: string, value: unknown) => { data[key] = value },
    getAll: () => ({ ...data }),
    update: (values: Record<string, unknown>) => { Object.assign(data, values) },
    getProvider: (id: string) => appProviders.find(p => p.id === id) as never,
  }
  const runtime = new RuntimeService({
    settings,
    providerFactory: (config, _filePath, context) => createProvider(
      config,
      settings,
      context ? resolveAgentProviderConfig(config, context.workspace, context.derivedKey, settings) : undefined,
    ),
  })
  runtimes.push(runtime)
  const watcher = new TrackedDirWatcher({ runtime, settings, onTrackedDirectoriesChanged: () => {}, watch: false, debounceMs: 5 })
  const server = createDaemonHttpApi(runtime, {
    settingsStore: settings,
    onTrackedDirectoriesChanged: () => {},
    routes: { trackedDirWatcher: watcher },
    security: { localProof: 'test-local-proof-0123456789abcdefghijklmnopqrstuvwxyz' },
  })
  servers.push(server)
  return { runtime, server }
}

/** Reopen the stopped file: its provider entries and key rows. */
function reopen(filePath: string): { providers: string[]; keys: string[] } {
  const ws = AdfWorkspace.open(filePath)
  try {
    return { providers: (ws.getAgentConfig().providers ?? []).map(p => p.id), keys: AdfDatabase.peekIdentityPurposes(filePath, 'provider:').sort() }
  } finally {
    ws.close()
  }
}

const routes = {
  'DELETE /agents/:id/providers/:providerId': (id: string) => `/agents/${id}/providers/acme`,
  'DELETE /files/agent/providers/:providerId (running agent)': (_id: string, filePath: string) => `/files/agent/providers/acme?path=${encodeURIComponent(filePath)}`,
}

describe('removing the selected provider deletes its stored key', () => {
  for (const [name, url] of Object.entries(routes)) {
    it(`${name}: rebuild fails → error returned, entry gone, no provider:acme: rows`, async () => {
      const { root, filePath } = seed()
      const { runtime, server } = setup(root)
      const ref = await runtime.loadAgent(filePath, { enforceReviewGate: false })
      const res = await server.inject({ method: 'DELETE', url: url(ref.id, filePath) })
      await runtime.unloadAgent(ref.id, { mode: 'immediate' })
      const after = reopen(filePath)
      expect(res.statusCode).toBeGreaterThanOrEqual(400)
      expect(res.json().error).toMatch(/Provider "acme" not found/)
      expect(after.providers).toEqual(['acme-2', 'other'])
      expect(after.keys).toEqual(['provider:acme-2:apiKey', 'provider:other:apiKey'])
    })

    it(`${name}: rebuild succeeds → deletedCredentials 1`, async () => {
      const { root, filePath } = seed()
      const { runtime, server } = setup(root, [{ ...entry('acme'), apiKey: 'sk-app' }])
      const ref = await runtime.loadAgent(filePath, { enforceReviewGate: false })
      const res = await server.inject({ method: 'DELETE', url: url(ref.id, filePath) })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ success: true, deletedCredentials: 1 })
      await runtime.unloadAgent(ref.id, { mode: 'immediate' })
      expect(reopen(filePath).keys).toEqual(['provider:acme-2:apiKey', 'provider:other:apiKey'])
    })
  }
})
