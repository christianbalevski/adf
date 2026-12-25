/**
 * The process that runs an agent's read queries and tries out its slow writes
 * (db-process-trial.ts), started and stopped by db-reader.ts. An entry of its
 * own in every build: electron.vite.config.ts, scripts/build-npm.mjs.
 */

import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import type { DbReadRequest, ReaderCommand, ReaderMessage, ReaderOutcome } from './db-reader'
import { blobReplacer, previewRows } from './db-preview'
import { runTrial } from './db-process-trial'

let db: Database.Database | null = null
let file: string | null = null
let idle: NodeJS.Timeout | undefined
let counters: bigint[] = []

const send = (message: ReaderMessage): void => { process.send?.(message) }

function release(): void {
  clearTimeout(idle)
  db?.close()
  db = null
  file = null
  send({ t: 'released' })
}

/** The connection queries of this file run on, kept open for the next one. */
function open(job: DbReadRequest): Database.Database {
  if (db && file === job.path) return db
  db?.close()
  db = null
  const next = new Database(job.path, { readonly: true, fileMustExist: true })
  try {
    // No mmap: on Windows a mapping here would keep the agent from truncating its file.
    next.pragma('cache_size = -65536')
    next.pragma('temp_store = MEMORY')
    next.loadExtension(job.vecPath)
    // Per-connection in SQLite; the agent means its own connection's.
    ;['changes', 'total_changes', 'last_insert_rowid'].forEach((name, i) => next.function(name, () => counters[i]))
  } catch (err) {
    next.close()
    throw err
  }
  db = next
  file = job.path
  return next
}

function read(job: DbReadRequest): ReaderOutcome {
  const db = open(job)
  counters = job.counters
  // One read transaction: the schema checked here is the one the query sees.
  return db.transaction((): ReaderOutcome => {
    if (db.pragma('schema_version', { simple: true }) !== job.schemaVersion) return { status: 'retry' }
    const args = job.params ?? []
    const all = job.limit === undefined ? db.prepare(job.sql).all(...args) : null
    const { rows, total } = all ? { rows: all, total: all.length } : previewRows(db, job.sql, args, job.limit!)
    return { status: 'ok', json: JSON.stringify(rows, blobReplacer, 2), count: rows.length, total }
  })()
}

process.on('message', (command: ReaderCommand) => {
  if (command.t === 'release') return release()
  clearTimeout(idle)
  let outcome: ReaderOutcome
  try {
    outcome = 'dir' in command.job ? runTrial(command.job, send) : read(command.job)
  } catch (err) {
    outcome = { status: 'error', message: String(err) }
  }
  send({ t: 'done', outcome })
  idle = setTimeout(release, command.fileIdleMs)
})
process.on('disconnect', () => process.exit(0))
// A process inside a query cannot notice that its parent died. On Windows the
// parent's job object ends it; elsewhere this thread does.
if (process.platform !== 'win32') {
  new Worker("const p = process.ppid; setInterval(() => { if (process.ppid !== p) process.kill(process.pid, 'SIGKILL') }, 2000)", { eval: true }).unref()
}
send({ t: 'ready' })
