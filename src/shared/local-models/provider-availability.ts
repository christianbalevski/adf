import type { ProviderConfig } from '../types/ipc.types'
import { LOCAL_PROVIDER_ID } from '../types/local-models.types'

type ListedProvider = Pick<ProviderConfig, 'id' | 'defaultModel'>

/**
 * Whether a provider of the settings list can run an agent. Every provider
 * the owner added can. The built-in local one is always listed, so it counts
 * only when local models are on and a model is installed: the daemon keeps its
 * `defaultModel` set to an installed model, and empty without one
 * (syncLocalDefaultModel). `localModels` is the settings value of that name.
 */
export function isProviderAvailable(provider: ListedProvider, localModels: unknown): boolean {
  if (provider.id !== LOCAL_PROVIDER_ID) return true
  return (localModels as { enabled?: unknown } | null | undefined)?.enabled !== false && !!provider.defaultModel
}

/** The providers that count for "is there a provider yet", totals and pickers. */
export function availableProviders<P extends ListedProvider>(providers: readonly P[], localModels: unknown): P[] {
  return providers.filter(p => isProviderAvailable(p, localModels))
}

/**
 * The provider for a new agent that names none: the one marked default, else
 * the first the owner added, else the local one when it can run. A marked
 * local provider stays the default while it is off or has no model: requests
 * then fail with the reason, and never move to a hosted provider.
 */
export function pickDefaultProvider<P extends ListedProvider>(
  providers: readonly P[],
  defaultProviderId: string | undefined,
  localModels: unknown,
): P | undefined {
  const marked = defaultProviderId ? providers.find(p => p.id === defaultProviderId) : undefined
  if (marked) return marked
  const available = availableProviders(providers, localModels)
  return available.find(p => p.id !== LOCAL_PROVIDER_ID) ?? available[0]
}
