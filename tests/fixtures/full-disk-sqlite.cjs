/**
 * better-sqlite3 on a disk that is full at the step FULL_DISK_AT names: 'copy'
 * (the backup), 'remove' (deleting rows) or 'write' (VACUUM INTO). What was
 * written before that stays, as on a real one.
 */
const { writeFileSync } = require('node:fs')
const Database = require('better-sqlite3')

const at = process.env.FULL_DISK_AT
function full(path) {
  if (path) writeFileSync(path, 'half a copy')
  throw new Database.SqliteError('database or disk is full', 'SQLITE_FULL')
}

module.exports = class extends Database {
  backup(path, options) {
    return at === 'copy' ? full(path) : super.backup(path, options)
  }
  prepare(sql) {
    if (at === 'remove' && /^(DELETE|DROP)/.test(sql)) return { run: () => full() }
    if (at === 'write' && sql.startsWith('VACUUM INTO')) return { run: (path) => full(path) }
    return super.prepare(sql)
  }
}
