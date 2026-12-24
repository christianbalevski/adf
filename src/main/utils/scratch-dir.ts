import { createHash } from 'crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { readdir, rm } from 'node:fs/promises'
import { basename, join } from 'path'
import { getTempPath } from './user-data-path'

const SCRATCH_PREFIX = 'adf-scratch'

/**
 * Per-process scratch root.  Scoped by PID so that concurrent Studio
 * instances (multi-instance via ADF_INSTANCE) don't nuke each other's
 * directories on startup.
 */
export function scratchRootPath(): string {
  return join(getTempPath(), `${SCRATCH_PREFIX}-${process.pid}`)
}

export function scratchDirForAgent(filePath: string): string {
  const name = basename(filePath, '.adf')
  const hash = createHash('md5').update(filePath).digest('hex').slice(0, 6)
  return join(scratchRootPath(), `${name}-${hash}`)
}

export function createScratchDir(filePath: string): string {
  const dir = scratchDirForAgent(filePath)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** What npx, uvx and the like read or run from their working folder. Each could replace the approved package. */
const REPLACES_PROGRAM = new RegExp(`^(?:${[
  'package\\.json', 'package-lock\\.json', 'npm-shrinkwrap\\.json', '\\.npmrc', '\\.yarnrc.*', '\\.pnpmfile\\.\\w+', 'pnpm-workspace\\.yaml', 'node_modules',
  'uv\\.toml', 'pyproject\\.toml', '\\.python-versions?', '\\.venv', 'bunfig\\.toml',
  // Windows looks for a program here first.
  '(?:npx|npm|pnpm|pnpx|yarn|bunx?|uvx?|pipx|node|python\\w*|cmd)\\.(?:exe|com|cmd|bat)',
].join('|')})$`, 'i')

/**
 * The working folder for a start of such a server: `dir` from its last start,
 * or a new one. The server's own files stay; what could replace its program
 * is removed. The empty package.json ends npm's search in the folders above.
 * A link in its place is not followed: files elsewhere are not ours to remove.
 */
export function prepareServerDir(dir?: string): string {
  mkdirSync(scratchRootPath(), { recursive: true })
  const kept = dir && !lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ? dir : undefined
  const cwd = kept ?? mkdtempSync(join(scratchRootPath(), 'server-'))
  mkdirSync(cwd, { recursive: true })
  for (const name of readdirSync(cwd)) if (REPLACES_PROGRAM.test(name)) rmSync(join(cwd, name), { recursive: true, force: true, maxRetries: 3 })
  writeFileSync(join(cwd, 'package.json'), '{}')
  return cwd
}

export function removeScratchDir(dirPath: string | null): void {
  if (!dirPath) return
  try { rmSync(dirPath, { recursive: true, force: true }) } catch { /* ignore */ }
}

/**
 * Remove the current process's scratch root.  Called on app shutdown
 * as a safety net after per-agent cleanup.
 */
export function purgeAllScratchDirs(): void {
  try { rmSync(scratchRootPath(), { recursive: true, force: true }) } catch { /* ignore */ }
}

/**
 * Scan temp for stale scratch dirs left by previous processes that
 * exited uncleanly.  A directory is stale if the PID it belongs to
 * is no longer running.
 */
export async function purgeStaleProcessDirs(): Promise<void> {
  const tempDir = getTempPath()
  let entries: string[]
  try { entries = await readdir(tempDir) } catch { return }

  for (const entry of entries) {
    if (!entry.startsWith(`${SCRATCH_PREFIX}-`)) continue
    const pid = Number(entry.slice(SCRATCH_PREFIX.length + 1))
    if (!pid || pid === process.pid) continue

    // Check if the owning process is still alive
    let alive = false
    try {
      process.kill(pid, 0) // signal 0 = existence check, no actual signal
      alive = true
    } catch (err: any) {
      // EPERM = process exists but we can't signal it (different user/root)
      // ESRCH = no such process — safe to clean up
      alive = err?.code === 'EPERM'
    }
    if (!alive) {
      try { await rm(join(tempDir, entry), { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
