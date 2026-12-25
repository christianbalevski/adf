import type Database from 'better-sqlite3'

/** What db_query makes of a result, in this process and in its own (db-process.ts). */

/** JSON.stringify replacer: encode BLOBs as base64 strings instead of {type:"Buffer",data:[...]} */
export function blobReplacer(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && (value as Record<string, unknown>).type === 'Buffer' && Array.isArray((value as Record<string, unknown>).data)) {
    return 'base64:' + Buffer.from((value as { data: number[] }).data).toString('base64')
  }
  return value
}

/** The first `limit` rows of a read-only query and its full row count. Call it in a transaction, so both see the same data. */
export function previewRows(db: Database.Database, sql: string, args: unknown[], limit: number): { rows: unknown[]; total: number } {
  const count = streamingCount(db, sql, args)
  const rows: unknown[] = []
  let total = 0
  for (const row of db.prepare(sql).iterate(...args)) {
    if (total === limit && count) break
    if (total < limit) rows.push(row)
    total++
  }
  return { rows, total: count && total === limit ? count.get(...args) as number : total }
}

/**
 * `count(*)` over a read query whose rows stream, which counts them without
 * reading each one. null when the query cannot be wrapped (EXPLAIN), or
 * sorts or materializes its rows (a sorter or ephemeral table in its plan):
 * that work is done before its first row, and reading on costs less.
 */
function streamingCount(db: Database.Database, sql: string, args: unknown[]): Database.Statement | null {
  try {
    const plan = db.prepare(`EXPLAIN ${sql}`).all(...args) as Array<{ opcode: string }>
    if (plan.some((op) => op.opcode === 'SorterOpen' || op.opcode === 'OpenEphemeral')) return null
    let end = sql.length
    while (end > 0 && (sql[end - 1] === ';' || sql[end - 1].trim() === '')) end--
    return db.prepare(`SELECT count(*) FROM (${sql.slice(0, end)}\n)`).pluck()
  } catch {
    return null
  }
}
