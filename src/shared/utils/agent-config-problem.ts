/**
 * What an owner reads about an agent whose stored config ADF cannot use, and
 * the check of the part of it that the provider screens show.
 */

import type { ProviderCredentialFileInfo } from '../types/ipc.types'

export const CONFIG_UNREADABLE_TEXT = "This agent's config can't be read."
export const PROVIDER_COPY_UNREADABLE_TEXT = "ADF can't show this agent's settings for the provider: one of them has the wrong type."

export interface ProviderParam { key: string; value: string }

const isParam = (value: unknown): value is ProviderParam =>
  typeof (value as ProviderParam | null)?.key === 'string' && typeof (value as ProviderParam).value === 'string'

/** The usable request parameters of a provider entry. */
export function usableParams(params: unknown): ProviderParam[] {
  return Array.isArray(params) ? params.filter(isParam) : []
}

/** An agent's copy of a provider as the provider screens get it: its values, or the reason there are none. */
export function readProviderCopy(entry: unknown): Pick<ProviderCredentialFileInfo, 'providerConfig' | 'problem'> {
  if (!entry) return {}
  const { defaultModel, params, requestDelayMs } = entry as Record<string, unknown>
  const usable = (defaultModel == null || typeof defaultModel === 'string')
    && (params == null || (Array.isArray(params) && params.every(isParam)))
    && (requestDelayMs == null || typeof requestDelayMs === 'number')
  if (!usable) return { problem: PROVIDER_COPY_UNREADABLE_TEXT }
  return { providerConfig: { defaultModel, params, requestDelayMs } as ProviderCredentialFileInfo['providerConfig'] }
}
