/**
 * The schema an .adf file may bring along.
 *
 * The runtime creates tables and indexes only, and db_execute creates local_*
 * tables. A trigger, view or virtual table that acts on the built-in adf_*
 * tables comes from outside, and would change or stand in for what the runtime
 * reads and writes: it is removed. A built-in table that is itself declared so
 * that SQLite changes its rows cannot be repaired: the file is refused.
 *
 * openAdfForWrite is the way to a read-write connection. Only AdfDatabase
 * opens files itself, and calls enforceAdfSchema before its first write.
 */

import { basename } from 'path'
import Database from 'better-sqlite3'

interface SchemaRow { name: string; sql: string }

/**
 * SQLite stores each statement as `CREATE <KIND> <name> ...`. Plain tables and
 * indexes run nothing, so most files answer no rows here.
 */
const ACTIVE_OBJECTS =
  'SELECT CAST(name AS TEXT) AS name, CAST(sql AS TEXT) AS sql FROM sqlite_master WHERE sql IS NOT NULL ' +
  "AND NOT (sql GLOB 'CREATE TABLE *' OR sql GLOB 'CREATE INDEX *' OR sql GLOB 'CREATE UNIQUE INDEX *')"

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

function foreignObjects(db: Database.Database): SchemaRow[] {
  const rows = db.prepare(ACTIVE_OBJECTS).all() as SchemaRow[]
  if (rows.length === 0) return rows
  // A built-in name must be a plain table. SQLite says what it loaded.
  const standIns = new Set((db.prepare(
    "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('virtual', 'view') AND name LIKE 'adf\\_%' ESCAPE '\\'"
  ).all() as Array<{ name: string }>).map((r) => r.name))
  return rows.filter((r) => actsOnSystemTables(r.sql) || standIns.has(r.name))
}

/**
 * Built-in tables declared as no ADF version declares them, in a way that lets
 * SQLite change, drop or misread their rows: a foreign key, a generated column,
 * a unique key besides the primary key, a conflict clause, a collation, or a
 * yes/no column kept as text. Other local differences (an extra column, another
 * order, the columns of an older version) are fine. A local_* table may
 * reference a built-in one: its foreign key only changes its own rows.
 *
 * SQLite answers for what it loaded. It does not list conflict clauses and
 * collations, which no table can have without the keyword.
 */
const ALTERED_TABLES = `
  SELECT t.name FROM pragma_table_list t JOIN sqlite_schema s ON s.type = 'table' AND s.name = t.name
  WHERE t.schema = 'main' AND t.type = 'table' AND t.name LIKE 'adf\\_%' ESCAPE '\\' AND (
    s.sql LIKE '%CONFLICT%' OR s.sql LIKE '%COLLATE%'
    OR EXISTS (SELECT 1 FROM pragma_foreign_key_list(t.name))
    OR EXISTS (SELECT 1 FROM pragma_index_list(t.name) WHERE "unique" AND origin <> 'pk')
    OR EXISTS (SELECT 1 FROM pragma_table_xinfo(t.name) WHERE hidden <> 0 OR (type NOT LIKE '%INT%' AND lower(name) IN
      ('authorized', 'code_access', 'requires_authorization', 'executor_managed', 'locked', 'warm', 'expired')))
  )`

/** The file's own tables are not declared as ADF declares them. It was not changed. */
export class AdfSchemaAlteredError extends Error {
  readonly code = 'schema_altered'
  constructor(label: string, tables: string[]) {
    super(
      `${label} cannot be opened. Its built-in ${tables.length === 1 ? 'table' : 'tables'} ${tables.join(', ')} ` +
      `${tables.length === 1 ? 'has' : 'have'} rules that ADF never adds, which could change the agent after you review it. ` +
      'Ask whoever gave you the file for a copy made with ADF.'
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

/**
 * Refuse a file whose built-in tables are altered, and remove the triggers,
 * views and virtual tables that act on them. Costs two schema queries when
 * there is nothing to do, and then writes nothing. Throws when an object cannot
 * be removed: the file must not be used.
 */
export function enforceAdfSchema(db: Database.Database, label: string): void {
  const altered = db.prepare(ALTERED_TABLES).pluck().all() as string[]
  if (altered.length > 0) throw new AdfSchemaAlteredError(label, altered)
  const found = foreignObjects(db)
  if (found.length === 0) return
  db.transaction(() => {
    for (const { name, sql } of found) {
      const kind = VIRTUAL_TABLE.test(sql) ? 'TABLE' : /^CREATE VIEW /.test(sql) ? 'VIEW' : 'TRIGGER'
      // IF EXISTS: dropping a view drops its triggers.
      db.exec(`DROP ${kind} IF EXISTS main."${name.replace(/"/g, '""')}"`)
    }
    if (foreignObjects(db).length > 0) {
      throw new Error(`${label} holds database triggers or views on ADF tables that cannot be removed.`)
    }
  }).immediate()
  const names = found.slice(0, 20).map((o) => JSON.stringify(o.name.slice(0, 80))).join(', ')
  console.warn(`[AdfDatabase] Removed ${found.length} trigger(s), view(s) or virtual table(s) that act on ADF tables from ${label}: ${names}${found.length > 20 ? ', ...' : ''}`)
}
