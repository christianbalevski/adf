/** Tables the owner leaves out of a shared copy one by one (Share, "With history"). */

import type Database from 'better-sqlite3'
import { isShareOptional, parseShareOmit, SHARE_OPTIONAL_TABLES } from '../../shared/utils/share-tables'
import { stripRunMeta } from './agent-history'
import { vecExtensionPath } from './vec-extension'

/** A table that cannot be left out, or is not there. */
export class ShareOmitError extends Error {
  readonly statusCode = 400
  readonly code = 'share_table'
}

/** The tables a Studio caller asked to leave out. A malformed list is an error: never a copy with more than was asked. */
export function shareOmit(raw: unknown): string[] {
  const omit = parseShareOmit(raw)
  if (!omit) throw new ShareOmitError('The tables to leave out are not a list of names')
  return omit
}

/**
 * Empty the named built-in tables and drop the agent's own. Built-in ones an
 * older file does not have are left out already. Runs on a working copy.
 */
export function omitShareTables(db: Database.Database, omit: string[]): void {
  if (omit.length === 0) return
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string; sql: string | null }>
  const names = new Set(tables.map((t) => t.name))
  const virtual = tables.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? '')).map((t) => t.name)
  const builtIn = (name: string): boolean => (SHARE_OPTIONAL_TABLES as readonly string[]).includes(name)
  for (const name of omit) {
    if (!isShareOptional(name)) throw new ShareOmitError(`The table ${name} cannot be left out`)
    if (builtIn(name)) continue
    if (!names.has(name)) throw new ShareOmitError(`There is no table ${name}`)
    const owner = virtual.find((v) => name !== v && name.startsWith(`${v}_`))
    if (owner && !virtual.includes(name)) throw new ShareOmitError(`The table ${name} belongs to ${owner}; leave that out instead`)
  }
  // Dropping a vector table needs its module.
  if (omit.some((name) => virtual.includes(name))) db.loadExtension(vecExtensionPath())
  for (const name of omit) {
    const quoted = `"${name.replaceAll('"', '""')}"`
    if (!builtIn(name)) db.prepare(`DROP TABLE ${quoted}`).run()
    else if (names.has(name)) db.prepare(`DELETE FROM ${quoted}`).run()
  }
  if (omit.includes('adf_loop')) stripRunMeta(db)
}
