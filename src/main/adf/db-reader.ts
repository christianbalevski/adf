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
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { minimalNodeEnv } from '../utils/child-env'
import { clampTimerDelay } from '../utils/timer-delay'
import { ranOutOfMemory, type DbTrialOutcome, type DbTrialRequest } from './db-trial'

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

export type ReaderOutcome = DbReadOutcome | DbTrialOutcome

/** To the process, and from it. */
export type ReaderCommand = { t: 'job'; job: DbReadRequest | DbTrialRequest; fileIdleMs: number } | { t: 'release' }
export type ReaderMessage = { t: 'ready' } | { t: 'released' } | { t: 'running' } | { t: 'ran' } | { t: 'done'; outcome: ReaderOutcome }

interface Job {
  /** Pool key of the file (AdfDatabase.canonicalPathKey). */
  file: string
  request: DbReadRequest | DbTrialRequest
  timeoutMs: number
  settle: (outcome: ReaderOutcome) => void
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
  killed: ReaderOutcome | null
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

function enqueue(file: string, request: DbReadRequest | DbTrialRequest, opts: DbReadOptions = {}): Promise<ReaderOutcome> {
  const { signal } = opts
  const stopped: ReaderOutcome = { status: 'error', message: `the ${noun(request)} was stopped` }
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
 * Take `file` away from every reader that may hold it, and from the queries
 * waiting for one, which would open it again. They all settle with 'retry'.
 * True when a reader held it: its handles go when the killed process is gone,
 * a moment after this returns.
 */
export function stopDbReaders(file: string): boolean {
  for (const job of waiting.filter((job) => job.file === file)) {
    waiting.splice(waiting.indexOf(job), 1)
    job.settle({ status: 'retry' })
  }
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
        command(idle[0], { t: 'release' })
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
  if (reader.ready) run(reader, job)
  else reader.timer = setTimeout(() => kill(reader, { status: 'unavailable' }), BOOT_TIMEOUT_MS)
}

function command(reader: Reader, message: ReaderCommand): void {
  reader.child.send(message)
}

function run(reader: Reader, job: Job): void {
  try {
    command(reader, { t: 'job', job: job.request, fileIdleMs: FILE_IDLE_MS })
  } catch (err) {
    // A parameter that cannot be sent.
    kill(reader, { status: 'error', message: String(err) })
    return
  }
  startClock(reader, job)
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

/** How to run db-process.ts: built, next to this module or to the folder of its chunk, or from the sources. */
function readerProgram(): string[] {
  const path = (name: string): string => fileURLToPath(new URL(name, import.meta.url))
  if (/\.ts$/.test(path(''))) return ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, path('./db-process.ts')]
  const built = ['./db-process.js', '../db-process.js', './db-process.mjs', '../db-process.mjs'].map(path).find((file) => existsSync(file))
  if (!built) throw new Error(`db-process is not part of this build (looked next to ${path('')})`)
  return [built]
}

function startReader(): Reader {
  const child = spawn(process.execPath, readerProgram(), {
    env: minimalNodeEnv(),
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
  })
  const reader: Reader = { child, ready: false, file: null, job: null, releasing: false, killed: null, timer: undefined }
  readers.add(reader)
  child.on('message', (m: ReaderMessage) => onMessage(reader, m))
  child.on('exit', (code) => onGone(reader, code))
  child.on('error', (err) => {
    console.error('[DbReader] Query process failed:', err)
    // A process that never started has no exit event.
    if (child.pid === undefined) onGone(reader)
  })
  return reader
}

function onMessage(reader: Reader, m: ReaderMessage): void {
  if (reader.killed) return
  if (m.t === 'ready') {
    reader.ready = true
    clearTimeout(reader.timer)
    if (reader.job) run(reader, reader.job)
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
function kill(reader: Reader, outcome: ReaderOutcome): void {
  if (reader.killed) return
  clearTimeout(reader.timer)
  reader.killed = outcome
  // SIGKILL: nothing else reaches a process inside sqlite3_step.
  reader.child.kill('SIGKILL')
}

function onGone(reader: Reader, exitCode?: number | null): void {
  if (!readers.delete(reader)) return
  clearTimeout(reader.timer)
  if (reader.killed ? reader.killed.status === 'unavailable' : !reader.ready) {
    console.error(`[DbReader] The query process did not start (exit code ${exitCode ?? 'none'}). This query runs in the main process, where nothing can stop it.`)
  }
  if (reader.job) reader.job.settle(reader.killed ?? (reader.ready ? { status: 'error', message: endedItself(reader.job.request) } : { status: 'unavailable' }))
  pump()
}

function endedItself(request: DbReadRequest | DbTrialRequest): string {
  if (isTrial(request) && ranOutOfMemory(request)) {
    return `the statement needs more than ${Math.round(request.maxMemoryBytes / 1_048_576)} MB of memory for sorting or temporary results`
  }
  return `the ${noun(request)} process ended unexpectedly`
}
