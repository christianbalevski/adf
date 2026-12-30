import type { ProviderConfig } from '../../shared/types/ipc.types'
import {
  LOCAL_MODELS_SETTINGS_KEY, LOCAL_PROVIDER_BASE_URL, LOCAL_PROVIDER_ID, LOCAL_PROVIDER_NAME, LOCAL_PROVIDER_PRESET,
} from '../../shared/types/local-models.types'

/** The local provider's entry: its id, type, preset and address are fixed, and it has no key. */
function localProviderEntry(stored: Partial<ProviderConfig> = {}): ProviderConfig {
  const { apiKeyStorage: _storage, apiKeyStatus: _status, credentialStorage: _credentials, ...kept } = stored
  return {
    ...kept,
    id: LOCAL_PROVIDER_ID,
    type: 'openai-compatible',
    preset: LOCAL_PROVIDER_PRESET,
    name: typeof stored.name === 'string' && stored.name.trim() ? stored.name.trim() : LOCAL_PROVIDER_NAME,
    baseUrl: LOCAL_PROVIDER_BASE_URL,
    apiKey: '',
    defaultModel: typeof stored.defaultModel === 'string' ? stored.defaultModel : '',
  }
}

/** The id an owner's own provider gets when it has the built-in one's. Always the same: a file that was not saved is read again. */
export const MOVED_PROVIDER_ID = `custom:${LOCAL_PROVIDER_ID}`

const hasLocalId = (entry: unknown): entry is ProviderConfig => (entry as ProviderConfig | null)?.id === LOCAL_PROVIDER_ID

/** The id alone is not enough: settings written by hand can use `local` for a server of the owner. */
const isLocal = (entry: unknown): entry is ProviderConfig =>
  hasLocalId(entry) && (entry.preset === LOCAL_PROVIDER_PRESET || entry.baseUrl === LOCAL_PROVIDER_BASE_URL)

/**
 * The providers list with the built-in local provider in it, once and last:
 * a reader that takes the first entry gets one the owner added. `current` is the list before a write: a write
 * without the entry keeps its name and model. Another provider with its id
 * gets a new one and stays as it is. Returns `value` itself when nothing changes.
 */
export function withBuiltInProvider(value: unknown, current?: unknown): unknown[] {
  const list: unknown[] = Array.isArray(value) ? value : []
  const stored = list.find(isLocal)
  const entry = localProviderEntry(stored ?? (Array.isArray(current) ? current.find(isLocal) : undefined))
  const ids = new Set(list.map(other => (other as ProviderConfig | null)?.id))
  const others = list.filter(other => !isLocal(other)).map((other) => {
    if (!hasLocalId(other)) return other
    let id = MOVED_PROVIDER_ID
    for (let n = 2; ids.has(id); n++) id = `${MOVED_PROVIDER_ID}-${n}`
    ids.add(id)
    return { ...other, id }
  })
  const unchanged = stored && list.length === others.length + 1 && list[others.length] === stored
    && JSON.stringify(sorted(entry)) === JSON.stringify(sorted(stored))
  return unchanged ? list : [...others, entry]
}

const sorted = (entry: ProviderConfig): [string, unknown][] => Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1))

/**
 * Puts the built-in provider in settings read from a file. An owner's own
 * provider with its id stays the default one when it was. Returns the keys
 * that changed.
 */
export function seedBuiltInProvider(data: Record<string, unknown>): string[] {
  const { providers } = data
  const list = withBuiltInProvider(providers)
  if (list === providers) return []
  const before: unknown[] = Array.isArray(providers) ? providers : []
  data.providers = list
  if (data.defaultProviderId !== LOCAL_PROVIDER_ID || before.some(isLocal) || !before.some(hasLocalId)) return ['providers']
  data.defaultProviderId = (list[before.findIndex(hasLocalId)] as ProviderConfig).id
  return ['providers', 'defaultProviderId']
}

/**
 * Keep the local provider's default model on a model that is installed:
 * unchanged while it is, else the first installed one, else none. While local
 * models are off it stays: nothing counts as installed then. The daemon
 * calls it at start and when the installed models change. Clients read from it
 * whether the provider can run (isProviderAvailable). Returns true on a change.
 */
export function syncLocalDefaultModel(
  store: { get(key: string): unknown; set(key: string, value: unknown): void },
  installed: readonly string[],
): boolean {
  if ((store.get(LOCAL_MODELS_SETTINGS_KEY) as { enabled?: unknown } | undefined)?.enabled === false) return false
  const providers = withBuiltInProvider(store.get('providers')) as ProviderConfig[]
  const local = providers.find(p => p.id === LOCAL_PROVIDER_ID)!
  if (local.defaultModel ? installed.includes(local.defaultModel) : installed.length === 0) return false
  store.set('providers', providers.map(p => (p === local ? { ...p, defaultModel: installed[0] ?? '' } : p)))
  return true
}
