import type { ReasoningLevels } from '../../shared/types/provider.types'

/*
 * Per-model reasoning levels for the Reasoning picker. Read from what the
 * provider reports where it reports them (OpenRouter `reasoning`, Anthropic
 * `capabilities`), else a small table for known model families. This only
 * feeds pickers: the runtime never checks a stored level against it, and a
 * model missing here means "unknown, any level may be typed".
 */

/** OpenRouter's gateway effort scale, lowest to highest. */
export const OPENROUTER_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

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
  let levels = r.supported_efforts === null ? [...OPENROUTER_EFFORTS] : [...r.supported_efforts].reverse()
  // A mandatory-reasoning model rejects effort "none".
  if (r.mandatory) levels = levels.filter((l) => l !== 'none')
  return {
    levels,
    ...(r.default_effort && levels.includes(r.default_effort) ? { default: r.default_effort } : {}),
    ...(r.supports_max_tokens ? { budget: true } : {}),
  }
}

const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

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
  const extra = Object.keys(effort).filter((k) => k !== 'supported' && !ANTHROPIC_EFFORTS.includes(k) && supported(k))
  const levels = effort.supported === false ? [] : [...ANTHROPIC_EFFORTS.filter(supported), ...extra]
  const budget = caps.thinking?.types?.enabled?.supported === true
  if (levels.length === 0 && !budget) return undefined
  return { levels, ...(budget ? { budget: true } : {}) }
}

/**
 * Claude model ids by family and version, for the subscription (Claude Code)
 * and for Anthropic entries without capabilities. Effort: Opus 4.5 low–high,
 * 4.6 adds max, 4.7 and every 5.x model take low–max with xhigh. A token
 * budget is taken through 4.6 and refused from 4.7 on. Older-style ids
 * (claude-3-…) are undefined: unknown, any level may be typed.
 */
export function claudeLevels(modelId: string): ReasoningLevels | undefined {
  const m = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?=-|\[|$)/.exec(modelId)
  if (!m) return undefined
  const [, family, majorText, minorText] = m
  const version = Number(majorText) + Number(minorText ?? 0) / 10
  if (version >= 4.7) return { levels: [...ANTHROPIC_EFFORTS] }
  if (version >= 4.6) return { levels: ['low', 'medium', 'high', 'max'], budget: true }
  if (version >= 4.5 && family === 'opus') return { levels: ['low', 'medium', 'high'], budget: true }
  // Claude 4.0–4.5 without effort: a token budget only.
  return { levels: [], budget: true }
}

/**
 * Grok models over the subscription take reasoning_effort none/low/medium/high
 * (the range the xai reasoning style clamps to). Non-reasoning variants: undefined.
 */
export function grokLevels(modelId: string): ReasoningLevels | undefined {
  if (!modelId.startsWith('grok-') || modelId.includes('non-reasoning')) return undefined
  return { levels: ['none', 'low', 'medium', 'high'] }
}

/** Levels for each model the function knows, keyed by id; undefined when none are known. */
export function levelsFor(models: string[], lookup: (id: string) => ReasoningLevels | undefined): Record<string, ReasoningLevels> | undefined {
  const out: Record<string, ReasoningLevels> = {}
  for (const id of models) {
    const levels = lookup(id)
    if (levels) out[id] = levels
  }
  return Object.keys(out).length > 0 ? out : undefined
}
