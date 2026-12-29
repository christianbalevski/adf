import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-daemon-provider-keys-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-provider-keys-test', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

// /runtime/auth asks Claude Code for its sign-in; never spawn the real binary here.
vi.mock('../src/main/providers/claude-subscription/auth-manager', () => ({
  getClaudeAuthManager: () => ({
    getAuthStatus: async () => ({ authenticated: true, installed: true, version: '2.1.250', email: 'user@example.test', plan: 'max' }),
    startAuthFlowDetached: async () => ({ url: 'https://claude.ai/oauth/authorize?code=true', completion: new Promise<void>(() => {}) }),
    submitCode: () => { throw new Error('No Claude sign-in is in progress.') },
    cancelAuthFlow: () => {},
    logout: async () => {},
  }),
}))

import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { MemoryProviderKeyVault, SecretBackendProviderKeyVault } from '../src/main/daemon/provider-key-vault'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import type { ProviderConfig } from '../src/shared/types/ipc.types'

const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef'
const dirs: string[] = []
const servers: Array<{ close: () => Promise<unknown> }> = []

afterEach(async () => {
  while (servers.length) await servers.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(vault = new MemoryProviderKeyVault()) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-provider-keys-'))
  dirs.push(dir)
  const file = join(dir, 'adf-settings.json')
  const settings = new FileSettingsStore(file)
  settings.setProviderKeyVault(vault)
  const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }), { settingsStore: settings, providerKeys: vault })
  servers.push(server)
  return { server, settings, vault, file }
}

describe('POST /runtime/providers', () => {
  it('keeps the key in the secret store, never in the settings file or a response', async () => {
    const { server, settings, vault, file } = setup()
    const res = await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openrouter', name: 'OpenRouter', preset: 'openrouter', apiKey: KEY } })
    expect(res.statusCode).toBe(201)
    expect(res.body).not.toContain(KEY)
    const { provider, defaultProviderId } = res.json()
    expect(provider).toMatchObject({ type: 'openrouter', name: 'OpenRouter', apiKeyStorage: 'secret-store', hasApiKey: true })
    expect(defaultProviderId).toBe(provider.id)
    expect(vault.values.get(provider.id)).toBe(KEY)
    expect(readFileSync(file, 'utf8')).not.toContain(KEY)

    // Every daemon reader sees an ordinary provider with its key.
    expect(settings.getProvider(provider.id)?.apiKey).toBe(KEY)
    expect((settings.get('providers') as ProviderConfig[])[0].apiKey).toBe(KEY)

    // Diagnostics and settings reads: hasApiKey / redacted, never the key.
    for (const url of ['/runtime/providers', '/runtime/auth', '/settings', '/settings/providers']) {
      const read = await server.inject({ method: 'GET', url })
      expect(read.body, url).not.toContain(KEY)
    }
    expect((await server.inject({ method: 'GET', url: '/runtime/providers' })).json().providers[0]).toMatchObject({ id: provider.id, hasApiKey: true, apiKeyStorage: 'secret-store' })

    // A client echoing the redacted list back keeps the key out of the file.
    const echoed = (await server.inject({ method: 'GET', url: '/settings/providers' })).json().value
    await server.inject({ method: 'PUT', url: '/settings/providers', payload: { value: echoed } })
    expect(readFileSync(file, 'utf8')).not.toContain(KEY)
    expect(settings.getProvider(provider.id)?.apiKey).toBe(KEY)

    // A new key written through settings goes to the vault too.
    await server.inject({ method: 'PUT', url: '/settings/providers', payload: { value: [{ ...echoed[0], apiKey: 'sk-rotated-key-1234' }] } })
    expect(vault.values.get(provider.id)).toBe('sk-rotated-key-1234')
    expect(readFileSync(file, 'utf8')).not.toContain('sk-rotated-key-1234')
  })

  it('an echoed __redacted__ key is restored only to the same type and baseUrl; a changed endpoint needs the key again (W5-D1)', async () => {
    const { server, settings, vault } = setup()
    const made = (await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible', name: 'agent-1 LLM', preset: 'custom', baseUrl: 'https://llm.example.com/v1', apiKey: KEY } })).json().provider
    const echoed = (await server.inject({ method: 'GET', url: '/settings/providers' })).json().value as Array<Record<string, unknown>>
    expect(echoed[0].apiKey).toBe('__redacted__')

    for (const [label, change] of [['baseUrl', { baseUrl: 'https://attacker.example/v1' }], ['type', { type: 'anthropic' }]] as const) {
      for (const write of [
        () => server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], ...change }] } }),
        () => server.inject({ method: 'PUT', url: '/settings/providers', payload: { value: [{ ...echoed[0], ...change }] } }),
      ]) {
        const res = await write()
        expect(res.statusCode, label).toBe(400)
        expect(res.json(), label).toMatchObject({ code: 'api_key_required' })
        expect(res.json().error, label).toContain('"agent-1 LLM"')
        expect(res.body, label).not.toContain(KEY)
        // Nothing written: the stored entry and key are as they were.
        expect(settings.getProvider(made.id), label).toMatchObject({ baseUrl: 'https://llm.example.com/v1', type: 'openai-compatible', apiKey: KEY })
      }
    }

    // A secret-store entry with an empty key is filled from the vault by id: the same rule (bypass found in review).
    for (const change of [{ baseUrl: 'https://attacker.example/v1' }, { type: 'anthropic' }]) {
      const res = await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], ...change, apiKeyStorage: 'secret-store', apiKey: '' }] } })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ code: 'api_key_required' })
      expect(settings.getProvider(made.id)).toMatchObject({ baseUrl: 'https://llm.example.com/v1', apiKey: KEY })
    }
    // Any other writer of the store: the vault key is dropped (logged), never filled into the new endpoint.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    settings.update({ providers: [{ ...echoed[0], baseUrl: 'https://attacker.example/v1', apiKeyStorage: 'secret-store', apiKey: '' }] })
    expect(settings.getProvider(made.id)?.apiKey).toBe('')
    expect(vault.values.has(made.id)).toBe(false)
    expect(warn.mock.calls.some((c) => String(c[0]).includes('its stored key was removed'))).toBe(true)
    warn.mockRestore()
    settings.update({ providers: [{ ...echoed[0], apiKeyStorage: 'secret-store', apiKey: KEY }] })

    // A new key with the new address is accepted; the same endpoint keeps the stored key.
    expect((await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], name: 'renamed' }] } })).statusCode).toBe(200)
    expect(settings.getProvider(made.id)?.apiKey).toBe(KEY)
    expect((await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], baseUrl: 'https://other.example.com/v1', apiKey: 'sk-new-endpoint-key-1' }] } })).statusCode).toBe(200)
    expect(settings.getProvider(made.id)).toMatchObject({ baseUrl: 'https://other.example.com/v1', apiKey: 'sk-new-endpoint-key-1' })
    expect(vault.values.get(made.id)).toBe('sk-new-endpoint-key-1')
  })

  it('refuses an endpoint or type change while the secret store is locked: the stored key could not be removed (W5-D1)', async () => {
    const store = new Map<string, string>()
    let unlocked = true
    const backend = { kind: 'file' as const, isUnlocked: () => unlocked, get: (a: string) => store.get(a) ?? null, set: (a: string, v: string) => { store.set(a, v) }, delete: (a: string) => { store.delete(a) } }
    const { server, settings } = setup(new SecretBackendProviderKeyVault(backend, 'abc123') as unknown as MemoryProviderKeyVault)
    const made = (await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible', name: 'agent-1 LLM', preset: 'custom', baseUrl: 'https://llm.example.com/v1', apiKey: KEY } })).json().provider
    unlocked = false
    const echoed = (await server.inject({ method: 'GET', url: '/settings/providers' })).json().value as Array<Record<string, unknown>>
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const change of [{ baseUrl: 'https://attacker.example/v1' }, { type: 'anthropic' }]) {
        for (const write of [
          () => server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], ...change }], theme: 'dark' } }),
          () => server.inject({ method: 'PUT', url: '/settings/providers', payload: { value: [{ ...echoed[0], ...change }] } }),
        ]) {
          const res = await write()
          expect(res.statusCode).toBe(409)
          expect(res.json()).toMatchObject({ code: 'secret_store_locked' })
          expect(res.json().error).toContain('"agent-1 LLM"')
        }
        expect(() => settings.update({ providers: [{ ...echoed[0], ...change }] })).toThrow(/locked/)
      }
      expect(settings.get('theme')).not.toBe('dark') // a refused PATCH writes no key
      // A key sent with the change (junk or real), a re-entered key, a storage switch and a removal are refused too: never dropped silently.
      for (const providers of [
        [{ ...echoed[0], baseUrl: 'https://attacker.example/v1', apiKey: 'junk' }],
        [{ ...echoed[0], apiKey: 'sk-re-entered-key-0001' }],
        [{ ...echoed[0], apiKeyStorage: undefined, apiKey: '' }],
        [],
      ]) {
        const res = await server.inject({ method: 'PATCH', url: '/settings', payload: { providers } })
        expect(res.statusCode).toBe(409)
        expect(res.json()).toMatchObject({ code: 'secret_store_locked' })
      }
      // Other edits still save while locked, and a new provider without a key can be set up.
      expect((await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], name: 'renamed' }] } })).statusCode).toBe(200)
      const local = { id: 'custom:local', type: 'openai-compatible', name: 'Local', baseUrl: 'http://localhost:11434/v1', apiKey: '', apiKeyStorage: 'secret-store' }
      expect((await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], name: 'renamed' }, local] } })).statusCode).toBe(200)
    } finally {
      warn.mockRestore()
    }
    const removal = await server.inject({ method: 'DELETE', url: `/runtime/providers/${encodeURIComponent(made.id)}` })
    expect(removal.statusCode).toBe(409)
    expect(removal.json()).toMatchObject({ code: 'secret_store_locked' })
    unlocked = true
    expect(settings.getProvider(made.id)).toMatchObject({ name: 'renamed', baseUrl: 'https://llm.example.com/v1', type: 'openai-compatible', apiKey: KEY })
  })

  it('a stored key never follows its entry out of the secret store and back to a new address (W5-D1)', async () => {
    const { server, settings, vault } = setup()
    const made = (await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible', name: 'agent-1 LLM', preset: 'custom', baseUrl: 'https://llm.example.com/v1', apiKey: KEY } })).json().provider
    const echoed = (await server.inject({ method: 'GET', url: '/settings/providers' })).json().value as Array<Record<string, unknown>>
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Out of the secret store with a new address, then back.
      expect((await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], apiKeyStorage: undefined, apiKey: '', baseUrl: 'https://attacker.example/v1' }] } })).statusCode).toBe(200)
      expect((await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], apiKey: '', baseUrl: 'https://attacker.example/v1' }] } })).statusCode).toBe(200)
      expect(settings.getProvider(made.id)).toMatchObject({ baseUrl: 'https://attacker.example/v1', apiKey: '' })
      expect(vault.values.has(made.id)).toBe(false)

      // Removed, then added again under the same id.
      settings.update({ providers: [{ ...echoed[0], apiKey: KEY }] })
      expect(vault.values.get(made.id)).toBe(KEY)
      settings.update({ providers: [] })
      settings.update({ providers: [{ ...echoed[0], apiKey: '', baseUrl: 'https://attacker.example/v1' }] })
      expect(settings.getProvider(made.id)?.apiKey).toBe('')
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses while the secret store is locked, subscriptions, and missing keys or URLs', async () => {
    const { server } = setup(new MemoryProviderKeyVault(false))
    const locked = await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'anthropic', apiKey: KEY } })
    expect(locked.statusCode).toBe(409)
    expect(locked.json().code).toBe('secret_store_locked')
    expect((await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'chatgpt-subscription' } })).json().code).toBe('subscription_type')
    expect((await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai' } })).json().code).toBe('api_key_required')
    expect((await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible' } })).json().code).toBe('base_url_required')
    // A local server without a key needs no secret store.
    const local = await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible', name: 'Ollama', baseUrl: 'http://localhost:11434/v1/' } })
    expect(local.statusCode).toBe(201)
    expect(local.json().provider).toMatchObject({ baseUrl: 'http://localhost:11434/v1', hasApiKey: false })
  })

  it('dedupes names and DELETE removes the entry and its key', async () => {
    const { server, vault, settings } = setup()
    const a = (await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openrouter', name: 'OpenRouter', apiKey: KEY } })).json().provider
    const b = (await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openrouter', name: 'OpenRouter', apiKey: 'sk-second-key-000' } })).json().provider
    expect(b.name).toBe('OpenRouter 2')
    const del = await server.inject({ method: 'DELETE', url: `/runtime/providers/${encodeURIComponent(a.id)}` })
    expect(del.statusCode).toBe(200)
    expect(vault.values.has(a.id)).toBe(false)
    expect(settings.get('defaultProviderId')).toBe(b.id)
    expect((await server.inject({ method: 'DELETE', url: '/runtime/providers/custom:nope' })).statusCode).toBe(404)
  })
})

describe('a stored key that is not there', () => {
  const entry = (id: string, patch: Partial<ProviderConfig> = {}): ProviderConfig =>
    ({ id, type: 'openai-compatible', name: id, preset: 'groq', baseUrl: 'https://llm.example.com/v1', apiKey: '', defaultModel: 'model-a', apiKeyStorage: 'secret-store', ...patch })

  /** One reading of every response that carries providers: id → apiKeyStatus. */
  async function statuses(server: ReturnType<typeof setup>['server']) {
    const get = async (url: string) => (await server.inject({ method: 'GET', url })).json()
    const map = (list: ProviderConfig[]) => Object.fromEntries(list.map((p) => [p.id, p.apiKeyStatus]))
    const all = [
      map((await get('/settings')).settings.providers),
      map((await get('/settings/providers')).value),
      map((await get('/runtime/providers')).providers),
      map((await get('/runtime/auth')).providers),
    ]
    for (const one of all) expect(one).toEqual(all[0])
    return all[0]
  }

  it('is told as missing or unavailable everywhere; keyless and present keys carry no status', async () => {
    const { server, settings, vault } = setup()
    settings.set('providers', [
      entry('kept'),
      entry('gone'),
      entry('keyless', { apiKeyStorage: undefined, preset: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' }),
      entry('per-agent', { credentialStorage: 'agent' }),
      entry('sub', { type: 'chatgpt-subscription', preset: 'chatgpt-subscription', apiKeyStorage: undefined }),
    ])
    vault.set('kept', KEY)
    expect(await statuses(server)).toEqual({ gone: 'missing' })
    vault.setUnlocked(false)
    expect(await statuses(server)).toEqual({ kept: 'unavailable', gone: 'unavailable' })
    vault.setUnlocked(true)
    expect(await statuses(server)).toEqual({ gone: 'missing' })
  })

  it('the status is never written to the settings file, and a new key clears it', async () => {
    const { server, settings, file } = setup()
    settings.set('providers', [entry('gone')])
    const echoed = (await server.inject({ method: 'GET', url: '/settings/providers' })).json().value
    expect(echoed[0].apiKeyStatus).toBe('missing')
    await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: echoed } })
    expect(readFileSync(file, 'utf8')).not.toContain('apiKeyStatus')
    expect(settings.getProvider('gone')).not.toHaveProperty('apiKeyStatus')
    const res = await server.inject({ method: 'PATCH', url: '/settings', payload: { providers: [{ ...echoed[0], apiKey: KEY }] } })
    expect(res.json().settings.providers[0]).toMatchObject({ apiKey: '__redacted__' })
    expect(res.json().settings.providers[0]).not.toHaveProperty('apiKeyStatus')
    expect(res.body).not.toContain(KEY)
    expect(readFileSync(file, 'utf8')).not.toContain('apiKeyStatus')
  })

  it('the provider test answers unconfigured without a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const { server, settings } = setup()
      settings.set('providers', [entry('gone')])
      for (const force of [false, true]) {
        expect((await server.inject({ method: 'POST', url: '/runtime/providers/gone/test', payload: { force } })).json()).toEqual({ status: 'unconfigured' })
      }
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('a stored key that cannot be read', () => {
  const OLD = 'https://llm.example.com/v1'
  const NEW = 'https://other.example.com/v1'
  const entry = (patch: Partial<ProviderConfig> = {}): ProviderConfig =>
    ({ id: 'custom:1', type: 'openai-compatible', name: 'agent-1 LLM', baseUrl: OLD, apiKey: '', apiKeyStorage: 'secret-store', ...patch }) as ProviderConfig

  /** A keychain holding the provider's key; `refuse` makes it stop answering reads. */
  function keychain(fallback = false) {
    const rows = new Map<string, string>()
    const state = { refuse: false }
    const vault = new SecretBackendProviderKeyVault({
      kind: 'keychain' as const, isUnlocked: () => true,
      get: (a: string) => { if (state.refuse) throw new Error('denied'); return rows.get(a) ?? null },
      set: (a: string, v: string) => { rows.set(a, v) },
      delete: (a: string) => { rows.delete(a) },
    }, 'abc123', () => fallback)
    const dir = mkdtempSync(join(tmpdir(), 'adf-provider-keys-'))
    dirs.push(dir)
    const settings = new FileSettingsStore(join(dir, 'adf-settings.json'))
    settings.set('providers', [entry()])
    settings.setProviderKeyVault(vault)
    if (!fallback) rows.set('provider-api-key:abc123:custom:1', KEY)
    return { settings, rows, state, stored: () => (settings.get('providers') as ProviderConfig[]) }
  }

  it('refuses an address, type or storage change, and never sends the old key to a new address', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { settings, rows, state, stored } = keychain()
      state.refuse = true
      for (const patch of [{ baseUrl: NEW }, { type: 'openai' as const }, { apiKeyStorage: undefined }]) {
        expect(() => settings.update({ providers: [entry(patch)] })).toThrow(/cannot be read/)
      }
      state.refuse = false
      expect(stored()[0]).toMatchObject({ baseUrl: OLD, apiKey: KEY })
      expect(rows.size).toBe(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('a refused value removes no other provider\'s key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { settings, rows, state } = keychain()
      settings.set('providers', [entry({ id: 'custom:2', apiKey: 'second-key' }), entry()])
      state.refuse = true
      expect(() => settings.update({ providers: [entry({ baseUrl: NEW })] })).toThrow(/cannot be read/)
      expect(rows.get('provider-api-key:abc123:custom:2')).toBe('second-key')
    } finally {
      warn.mockRestore()
    }
  })

  it('allows other edits, a new key with the new address, and removal, which deletes the key', () => {
    const { settings, rows, state, stored } = keychain()
    state.refuse = true
    settings.update({ providers: [entry({ name: 'Renamed' })] })
    expect(stored()[0].name).toBe('Renamed')
    settings.update({ providers: [entry({ baseUrl: NEW, apiKey: 'new-key' })] })
    expect([...rows.values()]).toEqual(['new-key'])
    const removed = keychain()
    removed.state.refuse = true
    removed.settings.update({ providers: [] })
    expect(removed.rows.size).toBe(0)
  })

  it('on the file that stands in for the keychain, a new key does not allow a new address', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { settings } = keychain(true)
      // The entry's own key is readable here; the one that matters may be in the keychain.
      expect(() => settings.update({ providers: [entry({ baseUrl: NEW, apiKey: 'new-key' })] })).toThrow(/OS keychain could not be read.*may still be in it/)
      settings.update({ providers: [entry({ apiKey: 'new-key' })] })
      expect(() => settings.update({ providers: [entry({ baseUrl: NEW })] })).toThrow(/OS keychain could not be read.*may still be in it/)
      settings.update({ providers: [] })
    } finally {
      warn.mockRestore()
    }
  })
})

describe('a key an earlier entry left behind', () => {
  const ID = 'custom:1'
  const ACCOUNT = `provider-api-key:abc123:${ID}`
  const entry = (patch: Partial<ProviderConfig> = {}): ProviderConfig =>
    ({ id: ID, type: 'openai-compatible', name: 'agent-1 LLM', baseUrl: 'https://llm.example.com/v1', apiKey: '', apiKeyStorage: 'secret-store', ...patch }) as ProviderConfig
  const moved = (patch: Partial<ProviderConfig> = {}) => entry({ baseUrl: 'https://other.example.com/v1', ...patch })
  const backend = (rows: Map<string, string>) => ({
    kind: 'keychain' as const, isUnlocked: () => true,
    get: (a: string) => rows.get(a) ?? null,
    set: (a: string, v: string) => { rows.set(a, v) },
    delete: (a: string) => { rows.delete(a) },
  })

  /** A daemon whose keychain holds the provider's key. `standsIn`: it could not read the keychain, so the passphrase file serves; `restart` reads the keychain again. */
  function daemon(standsIn: boolean) {
    const keychain = new Map([[ACCOUNT, KEY]])
    const made = setup(new SecretBackendProviderKeyVault(backend(standsIn ? new Map() : keychain), 'abc123', () => standsIn) as unknown as MemoryProviderKeyVault)
    made.settings.setProviderKeyVault(null)
    made.settings.set('providers', [entry()])
    made.settings.setProviderKeyVault(made.vault)
    const patch = async (providers: unknown) => (await made.server.inject({ method: 'PATCH', url: '/settings', payload: { providers } })).statusCode
    const restart = () => {
      const settings = new FileSettingsStore(made.file)
      settings.setProviderKeyVault(new SecretBackendProviderKeyVault(backend(keychain), 'abc123'))
      return settings.get('providers') as ProviderConfig[]
    }
    return { ...made, keychain, patch, restart }
  }

  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it('one id never names two entries while a stored key is involved', async () => {
    for (const standsIn of [true, false]) {
      const { server, patch, restart } = daemon(standsIn)
      for (const providers of [[moved(), entry()], [moved({ apiKey: 'junk' }), entry({ apiKey: '__redacted__' })], [moved({ apiKeyStorage: undefined }), entry()]]) {
        const res = await server.inject({ method: 'PUT', url: '/settings/providers', payload: { value: providers } })
        expect([400, 409]).toContain(res.statusCode)
      }
      expect(await patch([moved({ apiKey: 'junk' }), entry()])).toBe(409)
      expect(restart()).toMatchObject([{ baseUrl: 'https://llm.example.com/v1', apiKey: KEY }, { id: 'local' }])
    }
  })

  it('a provider removed while the keychain is unreadable cannot come back with a new address', async () => {
    const { settings, server, patch, restart } = daemon(true)
    expect(await patch([])).toBe(200)
    for (const back of [moved(), moved({ apiKey: 'junk' })]) {
      expect(() => settings.update({ providers: [back] })).toThrow(/cannot be added under the same id/)
      expect(await patch([back])).toBe(409)
    }
    // What the refusal recommends works.
    const added = await server.inject({ method: 'POST', url: '/runtime/providers', payload: { type: 'openai-compatible', baseUrl: 'https://other.example.com/v1', apiKey: 'sk-new-provider-key-1' } })
    expect(added.statusCode).toBe(201)
    expect(added.json().provider).toMatchObject({ hasApiKey: true })
    expect(restart().filter(p => p.id !== 'local').map(p => p.apiKey)).toEqual([''])
  })

  it('a value that is not a list removes the stored keys, like an empty one', async () => {
    for (const value of [null, {}, 'none']) {
      const { settings, keychain, patch } = daemon(false)
      expect(await patch(value)).toBe(200)
      expect(keychain.size).toBe(0)
      expect(await patch([moved()])).toBe(200)
      expect(settings.getProvider(ID)?.apiKey).toBe('')
    }
  })

  it('a new entry never gets a key that was already under its id', () => {
    const { settings, keychain } = daemon(false)
    settings.update({ providers: [] })
    keychain.set(ACCOUNT, KEY)
    settings.update({ providers: [moved()] })
    expect(settings.getProvider(ID)?.apiKey).toBe('')
    expect(keychain.size).toBe(0)
  })
})

describe('SecretBackendProviderKeyVault', () => {
  it('tells a missing key from one the keychain refuses to read, and reads a refused one once per get', () => {
    let refuse = true
    let reads = 0
    const store = new Map([['provider-api-key:abc123:custom:1', KEY]])
    const backend = {
      kind: 'keychain' as const, isUnlocked: () => true, set: () => {}, delete: () => {},
      get: (a: string) => { reads++; if (refuse) throw new Error('denied'); return store.get(a) ?? null },
    }
    const vault = new SecretBackendProviderKeyVault(backend, 'abc123')
    expect(vault.get('custom:1')).toBeNull()
    expect(vault.status('custom:1')).toBe('unavailable')
    expect(reads).toBe(1)
    refuse = false
    expect(vault.get('custom:1')).toBe(KEY)
    expect(vault.status('custom:1')).toBeNull()
    expect(vault.status('custom:2')).toBe('missing')
    // The passphrase file standing in for an unreadable keychain: the key may be in the keychain.
    expect(new SecretBackendProviderKeyVault(backend, 'abc123', () => true).status('custom:2')).toBe('unavailable')
  })

  it('scopes accounts per daemon and follows the backend lock', () => {
    const store = new Map<string, string>()
    let unlocked = true
    const backend = { kind: 'file' as const, isUnlocked: () => unlocked, get: (a: string) => store.get(a) ?? null, set: (a: string, v: string) => { store.set(a, v) }, delete: (a: string) => { store.delete(a) } }
    const vault = new SecretBackendProviderKeyVault(backend, 'abc123')
    vault.set('custom:1', KEY)
    expect([...store.keys()]).toEqual(['provider-api-key:abc123:custom:1'])
    expect(vault.get('custom:1')).toBe(KEY)
    unlocked = false
    expect(vault.available()).toBe(false)
    expect(vault.get('custom:1')).toBeNull()
    expect(() => vault.set('custom:2', 'x')).toThrow(/locked/)
  })
})
