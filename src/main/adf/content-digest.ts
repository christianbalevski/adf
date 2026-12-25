import type Database from 'better-sqlite3'
import type { Hash } from 'node:crypto'

/** Type and length first, so no two rows feed the same bytes. */
function addValue(hash: Hash, value: unknown): void {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
  const type = value === null ? 'null' : Buffer.isBuffer(value) ? 'blob' : typeof value
  hash.update(`${type}:${bytes.length}:`).update(bytes)
}

/**
 * Feed `hash` with everything the file holds: its schema and the rows of every
 * table, its own ones included. The schema must have passed enforceAdfSchema.
 * Call it in a transaction, so that all of it is one state of the file.
 */
export function hashContent(db: Database.Database, hash: Hash): void {
  const add = (sql: string): void => {
    for (const row of db.prepare(sql).raw().safeIntegers().iterate()) {
      hash.update('row')
      for (const value of row as unknown[]) addValue(hash, value)
    }
  }
  add('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
  // The rows of a virtual table are in its shadow tables.
  const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') AND name <> 'sqlite_schema' ORDER BY name").pluck().all() as string[]
  for (const table of tables) {
    addValue(hash, table)
    add(`SELECT * FROM main."${table.replace(/"/g, '""')}"`)
  }
}
