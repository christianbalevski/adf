/**
 * Writes a shared copy off the main thread (AdfDatabase.snapshotForSend).
 *
 * Emptying the history tables and VACUUM INTO read and write the whole file,
 * which would stop every agent of the daemon for seconds. The main thread
 * decides what to change, on a read-only connection (recordWrites), and a
 * worker makes the changes and writes the copy. The worker gets SQL only: no
 * keys, and no copy of the rules to drift from the ones the main thread uses.
 */

import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import { existsSync, rmSync } from 'fs'
import Database from 'better-sqlite3'

export interface RecordedWrites {
  statements: Array<{ sql: string; params: unknown[] }>
  /** SQLite extensions the statements need. */
  extensions: string[]
}

/**
 * A view of a read-only connection for code that edits a database: reads run
 * at once and see the file unchanged, `run()` calls are kept for the worker.
 */
export function recordWrites(db: Database.Database): { view: Database.Database; writes: RecordedWrites } {
  const writes: RecordedWrites = { statements: [], extensions: [] }
  const view = {
    prepare: (sql: string) => {
      const statement = db.prepare(sql)
      return {
        get: (...params: unknown[]) => statement.get(...params),
        all: (...params: unknown[]) => statement.all(...params),
        run: (...params: unknown[]) => { writes.statements.push({ sql, params }) },
      }
    },
    loadExtension: (path: string) => {
      db.loadExtension(path)
      writes.extensions.push(path)
    },
  }
  return { view: view as unknown as Database.Database, writes }
}

/** Slots of the array shared with the worker: asked to stop, and files closed. */
const STOP = 0
const CLOSED = 1

/** Worker body (CJS, run via `{ eval: true }`, so every build ships it as is). */
const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads')
const { driver, working, destPath, statements, extensions, state } = workerData
const proceed = () => { if (Atomics.load(state, ${STOP})) throw new Error('The copy was stopped') }
let result
try {
  proceed()
  const Database = require(driver)
  const db = new Database(working, { fileMustExist: true })
  try {
    for (const path of extensions) db.loadExtension(path)
    db.transaction(() => {
      for (const { sql, params } of statements) {
        proceed()
        db.prepare(sql).run(...params)
      }
    })()
    proceed()
    db.prepare('VACUUM INTO ?').run(destPath)
    result = { ok: true }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
} catch (e) {
  result = { ok: false, message: String((e && e.message) || e), code: e && e.code }
} finally {
  Atomics.store(state, ${CLOSED}, 1)
  Atomics.notify(state, ${CLOSED})
}
parentPort.postMessage(result)
`

type WorkerResult = { ok: true } | { ok: false; message: string; code?: string }

/** How long an exiting process waits for the worker to let go of its files. */
const EXIT_WAIT_MS = 30_000

/**
 * Apply `writes` to the database at `working`, in the private folder
 * `workingDir`, and write what is left to `destPath`, which must not exist. A
 * failed run leaves no `destPath`; the caller removes `workingDir`, except
 * when the process exits meanwhile, which removes both.
 */
export function writeShareCopy(workingDir: string, working: string, destPath: string, writes: RecordedWrites): Promise<void> {
  // VACUUM INTO refuses an existing file: never remove one this run did not write.
  const existed = existsSync(destPath)
  const removePartial = (): void => {
    if (existed) return
    for (const suffix of ['', '-journal']) {
      try { rmSync(`${destPath}${suffix}`, { force: true }) } catch { /* best-effort */ }
    }
  }
  const state = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT))
  const onProcessExit = (): void => {
    Atomics.store(state, STOP, 1)
    Atomics.wait(state, CLOSED, 0, EXIT_WAIT_MS)
    removePartial()
    try { rmSync(workingDir, { recursive: true, force: true }) } catch { /* swept at the next daemon start */ }
  }

  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(WORKER_SRC, {
      eval: true,
      workerData: { driver: createRequire(import.meta.url).resolve('better-sqlite3'), working, destPath, state, ...writes },
    })
    process.once('exit', onProcessExit)
    let result: WorkerResult | undefined
    let crash: Error | undefined
    worker.once('message', (message: WorkerResult) => { result = message })
    worker.once('error', (err: Error) => { crash = err })
    // Settle on exit: only then are the worker's files closed, however it ended.
    worker.once('exit', (exitCode) => {
      process.removeListener('exit', onProcessExit)
      if (result?.ok) return resolve()
      removePartial()
      if (crash) reject(crash)
      else if (!result) reject(new Error(`The copy was not written: its worker stopped (exit code ${exitCode})`))
      else reject(result.code?.startsWith('SQLITE_') ? new Database.SqliteError(result.message, result.code) : new Error(result.message))
    })
  })
}
