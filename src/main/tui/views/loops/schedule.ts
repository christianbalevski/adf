// Schedule drafts → timer requests. Apart from model.ts so cron-parser loads
// only with the dialogs that build timers.

import * as cronParserNs from 'cron-parser'
import { cjs } from '../../interop'
import { MAIN_LOOP, type TimerInput } from '../../api/types'
import { describeCron, formatDuration, formatWhen, pad2, parseClock, parseDuration, parseWhen, type ScheduleDraft } from './model'

const { CronExpressionParser } = cjs(cronParserNs)

export function nextCron(cron: string, now = Date.now()): number | null {
  try {
    return CronExpressionParser.parse(cron, { currentDate: new Date(now) }).next().getTime()
  } catch {
    return null
  }
}

export interface ScheduleResult {
  input?: TimerInput
  error?: string
  /** Human preview: "every 15m, next at 14:30". */
  preview: string
  nextAt?: number
}

/** Build the POST /timers body for a draft aimed at `loop` (absent/main = main). */
export function scheduleToTimer(draft: ScheduleDraft, loop: string | undefined, options: { scope?: Array<'agent' | 'system'>; lambda?: string; now?: number } = {}): ScheduleResult {
  const now = options.now ?? Date.now()
  const scope = options.scope ?? ['agent']
  const base: Partial<TimerInput> = {
    scope,
    ...(draft.payload.trim() ? { payload: draft.payload.trim() } : {}),
    ...(loop && loop !== MAIN_LOOP && scope.includes('agent') ? { loop } : {}),
    ...(options.lambda ? { lambda: options.lambda } : {}),
  }
  let maxRuns: number | undefined
  if (draft.maxRuns?.trim()) {
    const n = Number(draft.maxRuns.trim())
    if (!Number.isInteger(n) || n <= 0) return { error: 'Max runs must be a positive whole number', preview: '' }
    maxRuns = n
  }
  const withRuns = maxRuns ? { max_runs: maxRuns } : {}
  const runsText = maxRuns ? `, ${maxRuns} run${maxRuns === 1 ? '' : 's'} max` : ''
  const value = draft.value.trim()
  switch (draft.kind) {
    case 'none':
      return { preview: 'no schedule: runs on demand (send, trigger or another loop)' }
    case 'every': {
      const ms = parseDuration(value)
      if (!ms) return { error: 'Interval like 15m, 2h, 1h30m or 1d', preview: '' }
      if (ms < 5000) return { error: 'Timers tick every 5s; use 5s or more', preview: '' }
      const nextAt = now + ms
      return { input: { ...base, mode: 'interval', every_ms: ms, ...withRuns } as TimerInput, nextAt, preview: `every ${formatDuration(ms)}, next at ${formatWhen(nextAt, now)}${runsText}` }
    }
    case 'daily': {
      const clock = parseClock(value)
      if (!clock) return { error: 'Time like 03:00 or 21:30', preview: '' }
      const cron = `${clock.m} ${clock.h} * * *`
      const nextAt = nextCron(cron, now) ?? undefined
      return { input: { ...base, mode: 'cron', cron, ...withRuns } as TimerInput, nextAt, preview: `daily at ${pad2(clock.h)}:${pad2(clock.m)}${nextAt ? `, next ${formatWhen(nextAt, now)}` : ''}${runsText}` }
    }
    case 'cron': {
      if (!value) return { error: 'Cron expression like "0 */6 * * *"', preview: '' }
      const nextAt = nextCron(value, now)
      if (nextAt === null) return { error: `Not a valid cron expression: ${value}`, preview: '' }
      return { input: { ...base, mode: 'cron', cron: value, ...withRuns } as TimerInput, nextAt, preview: `${describeCron(value)}, next ${formatWhen(nextAt, now)}${runsText}` }
    }
    case 'in': {
      const ms = parseDuration(value)
      if (!ms) return { error: 'Delay like 10m or 2h', preview: '' }
      const nextAt = now + ms
      return { input: { ...base, mode: 'once_delay', delay_ms: ms } as TimerInput, nextAt, preview: `once, in ${formatDuration(ms)} (${formatWhen(nextAt, now)})` }
    }
    case 'at': {
      const at = parseWhen(value, now)
      if (at === null) return { error: 'Time like 14:30, 2026-10-01 09:00 or +2h', preview: '' }
      if (at <= now) return { error: 'That time is in the past', preview: '' }
      return { input: { ...base, mode: 'once_at', at } as TimerInput, nextAt: at, preview: `once at ${formatWhen(at, now)}` }
    }
  }
}
