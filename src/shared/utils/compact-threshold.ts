import { DEFAULT_COMPACT_THRESHOLD } from './context-breakdown'

/** Share of the model's context a loop may fill before it compacts. */
const CONTEXT_SHARE = 0.75
/** Room a threshold the owner set must leave for the next reply and tool results. */
const REPLY_RESERVE = 16_384
/** Share of the room beside the instructions and tools that history may fill, when those take most of the context. */
const HISTORY_SHARE = 0.6

export interface EffectiveCompactThreshold {
  value: number
  /** Tokens one request to the model can use, when known. */
  contextLimit?: number
  /** The threshold the owner set, when the model's context lowers it. */
  loweredFrom?: number
}

/**
 * The point a loop compacts at, given the threshold set for it (undefined:
 * none), the model's context limit (undefined: not known, nothing changes)
 * and the tokens every request carries (`fixed`: instructions and tools).
 * Compaction cannot shrink the fixed part, so the point always leaves room
 * for history above it: else the loop would compact at every step.
 */
export function effectiveCompactThreshold(set: number | null | undefined, contextLimit: number | undefined, fixed = 0): EffectiveCompactThreshold {
  if (!contextLimit || contextLimit <= 0) return { value: set ?? DEFAULT_COMPACT_THRESHOLD }
  const share = Math.max(
    Math.floor(contextLimit * CONTEXT_SHARE),
    Math.floor(fixed + Math.max(0, contextLimit - fixed) * HISTORY_SHARE),
  )
  if (set == null) return { value: Math.min(DEFAULT_COMPACT_THRESHOLD, share), contextLimit }
  const ceiling = Math.max(share, contextLimit - REPLY_RESERVE)
  return set > ceiling ? { value: ceiling, contextLimit, loweredFrom: set } : { value: set, contextLimit }
}
