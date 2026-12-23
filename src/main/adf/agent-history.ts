/**
 * What counts as an agent's HISTORY, as opposed to the agent itself: the one
 * definition that agent templates ("New agents get everything in a template
 * except its identity and history") and shared copies without history
 * (AdfDatabase.snapshotForSend) both apply.
 */

import type Database from 'better-sqlite3'
import { CronExpressionParser } from 'cron-parser'
import type { TimerSchedule } from '../../shared/types/adf-v02.types'
import { AGENT_DEFAULTS } from '../../shared/types/adf-v02.types'

/** Tables that hold nothing but history, of every loop. */
export const HISTORY_TABLES = ['adf_loop', 'adf_inbox', 'adf_outbox', 'adf_tasks', 'adf_logs', 'adf_audit'] as const

/**
 * adf_meta keys that describe a PAST run, not a configuration. Side loops
 * append `:<loop>`.
 */
const HISTORY_META_PREFIXES = [
  'context_baseline_tokens',
  // An unfinished turn: the next load would report it as interrupted.
  'adf_runtime_turn_checkpoint',
  // The last host's provider, compute and mesh settings; rewritten at start.
  'adf_effective_runtime'
] as const

/**
 * Remove an agent's history through an open connection: the history tables
 * and meta keys, the status line, what the timers did, and the live state.
 * Runs on files that may predate the current schema, so it probes.
 *
 * AUTOINCREMENT counters are kept: the agent's own pages cite loop messages
 * by seq, and a reused number would make such a citation name another message.
 */
export function stripHistory(db: Database.Database): void {
  const hasTable = (table: string): boolean =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)

  for (const table of HISTORY_TABLES) {
    if (hasTable(table)) db.prepare(`DELETE FROM "${table}"`).run()
  }
  if (hasTable('adf_meta')) stripRunMeta(db)
  if (hasTable('adf_timers')) resetTimers(db)
  // The live `state` of an agent that has run is not a setting. A fresh one
  // starts where its config says a new agent starts.
  db.prepare(
    "UPDATE adf_config SET config_json = json_set(config_json, '$.state', COALESCE(json_extract(config_json, '$.start_in_state'), ?)) WHERE id = 1"
  ).run(AGENT_DEFAULTS.state)
}

/** The meta keys and status line that describe the last run: they go with the chats. */
export function stripRunMeta(db: Database.Database): void {
  for (const prefix of HISTORY_META_PREFIXES) {
    db.prepare('DELETE FROM adf_meta WHERE key = ? OR key LIKE ?').run(prefix, `${prefix}:%`)
  }
  db.prepare("UPDATE adf_meta SET value = '' WHERE key = 'status'").run()
}

/**
 * Timers carry, their history does not. Run counts reset to zero and every
 * wake time is recomputed from NOW, so a file that sat on disk for a week
 * cannot hand the new agent a backlog of past-due rows that all fire on the
 * first tick (`getDueTimers` selects `next_wake_at <= now`).
 *
 * Rows that can no longer mean anything are dropped rather than carried as
 * dead history: already-expired rows, one-shots whose moment has passed, and
 * cron rows whose expression no longer parses.
 */
function resetTimers(db: Database.Database): void {
  const now = Date.now()
  // Files from before the column was added have no expired rows to drop.
  if (db.prepare("SELECT 1 FROM pragma_table_info('adf_timers') WHERE name = 'expired'").get()) {
    db.prepare('DELETE FROM adf_timers WHERE expired = 1').run()
  }
  const rows = db.prepare('SELECT id, schedule_json FROM adf_timers').all() as Array<{
    id: number
    schedule_json: string
  }>
  const drop = db.prepare('DELETE FROM adf_timers WHERE id = ?')
  const reset = db.prepare(
    'UPDATE adf_timers SET next_wake_at = ?, run_count = 0, last_fired_at = NULL, created_at = ? WHERE id = ?'
  )
  for (const row of rows) {
    let schedule: TimerSchedule
    try {
      schedule = JSON.parse(row.schedule_json) as TimerSchedule
    } catch {
      drop.run(row.id)
      continue
    }
    const next = nextWakeFromNow(schedule, now)
    if (next === null) drop.run(row.id)
    else reset.run(next, now, row.id)
  }
}

/** First wake time a fresh agent should have for `schedule`, or null when it can never fire. */
function nextWakeFromNow(schedule: TimerSchedule, now: number): number | null {
  switch (schedule.mode) {
    case 'once':
      return schedule.at > now ? schedule.at : null
    case 'interval': {
      const next = now + schedule.every_ms
      if (schedule.end_at !== undefined && next > schedule.end_at) return null
      return next
    }
    case 'cron': {
      try {
        const next = CronExpressionParser.parse(schedule.cron, { currentDate: new Date(now) })
          .next()
          .getTime()
        if (schedule.end_at !== undefined && next > schedule.end_at) return null
        return next
      } catch {
        return null
      }
    }
    default:
      return null
  }
}
