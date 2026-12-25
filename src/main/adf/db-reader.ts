/**
 * Runs an agent's read queries in a separate process, on a read-only
 * connection of its own, so a slow or endless one can be stopped and never
 * holds the event loop every agent shares. The same processes try out slow
 * writes, on a copy: see db-trial.ts.
 *
 * A process, not a worker thread like the shell's regex and jq workers:
 * better-sqlite3 has no interrupt, and Worker.terminate() cannot stop native
 * code. A thread inside sqlite3_step keeps running, and even blocks exit.
 *
 * Readers are pooled and warm. One serves one query at a time and holds at
 * most one file open, closing it FILE_IDLE_MS after its last query. The pool
 * always knows which file a reader may hold, so closing an agent's database
 * can take the handle away first (stopDbReaders).
 *
 * This module checks nothing. Callers decide what a query may touch, and pass
 * the schema version they decided on: the reader refuses another one.
 */

import { spawn, type ChildProcess } from 'child_process'
import { createRequire } from 'node:module'
import { minimalNodeEnv } from '../utils/child-env'
import { clampTimerDelay } from '../utils/timer-delay'
import { ranOutOfMemory, TRIAL_SRC, type DbTrialRequest, type DbTrialResult } from './db-trial'

export interface DbReadRequest {
  path: string
  sql: string
  params: unknown[] | undefined
  /** Return at most this many rows, and count the rest. Unset: every row. */
  limit: number | undefined
  /** `PRAGMA schema_version` the query was checked against. */
  schemaVersion: number
  /** changes(), total_changes() and last_insert_rowid() of the agent's own connection. */
  counters: bigint[]
  /** Loadable path of the sqlite-vec extension. */
  vecPath: string
}

export type DbReadOutcome =
  /** `json`: the rows as db_query prints them. `total`: how many the query has. */
  | { status: 'ok'; json: string; count: number; total: number }
  | { status: 'error'; message: string }
  /** The schema changed since the check, or the file was needed. Check again, then retry. */
  | { status: 'retry' }
  /** No reader process can start here. */
  | { status: 'unavailable' }

/** `ran`: to completion, or to an error of its own (result.error). Without a result: quick enough to run in place. */
export type DbTrialOutcome = { status: 'ran'; result: DbTrialResult | null } | Exclude<DbReadOutcome, { status: 'ok' }>

export interface DbReadOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

const MAX_READERS = 8
/** Below MAX_READERS, so one agent's slow queries leave readers for the others. */
const MAX_READERS_PER_FILE = 2
const FILE_IDLE_MS = 250
const READER_IDLE_MS = 60_000
const BOOT_TIMEOUT_MS = 30_000
/** For copying tables and comparing them, around a trial: work of a known size, so only against a hang. */
const COPY_TIMEOUT_MS = 10 * 60_000

/**
 * The reader (CJS, run with -e). `preview` and `blobs` mirror
 * AdfDatabase.querySQLPreview and db_query's blobReplacer, which still serve
 * the queries only the agent's own connection can answer.
 */
const READER_SRC = `
'use strict'
let Database = null, db = null, file = null, idle = null, counters = []

function blobs(_key, value) {
  if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
    return 'base64:' + Buffer.from(value.data).toString('base64')
  }
  return value
}

function release() {
  clearTimeout(idle)
  if (db) db.close()
  db = null
  file = null
  process.send({ t: 'released' })
}

function open(job) {
  if (db && file === job.path) return
  if (db) db.close()
  db = null
  const next = new Database(job.path, { readonly: true, fileMustExist: true })
  try {
    // No mmap: on Windows a mapping here would keep the agent from truncating its file.
    next.pragma('cache_size = -65536')
    next.pragma('temp_store = MEMORY')
    next.loadExtension(job.vecPath)
    // Per-connection in SQLite; the agent means its own connection's.
    ;['changes', 'total_changes', 'last_insert_rowid'].forEach((name, i) => next.function(name, () => counters[i]))
  } catch (e) {
    next.close()
    throw e
  }
  db = next
  file = job.path
}

function streamingCount(sql, args) {
  try {
    const plan = db.prepare('EXPLAIN ' + sql).all(...args)
    if (plan.some((op) => op.opcode === 'SorterOpen' || op.opcode === 'OpenEphemeral')) return null
    let end = sql.length
    while (end > 0 && (sql[end - 1] === ';' || sql[end - 1].trim() === '')) end--
    return db.prepare('SELECT count(*) FROM (' + sql.slice(0, end) + '\\n)').pluck()
  } catch {
    return null
  }
}

function preview(stmt, sql, args, limit) {
  const count = streamingCount(sql, args)
  const rows = []
  let total = 0
  for (const row of stmt.iterate(...args)) {
    if (total === limit && count) break
    if (total < limit) rows.push(row)
    total++
  }
  return { rows, total: count && total === limit ? count.get(...args) : total }
}

function read(job) {
  open(job)
  counters = job.counters
  // One read transaction: the schema checked here is the one the query sees.
  return db.transaction(() => {
    if (db.pragma('schema_version', { simple: true }) !== job.schemaVersion) return { status: 'retry' }
    const stmt = db.prepare(job.sql)
    const args = job.params || []
    let rows, total
    if (job.limit === undefined) {
      rows = stmt.all(...args)
      total = rows.length
    } else {
      ({ rows, total } = preview(stmt, job.sql, args, job.limit))
    }
    return { status: 'ok', json: JSON.stringify(rows, blobs, 2), count: rows.length, total }
  })()
}

${TRIAL_SRC}

process.on('message', (m) => {
  if (m.t === 'init') {
    Database = require(m.sqlite)
    process.send({ t: 'ready' })
  } else if (m.t === 'release') {
    release()
  } else if (m.t === 'job') {
    clearTimeout(idle)
    let outcome
    try { outcome = (m.trial ? trial : read)(m.job) } catch (e) { outcome = { status: 'error', message: String(e) } }
    process.send({ t: 'done', outcome })
    idle = setTimeout(release, m.fileIdleMs)
  }
})
process.on('disconnect', () => process.exit(0))
// A reader inside a query cannot notice that its parent died. On Windows the
// parent's job object ends it; elsewhere this thread does.
if (process.platform !== 'win32') {
  const { Worker } = require('worker_threads')
  new Worker("const p = process.ppid; setInterval(() => { if (process.ppid !== p) process.kill(process.pid, 'SIGKILL') }, 2000)", { eval: true }).unref()
}
`

type Outcome = DbReadOutcome | DbTrialOutcome

type ReaderMessage = { t: 'ready' } | { t: 'released' } | { t: 'running' } | { t: 'ran' } | { t: 'done'; outcome: Outcome }

interface Job {
  /** Pool key of the file (AdfDatabase.canonicalPathKey). */
  file: string
  request: DbReadRequest | DbTrialRequest
  timeoutMs: number
  settle: (outcome: Outcome) => void
  reader?: Reader
}

interface Reader {
  child: ChildProcess
  ready: boolean
  /** The file it may hold open; null once it has said it does not. */
  file: string | null
  job: Job | null
  releasing: boolean
  /** Set when killed: what its job settles with once the process is gone. */
  killed: Outcome | null
  timer: ReturnType<typeof setTimeout> | undefined
}

const readers = new Set<Reader>()
const waiting: Job[] = []

/** Run one checked, read-only statement. Never throws. Resolves only once the query has stopped. */
export function readElsewhere(file: string, request: DbReadRequest, opts?: DbReadOptions): Promise<DbReadOutcome> {
  return enqueue(file, request, opts) as Promise<DbReadOutcome>
}

/** Run one checked write statement on a copy of its tables. Never throws, and like readElsewhere never leaves it running. */
export function tryElsewhere(file: string, request: DbTrialRequest, opts?: DbReadOptions): Promise<DbTrialOutcome> {
  return enqueue(file, request, opts) as Promise<DbTrialOutcome>
}

function enqueue(file: string, request: DbReadRequest | DbTrialRequest, opts: DbReadOptions = {}): Promise<Outcome> {
  const { signal } = opts
  const stopped: Outcome = { status: 'error', message: `the ${noun(request)} was stopped` }
  if (signal?.aborted) return Promise.resolve(stopped)
  return new Promise((resolve) => {
    const onAbort = (): void => {
      if (job.reader) return kill(job.reader, stopped)
      const at = waiting.indexOf(job)
      if (at >= 0) waiting.splice(at, 1)
      job.settle(stopped)
    }
    const job: Job = {
      file,
      request,
      timeoutMs: clampTimerDelay(opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 60_000),
      settle: (outcome) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(outcome)
      },
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    waiting.push(job)
    pump()
  })
}

/** A query on `file` is running or about to. */
export function dbReadInFlight(file: string): boolean {
  return [...readers].some((r) => r.job?.file === file)
}

/**
 * Take `file` away from every reader that may hold it. Their queries settle
 * with 'retry'. True when there was one: its handles go when the killed
 * process is gone, a moment after this returns.
 */
export function stopDbReaders(file: string): boolean {
  const holding = [...readers].filter((r) => r.file === file)
  for (const reader of holding) kill(reader, { status: 'retry' })
  return holding.length > 0
}

/** Kill every reader. Called on daemon shutdown, and by tests. */
export function shutdownDbReaders(): void {
  for (const reader of readers) kill(reader, { status: 'error', message: 'the runtime is shutting down' })
}

/** Give waiting queries to readers, oldest first. */
function pump(): void {
  for (const job of [...waiting]) {
    const alive = [...readers].filter((r) => !r.killed && !r.releasing)
    if (alive.filter((r) => r.job?.file === job.file).length >= MAX_READERS_PER_FILE) continue
    const idle = alive.filter((r) => !r.job)
    const reader = idle.find((r) => r.file === job.file) ?? idle.find((r) => r.file === null)
    if (!reader && readers.size >= MAX_READERS) {
      // Every idle reader has another agent's file open: ask for one back.
      if (idle[0]) {
        idle[0].releasing = true
        idle[0].child.send({ t: 'release' })
      }
      continue
    }
    waiting.splice(waiting.indexOf(job), 1)
    try {
      assign(reader ?? startReader(), job)
    } catch (err) {
      console.error('[DbReader] Could not start a query process:', err)
      job.settle({ status: 'unavailable' })
    }
  }
}

function assign(reader: Reader, job: Job): void {
  clearTimeout(reader.timer)
  reader.job = job
  reader.file = job.file
  job.reader = reader
  reader.child.ref()
  reader.child.channel?.ref()
  try {
    reader.child.send({ t: 'job', trial: isTrial(job.request), job: job.request, fileIdleMs: FILE_IDLE_MS })
  } catch (err) {
    // A parameter that cannot be sent.
    kill(reader, { status: 'error', message: String(err) })
    return
  }
  if (reader.ready) startClock(reader, job)
  else reader.timer = setTimeout(() => kill(reader, { status: 'unavailable' }), BOOT_TIMEOUT_MS)
}

function isTrial(request: DbReadRequest | DbTrialRequest): request is DbTrialRequest {
  return 'dir' in request
}

function noun(request: DbReadRequest | DbTrialRequest): string {
  return isTrial(request) ? 'statement' : 'query'
}

/** Runs from the moment the query can: waiting for a reader is not its fault. Nor is the copying around a trial. */
function startClock(reader: Reader, job: Job, copying = isTrial(job.request)): void {
  clearTimeout(reader.timer)
  reader.timer = setTimeout(
    () => kill(reader, {
      status: 'error',
      message: copying
        ? 'copying the tables of the statement took too long'
        : `the ${noun(job.request)} timed out after ${job.timeoutMs} ms (limits.execution_timeout_ms)`,
    }),
    copying ? COPY_TIMEOUT_MS : job.timeoutMs,
  )
}

function startReader(): Reader {
  const child = spawn(process.execPath, ['-e', READER_SRC], {
    env: minimalNodeEnv(),
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
  })
  const reader: Reader = { child, ready: false, file: null, job: null, releasing: false, killed: null, timer: undefined }
  readers.add(reader)
  child.on('message', (m: ReaderMessage) => onMessage(reader, m))
  child.on('exit', () => onGone(reader))
  child.on('error', (err) => {
    console.error('[DbReader] Query process failed:', err)
    // A process that never started has no exit event.
    if (child.pid === undefined) onGone(reader)
  })
  child.send({ t: 'init', sqlite: createRequire(import.meta.url).resolve('better-sqlite3') })
  return reader
}

function onMessage(reader: Reader, m: ReaderMessage): void {
  if (reader.killed) return
  if (m.t === 'ready') {
    reader.ready = true
    if (reader.job) startClock(reader, reader.job)
  } else if (m.t === 'running' || m.t === 'ran') {
    if (reader.job) startClock(reader, reader.job, m.t === 'ran')
  } else if (m.t === 'released') {
    // With a job, it crossed the job on its way here: the file is open again.
    if (reader.job) return
    reader.file = null
    reader.releasing = false
    pump()
  } else {
    clearTimeout(reader.timer)
    const job = reader.job
    reader.job = null
    // An idle reader never keeps the process alive.
    reader.child.unref()
    reader.child.channel?.unref()
    reader.timer = setTimeout(() => kill(reader, { status: 'retry' }), READER_IDLE_MS)
    reader.timer.unref()
    job?.settle(m.outcome)
    pump()
  }
}

/** The job settles when the process is gone, so nobody sees a stopped query that still runs. */
function kill(reader: Reader, outcome: Outcome): void {
  if (reader.killed) return
  clearTimeout(reader.timer)
  reader.killed = outcome
  // SIGKILL: nothing else reaches a process inside sqlite3_step.
  reader.child.kill('SIGKILL')
}

function onGone(reader: Reader): void {
  if (!readers.delete(reader)) return
  clearTimeout(reader.timer)
  if (reader.job) reader.job.settle(reader.killed ?? (reader.ready ? { status: 'error', message: endedItself(reader.job.request) } : { status: 'unavailable' }))
  pump()
}

function endedItself(request: DbReadRequest | DbTrialRequest): string {
  if (isTrial(request) && ranOutOfMemory(request)) {
    return `the statement needs more than ${Math.round(request.maxMemoryBytes / 1_048_576)} MB of memory for sorting or temporary results`
  }
  return `the ${noun(request)} process ended unexpectedly`
}
