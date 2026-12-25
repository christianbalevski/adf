import { CronExpressionParser, type CronExpression } from 'cron-parser'

/** Enough for an expression that lists every minute and every hour. */
export const MAX_CRON_LENGTH = 256

/**
 * Parse a cron expression to its occurrences after `now`. Every caller goes
 * through here: the parser expands the whole string synchronously, so the
 * length is bounded first. Throws on an invalid expression.
 */
export function parseCron(cron: string, now: number): CronExpression {
  if (cron.length > MAX_CRON_LENGTH) {
    throw new Error(`expression is ${cron.length} characters long; the limit is ${MAX_CRON_LENGTH}`)
  }
  return CronExpressionParser.parse(cron, { currentDate: new Date(now) })
}
