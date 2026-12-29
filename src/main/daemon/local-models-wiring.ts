/**
 * The daemon's local models service (src/main/local-models), built on first
 * use: its modules load, and its engine starts, only when an agent uses a
 * local model or a client asks for the state. At boot there is one file check:
 * an engine that a killed daemon left running is stopped.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { syncLocalDefaultModel } from '../local-models/built-in-provider'
import type { LocalModelsGateway, LocalModelsService } from '../local-models/contract'
import { ProviderKeyVaultLockedError, type ProviderKeyVault } from './provider-key-vault'

/** The Hugging Face token's entry among the provider keys. The colon keeps it apart from a provider's own id. */
const TOKEN_ENTRY = 'local-models:huggingface'

export interface DaemonLocalModelsDeps {
  userDataDir: string
  settings: { get(key: string): unknown; set(key: string, value: unknown): void }
  /** The daemon's secret store, for the Hugging Face token. */
  vault: ProviderKeyVault
  /** Tests build a fake. */
  create?: () => Promise<LocalModelsService>
}

export interface DaemonLocalModels {
  /** The service; the first call builds it. */
  service(): Promise<LocalModelsService>
  /** For setLocalModelsGateway. */
  gateway: LocalModelsGateway
  /** Stops an engine that an earlier daemon left running. */
  stopLeftover(): Promise<void>
  /** Emergency stop: ends the engine. A download stops and can continue. */
  stopEngine(): Promise<void>
  /** Daemon shutdown. */
  close(): Promise<void>
}

/** The token store the service uses, on the vault that also holds the provider keys. */
export function huggingFaceTokenStore(vault: ProviderKeyVault): { get(): string | null; set(token: string): void; delete(): void } {
  return {
    get: () => vault.get(TOKEN_ENTRY),
    set: (token) => vault.set(TOKEN_ENTRY, token),
    delete: () => {
      // The vault's own delete does nothing while it is locked: the token would come back.
      if (!vault.available()) throw new ProviderKeyVaultLockedError()
      vault.delete(TOKEN_ENTRY)
    },
  }
}

export function createDaemonLocalModels(deps: DaemonLocalModelsDeps): DaemonLocalModels {
  const create = deps.create ?? (async () => {
    const { createLocalModelsService } = await import('../local-models/service')
    return createLocalModelsService({
      userDataDir: deps.userDataDir,
      settings: deps.settings,
      token: huggingFaceTokenStore(deps.vault),
      onInstalled: (ids) => { syncLocalDefaultModel(deps.settings, ids) },
    })
  })
  let loading: Promise<LocalModelsService> | null = null
  let loaded: LocalModelsService | null = null
  let closing: Promise<void> | null = null

  const service = (): Promise<LocalModelsService> => {
    if (closing) return Promise.reject(new Error('The server is shutting down.'))
    loading ??= create().then((built) => (loaded = built), (err: unknown) => {
      loading = null // The next call tries again.
      throw err
    })
    return loading
  }

  return {
    service,
    gateway: {
      ensureReady: async (model, signal) => (await service()).ensureReady(model, signal),
      contextLimit: (model) => {
        // An agent on a local model asks before its first request: known from the next question on.
        if (!loaded) void service().catch(() => {})
        return loaded?.contextLimit(model)
      },
      installedModels: async () => (await service()).installedModels(),
      recordSpeed: (model, tokensPerSecond) => loaded?.recordSpeed(model, tokensPerSecond),
      recordPrompt: (model, progress) => loaded?.recordPrompt(model, progress),
    },
    stopLeftover: async () => {
      if (!loading && existsSync(join(deps.userDataDir, 'local-models', 'engine.pid.json'))) await service()
    },
    stopEngine: async () => {
      if (loading) await (await loading).call('engine.stop', undefined)
    },
    close: () => closing ??= loading ? loading.then((built) => built.close(), () => {}) : Promise.resolve(),
  }
}
