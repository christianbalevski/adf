/**
 * Apply a global "default provider" to a CreateAgentOptions payload.
 *
 * Rule: if the caller did not specify a model provider (empty string or undefined),
 * fill it in from the configured default provider:
 *   - model.provider     = defaultProvider.id
 *   - model.model_id     = defaultProvider.defaultModel ?? ''  (left empty if not set)
 *   - providers (agent)  = adds an AdfProviderConfig copy of the default (sans secrets),
 *                          unless one with the same id is already present.
 *
 * If the caller already set a provider, or no default is configured, the options
 * are returned unchanged. The agent .adf stays self-contained because the default
 * provider's metadata (id/type/name/baseUrl/defaultModel/params/requestDelayMs)
 * is copied into agent.providers.
 */

import { pickDefaultProvider } from '../../shared/local-models/provider-availability'
import type { ProviderConfig } from '../../shared/types/ipc.types'
import type { AdfProviderConfig, AgentTemplate, CreateAgentOptions, ModelConfig } from '../../shared/types/adf-v02.types'

/**
 * Create options for a user-initiated creation from Studio (FILE_CREATE,
 * fleet-map founding). Applies the user's "Agent template" first, then the
 * app default provider — which, as before, wins only when the template leaves
 * `model.provider` empty. Agent-spawned children never go through here.
 */
export function buildStudioCreateOptions(
  name: string,
  template: AgentTemplate | undefined,
  defaultProvider: ProviderConfig | undefined
): CreateAgentOptions {
  const options: CreateAgentOptions = { name, template }
  // Surface the template's model so the provider fallback sees the chosen
  // provider; AdfDatabase.create merges the rest of the template itself.
  if (template?.model) options.model = { ...template.model } as Partial<ModelConfig>
  return applyDefaultProviderToOptions(options, defaultProvider)
}

/** Strip credential-style fields from an app-level ProviderConfig to produce an AdfProviderConfig copy. */
function toAdfProviderConfig(p: ProviderConfig): AdfProviderConfig {
  const adf: AdfProviderConfig = {
    id: p.id,
    type: p.type,
    name: p.name,
    baseUrl: p.baseUrl,
  }
  if (p.defaultModel) adf.defaultModel = p.defaultModel
  if (p.preset) adf.preset = p.preset
  if (p.params) adf.params = p.params
  if (typeof p.requestDelayMs === 'number') adf.requestDelayMs = p.requestDelayMs
  return adf
}

/**
 * The app-level default provider: the one marked default in settings, or the
 * first one that can run (pickDefaultProvider). Agents created without model
 * details inherit a working provider as long as one exists. `localModels`: the
 * settings value of that name.
 */
export function resolveDefaultProvider(
  providers: ProviderConfig[],
  defaultProviderId: string | undefined,
  localModels?: unknown,
): ProviderConfig | undefined {
  return pickDefaultProvider(providers, defaultProviderId, localModels)
}

export function applyDefaultProviderToOptions(
  options: CreateAgentOptions,
  defaultProvider: ProviderConfig | undefined
): CreateAgentOptions {
  if (!defaultProvider) return options

  const existingProvider = options.model?.provider
  if (existingProvider && existingProvider.length > 0) {
    // Caller already specified a provider — leave everything alone.
    return options
  }

  const adfCopy = toAdfProviderConfig(defaultProvider)
  const existingAgentProviders = options.providers ?? []
  const hasMatch = existingAgentProviders.some((p) => p.id === defaultProvider.id)

  return {
    ...options,
    model: {
      ...(options.model ?? {}),
      provider: defaultProvider.id,
      model_id: defaultProvider.defaultModel ?? '',
    },
    providers: hasMatch ? existingAgentProviders : [...existingAgentProviders, adfCopy],
  }
}
