/**
 * Exponential backoff for retry `attempt` (0-based): `baseMs * 2^attempt`,
 * capped at `maxMs`, then shortened by up to 20% at random so clients that
 * failed together (a network drop, a server restart) don't retry in lockstep.
 */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  return Math.round(Math.min(baseMs * 2 ** attempt, maxMs) * (1 - Math.random() * 0.2))
}
