/** What a tool call carries in place of arguments that never parsed. */
interface UnparsedToolInput {
  _error: string
  _raw_arguments: string
}

/** Parse a tool call's argument JSON. Broken JSON becomes an UnparsedToolInput, which toolInputRefusal reports. */
export function parseToolInput(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch (err) {
    return {
      _error: `The arguments are not valid JSON (${String(err)}).`,
      _raw_arguments: json.slice(0, 200) + (json.length > 200 ? '...' : ''),
    } satisfies UnparsedToolInput
  }
}

function isUnparsed(input: unknown): input is UnparsedToolInput {
  const { _error, _raw_arguments } = (input ?? {}) as Partial<UnparsedToolInput>
  return typeof _error === 'string' && typeof _raw_arguments === 'string'
}

/**
 * Why a call cannot run because its arguments never fully arrived, if so.
 * `cutOff`: the response stopped at the output limit on this call. Empty
 * arguments then mean the limit hit before the first one.
 */
export function toolInputRefusal(name: string, input: unknown, cutOff: boolean): string | undefined {
  if (cutOff && (isUnparsed(input) || Object.keys(input ?? {}).length === 0)) {
    return `Tool "${name}" was not run: the response hit the output token limit before the arguments were complete. Send shorter content, or split it across several calls.`
  }
  return isUnparsed(input) ? `Tool "${name}" was not run. ${input._error}` : undefined
}
