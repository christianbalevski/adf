import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

/**
 * A getter that requires `id` on its first call, for a dependency that is slow
 * to load and not needed while ADF starts. Synchronous, and the same CommonJS
 * instance the rest of the main bundle gets (main is bundled CJS with deps
 * externalized). The npm CLI bundle cannot see through it: `id` must be one of
 * scripts/build-npm.mjs's RUNTIME_DEPS unless only Studio reaches it.
 */
export function lazyRequire<T>(id: string): () => T {
  let loaded: T | undefined
  return () => (loaded ??= nodeRequire(id) as T)
}
