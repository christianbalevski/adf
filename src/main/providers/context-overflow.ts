/**
 * A request does not fit the model's context. The executor compacts and sends
 * it again once, unless `compactable` is false: then the agent's instructions
 * and tools alone are too large.
 */
export class ContextOverflowError extends Error {
  constructor(message: string, readonly compactable = true) {
    super(message)
    this.name = 'ContextOverflowError'
  }
}

/** By name: toProviderError copies a provider's error into a new object. */
export function isContextOverflow(error: unknown): error is Error & { compactable?: boolean } {
  return error instanceof Error && error.name === 'ContextOverflowError'
}
