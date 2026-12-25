/**
 * The one way to copy an agent's file, for a clone (clone-fixup.ts), a shared
 * copy (AdfDatabase.snapshotForSend), an export (snapshotToTemp in file-ops.ts)
 * and an agent made from a template (agent-templates.ts):
 *
 *   1. copyAgentFile copies the file, which may be in use (AdfDatabase.copyTo).
 *      Nothing is written to the copy, or read from it, before its schema is
 *      enforced: foreign triggers and views are in no copy, and act on none.
 *   2. If something is to be left out, the caller records what to change
 *      (recordWrites), and writeCopy writes a new file from what is left.
 *
 * Both steps read and write the whole file, which would stop every agent of
 * the daemon for seconds, so a worker does them. It gets SQL only: no keys,
 * and no copy of the rules to drift from the ones the main thread uses.
 */

import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import { existsSync, rmSync } from 'fs'
import Database from 'better-sqlite3'
import { basename } from 'path'
import { openAdfForWrite } from './schema-guard'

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

/** Slots of the array shared with the worker: asked to stop, files closed, asked to let go of the source, and whether it is reading it. */
const STOP = 0
const CLOSED = 1
const HOLD = 2
const READING = 3
/** READING before the worker first looks at HOLD (0: not reading, 1: reading). */
const NOT_STARTED = 2

/** Pages per step of a source copy: between steps the worker sees STOP and HOLD. */
const COPY_STEP_PAGES = 1000
/** Rollback-journal sources only: how long writes may keep starting the copy over. */
const COPY_DEADLINE_MS = 30_000

/**
 * Worker body (CJS, run via `{ eval: true }`, so every build ships it as is).
 * A job either copies `source` to `working`, or works on `working`, whose
 * schema has been enforced by then: vet it, run the statements on it, write
 * what is left to `destPath`, each if asked for.
 *
 * The copy reads from one open read transaction. In WAL mode that is a
 * snapshot, which writes to the source neither change nor wait for, so the
 * backup never starts over. Without WAL it would block them: there each step
 * takes and gives back its own lock, and a write in between starts it over.
 */
const WORKER_SRC = `
const { existsSync } = require('node:fs')
const { parentPort, workerData } = require('node:worker_threads')
const { driver, source, vet, working, destPath, statements, extensions, state } = workerData
const proceed = () => { if (Atomics.load(state, ${STOP})) throw new Error('The copy was stopped') }
const AGAIN = {}

async function copySource(Database) {
  const deadline = Date.now() + ${COPY_DEADLINE_MS}
  for (;;) {
    let db
    // Before looking at HOLD: whoever sets it looks at READING next.
    Atomics.store(state, ${READING}, 1)
    try {
      proceed()
      if (Atomics.load(state, ${HOLD})) throw AGAIN
      db = new Database(source, { readonly: true, fileMustExist: true })
      if (db.pragma('journal_mode', { simple: true }) === 'wal') db.exec('BEGIN; SELECT 1 FROM sqlite_master')
      let left = Infinity
      await db.backup(working, {
        progress: ({ remainingPages }) => {
          proceed()
          if (Atomics.load(state, ${HOLD})) throw AGAIN
          if (remainingPages > left) {
            if (Date.now() > deadline) throw new Error('Snapshot timed out: the agent is being written to continuously — stop it and try again')
            throw AGAIN
          }
          left = remainingPages
          return ${COPY_STEP_PAGES}
        },
      })
      return
    } catch (e) {
      if (e !== AGAIN) throw existsSync(source) ? e : new Error("The copy was not made: the agent's file was moved or deleted in the meantime")
    } finally {
      try { if (db) db.close() } catch { /* ignore */ }
      Atomics.store(state, ${READING}, 0)
      Atomics.notify(state, ${READING})
    }
    while (Atomics.load(state, ${HOLD})) {
      proceed()
      Atomics.wait(state, ${HOLD}, 1, 100)
    }
  }
}

// The check AdfDatabase.open would make, on the calling thread, of a file
// without this marker. One that fails it is left without: open() then finds
// the damage itself, repairs it or says so.
function vetCopy(db) {
  try {
    if (db.prepare('SELECT 1 FROM adf_meta WHERE key = ?').get(vet)) return
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') return
    db.prepare('INSERT INTO adf_meta (key, value) VALUES (?, ?)').run(vet, new Date().toISOString())
  } catch { /* left unvetted */ }
}

async function run() {
  proceed()
  const Database = require(driver)
  if (source) return copySource(Database)
  const db = new Database(working, { fileMustExist: true })
  try {
    if (vet) {
      vetCopy(db)
      // The backup kept the source's WAL mode, in which the copy grows sidecars
      // as soon as anyone reads it. The app that opens it sets it again.
      db.pragma('journal_mode = DELETE')
    }
    for (const path of extensions) db.loadExtension(path)
    db.transaction(() => {
      // Tables that refer to each other can go in any order.
      db.pragma('defer_foreign_keys = ON')
      for (const { sql, params } of statements) {
        proceed()
        db.prepare(sql).run(...params)
      }
    })()
    proceed()
    if (destPath) db.prepare('VACUUM INTO ?').run(destPath)
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

run().then(() => ({ ok: true }), (e) => ({ ok: false, message: String((e && e.message) || e), code: e && e.code })).then((result) => {
  Atomics.store(state, ${CLOSED}, 1)
  Atomics.notify(state, ${CLOSED})
  parentPort.postMessage(result)
})
`

type WorkerResult = { ok: true } | { ok: false; message: string; code?: string }

interface CopyJob extends RecordedWrites {
  /** Copied to `working`, and that is all; it may be open and written meanwhile. */
  source?: string
  /** adf_meta key marking `working` as vetted, set once it passes an integrity check. */
  vet?: string
  working: string
  /** Written from what is left in `working`; must not exist. */
  destPath?: string
}

/** How long an exiting process waits for the worker to let go of its files. */
const EXIT_WAIT_MS = 30_000

const newState = (): Int32Array => new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT))

/** Run one job. `cleanUp` removes what it wrote: called when it fails, and when the process exits meanwhile. */
function runCopyWorker(job: CopyJob, cleanUp: () => void, state = newState()): Promise<void> {
  const tidy = (): void => { try { cleanUp() } catch { /* best-effort */ } }
  const onProcessExit = (): void => {
    Atomics.store(state, STOP, 1)
    Atomics.wait(state, CLOSED, 0, EXIT_WAIT_MS)
    tidy()
  }

  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(WORKER_SRC, {
      eval: true,
      workerData: { driver: createRequire(import.meta.url).resolve('better-sqlite3'), state, ...job },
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
      tidy()
      if (crash) reject(crash)
      else if (!result) reject(new Error(`The copy was not written: its worker stopped (exit code ${exitCode})`))
      else if (result.code === 'SQLITE_FULL') reject(new Database.SqliteError('There is not enough free disk space to make the copy', result.code))
      else reject(result.code?.startsWith('SQLITE_') ? new Database.SqliteError(result.message, result.code) : new Error(result.message))
    })
  })
}

/**
 * Apply `writes` to the database at `working` and write what is left to
 * `destPath`, which must not exist: it holds live rows only, no trace of what
 * was removed. A failed run leaves no `destPath`. `cleanUp` removes
 * `working`, as in runCopyWorker.
 */
export function writeCopy(working: string, destPath: string, writes: RecordedWrites, cleanUp: () => void): Promise<void> {
  // VACUUM INTO refuses an existing file: never remove one this run did not write.
  const existed = existsSync(destPath)
  return runCopyWorker({ working, destPath, ...writes }, () => {
    if (!existed) {
      for (const suffix of ['', '-journal']) {
        try { rmSync(`${destPath}${suffix}`, { force: true }) } catch { /* best-effort */ }
      }
    }
    cleanUp()
  })
}

/** A copy reading an agent's file, for the code that needs the file to itself. */
interface SourceCopy {
  /** AdfDatabase.canonicalPathKey of the source. */
  file: string
  state: Int32Array
  interrupted: number
  done: Promise<unknown>
}
const sourceCopies = new Set<SourceCopy>()

/** A copy interrupted this often keeps its source, so that it ends. */
const MAX_INTERRUPTS = 5
/** A step takes milliseconds; the last one also flushes the copy to disk, which is not waited out. */
const LET_GO_WAIT_MS = 250

/**
 * Copy the .adf at `source`, `file` being its canonicalPathKey, to `dest`,
 * which must not exist, as one consistent snapshot: the source may be open and
 * written meanwhile, and nothing waits for the copy. The copy's schema is
 * enforced (a file that ADF refuses is refused under the source's name), and it
 * is one file in rollback-journal mode, vetted as AdfDatabase.open would
 * (`vet`: its clean-close key). `cleanUp` as in runCopyWorker.
 */
export async function copyAgentFile(source: string, file: string, dest: string, vet: string, cleanUp: () => void): Promise<void> {
  const state = newState()
  Atomics.store(state, READING, NOT_STARTED)
  const copy: SourceCopy = { file, state, interrupted: 0, done: Promise.resolve() }
  const copied = runCopyWorker({ source, working: dest, statements: [], extensions: [] }, cleanUp, state)
  copy.done = copied.catch(() => { /* reported to the caller */ })
  sourceCopies.add(copy)
  try { await copied } finally { sourceCopies.delete(copy) }
  try {
    openAdfForWrite(dest, basename(source)).close()
  } catch (err) {
    try { cleanUp() } catch { /* best-effort */ }
    throw err
  }
  await runCopyWorker({ working: dest, vet, statements: [], extensions: [] }, cleanUp)
}

/** Whether a copy is reading `file`: a checkpoint that waits for readers would wait for it. */
export function copyInFlight(file: string): boolean {
  return [...sourceCopies].some((copy) => copy.file === file && Atomics.load(copy.state, READING) !== 0)
}

/**
 * Take `file` away from the copies reading it until this tick ends, so that it
 * can be closed, or moved in the same tick. They start over afterwards.
 */
export function interruptCopies(file: string): void {
  for (const copy of sourceCopies) {
    if (copy.file !== file || copy.interrupted >= MAX_INTERRUPTS) continue
    copy.interrupted++
    Atomics.store(copy.state, HOLD, 1)
    Atomics.wait(copy.state, READING, 1, LET_GO_WAIT_MS)
    setImmediate(() => {
      Atomics.store(copy.state, HOLD, 0)
      Atomics.notify(copy.state, HOLD)
    })
  }
}

/** Resolves once no copy reads `file`. */
export async function copiesDone(file: string): Promise<void> {
  await Promise.all([...sourceCopies].filter((copy) => copy.file === file).map((copy) => copy.done))
}
