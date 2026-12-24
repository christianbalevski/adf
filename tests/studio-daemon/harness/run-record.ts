import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { LocalCallRecord, PushRecord } from './electron-fake'
import type { LlmRequestView, StreamTiming } from './mock-llm'
import type { PersistedState } from './state-dump'

/**
 * What one scenario run produced. A scenario's `check` and the checks every
 * run gets (checks.ts) read it.
 *
 * - `steps`: every renderer→main call in call order, with its answer and the
 *   number of pushes sent when it started and when it answered
 *   (`pushes.before`/`after`). An answer that comes after its turn's events
 *   shows `after > before`.
 * - `pushes`: every main→renderer send, with global `seq` and run time `t`.
 * - `local`: native UI and OS calls (dialogs, shell, notifications, menu,
 *   tray, badge, recent documents).
 * - `llm`: the requests the model received, in arrival order.
 * - `state`: what is on disk once the scenario is done, before shutdown: the
 *   harness kills the daemon instead of stopping it, so what is left after
 *   the shutdown is not what a real quit leaves.
 */
export type StepRecord =
  | { kind: 'invoke'; channel: string; args: unknown[]; result: unknown; pushes: { before: number; after: number }; /** `ctx.refused`: the scenario expects a refusal. */ refusal?: true }
  | { kind: 'invoke-error'; channel: string; args: unknown[]; error: { name: string; message: string; code?: unknown }; pushes: { before: number; after: number } }
  | { kind: 'send'; channel: string; args: unknown[]; pushes: { before: number } }
  | { kind: 'wait'; channel: string; description: string; pushes: { matched: number } }
  | { kind: 'shutdown'; pushes: { before: number; after: number } }

export interface RunRecord {
  scenario: string
  steps: StepRecord[]
  pushes: PushRecord[]
  local: LocalCallRecord[]
  llm: LlmRequestView[]
  state: PersistedState
  /** When each streamed slice was written (the streaming check). */
  streams: StreamTiming[]
}

/**
 * WORKSPACE_DATA_CHANGED carries no data: the daemon sends it at most once
 * per scope every 250 ms, on a trailing timer. One may still arrive after the
 * scenario is done, and how many arrive depends on how far apart the writes were.
 */
export function isCoalescedHint(channel: string): boolean {
  return channel === IPC.WORKSPACE_DATA_CHANGED
}

/** A call answered with a refusal or an error instead of what was asked. */
export function refusalOf(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const r = result as { success?: unknown; error?: unknown; conflict?: unknown }
  if (r.success !== false && !r.error && !r.conflict) return null
  return JSON.stringify(r).slice(0, 300)
}
