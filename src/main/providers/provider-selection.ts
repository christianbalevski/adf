import type { AgentConfig } from '../../shared/types/adf-v02.types'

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
