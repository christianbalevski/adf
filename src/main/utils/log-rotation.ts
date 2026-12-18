import { existsSync, renameSync, rmSync, statSync } from 'fs'

const MAX_BYTES = 5 * 1024 * 1024
const KEEP_ROTATED = 2

/**
 * Once `path` reaches 5 MB it becomes `path.1` (the older `.1` becomes `.2`,
 * the oldest goes). Best-effort. main.log calls it as it writes. The daemon
 * writes its log through the fd its starter opened, so the starter calls it
 * before opening: one daemon run that never restarts still grows its log.
 */
export function rotateLogFile(path: string): void {
  try {
    const size = existsSync(path) ? statSync(path).size : 0
    if (size < MAX_BYTES) return
    for (let i = KEEP_ROTATED; i >= 1; i--) {
      const from = i === 1 ? path : `${path}.${i - 1}`
      const to = `${path}.${i}`
      if (existsSync(to)) rmSync(to, { force: true })
      if (existsSync(from)) renameSync(from, to)
    }
  } catch { /* rotation is best-effort */ }
}
