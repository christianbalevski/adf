import type { ProviderConfig, ProviderKeyStatus } from '../../../shared/types/ipc.types'
import { catalogEntryForProvider, isSubscriptionType, type ProviderCatalogEntry } from '../../../shared/constants/provider-catalog'
import type { ProviderShownStatus, ProviderTestStatus } from './provider-status'

type KeyFields = Pick<ProviderConfig, 'type' | 'preset' | 'apiKey' | 'apiKeyStatus' | 'credentialStorage'>

/**
 * Why the provider's stored key is not there, as the daemon says; null when
 * it is, none is stored, one was entered just now, or an older daemon does
 * not say.
 */
export function storedKeyProblem(provider: KeyFields): ProviderKeyStatus | null {
  if (isSubscriptionType(provider.type) || provider.credentialStorage === 'agent') return null
  if ((provider.apiKey ?? '').trim()) return null
  return provider.apiKeyStatus ?? null
}

/**
 * storedKeyProblem, when it keeps the provider from being used. A local
 * server that needs no key still runs without its stored one, unless its
 * test failed.
 */
export function keyProblem(provider: KeyFields, status: ProviderTestStatus | undefined): ProviderKeyStatus | null {
  const problem = storedKeyProblem(provider)
  if (problem && catalogEntryForProvider(provider)?.keyOptional && status !== 'failed') return null
  return problem
}

/** The status to show for a provider: a key problem goes before a test result, which ran without the key. */
export function shownStatus(provider: KeyFields, status: ProviderTestStatus | undefined): ProviderShownStatus | undefined {
  const problem = status === 'testing' ? null : keyProblem(provider, status)
  if (!problem) return status
  return problem === 'missing' ? 'key-missing' : 'key-unavailable'
}

/** What is wrong with the stored key and what to do. */
export function keyProblemText(problem: ProviderKeyStatus): string {
  return problem === 'missing'
    ? 'The stored API key is missing. Enter the key again.'
    : "The stored API key can't be read. Unlock the keychain on the server, then test the provider."
}

/**
 * The provider form has a credential: a signed-in subscription, a key, a
 * local server that needs none, or a keyless endpoint whose test passed.
 */
export function hasCredential(
  provider: KeyFields,
  status: ProviderTestStatus | undefined,
  signedIn: boolean,
): boolean {
  if (isSubscriptionType(provider.type)) return signedIn
  if ((provider.apiKey ?? '').trim()) return true
  if (keyProblem(provider, status)) return false
  if (catalogEntryForProvider(provider)?.keyOptional) return true
  return status === 'ok'
}

/**
 * A new agent can start on this provider: it has a default model, and
 * nothing says it lacks a credential. A row whose test is still out counts
 * as ready when it has a key (or needs none), so the home card does not
 * flicker while tests run.
 */
export function providerReady(provider: ProviderConfig, status: ProviderTestStatus | undefined): boolean {
  if (!(provider.defaultModel ?? '').trim()) return false
  if (status === 'unconfigured') return false
  if (isSubscriptionType(provider.type)) return true
  if (keyProblem(provider, status)) return false
  // 'failed' / 'offline': main had a credential to try; the endpoint refused it or did not answer.
  return hasCredential(provider, status, false) || status === 'failed' || status === 'offline'
}

/**
 * The model to preselect from a fetched list: the catalog's example model
 * ("e.g. gpt-4o, o3-mini" → gpt-4o), exactly or as a prefix of a dated id,
 * else the first in the list.
 */
export function recommendedModel(entry: Pick<ProviderCatalogEntry, 'modelPlaceholder'> | undefined, models: readonly string[]): string | undefined {
  if (models.length === 0) return undefined
  const hint = entry?.modelPlaceholder?.match(/^e\.g\.\s*([^,\s]+)/i)?.[1]
  if (hint) {
    if (models.includes(hint)) return hint
    const dated = models.find((m) => m.startsWith(`${hint}-`))
    if (dated) return dated
  }
  return models[0]
}
