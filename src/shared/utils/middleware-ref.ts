/** A middleware entry point must be a bare JS identifier. */
const FUNCTION_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/
/** A path in the agent's files: no quotes, backslashes, newlines or traversal. */
const FILE_PATH = /^[A-Za-z0-9_@./-]+$/

/** The parts of a middleware reference, "<path>:<functionName>", or null when it is not a valid one. */
export function parseMiddlewareRef(lambda: unknown): { filePath: string; fnName: string } | null {
  if (typeof lambda !== 'string') return null
  const colon = lambda.lastIndexOf(':')
  const filePath = lambda.slice(0, Math.max(colon, 0))
  const fnName = lambda.slice(colon + 1)
  return FUNCTION_NAME.test(fnName) && FILE_PATH.test(filePath) && !filePath.includes('..') ? { filePath, fnName } : null
}
