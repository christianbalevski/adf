import type { ProviderCatalogEntry } from '../../../shared/constants/provider-catalog'
import { LOCAL_PROVIDER_ID } from '../../../shared/types/local-models.types'

/** The built-in local provider: always in the list, so its being there says nothing about setup. */
export function isLocalProvider(provider: { id: string } | null | undefined): boolean {
  return provider?.id === LOCAL_PROVIDER_ID
}

/** The providers the owner added. */
export function addedProviders<P extends { id: string }>(providers: readonly P[]): P[] {
  return providers.filter((p) => !isLocalProvider(p))
}

/**
 * The default to keep: `id` while that provider is listed, else the first one
 * the owner added. The local provider is the default only when the owner
 * chose it; without any default it still serves new agents once it has a
 * model (pickDefaultProvider).
 */
export function settledDefaultId(providers: readonly { id: string }[], id: string | null | undefined): string | undefined {
  if (id && providers.some((p) => p.id === id)) return id
  return addedProviders(providers)[0]?.id
}

/** The mark of a provider's catalog entry (BrandMark); the built-in one has its own glyph. */
export function providerIcon(entry: Pick<ProviderCatalogEntry, 'key' | 'iconKey' | 'builtIn'> | undefined): string | undefined {
  return entry?.iconKey ?? (entry?.builtIn ? entry.key : undefined)
}
