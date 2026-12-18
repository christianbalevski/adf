import type { Dirent } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The .adf files under `dirs`, `maxDepth` folders deep, skipping dot folders
 * and node_modules: the autostart and tracked-directory scan. Paths are
 * real paths, each listed once. Unreadable folders are skipped. Yields to
 * the event loop between batches, so a large tree never blocks timers or
 * requests; realpath batches stay bounded.
 */
export async function scanAdfFiles(dirs: string[], maxDepth: number): Promise<string[]> {
  const seen = new Set<string>()
  const results: string[] = []
  const collect = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return
    let entries: Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (let offset = 0; offset < entries.length; offset += 32) {
      // Even a flat directory of irrelevant entries must yield to timers and requests.
      await new Promise<void>(resolve => setImmediate(resolve))
      const batch = entries.slice(offset, offset + 32)
      const paths = await Promise.all(batch.map(async entry => {
        if (!entry.isFile() || !entry.name.endsWith('.adf')) return null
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
