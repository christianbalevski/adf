/**
 * Runs an agent's slow write statement first in a separate process, on a
 * private copy of the tables involved, and then puts only the rows it changed
 * into the agent's file. This is the side of the runtime; the process runs
 * db-process-trial.ts.
 *
 * Why not simply run it elsewhere on the file itself: SQLite has one writer.
 * While another process holds the write lock, the runtime's own writes to that
 * file wait on the event loop every agent shares, and fail after busy_timeout.
 * So the slow part takes no lock, and the lock is only held in here, for as
 * long as writing the changed rows takes.
 *
 * The copy gets the real definitions (indexes, triggers, foreign keys, FTS and
 * vector tables with their storage) and runs the real statement, so nothing of
 * SQLite is imitated. The result is what the statement would have done at the
 * time of the copy, which holds as long as nobody wrote to those tables since:
 * AdfDatabase.applyTrial checks that and otherwise the trial starts over.
 *
 * Most statements never get that far. They first run without their writes,
 * which needs no copy, and one that was quick, there or on the copy, simply
 * runs again on the file itself.
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, rm, statfs } from 'node:fs/promises'
import { hostname, totalmem } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { restrictToCurrentUserWindows } from '../utils/secret-file'
import { getUserDataPath } from '../utils/user-data-path'
import type { DbReadOutcome } from './db-reader'

export interface DbTrialRequest {
  path: string
  /** Private directory for the copy. */
  dir: string
  sql: string
  params: unknown[] | undefined
  /** Tables the statement writes to, triggers and foreign keys included. */
  writes: string[]
  /** The one it names, when it can run without its writes: what else they set off is quick. */
  target: string | null
  usesVirtualTable: boolean
  schemaVersion: number
  encoding: string
  pageSize: number
  /** changes() and last_insert_rowid() of the agent's own connection. */
  counters: bigint[]
  vecPath: string
  /** The files in `dir` may take this much, */
  maxCopyBytes: number
  /** the statement may add this much to the copy, */
  maxGrowthBytes: number
  /** and the process may grow by this much, for sorting and temporary results. */
  maxMemoryBytes: number
  /** File to leave when it has. */
  memoryNote: string
  /** A statement that took no longer than this runs again in place. */
  repeatWithinMs: number
  /** Return the pages of its tables too. */
  wantPages: boolean
}

export interface DbTrialResult {
  /** The copy, with the changed rows. */
  file: string
  /** SQL that brings them over from the copy, attached as `trial`. */
  steps: string[]
  changes: number
  /** changes() and last_insert_rowid() after the statement. */
  counters: bigint[]
  /** Set when it failed: it can still have changed rows (OR FAIL). */
  error: string | null
  /** Numbers of the pages its tables have in the agent's file, if asked for. */
  pages: number[] | null
}

/** `ran`: to completion, or to an error of its own (result.error). Without a result: quick enough to run in place. */
export type DbTrialOutcome = { status: 'ran'; result: DbTrialResult | null } | Exclude<DbReadOutcome, { status: 'ok' }>

/**
 * How much a statement may add to the database. A runaway writes some 100 MB/s,
 * so this stops one in seconds, well before the time limit fills a disk. It
 * also bounds how long bringing the rows over can take.
 */
export const MAX_GROWTH_BYTES = 1024 * 1024 * 1024

/** Memory for sorts and temporary results; they would otherwise end up in this process. */
export const MAX_MEMORY_BYTES = Math.min(1024 * 1024 * 1024, Math.floor(totalmem() / 4))

/** DbTrialRequest.repeatWithinMs: as long as a statement may hold up the event loop. In place, nothing can come between any more. */
export const REPEAT_WITHIN_MS = 300

/**
 * Where the copies are: agent data in plain text, so in the folder of the
 * user's own data, not in the shared temp folder, and readable by that user only.
 */
let root: Promise<string> | null = null
async function prepareRoot(): Promise<string> {
  const path = join(getUserDataPath(), 'db-write')
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    let done: Promise<unknown> = Promise.resolve()
    restrictToCurrentUserWindows(path, (file, args) => { done = promisify(execFile)(file, args, { windowsHide: true }) })
    await done.catch((err) => console.warn('[DbTrial] Could not limit access to the folder for temporary databases:', err instanceof Error ? err.message : err))
  } else {
    await chmod(path, 0o700)
  }
  return path
}

/** Of this process on this computer: a container can share the folder, but not the process ids. */
const dirPrefix = (pid: number): string => `${encodeURIComponent(hostname())}-${pid}-`

export async function createTrialDir(): Promise<string> {
  root ??= removeTrialLeftovers().then(prepareRoot)
  try {
    return await mkdtemp(join(await root, dirPrefix(process.pid)))
  } catch (err) {
    root = null // The next statement tries again.
    throw new Error(`could not create a private folder for a copy of the tables: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function removeTrialDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    .catch((err) => console.warn('[DbTrial] Could not remove a temporary database:', err))
}

/** Remove what a runtime left here that crashed during a trial: only of processes of this computer that are gone. */
export async function removeTrialLeftovers(): Promise<void> {
  const path = join(getUserDataPath(), 'db-write')
  for (const name of await readdir(path).catch(() => [])) {
    const pid = Number(/-(\d+)-[^-]+$/.exec(name)?.[1])
    if (name.startsWith(dirPrefix(pid)) && !isAlive(pid)) await removeTrialDir(join(path, name))
  }
}

/** Half of what is free where the copies are: the rest is for everything else on that disk. */
export async function maxCopyBytes(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir)
  return Math.floor((bavail * bsize) / 2)
}

/** Whether the process of this trial ended because of maxMemoryBytes. */
export function ranOutOfMemory(request: DbTrialRequest): boolean {
  return existsSync(memoryNote(request.dir))
}

/** The process writes this file right before it ends. */
export const memoryNote = (dir: string): string => join(dir, 'out-of-memory')

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}
