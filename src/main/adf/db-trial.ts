/**
 * Runs an agent's slow write statement first in a separate process, on a
 * private copy of the tables involved, and then puts only the rows it changed
 * into the agent's file.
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
 * A statement that turned out to be quick, or quicker than bringing over that
 * many rows, simply runs again on the file itself.
 *
 * A DELETE or UPDATE of one table first runs without its writes, which needs
 * no copy: see withoutWrites.
 */

import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { totalmem, tmpdir } from 'node:os'
import { join } from 'node:path'

export interface DbTrialRequest {
  path: string
  /** Private directory for the copy. */
  dir: string
  sql: string
  params: unknown[] | undefined
  /** Tables the statement writes to, triggers and foreign keys included. */
  writes: string[]
  usesVirtualTable: boolean
  schemaVersion: number
  encoding: string
  pageSize: number
  /** changes() and last_insert_rowid() of the agent's own connection. */
  counters: bigint[]
  vecPath: string
  /** The copy may grow by this much, */
  maxGrowthBytes: number
  /** and the process by this much, for sorting and temporary results. */
  maxMemoryBytes: number
  /** See REPEAT_WITHIN_MS. */
  repeatWithinMs: number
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
}

/**
 * How much a statement may add to the database. A runaway writes some 100 MB/s,
 * so this stops one in seconds, well before the time limit fills a disk. It
 * also bounds how long bringing the rows over can take.
 */
export const MAX_GROWTH_BYTES = 1024 * 1024 * 1024

/** Memory for sorts and temporary results; they would otherwise end up in this process. */
export const MAX_MEMORY_BYTES = Math.min(1024 * 1024 * 1024, Math.floor(totalmem() / 4))

/**
 * A statement that took no longer than this in the trial runs again in place,
 * plus a microsecond for each row: about what bringing over that row takes.
 */
export const REPEAT_WITHIN_MS = 30

const DIR_PREFIX = 'adf-db-write-'
const MEMORY_NOTE = 'out-of-memory'
let swept = false

/** A private directory (mode 0700) for one trial. */
export function createTrialDir(): Promise<string> {
  if (!swept) {
    swept = true
    void removeLeftovers()
  }
  return mkdtemp(join(tmpdir(), `${DIR_PREFIX}${process.pid}-`))
}

export function removeTrialDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    .catch((err) => console.warn('[DbTrial] Could not remove a temporary database:', err))
}

/** Of a runtime that crashed during a trial. */
async function removeLeftovers(): Promise<void> {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    const pid = name.startsWith(DIR_PREFIX) ? parseInt(name.slice(DIR_PREFIX.length), 10) : NaN
    if (pid > 0 && !isAlive(pid)) await removeTrialDir(join(tmpdir(), name))
  }
}

/** Whether the process of this trial ended because of maxMemoryBytes. */
export function ranOutOfMemory(request: DbTrialRequest): boolean {
  return existsSync(join(request.dir, MEMORY_NOTE))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The part of the helper process (see db-reader.ts) that runs a trial. */
export const TRIAL_SRC = `
const quote = (name) => '"' + name.replaceAll('"', '""') + '"'
const text = (value) => "'" + value.replaceAll("'", "''") + "'"

/** Ends this process when it takes too much memory. A thread, as the statement blocks this one. */
let memoryWatch = null
function watchMemory(job) {
  const { Worker } = require('worker_threads')
  const start = process.memoryUsage.rss()
  memoryWatch = memoryWatch || new Worker(\`
    const { writeFileSync } = require('fs')
    let limit = Infinity, note = ''
    require('worker_threads').parentPort.on('message', (m) => { limit = m.limit; note = m.note })
    setInterval(() => {
      if (process.memoryUsage.rss() <= limit) return
      writeFileSync(note, '')
      process.kill(process.pid, 'SIGKILL')
    }, 50)
  \`, { eval: true })
  memoryWatch.unref()
  memoryWatch.postMessage({ limit: start + job.maxMemoryBytes, note: job.dir + '/${MEMORY_NOTE}' })
}

/**
 * The tables, views and triggers the statement can reach: whatever it names,
 * and from there everything whose definition names, or is named by, one of
 * them. By plain text search, so too many rather than too few.
 */
function reachable(schema, job) {
  const lower = (s) => s.toLowerCase()
  const groups = new Map()
  for (const row of schema) {
    if (/^(adf_|sqlite_)/i.test(row.tbl_name)) continue
    const key = lower(row.tbl_name)
    const group = groups.get(key) || { key, ddl: '', plain: /^[a-z0-9_]+$/.test(key) }
    group.ddl += lower(row.sql || '') + '\\n'
    groups.set(key, group)
  }
  const found = new Set()
  let named = lower(job.sql) + '\\n' + job.writes.join('\\n')
  for (let size = -1; size !== found.size;) {
    size = found.size
    for (const g of groups.values()) {
      if (found.has(g.key)) continue
      if (g.plain && !named.includes(g.key) && ![...found].some((key) => g.ddl.includes(key))) continue
      found.add(g.key)
      named += '\\n' + g.ddl
    }
  }
  return found
}

/** How to address the rows of a table: its stored columns and what identifies a row. */
function shape(s, name, db = 'main') {
  const columns = s.pragma(db + '.table_xinfo(' + quote(name) + ')')
  const stored = columns.filter((c) => c.hidden === 0).map((c) => quote(c.name))
  const { wr } = s.pragma('table_list').find((t) => t.schema === db && t.name === name)
  if (wr) return { stored, key: columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => quote(c.name)), all: stored }
  const names = columns.map((c) => c.name.toLowerCase())
  const rowid = ['_rowid_', 'rowid', 'oid'].find((alias) => !names.includes(alias))
  if (!rowid) throw new Error('table ' + name + ' hides its rowid')
  return { stored, key: [rowid], all: [rowid, ...stored] }
}

/** Views, triggers and foreign keys look for other tables in the copy only. */
function standsAlone(rows) {
  return !rows.some((row) => row.type === 'view' || row.type === 'trigger' || row.rootpage === 0 || /references/i.test(row.sql || ''))
}

/** For AdfDatabase.applyTrial, which sets the counters of the agent's connection as setCounters does. */
function storeCounters(s, counters) {
  s.exec('CREATE TABLE main.adf_many (x); CREATE TABLE main.adf_one (x)')
  s.prepare('INSERT INTO main.adf_many' + FILL).run(counters[0])
}

/**
 * Finds the rows a DELETE or UPDATE is about, in the agent's file itself: its
 * table is a view here, with triggers that only note the key of each row. That
 * is all there is to a DELETE. An UPDATE has to be quick or without rows, or
 * else it still needs the copy. Null: it does, or this is not possible.
 */
function withoutWrites(s, job) {
  const verb = /^\\s*(delete|update)\\b/i.exec(job.sql)
  const [table] = job.writes
  // Named twice, it could notice that rows are missing, or the extra column.
  if (!verb || job.writes.length !== 1 || job.sql.toLowerCase().split(table).length !== 2 || /\\breturning\\b/i.test(job.sql)) return null
  if (s.pragma('src.schema_version', { simple: true }) !== job.schemaVersion) return { status: 'retry' }
  const schema = s.prepare('SELECT type, name, tbl_name, rootpage, sql FROM src.sqlite_master').all()
  const found = reachable(schema, job)
  if (!standsAlone(schema.filter((row) => found.has(row.tbl_name.toLowerCase())))) return null
  const { name } = schema.find((row) => row.type === 'table' && row.name.toLowerCase() === table)
  const { key, stored } = shape(s, name, 'src')
  const bytes = (list) => list.map((c) => 'ifnull(octet_length(' + c + '), 0)').join(' + ') || '0'
  // Not the others: the view would load them for each row.
  const used = s.pragma('src.table_xinfo(' + quote(name) + ')').filter((c) => job.sql.toLowerCase().includes(c.name.toLowerCase())).map((c) => quote(c.name))
  let stmt, program
  try {
    s.exec('CREATE TABLE main.adf_old0 (' + names('k', key) + ', bytes)')
    s.exec('CREATE TEMP VIEW ' + quote(name) + ' AS SELECT ' + [...used, ...key.map((k, i) => k + ' AS adf_k' + i)].join(', ') + ' FROM src.' + quote(name))
    for (const event of ['DELETE', 'UPDATE']) {
      s.exec('CREATE TEMP TRIGGER adf_' + event + ' INSTEAD OF ' + event + ' ON ' + quote(name)
        + ' BEGIN INSERT INTO adf_old0 VALUES (' + names('old.adf_k', key) + ', ' + (event === 'DELETE' ? '0' : bytes(used.map((c) => 'new.' + c))) + '); END')
    }
    stmt = s.prepare(job.sql)
    program = s.prepare('EXPLAIN ' + job.sql).all(...(job.params || []))
  } catch {
    return null // For one, a view has no rowid and no indexes to name.
  }
  setCounters(s, job.counters)
  process.send({ t: 'running' })
  const started = performance.now()
  try { stmt.run(...(job.params || [])) } catch { return null }
  const ms = performance.now() - started
  process.send({ t: 'ran' })
  const changes = s.prepare('SELECT count(*) FROM main.adf_old0').pluck().get()
  if (changes > 0 && changes <= 1000 && ms < job.repeatWithinMs && repeatable(s, program)) {
    const size = s.prepare('SELECT (SELECT sum(bytes) FROM main.adf_old0) + (SELECT sum(' + bytes(stored) + ') FROM src.' + quote(name) + ' WHERE (' + key.join(', ') + ') IN (SELECT ' + names('k', key) + ' FROM main.adf_old0))').pluck().get()
    if (size <= 8 * 1048576) return { status: 'ran', result: null }
  }
  if (changes > 0 && verb[1].toLowerCase() === 'update') return null
  const counters = [BigInt(changes), job.counters[1]]
  storeCounters(s, counters)
  const steps = changes > 0 ? [deleteOld(quote(name), key, 0)] : []
  return { status: 'ran', result: { file: s.name, steps, changes, counters, error: null } }
}

/** Build the copy. False when the schema is no longer the one the statement was checked against. */
function copyTables(s, job, alone) {
  s.pragma('foreign_keys = OFF')
  s.pragma('ignore_check_constraints = ON')
  s.pragma('writable_schema = ON')
  const ok = s.transaction(() => {
    if (s.pragma('src.schema_version', { simple: true }) !== job.schemaVersion) return false
    const schema = s.prepare('SELECT type, name, tbl_name, rootpage, sql FROM src.sqlite_master ORDER BY rowid').all()
    const found = reachable(schema, job)
    let mine = schema.filter((row) => found.has(row.tbl_name.toLowerCase()))
    if (alone) {
      if (!standsAlone(mine)) return null
      mine = mine.filter((row) => job.writes.includes(row.tbl_name.toLowerCase()))
    }
    const tables = mine.filter((row) => row.type === 'table' && row.rootpage > 0)
    for (const t of tables) {
      s.exec(t.sql)
      const cols = shape(s, t.name).all.join(', ')
      s.exec('INSERT INTO main.' + quote(t.name) + ' (' + cols + ') SELECT ' + cols + ' FROM src.' + quote(t.name))
    }
    for (const row of mine) if (row.type === 'index' && row.sql) s.exec(row.sql)
    if (s.prepare("SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence'").get()) {
      const names = tables.map((t) => text(t.name)).join(', ')
      s.exec('DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM src.sqlite_sequence WHERE name IN (' + names + ')')
    }
    // As VACUUM does it: their storage is already here, and a trigger must not have fired for the copy.
    const rest = mine.filter((row) => row.type === 'view' || row.type === 'trigger' || (row.type === 'table' && row.rootpage === 0))
    const add = s.prepare('INSERT INTO main.sqlite_master (type, name, tbl_name, rootpage, sql) VALUES (?, ?, ?, 0, ?)')
    for (const row of rest) add.run(row.type, row.name, row.tbl_name, row.sql)
    return true
  })()
  s.pragma('writable_schema = RESET')
  s.pragma('ignore_check_constraints = OFF')
  s.pragma('foreign_keys = ON')
  return ok
}

const names = (prefix, list) => list.map((_, i) => prefix + i).join(', ')

/** SQL that deletes the rows with the keys in adf_old<n>. */
function deleteOld(table, key, n) {
  return 'DELETE FROM main.' + table + ' WHERE (' + key.map((k) => k + ' COLLATE BINARY').join(', ') + ') IN (SELECT ' + names('k', key) + ' FROM trial.adf_old' + n + ')'
}

/** SQL that turns src.<table> into main.<table>, with this database attached as "trial". */
function difference(s, name, n) {
  const { stored, key, all } = shape(s, name)
  const t = quote(name)
  const of = (table, list) => list.map((c) => table + '.' + c).join(', ')
  const matches = (x, y) => key.map((k) => x + '.' + k + ' = ' + y + '.' + k + ' COLLATE BINARY').join(' AND ')
  const same = stored.map((c) => '(a.' + c + ' IS b.' + c + ' COLLATE BINARY AND typeof(a.' + c + ') = typeof(b.' + c + '))').join(' AND ')
  // Columns without a type, so every value stays what it is. In order of the
  // key, and by itself: reading it back is one pass, whatever the table's keys.
  s.exec('CREATE TABLE main.adf_old' + n + ' (' + names('k', key) + '); CREATE TABLE main.adf_new' + n + ' (' + names('c', all) + ')')
  s.exec('INSERT INTO main.adf_old' + n + ' SELECT ' + of('a', key) + ' FROM src.' + t + ' a LEFT JOIN main.' + t + ' b ON ' + matches('b', 'a')
    + ' WHERE b.' + key[0] + ' IS NULL')
  s.exec('INSERT INTO main.adf_new' + n + ' SELECT ' + of('b', all) + ' FROM main.' + t + ' b LEFT JOIN src.' + t + ' a ON ' + matches('a', 'b')
    + ' WHERE a.' + key[0] + ' IS NULL OR NOT (' + same + ')')
  const any = (table) => s.prepare('SELECT 1 FROM main.' + table).get() !== undefined
  const steps = []
  if (any('adf_old' + n)) {
    steps.push(any(t) ? deleteOld(t, key, n) : 'DELETE FROM main.' + t)
  }
  // Replaces the row with the same key. And a row it takes a unique value over
  // from: that one has another value now, so it is in this list too.
  if (any('adf_new' + n)) steps.push('INSERT OR REPLACE INTO main.' + t + ' (' + all.join(', ') + ') SELECT ' + names('c', all) + ' FROM trial.adf_new' + n)
  if (steps.length === 0) return []
  // Its triggers have already done their work in the copy.
  const triggers = s.prepare("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE ORDER BY rowid").all(name)
  return [...triggers.map((g) => 'DROP TRIGGER main.' + quote(g.name)), ...steps, ...triggers.map((g) => g.sql)]
}

/** The agent's tables, views and triggers in the copy. */
function definitions(s) {
  return s.prepare("SELECT name, type, rootpage, sql FROM main.sqlite_master").all().filter((row) => !/^(adf|sqlite)_/.test(row.name))
}

function collect(s, job, before) {
  const after = definitions(s)
  const has = (rows, name) => rows.some((row) => row.name === name)
  const steps = []
  const storage = (name) => job.usesVirtualTable && before.some((v) => v.type === 'table' && v.rootpage === 0 && name.toLowerCase().startsWith(v.name.toLowerCase() + '_'))
  const tables = after.filter((row) => row.type === 'table' && row.rootpage > 0)
  // A new virtual table is made there as well, storage included.
  if (after.some((row) => row.type === 'table' && row.rootpage === 0 && !has(before, row.name))) return [job.sql]
  const compared = []
  for (const t of tables) {
    if (!has(before, t.name)) {
      const cols = shape(s, t.name).all.join(', ')
      steps.push(t.sql)
      if (s.prepare('SELECT 1 FROM main.' + quote(t.name)).get()) steps.push('INSERT INTO main.' + quote(t.name) + ' (' + cols + ') SELECT ' + cols + ' FROM trial.' + quote(t.name))
    } else if (job.writes.includes(t.name.toLowerCase()) || storage(t.name)) {
      steps.push(...difference(s, t.name, compared.length))
      compared.push(text(t.name))
    }
  }
  // Foreign keys are off there: what this would do to other tables is above.
  if (before.some((row) => row.type === 'table' && !has(after, row.name))) steps.push(job.sql)
  // Where AUTOINCREMENT goes on.
  const names = compared.join(', ')
  if (s.prepare("SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence'").get()
    && s.prepare('SELECT 1 FROM main.sqlite_sequence WHERE name IN (' + names + ')').get()) {
    steps.push('DELETE FROM main.sqlite_sequence WHERE name IN (' + names + ')',
      'INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM trial.sqlite_sequence WHERE name IN (' + names + ')')
  }
  return steps
}

const FILL = ' WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT NULL FROM n LIMIT ?'

/** Makes changes() and last_insert_rowid() return \`counters\` next. */
function setCounters(s, counters) {
  s.exec('CREATE TEMP TABLE adf_many (x); CREATE TEMP TABLE adf_one (x)')
  s.prepare('INSERT INTO temp.adf_many' + FILL).run(counters[0])
  s.prepare('INSERT INTO temp.adf_one (rowid) VALUES (?)').run(counters[1])
  s.exec('DELETE FROM temp.adf_many')
}

/**
 * Whether the statement does the same again on the same data, in the same
 * time: nothing in it depends on chance, the clock or the connection.
 */
function repeatable(s, program) {
  if (s.prepare("SELECT 1 FROM src.sqlite_master WHERE name LIKE 'sqlite_stat%'").get()) return false // Another plan there.
  const deterministic = new Set(s.prepare('SELECT name FROM pragma_function_list GROUP BY name HAVING min(flags & 2048) > 0').pluck().all())
  return program.every((op) => {
    if (!/^(Function|PureFunc|Agg)/.test(op.opcode) || typeof op.p4 !== 'string') return true
    const name = op.p4.replace(/\\(-?\\d+\\)$/, '')
    return deterministic.has(name) && !/date|time|julianday|epoch/.test(name)
  })
}

/** One run: without its writes, on a copy of the written tables 'alone', or of 'all' in reach. Null when that is not enough. */
function attempt(job, kind) {
  const alone = kind === 'alone'
  const file = job.dir + '/' + kind + '.db'
  const s = new Database(file)
  try {
    s.unsafeMode(true)
    s.pragma('encoding = "' + job.encoding + '"')
    s.pragma('page_size = ' + job.pageSize)
    s.pragma('synchronous = OFF')
    s.pragma('cache_size = -65536')
    s.pragma('temp_store = MEMORY')
    s.loadExtension(job.vecPath)
    s.prepare('ATTACH ? AS src').run(job.path)
    if (kind === 'none') return withoutWrites(s, job)
    const copied = copyTables(s, job, alone)
    if (copied === null) return null
    if (!copied) return { status: 'retry' }
    const before = definitions(s)
    if (!alone) s.exec('DETACH src')

    let stmt, program
    try {
      stmt = s.prepare(job.sql)
      program = s.prepare('EXPLAIN ' + job.sql).all(...(job.params || []))
      const writesElsewhere = program.some((op) => op.opcode === 'Transaction' && op.p1 > 1 && op.p2 !== 0)
      if (writesElsewhere) throw new Error('it writes outside the copy')
    } catch (e) {
      // The agent's own connection has accepted it, so the copy is lacking something.
      if (alone) return null
      throw e
    }
    s.pragma('max_page_count = ' + (s.pragma('page_count', { simple: true }) + Math.ceil(job.maxGrowthBytes / job.pageSize)))
    // Real calls, not a stand-in for the functions: triggers count on them moving.
    setCounters(s, job.counters)
    const total = s.prepare('SELECT total_changes()').pluck()
    const totalBefore = total.get()
    let changes = 0
    let error = null
    let full = false
    process.send({ t: 'running' })
    const started = performance.now()
    try {
      changes = stmt.run(...(job.params || [])).changes
    } catch (e) {
      full = e.code === 'SQLITE_FULL'
      error = full ? 'the statement needs more than ' + Math.round(job.maxGrowthBytes / 1048576) + ' MB of new space, or the disk is full' : String(e)
    }
    const ms = performance.now() - started
    process.send({ t: 'ran' })
    const counters = s.prepare('SELECT changes(), last_insert_rowid()').safeIntegers().raw().get()
    if (full || (error !== null && total.get() === totalBefore)) return { status: 'ran', result: { file, steps: [], changes, counters, error } }
    s.pragma('max_page_count = 4294967294')
    if (!alone) s.prepare('ATTACH ? AS src').run(job.path)
    if (ms < job.repeatWithinMs + (total.get() - totalBefore) / 1000 && repeatable(s, program)) return { status: 'ran', result: null }
    const steps = s.transaction(() => {
      const list = collect(s, job, before)
      storeCounters(s, counters)
      return list
    })()
    return { status: 'ran', result: { file, steps, changes, counters, error } }
  } finally {
    s.close()
  }
}

function trial(job) {
  watchMemory(job)
  try {
    // "If not exists" has to see everything there is.
    const alone = !job.usesVirtualTable && !/\\bif\\s+not\\s+exists\\b/i.test(job.sql)
    return (alone && (attempt(job, 'none') || attempt(job, 'alone'))) || attempt(job, 'all')
  } finally {
    memoryWatch.postMessage({ limit: Infinity, note: '' })
  }
}
`
