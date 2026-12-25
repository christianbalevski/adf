import type { Dirent } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The .adf files under `dirs`, as the autostart scan finds them: up to
 * `maxDepth` folder levels below each root, dot folders and node_modules
 * skipped. Paths are canonical (realpath), each listed once. Yields to the
 * event loop every 32 entries, so a large tree never stalls timers or requests.
 * `suffix` lists other files the same way.
 */
export async function scanAdfFiles(dirs: readonly string[], maxDepth: number, suffix = '.adf'): Promise<string[]> {
  const seen = new Set<string>()
  const results: string[] = []
  const collect = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return
    let entries: Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (let offset = 0; offset < entries.length; offset += 32) {
      await new Promise<void>(resolve => setImmediate(resolve))
      const batch = entries.slice(offset, offset + 32)
      const paths = await Promise.all(batch.map(async entry => {
        if (!entry.isFile() || !entry.name.endsWith(suffix)) return null
        const full = join(dir, entry.name)
        try { return await realpath(full) } catch { return full }
      }))
      for (let index = 0; index < batch.length; index++) {
        const path = paths[index]
        const entry = batch[index]
        if (path !== null) {
          if (!seen.has(path)) { seen.add(path); results.push(path) }
        } else if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          await collect(join(dir, entry.name), depth + 1)
        }
      }
    }
  }
  for (const dir of dirs) await collect(dir, 0)
  return results
}

/** A directory watcher that never saw a change still gets a fresh walk this often. */
const SCAN_TTL_MS = 15_000
const scans = new Map<string, { at: number; files: Promise<string[]> }>()

/**
 * scanAdfFiles of one tracked root, shared by the pollers that walk the same
 * trees every few seconds (the fleet map, the dashboard). Concurrent callers
 * share one walk; treat the array as read-only. Cleared by
 * invalidateAdfFileScans when a watcher sees an agent file appear or vanish.
 */
export function listAdfFilesCached(root: string, maxDepth: number): Promise<string[]> {
  const key = `${root}\0${maxDepth}`
  const hit = scans.get(key)
  if (hit && Date.now() - hit.at < SCAN_TTL_MS) return hit.files
  const files = scanAdfFiles([root], maxDepth)
  scans.set(key, { at: Date.now(), files })
  return files
}

export function invalidateAdfFileScans(): void {
  scans.clear()
}
