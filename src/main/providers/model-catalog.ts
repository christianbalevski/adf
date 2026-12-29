import type { ProviderConfig } from '../../shared/types/ipc.types'
import type { ProviderModelCatalog } from '../../shared/types/provider.types'
import { getLocalModelsGateway } from '../local-models/contract'
import { isLocalModelsEntry } from './provider-factory'
import { anthropicCapabilityLevels, claudeLevels, grokLevels, levelsFor, localLevels, openRouterLevels, type OpenRouterModelEntry } from './reasoning-levels'

/** The provider fields model listing reads. Callers resolve the config (app settings or the agent's own copy). */
export interface ModelListProviderConfig {
  id?: string
  type: string
  baseUrl?: string
  apiKey?: string
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * A provider's models, with each model's reasoning levels where they are
 * known (GET /runtime/models).
 * `refresh` skips a cached list (Claude Code, ChatGPT).
 */
export async function listProviderModelCatalog(cfg: ModelListProviderConfig, opts: { refresh?: boolean } = {}): Promise<ProviderModelCatalog> {
  switch (cfg.type) {
    case 'chatgpt-subscription': {
      const [{ listChatgptSubscriptionModels }, { getChatGptAuthManager }] = await Promise.all([
        import('./chatgpt-subscription'),
        import('./chatgpt-subscription/auth-manager'),
      ])
      return listChatgptSubscriptionModels(getChatGptAuthManager(), { refresh: opts.refresh })
    }
    case 'grok-subscription': {
      const [{ listGrokSubscriptionModels }, { getGrokAuthManager }] = await Promise.all([
        import('./grok-subscription'),
        import('./grok-subscription/auth-manager'),
      ])
      const models = await listGrokSubscriptionModels(getGrokAuthManager())
      return withReasoning({ models }, levelsFor(models, grokLevels))
    }
    case 'claude-subscription': {
      const { listClaudeSubscriptionModels } = await import('./claude-subscription')
      const list = await listClaudeSubscriptionModels({ refresh: opts.refresh })
      // Claude Code's own levels win; the table covers models it gave none for.
      return withReasoning(list, { ...levelsFor(list.models, claudeLevels), ...list.reasoning })
    }
    case 'anthropic':
      return listAnthropic(cfg.apiKey)
    default:
      if (isLocalModelsEntry(cfg as ProviderConfig)) return listLocal()
      // openai, openai-compatible, openrouter: Bearer auth and /models.
      return listOpenAiStyle(cfg)
  }
}

function withReasoning(list: ProviderModelCatalog, reasoning: ProviderModelCatalog['reasoning']): ProviderModelCatalog {
  return reasoning && Object.keys(reasoning).length > 0 ? { ...list, reasoning } : list
}

/** The installed local models. Does not start the engine. */
async function listLocal(): Promise<ProviderModelCatalog> {
  try {
    const models = await getLocalModelsGateway()?.installedModels() ?? []
    if (models.length === 0) return { models, error: 'No local model is ready. Turn on Local models and download one.' }
    return withReasoning({ models }, levelsFor(models, localLevels))
  } catch (err) {
    return { models: [], error: errorText(err) }
  }
}

async function listAnthropic(apiKey?: string): Promise<ProviderModelCatalog> {
  if (!apiKey) return { models: [], error: 'Anthropic API key not configured.' }
  try {
    const response = await fetch('https://api.anthropic.com/v1/models', {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return { models: [], error: `Anthropic API returned ${response.status}` }
    const json = await response.json() as { data?: { id: string; type?: string; capabilities?: unknown }[] }
    const entries = (json.data ?? []).filter((m) => !m.type || m.type === 'model')
    const byId = new Map(entries.map((m) => [m.id, m]))
    const models = entries.map((m) => m.id)
    // The model's own capabilities when the API reports them, else the Claude table.
    return withReasoning({ models }, levelsFor(models, (id) => anthropicCapabilityLevels(byId.get(id)?.capabilities) ?? claudeLevels(id)))
  } catch (err) {
    return { models: [], error: errorText(err) }
  }
}

async function listOpenAiStyle(cfg: ModelListProviderConfig): Promise<ProviderModelCatalog> {
  const baseUrl = cfg.type === 'openai'
    ? 'https://api.openai.com/v1'
    : cfg.type === 'openrouter'
      ? (cfg.baseUrl || 'https://openrouter.ai/api/v1')
      : cfg.baseUrl
  if (!baseUrl) return { models: [], error: 'Provider baseUrl is not configured.' }
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, { headers, signal: AbortSignal.timeout(5000) })
    if (!response.ok) return { models: [], error: `Server returned ${response.status}` }
    const json = await response.json() as { data?: OpenRouterModelEntry[] }
    const entries = json.data ?? []
    const models = entries.map((m) => m.id)
    if (cfg.type !== 'openrouter') return { models }
    const byId = new Map(entries.map((m) => [m.id, m]))
    return withReasoning({ models }, levelsFor(models, (id) => openRouterLevels(byId.get(id)!)))
  } catch (err) {
    return { models: [], error: errorText(err) }
  }
}
