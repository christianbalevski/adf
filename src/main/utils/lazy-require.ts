import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

/**
 * A getter that requires `id` on its first call, for a dependency that is slow
 * to load and not needed while ADF starts. Use it where the caller is sync, or
 * where a dynamic import() would load another copy of the package: Studio and
 * the daemon are bundled CJS, so import() of a dual package loads its ESM build
 * beside the CJS one the bundle requires, and a CJS package whose exports are
 * getters (electron-updater) shows no named exports to import(). An async
 * caller of a plain package uses import(), which the npm CLI bundle can follow.
 * It cannot follow this: `id` must be one of scripts/build-npm.mjs's
 * RUNTIME_DEPS (the build checks) unless only Studio reaches it.
 */
export function lazyRequire<T>(id: string): () => T {
  let loaded: T | undefined
  return () => (loaded ??= nodeRequire(id) as T)
}
