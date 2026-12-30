import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileSettingsStore } from '../../../src/main/daemon/file-settings-store'
import { MemoryProviderKeyVault } from '../../../src/main/daemon/provider-key-vault'
import { registerProviderRoutes } from '../../../src/main/daemon/provider-routes'
import { syncLocalDefaultModel, withBuiltInProvider } from '../../../src/main/local-models/built-in-provider'
import { setLocalModelsGateway, type LocalModelsGateway } from '../../../src/main/local-models/contract'
import { listProviderModelCatalog } from '../../../src/main/providers/model-catalog'
import { buildQuickStats, runDashboardProviderTests } from '../../../src/main/services/dashboard-stats'
import { ProviderChecks } from '../../../src/main/services/provider-checks'
import { availableProviders, isProviderAvailable, pickDefaultProvider } from '../../../src/shared/local-models/provider-availability'
import { catalogEntryForProvider, PROVIDER_CATALOG } from '../../../src/shared/constants/provider-catalog'
import { createSettingsDefaults } from '../../../src/shared/constants/settings-defaults'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'
import { DEFAULT_LOCAL_MODELS_SETTINGS, LOCAL_MODELS_SETTINGS_KEY, LOCAL_PROVIDER_BASE_URL } from '../../../src/shared/types/local-models.types'

const MODEL = 'org/model-1-GGUF:Q4_K_M'
const HOSTED: ProviderConfig = { id: 'custom:abc123', type: 'openai', name: 'OpenAI', baseUrl: '', apiKey: 'key-1', defaultModel: 'model-a' }
const SEEDED = { id: 'local', type: 'openai-compatible', preset: 'local-models', name: 'Local models', baseUrl: LOCAL_PROVIDER_BASE_URL, apiKey: '', defaultModel: '' }
const ON = DEFAULT_LOCAL_MODELS_SETTINGS
const OFF = { ...ON, enabled: false }

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-local-provider-'))
  file = join(dir, 'adf-settings.json')
})
afterEach(() => {
  setLocalModelsGateway(null)
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

const listed = (store: FileSettingsStore) => store.get('providers') as ProviderConfig[]
const onDisk = () => (JSON.parse(readFileSync(file, 'utf8')) as { providers: ProviderConfig[] }).providers

function useGateway(installed: string[]): LocalModelsGateway {
  const gateway = { ensureReady: vi.fn(), contextLimit: vi.fn(), installedModels: vi.fn(async () => installed), recordSpeed: vi.fn(), recordPrompt: vi.fn() }
  setLocalModelsGateway(gateway)
  return gateway
}

describe('the built-in entry in settings', () => {
  it('is there on a new install and in an existing file, after the owner\'s own', () => {
    expect(listed(new FileSettingsStore(file))).toEqual([SEEDED])
    expect(onDisk()).toEqual([SEEDED])

    writeFileSync(file, JSON.stringify({ providers: [HOSTED] }))
    expect(listed(new FileSettingsStore(file)).map(p => p.id)).toEqual([HOSTED.id, 'local'])
  })

  it('comes back when a client writes a list without it, with its name and model', () => {
    const store = new FileSettingsStore(file)
    store.set('providers', [{ ...SEEDED, name: 'My models', defaultModel: MODEL }])
    store.set('providers', [HOSTED])
    expect(listed(store)).toEqual([expect.objectContaining({ id: HOSTED.id }), { ...SEEDED, name: 'My models', defaultModel: MODEL }])
    store.update({ providers: [] })
    store.delete('providers')
    expect(listed(store).map(p => p.id)).toEqual(['local'])
    expect(onDisk().map(p => p.id)).toEqual(['local'])
  })

  it('keeps its address, type and preset, holds no key, and is there once, last', () => {
    const list = withBuiltInProvider([
      { ...SEEDED, type: 'openai', baseUrl: 'http://192.168.1.20:1/v1', apiKey: 'key-1', apiKeyStorage: 'secret-store', name: ' ', defaultModel: MODEL },
      HOSTED,
      { ...SEEDED, preset: 'other', name: 'again' },
    ])
    expect(list).toEqual([HOSTED, { ...SEEDED, defaultModel: MODEL }])
  })

  it('leaves an owner\'s own provider with its id as it is, under another id', () => {
    const own = { id: 'local', type: 'openai-compatible', preset: 'lm-studio', name: 'My server', baseUrl: 'http://192.168.1.20:1234/v1', apiKey: '', apiKeyStorage: 'secret-store', defaultModel: 'model-a' }
    const vault = new MemoryProviderKeyVault()
    vault.set('local', 'key-1')
    writeFileSync(file, JSON.stringify({ providers: [own, HOSTED], defaultProviderId: 'local' }))
    for (let start = 0; start < 2; start++) {
      const store = new FileSettingsStore(file)
      store.setProviderKeyVault(vault)
      expect(listed(store)).toEqual([{ ...own, id: 'custom:local', apiKey: 'key-1' }, HOSTED, SEEDED])
      expect(store.get('defaultProviderId')).toBe('custom:local')
      expect([...vault.values]).toEqual([['custom:local', 'key-1']])
    }
    expect(onDisk()).toEqual([{ ...own, id: 'custom:local' }, HOSTED, SEEDED])
    // The moved id is taken: a second one gets its own, and the built-in one stays.
    expect(withBuiltInProvider([{ ...HOSTED, id: 'custom:local' }, SEEDED, own]).map(p => (p as ProviderConfig).id)).toEqual(['custom:local', 'custom:local-2', 'local'])
  })

  it('moves the key when the vault opens later', () => {
    const vault = new MemoryProviderKeyVault()
    vault.set('local', 'key-1')
    vault.setUnlocked(false)
    writeFileSync(file, JSON.stringify({ providers: [{ ...HOSTED, id: 'local', apiKey: '', apiKeyStorage: 'secret-store' }] }))
    const store = new FileSettingsStore(file)
    store.setProviderKeyVault(vault)
    expect(store.getProvider('custom:local')?.apiKey).toBe('')
    vault.setUnlocked(true)
    expect(store.getProvider('custom:local')?.apiKey).toBe('key-1')
  })

  it('leaves a correct list as it is', () => {
    const list = [HOSTED, { ...SEEDED, defaultModel: MODEL }]
    expect(withBuiltInProvider(list)).toBe(list)
  })

  it('comes with default settings of its own copy', () => {
    const defaults = createSettingsDefaults()
    expect(defaults[LOCAL_MODELS_SETTINGS_KEY]).toEqual(DEFAULT_LOCAL_MODELS_SETTINGS)
    expect(defaults[LOCAL_MODELS_SETTINGS_KEY]).not.toBe(DEFAULT_LOCAL_MODELS_SETTINGS)
  })

  it('has a catalog entry that nobody can add', () => {
    expect(catalogEntryForProvider(SEEDED as ProviderConfig)).toMatchObject({ key: 'local-models', keyOptional: true, builtIn: true })
    expect(PROVIDER_CATALOG.some(e => e.key === 'local-models')).toBe(false)
  })

  it('has a default model that is installed', () => {
    const store = new FileSettingsStore(file)
    const model = () => listed(store).find(p => p.id === 'local')!.defaultModel
    expect(syncLocalDefaultModel(store, [])).toBe(false)
    expect(syncLocalDefaultModel(store, [MODEL, 'other'])).toBe(true)
    expect(model()).toBe(MODEL)
    expect(syncLocalDefaultModel(store, ['other', MODEL])).toBe(false)
    store.set(LOCAL_MODELS_SETTINGS_KEY, OFF)
    expect(syncLocalDefaultModel(store, [])).toBe(false)
    expect(model()).toBe(MODEL)
    store.set(LOCAL_MODELS_SETTINGS_KEY, ON)
    expect(syncLocalDefaultModel(store, ['other'])).toBe(true)
    expect(model()).toBe('other')
    expect(syncLocalDefaultModel(store, [])).toBe(true)
    expect(model()).toBe('')
  })
})

describe('whether it counts', () => {
  const ready = { ...SEEDED, defaultModel: MODEL } as ProviderConfig
  const empty = SEEDED as ProviderConfig

  it('counts when it is on and has a model', () => {
    expect(isProviderAvailable(ready, ON)).toBe(true)
    expect(isProviderAvailable(ready, undefined)).toBe(true)
    expect(isProviderAvailable(ready, OFF)).toBe(false)
    expect(isProviderAvailable(empty, ON)).toBe(false)
    expect(availableProviders([HOSTED, empty], ON)).toEqual([HOSTED])
  })

  it('is the default only when marked, or alone with a model', () => {
    expect(pickDefaultProvider([empty], undefined, ON)).toBeUndefined()
    expect(pickDefaultProvider([ready], undefined, ON)).toBe(ready)
    expect(pickDefaultProvider([ready], undefined, OFF)).toBeUndefined()
    expect(pickDefaultProvider([ready, HOSTED], undefined, ON)).toBe(HOSTED)
    expect(pickDefaultProvider([ready, HOSTED], 'gone', ON)).toBe(HOSTED)
    expect(pickDefaultProvider([HOSTED, ready], 'local', ON)).toBe(ready)
    // The owner chose it: requests must not move to a hosted provider while it is off.
    expect(pickDefaultProvider([HOSTED, ready], 'local', OFF)).toBe(ready)
  })

  it('is not in the dashboard total without a model', async () => {
    const stats = (providers: ProviderConfig[]) => buildQuickStats({ get: (key: string) => (key === 'providers' ? providers : undefined), installedPackageCount: () => 0, tokenSummary: () => null }).providers.total
    expect(stats([empty])).toBe(0)
    expect(stats([ready, HOSTED])).toBe(2)
  })
})

describe('provider routes', () => {
  const serve = (providers: unknown[], defaultProviderId: string) => {
    const store = new FileSettingsStore(file)
    store.set('providers', providers)
    store.set('defaultProviderId', defaultProviderId)
    const server = Fastify()
    registerProviderRoutes(server, { settingsStore: store })
    return { store, server }
  }

  it('refuses to delete it', async () => {
    const { store, server } = serve([HOSTED], HOSTED.id)
    const res = await server.inject({ method: 'DELETE', url: '/runtime/providers/local' })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: 'built_in', error: expect.stringContaining('Turn it off in Local models') })
    expect(listed(store)).toHaveLength(2)
  })

  it('picks the next default after a deletion: a hosted one, else local with a model, else none', async () => {
    const next = async (providers: unknown[]) => {
      const { store, server } = serve(providers, HOSTED.id)
      expect((await server.inject({ method: 'DELETE', url: `/runtime/providers/${encodeURIComponent(HOSTED.id)}` })).statusCode).toBe(200)
      return store.get('defaultProviderId')
    }
    expect(await next([SEEDED, HOSTED])).toBe('')
    expect(await next([{ ...SEEDED, defaultModel: MODEL }, HOSTED])).toBe('local')
    expect(await next([{ ...SEEDED, defaultModel: MODEL }, HOSTED, { ...HOSTED, id: 'custom:def456' }])).toBe('custom:def456')
  })

  it('makes the first added provider the default', async () => {
    const { store, server } = serve([], '')
    const res = await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible', baseUrl: 'http://192.168.1.20:8000/v1' } })
    expect(res.statusCode).toBe(201)
    expect(store.get('defaultProviderId')).toBe(res.json().provider.id)
  })
})

describe('models and checks', () => {
  const entry = SEEDED as ProviderConfig

  it('lists the installed models without a request or an engine start', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const gateway = useGateway([MODEL, 'org/gpt-oss-20b-GGUF:Q4_K_M'])
    const catalog = await listProviderModelCatalog(entry)
    expect(catalog.models).toEqual([MODEL, 'org/gpt-oss-20b-GGUF:Q4_K_M'])
    expect(catalog.reasoning?.[MODEL]).toEqual({ levels: [], budget: true })
    expect(catalog.reasoning?.['org/gpt-oss-20b-GGUF:Q4_K_M']?.levels).toEqual(['low', 'medium', 'high'])
    useGateway([])
    expect((await listProviderModelCatalog(entry)).error).toContain('download one')
    expect(gateway.ensureReady).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('is ok with a model and unconfigured without one, and asks no address', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    // Off: automatic checks send no request, and this one never does.
    const checks = new ProviderChecks({ isEnabled: () => false })
    expect(await checks.autoCheck(entry)).toBe('unconfigured')
    useGateway([MODEL])
    expect(await checks.autoCheck(entry)).toBe('ok')
    expect(await checks.test(entry)).toBe('ok')
    useGateway([])
    expect(await checks.test(entry)).toBe('unconfigured')
    expect(JSON.stringify(await runDashboardProviderTests([entry], checks))).not.toContain('local')
    expect(fetch).not.toHaveBeenCalled()
  })
})
