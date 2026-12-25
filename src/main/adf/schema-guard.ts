/**
 * The schema an .adf file may bring along.
 *
 * 1. Its schema table holds only rows that SQLite writes itself, and SQLite
 *    loaded exactly those objects. What follows can then trust both the stored
 *    SQL and SQLite's own answers. Any other file is refused.
 * 2. The built-in adf_* tables are plain tables, declared without rules that
 *    let SQLite change their rows. Any other file is refused.
 * 3. A trigger, view or virtual table that acts on them comes from outside
 *    (the runtime creates tables and indexes, db_execute creates local_*
 *    objects) and is removed.
 *
 * openAdfForWrite is the way to a read-write connection. Only AdfDatabase
 * opens files itself, and calls enforceAdfSchema before its first write and
 * checkAdfSchema before a read-only peek.
 */

import { basename } from 'path'
import Database from 'better-sqlite3'
import { cleanText } from '../../shared/utils/review-text'

interface SchemaRow { type: string; name: string; tbl_name: string; rootpage: number; sql: string | null }

const VIRTUAL_TABLE = /^CREATE VIRTUAL TABLE /
/** A built-in or SQLite-internal table named anywhere, quoted or not. */
const SYSTEM_TABLE = /(?<!\w)(?:adf|sqlite)_/i
/** A virtual table option whose value is a built-in table, as FTS external content. */
const SYSTEM_TABLE_OPTION = /=\s*["'`[]*adf_/i

/**
 * True for the SQL of a trigger, view or virtual table that involves a
 * system table. One that involves only local_* tables is the agent's own.
 */
export function actsOnSystemTables(sql: string): boolean {
  if (/^CREATE (?:TABLE|INDEX|UNIQUE INDEX) /.test(sql)) return false
  return VIRTUAL_TABLE.test(sql) ? SYSTEM_TABLE_OPTION.test(sql) : SYSTEM_TABLE.test(sql)
}

/** SQLite compares names this way: ASCII letters without case, everything else as it is. */
const fold = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** Tables of its own that SQLite keeps in the schema table. */
const SQLITE_TABLE = /^sqlite_(?:sequence|stat[1-4])$/

/** Whether SQLite writes a row like this. It keeps the object's kind as the start of the SQL, and page 1 is the schema table. */
function isOrdinaryRow({ type, name, tbl_name, rootpage, sql }: Record<keyof SchemaRow, unknown>): boolean {
  if (typeof name !== 'string' || typeof tbl_name !== 'string' || `${name}${tbl_name}${sql}`.includes('\0')) return false
  const paged = Number.isInteger(rootpage) && (rootpage as number) > 1
  if (type === 'index' && sql === null) return paged && name.startsWith('sqlite_autoindex_')
  if (typeof sql !== 'string') return false
  // Reserved names: SQLite's own tables, and the pragma functions asked below.
  if (/^(?:sqlite|pragma)_/.test(fold(name)) && !(type === 'table' && SQLITE_TABLE.test(name))) return false
  switch (type) {
    case 'table': return tbl_name === name && (paged ? sql.startsWith('CREATE TABLE ') : rootpage === 0 && VIRTUAL_TABLE.test(sql))
    case 'index': return paged && /^CREATE (?:UNIQUE )?INDEX /.test(sql)
    case 'view': return tbl_name === name && rootpage === 0 && sql.startsWith('CREATE VIEW ')
    case 'trigger': return rootpage === 0 && sql.startsWith('CREATE TRIGGER ')
    default: return false
  }
}

const hasDuplicates = (values: unknown[]): boolean => new Set(values).size < values.length

/** The schema table, once it is certain that it says what SQLite loaded. */
function readSchema(db: Database.Database, label: string): SchemaRow[] {
  const refuse = (): never => { throw new AdfSchemaAlteredError(label) }
  // sqlite_master is the one name that no object in a file can take over.
  const rows = db.prepare('SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master').all() as SchemaRow[]
  if (!rows.every(isOrdinaryRow)) refuse()
  if (hasDuplicates(rows.map((r) => (r.type === 'trigger' ? 'trigger ' : '') + fold(r.name)))) refuse()
  if (hasDuplicates(rows.filter((r) => r.rootpage > 0).map((r) => r.rootpage))) refuse()

  const loaded = db.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND name <> 'sqlite_schema'").all() as Array<{ name: string; type: string }>
  const kinds = new Map(loaded.map((t) => [t.name, t.type]))
  const listed = rows.filter((r) => r.type === 'table' || r.type === 'view')
  if (loaded.length !== listed.length || listed.some((r) => !kinds.has(r.name) || (r.type === 'view') !== (kinds.get(r.name) === 'view'))) refuse()
  const indexes = db.prepare(
    "SELECT t.name AS tbl, i.name AS name FROM pragma_table_list t JOIN pragma_index_list(t.name) i WHERE t.schema = 'main'"
  ).all() as Array<{ tbl: string; name: string }>
  const indexed = new Map(indexes.map((i) => [i.name, i.tbl]))
  if (rows.some((r) => r.type === 'index' && indexed.get(r.name) !== r.tbl_name)) refuse()

  // A virtual table named `adf` owns the adf_* tables beside it.
  const altered = loaded.filter((t) => /^adf(?:_|$)/.test(fold(t.name)) && (t.type !== 'table' || t.name !== fold(t.name))).map((t) => t.name)
  if (altered.length > 0) throw new AdfSchemaAlteredError(label, altered)
  return rows
}

/**
 * Built-in tables declared as no ADF version declares them, in a way that lets
 * SQLite change, drop or misread their rows: a foreign key, a generated column,
 * a unique key besides the primary key, a conflict clause, a collation, or a
 * yes/no column kept as text. Other local differences (an extra column, another
 * order, the columns of an older version) are fine. A local_* table may
 * reference a built-in one: its foreign key only changes its own rows.
 */
const ALTERED_TABLES = `
  SELECT t.name FROM pragma_table_list t WHERE t.schema = 'main' AND t.name LIKE 'adf\\_%' ESCAPE '\\' AND (
    EXISTS (SELECT 1 FROM pragma_foreign_key_list(t.name))
    OR EXISTS (SELECT 1 FROM pragma_index_list(t.name) WHERE "unique" AND origin <> 'pk')
    OR EXISTS (SELECT 1 FROM pragma_table_xinfo(t.name) WHERE hidden <> 0 OR (type NOT LIKE '%INT%' AND lower(name) IN
      ('authorized', 'code_access', 'requires_authorization', 'executor_managed', 'locked', 'warm', 'expired')))
  )`

function alteredTables(db: Database.Database, rows: SchemaRow[]): string[] {
  // SQLite does not list conflict clauses and collations, which no table can have without the keyword.
  const worded = rows.filter((r) => r.type === 'table' && r.name.startsWith('adf_') && /CONFLICT|COLLATE/i.test(r.sql ?? '')).map((r) => r.name)
  return [...new Set([...worded, ...db.prepare(ALTERED_TABLES).pluck().all() as string[]])]
}

/** A name from the file, which must not add a line to the message or reorder it. */
function shownName(name: string): string {
  const chars = [...cleanText(name)]
  return chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : chars.join('')
}

/** The file's database structure is not one that ADF makes. It was not changed. `tables`: the built-in tables that differ. */
export class AdfSchemaAlteredError extends Error {
  readonly code = 'schema_altered'
  constructor(label: string, names: string[] = []) {
    const tables = names.map(shownName)
    super(
      `${label} cannot be opened. ` +
      (tables.length === 0
        ? 'Its database structure was edited in a way that ADF never does'
        : `Its built-in ${tables.length === 1 ? 'table' : 'tables'} ${tables.join(', ')} ${tables.length === 1 ? 'has' : 'have'} rules that ADF never adds`) +
      ', which could change the agent after you review it. Ask whoever gave you the file for a copy made with ADF.'
    )
    this.name = 'AdfSchemaAlteredError'
  }
}

/** A read-write connection to an existing .adf file, its schema enforced. `label` names the file in messages. */
export function openAdfForWrite(filePath: string, label = basename(filePath)): Database.Database {
  const db = new Database(filePath, { fileMustExist: true })
  try {
    enforceAdfSchema(db, label)
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

/** Refuse a file that breaks rule 1 or 2. Returns what rule 3 names. Writes nothing. */
export function checkAdfSchema(db: Database.Database, label: string): SchemaRow[] {
  // One transaction: SQLite's answers and the schema rows are of one state of the file.
  return db.transaction(() => {
    const rows = readSchema(db, label)
    const altered = alteredTables(db, rows)
    if (altered.length > 0) throw new AdfSchemaAlteredError(label, altered)
    return rows.filter((r) => r.sql !== null && actsOnSystemTables(r.sql))
  })()
}

/**
 * Refuse a file that breaks rule 1 or 2, and remove what rule 3 names. Writes
 * nothing when there is nothing to remove. Throws when an object cannot be
 * removed: the file must not be used.
 */
export function enforceAdfSchema(db: Database.Database, label: string): void {
  const found = checkAdfSchema(db, label)
  if (found.length === 0) return
  db.transaction(() => {
    for (const { name, sql } of found) {
      const kind = VIRTUAL_TABLE.test(sql!) ? 'TABLE' : sql!.startsWith('CREATE VIEW ') ? 'VIEW' : 'TRIGGER'
      // IF EXISTS: dropping a view drops its triggers.
      db.exec(`DROP ${kind} IF EXISTS main."${name.replace(/"/g, '""')}"`)
    }
    if (checkAdfSchema(db, label).length > 0) {
      throw new Error(`${label} holds database triggers or views on ADF tables that cannot be removed.`)
    }
  }).immediate()
  const names = found.slice(0, 20).map((o) => JSON.stringify(o.name.slice(0, 80))).join(', ')
  console.warn(`[AdfDatabase] Removed ${found.length} trigger(s), view(s) or virtual table(s) that act on ADF tables from ${label}: ${names}${found.length > 20 ? ', ...' : ''}`)
}
