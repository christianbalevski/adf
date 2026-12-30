import type { LoopStep } from '../../utils/loop-activity'

/** What the status line's avatar can do: the keyframes `adf-step-<move>` in globals.css. */
export const STEP_MOVES = ['sway', 'bounce', 'jump', 'twirl', 'flip', 'shift', 'phase', 'breathe'] as const
export type StepMove = (typeof STEP_MOVES)[number]

/** A compaction dances: these, twice as fast. */
const DANCE_MOVES: readonly StepMove[] = ['bounce', 'jump', 'twirl', 'flip', 'shift']
const MOVE_SECONDS = 4
const DANCE_SECONDS = 2
/** A move comes back after this many others. */
const APART = 3

export interface PlayedMove {
  move: StepMove
  seconds: number
}

/** The moves played last, with one more at the end: picked at random from those not among them. */
export function playNext(kind: LoopStep['kind'], played: readonly PlayedMove[] = [], random: () => number = Math.random): PlayedMove[] {
  const dances = kind === 'compacting'
  const recent = played.slice(-APART)
  const choices = (dances ? DANCE_MOVES : STEP_MOVES).filter((move) => !recent.some((other) => other.move === move))
  return [...recent, { move: choices[Math.floor(random() * choices.length)], seconds: dances ? DANCE_SECONDS : MOVE_SECONDS }]
}
