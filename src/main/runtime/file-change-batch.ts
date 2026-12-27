import type { AdfBatchDispatch, AdfEvent, AdfEventDispatch, FileChangeEventData } from '../../shared/types/adf-event.types'
import { MAIN_LOOP } from '../adf/derive-loop-config'
import { MAX_QUEUE_DEPTH } from './system-dispatch-limits'

type Dispatch = AdfEventDispatch | AdfBatchDispatch

export const fileChangeOf = (event: AdfEvent): FileChangeEventData => event.data as FileChangeEventData

/** The file changes of a dispatch; null when it carries anything else. */
export function fileChanges(dispatch: Dispatch): AdfEvent[] | null {
  const events = 'event' in dispatch ? [dispatch.event] : dispatch.events
  return events.length > 0 && events.every(event => event.type === 'file_change') ? events : null
}

/** One dispatch for these changes: a single event stays a single event. */
export function fileChangeDispatch(events: AdfEvent[], target: Omit<AdfBatchDispatch, 'events' | 'count'>): Dispatch {
  const { scope, lambda, command, warm, loop, turnId } = target
  const to = { scope, lambda, command, warm, loop, ...(turnId ? { turnId } : {}) }
  return events.length === 1 ? { event: events[0], ...to } : { events, count: events.length, ...to }
}

/**
 * The newest change per path, at most MAX_QUEUE_DEPTH paths, the oldest out
 * first. `lost` counts the changes that are no longer in the result.
 */
function newestPerPath(events: AdfEvent[]): { events: AdfEvent[]; lost: number } {
  const byPath = new Map<string, AdfEvent>()
  for (const event of events) {
    const { path } = fileChangeOf(event)
    byPath.delete(path)
    byPath.set(path, event)
  }
  const kept = [...byPath.values()].slice(-MAX_QUEUE_DEPTH)
  return { events: kept, lost: events.length - kept.length }
}

/**
 * `queued` with the changes of `next` added, for one turn. Null when they must
 * stay apart: another event type, a system target (its lambda gets one event),
 * another loop, or two API requests, since each waits for a turn with its own id.
 */
export function mergeFileChanges(queued: Dispatch, next: Dispatch): { dispatch: Dispatch; lost: number } | null {
  const before = fileChanges(queued)
  const after = fileChanges(next)
  if (!before || !after || queued.scope !== 'agent' || next.scope !== 'agent') return null
  if ((queued.loop ?? MAIN_LOOP) !== (next.loop ?? MAIN_LOOP) || (queued.turnId && next.turnId)) return null
  const { events, lost } = newestPerPath([...before, ...after])
  return { dispatch: fileChangeDispatch(events, { ...queued, turnId: queued.turnId ?? next.turnId }), lost }
}
