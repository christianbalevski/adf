/**
 * TypeScript → JavaScript transpiler for lambda files.
 *
 * In-process type-strip only — no bundling, no module resolution, no type
 * checking. Cached by SHA-256 content hash.
 *
 * Primary: Node's built-in `module.stripTypeScriptTypes` (Node ≥ 22.13).
 *   - Sub-millisecond, native, zero dependencies.
 *   - `mode: 'transform'` so TS-specific runtime features (enums, namespaces,
 *     parameter properties) are compiled, not rejected.
 *
 * Fallback: sucrase `transform` with `transforms: ['typescript']`.
 *   - Used if the built-in throws on syntax it can't handle. Pure JS,
 *     in-process, no native binary; loaded on first use.
 *
 * Both run on the current thread; per-call work is microseconds-to-low-ms,
 * far cheaper than the IPC hop of esbuild's subprocess transform (which is
 * also why the previous subprocess-based implementation was vulnerable to
 * "service is no longer running: write EPIPE" after sleep/resume).
 */

import { createHash } from 'crypto'
import { stripTypeScriptTypes } from 'node:module'
import type { AdfWorkspace } from '../adf/adf-workspace'

const cache = new Map<string, string>()

// Note: Node emits a one-shot `ExperimentalWarning: stripTypeScriptTypes ...`
// to stderr on first use. Harmless and not visible to packaged-app users.

function sha256(source: string): string {
  return createHash('sha256').update(source).digest('hex')
}

// Neither gets the file path: the cached output serves every file with this
// content, and Node writes a `sourceUrl` into it as text.
function runNodeStrip(source: string): string {
  // `transform` mode compiles enums/namespaces/parameter-properties instead of
  // rejecting them (which `strip` mode would do).
  return stripTypeScriptTypes(source, {
    mode: 'transform',
    sourceMap: false,
  })
}

async function runSucrase(source: string): Promise<string> {
  const { transform } = await import('sucrase')
  const { code } = transform(source, {
    transforms: ['typescript'],
    // Lambdas are loaded via __require in the worker; keep ESM→CJS off so we
    // emit modern JS unchanged and match the previous esbuild output shape.
    disableESTransforms: true,
    keepUnusedImports: false,
  })
  return code
}

/**
 * Transpile a `.ts` source string to JavaScript.
 * Throws on syntax errors with file path context.
 */
export async function transpileTs(source: string, filePath: string): Promise<string> {
  const hash = sha256(source)
  const cached = cache.get(hash)
  if (cached !== undefined) return cached

  let code: string
  try {
    try {
      code = runNodeStrip(source)
    } catch (err: unknown) {
      // Node's strip is strict about a few edge cases sucrase tolerates
      // (e.g. some decorator/legacy-syntax combos). Fall back transparently.
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[ts-transpiler] node strip failed for "${filePath}", falling back to sucrase: ${msg}`)
      code = await runSucrase(source)
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Transpilation failed for "${filePath}": ${msg}`)
  }

  cache.set(hash, code)
  return code
}

export interface LambdaSource {
  /** The file as stored. */
  content: string
  /** JavaScript, ready for the sandbox. */
  code: string
  /** Whether the owner authorized this version of the file. */
  authorized: boolean
}

/**
 * Load a lambda file from the workspace, transpiling .ts files automatically.
 * Returns null if the file does not exist.
 *
 * The content and its authorization are read together, before any await: the
 * file can be rewritten and authorized while the caller waits, and the old
 * content must not run with the authorization of the new one. Run `code` with
 * this `authorized`; do not read the flag again.
 */
export async function loadLambdaSource(
  workspace: Pick<AdfWorkspace, 'readFile' | 'isFileAuthorized'>,
  filePath: string
): Promise<LambdaSource | null> {
  const content = workspace.readFile(filePath)
  if (content === null) return null
  const authorized = workspace.isFileAuthorized(filePath)
  const code = /\.tsx?$/.test(filePath) ? await transpileTs(content, filePath) : content
  return { content, code, authorized }
}
