import type { ToolResult } from '../../shared/types/tool.types'

const values = new WeakMap<ToolResult, object>()

/**
 * A successful result whose content is `value` as JSON, serialized on first
 * read. In-process callers take `value` back with jsonResultValue() and skip
 * the stringify/parse round trip, which costs tens of ms for a large file.
 */
export function jsonResult(value: object): ToolResult {
  let json: string | undefined
  const result: ToolResult = {
    isError: false,
    get content() { return (json ??= JSON.stringify(value)) },
    set content(text) {
      json = text
      values.delete(result)
    },
  }
  values.set(result, value)
  return result
}

/** The value a jsonResult() serializes, or undefined for any other result. */
export function jsonResultValue(result: ToolResult): unknown {
  return values.get(result)
}
