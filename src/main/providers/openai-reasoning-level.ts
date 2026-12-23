import { applyProviderBodyParams } from './provider-body-params'

/*
 * The stored reasoning level, sent to OpenAI-style endpoints as stored.
 *
 * @ai-sdk/openai drops any `reasoningEffort` missing from its own per-model
 * table (with only a warning), so a model's newer levels never reach the body.
 * AiSdkProvider puts the level on a private per-call header instead; the AI SDK
 * hands call headers to the custom fetch verbatim (and again on each retry), so
 * the level is bound to its own request with no shared state. The fetch wrapper
 * deletes the header and writes the level into `body.reasoning.effort`. Every
 * provider built with reasoningStyle 'openai' must strip it in its fetch.
 * createRequestFetch is also the raw-params fetch for the other providers;
 * with no header present it only applies the user's params.
 */

/** Private per-call header. Deleted in the fetch wrapper; never sent. */
export const REASONING_LEVEL_HEADER = 'x-adf-reasoning-level'

/** Call headers carrying `level` (encoded: header values are ASCII only). */
export function reasoningLevelHeaders(level: string): Record<string, string> {
  return { [REASONING_LEVEL_HEADER]: encodeURIComponent(level) }
}

/** Delete the private header from `headers` and return the level it carried. */
export function takeReasoningLevel(headers: Headers): string | undefined {
  const value = headers.get(REASONING_LEVEL_HEADER)
  if (value === null) return undefined
  headers.delete(REASONING_LEVEL_HEADER)
  try {
    return decodeURIComponent(value) || undefined
  } catch {
    return value || undefined
  }
}

/** Write `level` as `body.reasoning.effort`, keeping the other reasoning fields (summary). */
export function writeReasoningLevel(body: Record<string, unknown>, level: string): void {
  const reasoning = body.reasoning && typeof body.reasoning === 'object' ? body.reasoning as Record<string, unknown> : {}
  body.reasoning = { ...reasoning, effort: level }
}

/**
 * Request fetch: writes the call's stored level (if any), then the user's raw
 * params (which win; null removes a key). Stateless, so a pooled provider can share it.
 */
export function createRequestFetch(extraParams?: Record<string, unknown>): typeof globalThis.fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    const level = takeReasoningLevel(headers)
    if (level === undefined && !extraParams) return globalThis.fetch(input, init)
    let body = init?.body
    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>
        if (level !== undefined) writeReasoningLevel(parsed, level)
        if (extraParams) applyProviderBodyParams(parsed, extraParams)
        body = JSON.stringify(parsed)
      } catch {
        // Not JSON: pass through unchanged
      }
    }
    return globalThis.fetch(input, { ...init, headers, body })
  }
}
