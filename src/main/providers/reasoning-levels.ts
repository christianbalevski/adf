import type { ReasoningLevels } from '../../shared/types/provider.types'
import { KNOWN_REASONING_LEVELS } from '../../shared/constants/reasoning-levels'

/*
 * Per-model reasoning levels for the Reasoning picker. Read from what the
 * provider reports where it reports them (OpenRouter `reasoning`, Anthropic
 * `capabilities`), else a small table for known model families. This only
 * feeds pickers: the runtime never checks a stored level against it, and a
 * model missing here means "unknown, any level may be typed".
 */

/** One entry of OpenRouter's GET /models (only the fields read here). */
export interface OpenRouterModelEntry {
  id: string
  reasoning?: {
    /** Highest first. null = every gateway level; absent = no effort selection. */
    supported_efforts?: string[] | null
    default_effort?: string
    supports_max_tokens?: boolean
    mandatory?: boolean
  }
}

/**
 * Levels from OpenRouter's per-model `reasoning` object
 * (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens).
 * Undefined when the model does not list effort levels.
 */
export function openRouterLevels(entry: OpenRouterModelEntry): ReasoningLevels | undefined {
  const r = entry.reasoning
  if (!r || r.supported_efforts === undefined) return undefined
  let levels = r.supported_efforts === null ? [...KNOWN_REASONING_LEVELS] : [...r.supported_efforts].reverse()
  // A mandatory-reasoning model rejects effort "none".
  if (r.mandatory) levels = levels.filter((l) => l !== 'none')
  return {
    levels,
    ...(r.default_effort && levels.includes(r.default_effort) ? { default: r.default_effort } : {}),
    ...(r.supports_max_tokens ? { budget: true } : {}),
  }
}

/** Every effort level Anthropic and Claude Code take. */
export const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

type Supported = { supported?: boolean }

/**
 * Levels from an Anthropic /v1/models entry's `capabilities` tree:
 * `effort.<level>.supported`, and `thinking.types.enabled.supported` for a
 * token budget. Undefined when the entry carries no capabilities.
 */
export function anthropicCapabilityLevels(capabilities: unknown): ReasoningLevels | undefined {
  if (!capabilities || typeof capabilities !== 'object') return undefined
  const caps = capabilities as { effort?: Supported & Record<string, unknown>; thinking?: Supported & { types?: { enabled?: Supported } } }
  if (!caps.effort && !caps.thinking) return undefined
  const effort = caps.effort ?? {}
  const supported = (key: string) => (effort[key] as Supported | undefined)?.supported === true
  // Only the levels the AI SDK's Anthropic connector can send (it checks a closed set).
  const levels = effort.supported === false ? [] : ANTHROPIC_EFFORTS.filter(supported)
  const budget = caps.thinking?.types?.enabled?.supported === true
  if (levels.length === 0 && !budget) return undefined
  return { levels, ...(budget ? { budget: true } : {}) }
}

/** Family and version (e.g. 4.6) of a current-style Claude model id; undefined otherwise. */
function claudeVersion(modelId: string): { family: string; version: number } | undefined {
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?=-|\[|$)/.exec(modelId)
  if (!m) return undefined
  return { family: m[1], version: Number(m[2]) + Number(m[3] ?? 0) / 10 }
}

/** Adaptive thinking exists from Claude 4.6; ids this can't place are assumed current. */
export function takesAdaptiveThinking(modelId: string): boolean {
  const parsed = claudeVersion(modelId)
  return !parsed || parsed.version >= 4.6
}

/**
 * Claude model ids by family and version, for the subscription (Claude Code)
 * and for Anthropic entries without capabilities. Effort: Opus 4.5 low–high,
 * 4.6 adds max, 4.7 and every 5.x model take low–max with xhigh. A token
 * budget is taken through 4.6 and refused from 4.7 on. Older-style ids
 * (claude-3-…) are undefined: unknown, any level may be typed.
 */
export function claudeLevels(modelId: string): ReasoningLevels | undefined {
  const parsed = claudeVersion(modelId)
  if (!parsed) return undefined
  const { family, version } = parsed
  if (version >= 4.7) return { levels: [...ANTHROPIC_EFFORTS] }
  if (version >= 4.6) return { levels: ['low', 'medium', 'high', 'max'], budget: true }
  if (version >= 4.5 && family === 'opus') return { levels: ['low', 'medium', 'high'], budget: true }
  // Claude 4.0–4.5 without effort: a token budget only.
  return { levels: [], budget: true }
}

/**
 * Grok levels, per model: only some Grok models take reasoning_effort, and
 * their ranges differ. Models not listed here: undefined (unknown).
 */
const GROK_LEVELS: Record<string, string[]> = {
  'grok-4.3': ['none', 'low', 'medium', 'high'],
  'grok-4.5': ['low', 'medium', 'high'],
}

export function grokLevels(modelId: string): ReasoningLevels | undefined {
  const levels = GROK_LEVELS[modelId]
  return levels ? { levels } : undefined
}

/**
 * Local models. Most chat templates only turn thinking on or off, and the
 * engine can limit it to a token budget. gpt-oss also has levels.
 */
export function localLevels(modelId: string): ReasoningLevels {
  return { levels: /gpt-oss/i.test(modelId) ? ['low', 'medium', 'high'] : [], budget: true }
}

/** Levels for each model the function knows, keyed by id. */
export function levelsFor(models: string[], lookup: (id: string) => ReasoningLevels | undefined): Record<string, ReasoningLevels> {
  const out: Record<string, ReasoningLevels> = {}
  for (const id of models) {
    const levels = lookup(id)
    if (levels) out[id] = levels
  }
  return out
}
