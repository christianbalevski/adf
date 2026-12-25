import { CronExpressionParser, type CronExpression } from 'cron-parser'

/**
 * Parse a cron expression to its occurrences after `now`. Every caller goes
 * through here, so all accept the same ones; the parser bounds their length.
 * Throws on an invalid expression.
 */
export function parseCron(cron: string, now: number): CronExpression {
  return CronExpressionParser.parse(cron, { currentDate: new Date(now) })
}
