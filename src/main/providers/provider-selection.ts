import type { AgentConfig } from '../../shared/types/adf-v02.types'
import { MAIN_LOOP } from '../adf/derive-loop-config'
import type { ModelNotInEffect } from '../../shared/utils/model-not-in-effect'
import { cleanText } from '../../shared/utils/review-text'
import type { LLMProvider } from './provider.interface'

/** The fields of `model` that select a provider; the rest (temperature, ...) is read per request. */
const SELECTING_FIELDS: ReadonlyArray<keyof AgentConfig['model']> = ['provider', 'model_id', 'params']

/**
 * Whether a config edit changes which provider a running agent should use:
 * the selecting fields of `model`, or the agent's own entry for the selected
 * id (base URL, type, delay...). Hosts rebuild the provider when this is true,
 * so a corrected base URL takes effect without a reload.
 */
export function providerSelectionChanged(previous: AgentConfig, next: AgentConfig): boolean {
  const entry = (c: AgentConfig) => c.providers?.find(p => p.id === c.model.provider)
  return SELECTING_FIELDS.some(field => JSON.stringify(previous.model[field]) !== JSON.stringify(next.model[field])) ||
    JSON.stringify(entry(previous)) !== JSON.stringify(entry(next))
}

/** Whether a config path (`['model', 'params', '0']`) is `model` or one of its selecting fields. */
export function selectsProvider([root, field]: ReadonlyArray<string | number>): boolean {
  return root === 'model' && (field === undefined || (SELECTING_FIELDS as ReadonlyArray<string | number>).includes(field))
}

/** The provider id a config names is neither in the agent nor in the app's settings. Added again, a provider gets another id. */
export class ProviderNotFoundError extends Error {
  constructor(id: string) {
    super(`Provider "${id}" not found. Configure it in Settings → Providers.`)
  }
}

/** What the clients show when no provider could be built for `config.model` of `loop`. Requests still go to `current`; without it the loop does not run. */
export function modelNotInEffect(loop: string, config: AgentConfig, error: unknown, current?: LLMProvider | null): ModelNotInEffect {
  const { provider = '', model_id } = config.model
  const inUse = current ? { provider: current.providerId ?? current.name, model_id: current.modelId } : undefined
  const same = inUse?.provider === provider
  const name = config.providers?.find(p => p.id === provider)?.name || (error as { providerName?: string } | undefined)?.providerName ||
    (same && current?.name) || (provider.startsWith('custom:') ? '' : provider)
  const missing = error instanceof ProviderNotFoundError
  const reason = missing ? 'the provider does not exist' : (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').replace(/\.$/, '')
  const what = same && (!model_id || model_id === inUse?.model_id) ? 'changed model settings' : `saved model ${model_id || 'default'}${name && ` (${name})`}`
  return {
    loop,
    // Names and ids come from the agent file.
    text: cleanText(`The ${what}${loop === MAIN_LOOP ? '' : ` of loop ${loop}`} ${what.startsWith('saved') ? 'is' : 'are'} not in use: ${reason}. ` +
      (current ? `Requests still go to ${current.modelId} (${current.name}).` : 'The loop does not run.')),
    fix: missing ? 'provider' : 'retry',
    inUse,
  }
}
