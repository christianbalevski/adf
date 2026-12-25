/**
 * Tries out one write statement for db-trial.ts, which says why, in the
 * process of db-process.ts.
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import type { ReaderMessage } from './db-reader'
import type { DbTrialOutcome, DbTrialRequest, DbTrialResult } from './db-trial'

type Db = Database.Database
interface SchemaRow { type: string; name: string; tbl_name: string; rootpage: number; sql: string | null }

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`
const text = (value: string): string => `'${value.replaceAll("'", "''")}'`
const numbered = (prefix: string, list: string[]): string => list.map((_, i) => prefix + i).join(', ')

/** Ends this process when it takes too much memory. A thread, as the statement blocks this one. */
let memoryWatch: Worker | null = null
function watchMemory(limit: number, note: string): void {
  memoryWatch ??= new Worker(`
    let limit = Infinity, note = ''
    require('worker_threads').parentPort.on('message', (m) => { limit = m.limit; note = m.note })
    setInterval(() => {
      if (process.memoryUsage.rss() <= limit) return
      require('fs').writeFileSync(note, '')
      process.kill(process.pid, 'SIGKILL')
    }, 50)
  `, { eval: true })
  memoryWatch.unref()
  memoryWatch.postMessage({ limit, note })
}

export function runTrial(job: DbTrialRequest, send: (message: ReaderMessage) => void): DbTrialOutcome {
  watchMemory(process.memoryUsage.rss() + job.maxMemoryBytes, job.memoryNote)
  try {
    // "If not exists" has to see everything there is.
    const alone = !job.usesVirtualTable && !/\bif\s+not\s+exists\b/i.test(job.sql)
    return (alone ? attempt(job, 'alone', send) : null) ?? attempt(job, 'all', send)!
  } finally {
    watchMemory(Infinity, '')
  }
}

/** One run, on a copy of the written tables 'alone', or of 'all' in reach. Null when the first is not enough. */
function attempt(job: DbTrialRequest, kind: 'alone' | 'all', send: (message: ReaderMessage) => void): DbTrialOutcome | null {
  // An ATTACH opens files the way the first was opened. So nothing is created
  // when the agent has been closed and its file moved meanwhile.
  const file = join(job.dir, `${kind}.db`)
  writeFileSync(file, '')
  const s = new Database(file, { fileMustExist: true })
  const attach = (): void => { s.prepare('ATTACH ? AS src').run(job.path) }
  try {
    s.unsafeMode(true)
    s.pragma(`encoding = "${job.encoding}"`)
    s.pragma(`page_size = ${job.pageSize}`)
    s.pragma('synchronous = OFF')
    s.pragma('cache_size = -65536')
    s.pragma('temp_store = MEMORY')
    const maxPages = Math.floor(job.maxCopyBytes / job.pageSize)
    s.pragma(`max_page_count = ${maxPages}`)
    s.loadExtension(job.vecPath)
    attach()
    if (s.pragma('src.schema_version', { simple: true }) !== job.schemaVersion) return { status: 'retry' }
    const copied = copyTables(s, job, kind === 'alone')
    if (copied === null) return null
    if (copied === 'retry') return { status: 'retry' }
    const before = definitions(s)
    if (kind === 'all') s.exec('DETACH src')

    let stmt: Database.Statement
    try {
      stmt = s.prepare(job.sql)
      const program = s.prepare(`EXPLAIN ${job.sql}`).all(...(job.params ?? [])) as Array<{ opcode: string; p1: number; p2: number }>
      if (program.some((op) => op.opcode === 'Transaction' && op.p1 > 1 && op.p2 !== 0)) throw new Error('it writes outside the copy')
    } catch (err) {
      // The agent's own connection has accepted it, so the copy is lacking something.
      if (kind === 'alone') return null
      throw err
    }
    s.pragma(`max_page_count = ${Math.min(maxPages, (s.pragma('page_count', { simple: true }) as number) + Math.ceil(job.maxGrowthBytes / job.pageSize))}`)
    // Real calls, not a stand-in for the functions: triggers count on them moving.
    setCounters(s, job.counters)
    const total = s.prepare('SELECT total_changes()').pluck()
    const totalBefore = total.get() as number
    let changes = 0
    let error: string | null = null
    let full = false
    // The time limit of the statement holds between the two messages.
    send({ t: 'running' })
    const started = performance.now()
    try {
      changes = stmt.run(...(job.params ?? [])).changes
    } catch (err) {
      full = (err as { code?: string }).code === 'SQLITE_FULL'
      error = full ? `the statement needs more than ${Math.round(job.maxGrowthBytes / 1048576)} MB of new space, or the disk is full` : String(err)
    }
    const ms = performance.now() - started
    send({ t: 'ran' })
    const counters = s.prepare('SELECT changes(), last_insert_rowid()').safeIntegers().raw().get() as bigint[]
    const written = (total.get() as number) - totalBefore
    if (full || (error !== null && written === 0)) return { status: 'ran', result: { file: s.name, steps: [], changes, counters, error, pages: null } }
    if (ms < job.repeatWithinMs + written / 1000) return { status: 'ran', result: null }
    s.pragma(`max_page_count = ${maxPages}`)
    if (kind === 'all') attach()
    return { status: 'ran', result: s.transaction((): DbTrialResult => {
      const steps = collect(s, job, before)
      storeCounters(s, counters)
      return { file: s.name, steps, changes, counters, error, pages: pagesOf(s, job, copied) }
    })() }
  } catch (err) {
    if ((err as { code?: string }).code !== 'SQLITE_FULL') throw err
    return { status: 'error', message: `the statement may be slow, and a copy of its tables to try it on takes more than ${Math.round(job.maxCopyBytes / 1048576)} MB, half of the free disk space` }
  } finally {
    s.close()
  }
}

const readSchema = (s: Db): SchemaRow[] => s.prepare('SELECT type, name, tbl_name, rootpage, sql FROM src.sqlite_master ORDER BY rowid').all() as SchemaRow[]

/**
 * The tables, views and triggers the statement can reach: whatever it names,
 * and from there everything whose definition names, or is named by, one of
 * them. By plain text search, so too many rather than too few. Never the
 * agent's own adf_* tables, which hold its keys.
 */
function reachable(schema: SchemaRow[], job: DbTrialRequest): SchemaRow[] {
  const groups = new Map<string, { ddl: string; plain: boolean }>()
  for (const row of schema) {
    if (/^(adf_|sqlite_)/i.test(row.tbl_name)) continue
    const key = row.tbl_name.toLowerCase()
    const group = groups.get(key) ?? { ddl: '', plain: /^[a-z0-9_]+$/.test(key) }
    group.ddl += `${(row.sql ?? '').toLowerCase()}\n`
    groups.set(key, group)
  }
  const found = new Set<string>()
  let named = `${job.sql.toLowerCase()}\n${job.writes.join('\n')}`
  for (let size = -1; size !== found.size;) {
    size = found.size
    for (const [key, group] of groups) {
      if (found.has(key)) continue
      if (group.plain && !named.includes(key) && ![...found].some((other) => group.ddl.includes(other))) continue
      found.add(key)
      named += `\n${group.ddl}`
    }
  }
  return schema.filter((row) => found.has(row.tbl_name.toLowerCase()))
}

/** How to address the rows of a table: its stored columns and what identifies a row. */
function shape(s: Db, name: string): { stored: string[]; key: string[]; all: string[] } {
  const columns = s.pragma(`main.table_xinfo(${quote(name)})`) as Array<{ name: string; pk: number; hidden: number }>
  const stored = columns.filter((c) => c.hidden === 0).map((c) => quote(c.name))
  const { wr } = (s.pragma('table_list') as Array<{ schema: string; name: string; wr: number }>).find((t) => t.schema === 'main' && t.name === name)!
  if (wr) return { stored, key: columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => quote(c.name)), all: stored }
  const names = columns.map((c) => c.name.toLowerCase())
  const rowid = ['_rowid_', 'rowid', 'oid'].find((alias) => !names.includes(alias))
  if (!rowid) throw new Error(`table ${name} hides its rowid`)
  return { stored, key: [rowid], all: [rowid, ...stored] }
}

/** Views, triggers and foreign keys look for other tables in the copy only. */
function standsAlone(rows: SchemaRow[]): boolean {
  return !rows.some((row) => row.type === 'view' || row.type === 'trigger' || row.rootpage === 0 || /references/i.test(row.sql ?? ''))
}

/** Build the copy, and return what is in it. 'retry' when the schema is no longer the one the statement was checked against. */
function copyTables(s: Db, job: DbTrialRequest, alone: boolean): SchemaRow[] | 'retry' | null {
  s.pragma('foreign_keys = OFF')
  s.pragma('ignore_check_constraints = ON')
  s.pragma('writable_schema = ON')
  const copied = s.transaction((): SchemaRow[] | 'retry' | null => {
    if (s.pragma('src.schema_version', { simple: true }) !== job.schemaVersion) return 'retry'
    const all = reachable(readSchema(s), job)
    if (alone && !standsAlone(all)) return null
    const mine = alone ? all.filter((row) => job.writes.includes(row.tbl_name.toLowerCase())) : all
    const tables = mine.filter((row) => row.type === 'table' && row.rootpage > 0)
    for (const t of tables) {
      s.exec(t.sql!)
      const columns = shape(s, t.name).all.join(', ')
      s.exec(`INSERT INTO main.${quote(t.name)} (${columns}) SELECT ${columns} FROM src.${quote(t.name)}`)
    }
    for (const row of mine) if (row.type === 'index' && row.sql) s.exec(row.sql)
    if (s.prepare("SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence'").get()) {
      s.exec(`DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM src.sqlite_sequence WHERE name IN (${tables.map((t) => text(t.name)).join(', ')})`)
    }
    // As VACUUM does it: their storage is already here, and a trigger must not have fired for the copy.
    const rest = mine.filter((row) => row.type === 'view' || row.type === 'trigger' || (row.type === 'table' && row.rootpage === 0))
    const add = s.prepare('INSERT INTO main.sqlite_master (type, name, tbl_name, rootpage, sql) VALUES (?, ?, ?, 0, ?)')
    for (const row of rest) add.run(row.type, row.name, row.tbl_name, row.sql)
    return all
  })()
  s.pragma('writable_schema = RESET')
  s.pragma('ignore_check_constraints = OFF')
  s.pragma('foreign_keys = ON')
  return copied
}

/** SQL that turns src.<table> into main.<table>, with this database attached as "trial". */
function difference(s: Db, name: string, n: number): string[] {
  const { stored, key, all } = shape(s, name)
  const t = quote(name)
  const of = (table: string, list: string[]): string => list.map((c) => `${table}.${c}`).join(', ')
  const matches = (x: string, y: string): string => key.map((k) => `${x}.${k} = ${y}.${k} COLLATE BINARY`).join(' AND ')
  // As lists: an AND for each column is an expression SQLite refuses for wide tables.
  const list = (table: string, of: (column: string) => string): string => `(${stored.map((c) => of(`${table}.${c}`)).join(', ')})`
  const binary = (c: string): string => `${c} COLLATE BINARY`
  const type = (c: string): string => `typeof(${c})`
  const same = `${list('a', binary)} IS ${list('b', binary)} AND ${list('a', type)} IS ${list('b', type)}`
  // Columns without a type, so every value stays what it is. In order of the
  // key, and by itself: reading it back is one pass, whatever the table's keys.
  s.exec(`CREATE TABLE main.adf_old${n} (${numbered('k', key)}); CREATE TABLE main.adf_new${n} (${numbered('c', all)})`)
  s.exec(`INSERT INTO main.adf_old${n} SELECT ${of('a', key)} FROM src.${t} a LEFT JOIN main.${t} b ON ${matches('b', 'a')} WHERE b.${key[0]} IS NULL`)
  s.exec(`INSERT INTO main.adf_new${n} SELECT ${of('b', all)} FROM main.${t} b LEFT JOIN src.${t} a ON ${matches('a', 'b')} WHERE a.${key[0]} IS NULL OR NOT (${same})`)
  const any = (table: string): boolean => s.prepare(`SELECT 1 FROM main.${table}`).get() !== undefined
  const steps: string[] = []
  if (any(`adf_old${n}`)) steps.push(any(t)
    ? `DELETE FROM main.${t} WHERE (${key.map((k) => `${k} COLLATE BINARY`).join(', ')}) IN (SELECT ${numbered('k', key)} FROM trial.adf_old${n})`
    : `DELETE FROM main.${t}`)
  // Replaces the row with the same key. And a row it takes a unique value over
  // from: that one has another value now, so it is in this list too.
  if (any(`adf_new${n}`)) steps.push(`INSERT OR REPLACE INTO main.${t} (${all.join(', ')}) SELECT ${numbered('c', all)} FROM trial.adf_new${n}`)
  if (steps.length === 0) return []
  // Its triggers have already done their work in the copy.
  const triggers = s.prepare("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE ORDER BY rowid").all(name) as Array<{ name: string; sql: string }>
  return [...triggers.map((g) => `DROP TRIGGER main.${quote(g.name)}`), ...steps, ...triggers.map((g) => g.sql)]
}

/** The agent's tables, views and triggers in the copy. */
function definitions(s: Db): SchemaRow[] {
  return (s.prepare('SELECT name, type, tbl_name, rootpage, sql FROM main.sqlite_master').all() as SchemaRow[]).filter((row) => !/^(adf|sqlite)_/.test(row.name))
}

function collect(s: Db, job: DbTrialRequest, before: SchemaRow[]): string[] {
  const after = definitions(s)
  const has = (rows: SchemaRow[], name: string): boolean => rows.some((row) => row.name === name)
  const isVirtual = (row: SchemaRow): boolean => row.type === 'table' && row.rootpage === 0
  // A new virtual table is made there as well, storage included.
  if (after.some((row) => isVirtual(row) && !has(before, row.name))) return [job.sql]
  const isStorage = (name: string): boolean => job.usesVirtualTable && before.some((v) => isVirtual(v) && name.toLowerCase().startsWith(`${v.name.toLowerCase()}_`))
  const steps: string[] = []
  const compared: string[] = []
  for (const t of after.filter((row) => row.type === 'table' && row.rootpage > 0)) {
    if (!has(before, t.name)) {
      const columns = shape(s, t.name).all.join(', ')
      steps.push(t.sql!)
      if (s.prepare(`SELECT 1 FROM main.${quote(t.name)}`).get()) steps.push(`INSERT INTO main.${quote(t.name)} (${columns}) SELECT ${columns} FROM trial.${quote(t.name)}`)
    } else if (job.writes.includes(t.name.toLowerCase()) || isStorage(t.name)) {
      steps.push(...difference(s, t.name, compared.length))
      compared.push(text(t.name))
    }
  }
  // Foreign keys are off there: what this would do to other tables is above.
  if (before.some((row) => row.type === 'table' && !has(after, row.name))) steps.push(job.sql)
  // Where AUTOINCREMENT goes on.
  const names = compared.join(', ')
  if (s.prepare("SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence'").get()
    && s.prepare(`SELECT 1 FROM main.sqlite_sequence WHERE name IN (${names})`).get()) {
    steps.push(`DELETE FROM main.sqlite_sequence WHERE name IN (${names})`,
      `INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM trial.sqlite_sequence WHERE name IN (${names})`)
  }
  return steps
}

/**
 * The pages of these tables in the agent's file, when asked for: whoever writes
 * to a table writes at least one of them. sqlite_sequence is not among them, as
 * every AUTOINCREMENT table shares it and only changes it with its own rows.
 */
function pagesOf(s: Db, job: DbTrialRequest, rows: SchemaRow[]): number[] | null {
  if (!job.wantPages) return null
  const pages = s.prepare("SELECT pageno FROM dbstat('src') WHERE name = ?").pluck()
  return rows.filter((row) => row.rootpage > 0).flatMap((row) => pages.all(row.name) as number[])
}

const FILL = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT NULL FROM n LIMIT ?'

/** Makes changes() and last_insert_rowid() return `counters` next. */
function setCounters(s: Db, counters: bigint[]): void {
  s.exec('CREATE TEMP TABLE adf_many (x); CREATE TEMP TABLE adf_one (x)')
  s.prepare(`INSERT INTO temp.adf_many ${FILL}`).run(counters[0])
  s.prepare('INSERT INTO temp.adf_one (rowid) VALUES (?)').run(counters[1])
  s.exec('DELETE FROM temp.adf_many')
}

/** For AdfDatabase.applyTrial, which sets the counters of the agent's connection as setCounters does. */
function storeCounters(s: Db, counters: bigint[]): void {
  s.exec('CREATE TABLE main.adf_many (x); CREATE TABLE main.adf_one (x)')
  s.prepare(`INSERT INTO main.adf_many ${FILL}`).run(counters[0])
}
