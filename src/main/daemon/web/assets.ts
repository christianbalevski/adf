import { existsSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

/** Names Windows opens as a device whatever folder they are in, with or without an extension. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(?:\.|$)/i

/**
 * Whether a requested path names a file below the web root. Decided on the
 * text alone, before any file system call: on Windows, resolving an absolute,
 * drive, UNC or device path can reach another machine.
 */
export function isWebAssetPath(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/[\\:\x00-\x1f]/.test(path)) return false
  return path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !DEVICE_NAME.test(segment))
}

/** Locate built assets in source checkouts, Electron bundles and npm installs. */
export function findWebRoot(explicit?: string, moduleDirectory = __dirname, cwd = process.cwd()): string | null {
  if (explicit || process.env.ADF_WEB_ROOT) return resolve(explicit ?? process.env.ADF_WEB_ROOT!)
  const candidates: string[] = []
  let parent = moduleDirectory
  for (let i = 0; i < 6; i++) {
    // src/web/index.html is Vite's input, not a deployable build. In source
    // mode resolve this checkout's output, even when launched from another cwd.
    candidates.push(basename(parent) === 'src'
      ? resolve(parent, '../out/web')
      : resolve(parent, 'web'))
    parent = dirname(parent)
  }
  candidates.push(resolve(cwd, 'out/web'))
  return candidates.find(path => existsSync(resolve(path, 'index.html'))) ?? null
}
