import type { ReasoningLevels } from '../../../shared/types/provider.types'
import type { PersistentMessages } from './persistent'

// ChatGPT subscription users hit this backend, NOT api.openai.com
export const CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex'

// The backend filters the model catalog by client version, even for manually
// entered IDs. Verify a Responses call when adding models: gpt-6.3-astra gave
// 400 model_not_in_accessible_catalog at 0.169.0 and succeeded at 0.177.1.
export const CODEX_CLIENT_VERSION = '0.177.1'

/** Codex's own `/models` URL (codex-rs/codex-api/src/endpoint/models.rs). */
export const CODEX_MODELS_URL = `${CODEX_BASE_URL}/models?client_version=${CODEX_CLIENT_VERSION}`

/** Codex gives the catalog refresh 5 s (MODELS_REFRESH_TIMEOUT). */
const FETCH_TIMEOUT_MS = 5_000
const TTL_MS = 10 * 60_000
/** A failed fetch is retried sooner, so signing in shows the live list quickly. */
const FAILURE_TTL_MS = 30_000

/** `ultra` is a Codex client alias, resolved before sending; it never goes on the wire. */
const CLIENT_ONLY_LEVELS = new Set(['ultra'])

export interface CatalogAuth {
  getRequestAuth: () => Promise<{ accessToken: string; accountId?: string }>
}

export interface CodexCatalog {
  /** Picker models (visibility "list"), in the backend's priority order. */
  models: string[]
  /** Every model's levels, hidden ones included, so a typed id still gets them. */
  reasoning: Record<string, ReasoningLevels>
  /** Persistent-mode text, for the models whose entry carries any. */
  persistent: Record<string, PersistentMessages>
}

/** The headers Codex sends to its backend, shared by model requests and the catalog. */
export function codexHeaders(auth: { accessToken: string; accountId?: string }): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    ...(auth.accountId ? { 'ChatGPT-Account-ID': auth.accountId } : {}),
    originator: 'codex_cli_rs',
    version: CODEX_CLIENT_VERSION,
  }
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined

function persistentMessages(model: Record<string, unknown>): PersistentMessages | undefined {
  const messages = record(model.model_messages)
  if (!messages) return undefined
  const out: PersistentMessages = {}
  const instructions = str(messages.persistent_instructions)
  if (instructions?.trim()) out.instructions = instructions
  const budget = record(messages.persistent_turn_budget)
  const budgetInstructions = str(budget?.instructions)
  const deadlineTemplate = str(budget?.deadline_template)
  if (budget && budgetInstructions !== undefined && deadlineTemplate !== undefined && typeof budget.budget_seconds === 'number') {
    const refresh = budget.refresh_interval_seconds
    out.turnBudget = {
      instructions: budgetInstructions,
      deadlineTemplate,
      budgetSeconds: budget.budget_seconds,
      ...(typeof refresh === 'number' && refresh > 0 ? { refreshIntervalSeconds: refresh } : {}),
    }
  }
  return out.instructions !== undefined || out.turnBudget ? out : undefined
}

/** Read a `/models` response (`{ models: ModelInfo[] }`, codex-rs/protocol/src/openai_models.rs). */
export function parseCodexCatalog(json: unknown): CodexCatalog {
  const list = record(json)?.models
  if (!Array.isArray(list)) throw new Error('response has no models array')
  const listed: Array<{ slug: string; priority: number }> = []
  const reasoning: Record<string, ReasoningLevels> = {}
  const persistent: Record<string, PersistentMessages> = {}
  for (const item of list) {
    const model = record(item)
    const slug = str(model?.slug)?.trim()
    if (!model || !slug) continue
    if (model.visibility === undefined || model.visibility === 'list') {
      listed.push({ slug, priority: typeof model.priority === 'number' ? model.priority : 0 })
    }
    const levels = (Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [])
      .map(preset => str(record(preset)?.effort))
      .filter((effort): effort is string => !!effort && !CLIENT_ONLY_LEVELS.has(effort))
    if (levels.length > 0) {
      const fallback = str(model.default_reasoning_level)
      reasoning[slug] = { levels, ...(fallback && levels.includes(fallback) ? { default: fallback } : {}) }
    }
    const messages = persistentMessages(model)
    if (messages) persistent[slug] = messages
  }
  // Stable sort: equal priorities keep the backend's order.
  listed.sort((a, b) => a.priority - b.priority)
  return { models: [...new Set(listed.map(m => m.slug))], reasoning, persistent }
}

export async function fetchCodexCatalog(auth: CatalogAuth, fetchImpl: typeof fetch = fetch): Promise<CodexCatalog> {
  const response = await fetchImpl(CODEX_MODELS_URL, {
    headers: { ...codexHeaders(await auth.getRequestAuth()), Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return parseCodexCatalog(await response.json())
}

let cached: { at: number; ttl: number; value: Promise<CodexCatalog> } | null = null

/** The live catalog, shared by the model picker and persistent mode. Rejects when it can't be read. */
export function getCodexCatalog(auth: CatalogAuth, opts?: { refresh?: boolean; fetchImpl?: typeof fetch }): Promise<CodexCatalog> {
  if (!opts?.refresh && cached && Date.now() - cached.at < cached.ttl) return cached.value
  const entry = { at: Date.now(), ttl: TTL_MS, value: fetchCodexCatalog(auth, opts?.fetchImpl) }
  cached = entry
  entry.value.catch((err: unknown) => {
    entry.ttl = FAILURE_TTL_MS
    console.warn(`[ChatGPT Subscription] Model catalog unavailable (${CODEX_MODELS_URL}): ${err instanceof Error ? err.message : String(err)}`)
  })
  return entry.value
}

/** Tests only. */
export function resetCodexCatalogCache(): void {
  cached = null
}
