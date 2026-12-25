/**
 * The schema objects an .adf file may bring along.
 *
 * The runtime creates tables and indexes only, and db_execute creates local_*
 * tables. A trigger, view or virtual table that acts on the built-in adf_*
 * tables comes from outside, and would change or stand in for what the runtime
 * reads and writes. Every connection that writes to a file removes them first.
 */

import type Database from 'better-sqlite3'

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
 * Remove the triggers, views and virtual tables that act on adf_* tables. Call
 * it on every read-write connection to an .adf file before the first write.
 * Costs one schema query when there is nothing to remove, and then writes
 * nothing. Throws when an object cannot be removed: the file must not be used.
 */
export function removeForeignSchemaObjects(db: Database.Database, label: string): void {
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
