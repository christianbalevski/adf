import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { NotificationsSnapshot } from '../../../src/shared/types/ipc.types'
import type { LocalCallRecord, PushRecord } from './electron-fake'
import type { RecordedLlmRequest, StreamTiming } from './mock-llm'
import type { PersistedState } from './state-dump'

/**
 * What one scenario run produced, before normalization.
 *
 * - `steps`: every renderer→main call in call order, with its result and
 *   the global push watermark when it started and when it resolved
 *   (`pushes.before`/`after` = number of pushes sent so far). A result that
 *   resolves after its first events shows `after > before`.
 * - `pushes`: every main→renderer send, with global `seq` and run time `t`.
 * - `local`: native UI and OS calls (dialogs, shell, notifications, menu,
 *   tray, badge, recent docs).
 * - `llm`: the requests the backend sent to the mock LLM, in arrival order.
 * - `state`: what is on disk once the scenario is done, before shutdown
 *   (see state-dump.ts). `stateAfterShutdown`: the same after shutdown;
 *   raw only, because the harness kills the daemon instead of stopping it.
 * - `timing`: streamed-reply write times. Raw only: never compared, never
 *   in golden files; the streaming assertions read it.
 */
export type StepRecord =
  | { kind: 'invoke'; channel: string; args: unknown[]; result: unknown; pushes: { before: number; after: number } }
  | { kind: 'invoke-error'; channel: string; args: unknown[]; error: { name: string; message: string; code?: unknown }; pushes: { before: number; after: number } }
  | { kind: 'send'; channel: string; args: unknown[]; pushes: { before: number } }
  | { kind: 'wait'; channel: string; description: string; pushes: { matched: number } | { matchedInChannel: number } }
  /** Tolerant runs only (RunOptions.tolerant): the push never came. */
  | { kind: 'wait-timeout'; channel: string; description: string; pushes: { at: number } }
  | { kind: 'shutdown'; pushes: { before: number; after: number } }

export interface RawRecording {
  scenario: string
  backend: string
  steps: StepRecord[]
  pushes: PushRecord[]
  local: LocalCallRecord[]
  llm: RecordedLlmRequest[]
  state: PersistedState
  stateAfterShutdown: PersistedState
  timing: { streams: StreamTiming[] }
  /**
   * Tolerant runs only: what a strict run would have failed on (the quiet
   * window, the streaming check). Rendered, so a diff shows it.
   */
  problems?: string[]
}

/**
 * The part of a recording that is compared: with another run, with the
 * committed recording, and between the local and the remote daemon.
 *
 * - `pushes`: payloads grouped per channel, channels sorted by name; order
 *   compared exactly within a channel.
 * - `timelines`: per agent, every push that belongs to it across channels
 *   in global send order, interleaved with step start/resolve markers. This
 *   is where cross-channel order per agent and "result after events" show.
 *
 * Push times (`t`) and the backend name are not part of it.
 */
export interface ComparableRecording {
  scenario: string
  steps: StepRecord[]
  pushes: Record<string, unknown[]>
  timelines: Record<string, string[]>
  /** Global send seq of each push in `pushes` (R9's cross-channel order). Not rendered. */
  pushSeq?: Record<string, number[]>
  local: LocalCallRecord[]
  llm: RecordedLlmRequest[]
  state: PersistedState
  problems?: string[]
}

type Payload = Record<string, unknown> | undefined

/** One line for a push in a timeline: channel, event type and (for state changes) the state. */
function describe(channel: string, payload: Payload): string {
  if (!payload || typeof payload !== 'object') return channel
  const type = typeof payload.type === 'string' ? ` ${payload.type}` : ''
  const inner = payload.payload as Payload
  const state = inner && typeof inner.state === 'string' ? `:${inner.state}` : ''
  return `${channel}${type}${state}`
}

/**
 * Which agent a push belongs to. AGENT_EVENT carries no file: it is the
 * foreground agent's, i.e. the file of the last FILE_OPEN that had started
 * before the push (FILE_CLOSE clears it). Background batches are split per
 * event. Anything else belongs to each file it names (`filePath`, or
 * FILE_RENAMED's `oldPath` and `newPath`), or to `app`. Every opened file
 * gets a timeline, even without pushes of its own.
 */
function attribute(raw: RawRecording): Map<string, { seq: number; line: string }[]> {
  const openings: { from: number; file: string | null }[] = []
  for (const step of raw.steps) {
    if (step.kind !== 'invoke' && step.kind !== 'invoke-error') continue
    if (step.channel === IPC.FILE_OPEN) {
      const file = (step.args[0] as { filePath?: string } | undefined)?.filePath ?? null
      openings.push({ from: step.pushes.before, file })
    } else if (step.channel === IPC.FILE_CLOSE) {
      openings.push({ from: step.pushes.before, file: null })
    }
  }
  const foregroundAt = (seq: number) => {
    let file: string | null = null
    for (const o of openings) if (o.from < seq) file = o.file
    return file
  }
  const out = new Map<string, { seq: number; line: string }[]>()
  const add = (agent: string, seq: number, line: string) => {
    const list = out.get(agent) ?? []
    list.push({ seq, line })
    out.set(agent, list)
  }
  for (const push of raw.pushes) {
    const payload = push.args[0] as Payload | Payload[]
    if (push.channel === IPC.BACKGROUND_AGENT_EVENT_BATCH && Array.isArray(payload)) {
      for (const ev of payload) add(String(ev?.filePath ?? 'app'), push.seq, describe(push.channel, ev))
      continue
    }
    const p = Array.isArray(payload) ? undefined : payload
    if (push.channel === IPC.AGENT_EVENT) {
      add(foregroundAt(push.seq) ?? 'app', push.seq, describe(push.channel, p))
      continue
    }
    // FILE_RENAMED names both files; it belongs to the timeline of each.
    const files = [...new Set(['filePath', 'oldPath', 'newPath']
      .map((k) => p?.[k]).filter((v): v is string => typeof v === 'string'))]
    if (files.length === 0) add('app', push.seq, describe(push.channel, p))
    for (const file of files) add(file, push.seq, describe(push.channel, p))
  }
  for (const o of openings) if (o.file && !out.has(o.file)) out.set(o.file, [])
  return out
}

/**
 * Rule R23 — coalesced refetch hints. WORKSPACE_DATA_CHANGED carries no data:
 * the daemon sends it at most once per scope every 250 ms, on a trailing
 * timer (daemon/client-sessions.ts watchWorkspaceData). How many arrive and
 * where they fall among the other pushes depends on how far apart the writes
 * were, not on what the backend did: two writes 200 ms apart give one hint and
 * 300 ms apart give two, and a write in the middle of a turn lands between
 * whichever stream slices the timer straddles. The comparable recording keeps the scopes that were signalled
 * (distinct, sorted) and leaves the hints out of timelines, push numbers and
 * step watermarks. Hides: how many hints and when; never whether a scope was
 * signalled.
 */
const COALESCED_HINT_CHANNELS: ReadonlySet<string> = new Set([IPC.WORKSPACE_DATA_CHANGED])

/** Whether a push is a coalesced hint (R23): exempt from the quiet window too. */
export function isCoalescedHint(channel: string): boolean {
  return COALESCED_HINT_CHANNELS.has(channel)
}

function withoutIndependentPushes(raw: RawRecording): { rest: RawRecording; independent: Map<string, unknown[]> } {
  const independent = new Map<string, unknown[]>()
  // Finished-only snapshots travel independently of turn events. Keep every
  // snapshot and its order within the channel, but omit its position among
  // unrelated pushes and invokes. Runs with interactive notifications keep
  // the full chronology.
  const notices = raw.pushes.filter((push) => push.channel === IPC.APPROVALS_CHANGED)
  const finishedOnly = notices.length > 0 && notices.every(({ args }) => {
    const snapshot = args[0] as NotificationsSnapshot | undefined
    return snapshot?.pending.length === 0 && snapshot.history.length > 0 && snapshot.history.every((row) => row.kind === 'finished')
  })
  if (!finishedOnly && !raw.pushes.some((p) => isCoalescedHint(p.channel))) return { rest: raw, independent }
  const finished: unknown[] = []
  const finishedWaits = new Map<number, number>()
  // keptUpTo[n]: kept pushes among the first n (a watermark or a seq maps through it).
  const keptUpTo: number[] = [0]
  const pushes: PushRecord[] = []
  for (const push of raw.pushes) {
    if (finishedOnly && push.channel === IPC.APPROVALS_CHANGED) {
      finished.push(push.args[0])
      finishedWaits.set(push.seq, finished.length)
    } else if (isCoalescedHint(push.channel)) {
      const payload = push.args.length === 1 ? push.args[0] : push.args
      const seen = independent.get(push.channel) ?? []
      if (!seen.some((p) => JSON.stringify(p) === JSON.stringify(payload))) seen.push(payload)
      independent.set(push.channel, seen)
    } else {
      pushes.push({ ...push, seq: pushes.length + 1 })
    }
    keptUpTo.push(pushes.length)
  }
  for (const [ch, list] of independent) independent.set(ch, [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
  if (finishedOnly) independent.set(IPC.APPROVALS_CHANGED, finished)
  const at = (n: number) => keptUpTo[Math.max(0, Math.min(n, keptUpTo.length - 1))]
  const steps = raw.steps.map((step): StepRecord => {
    switch (step.kind) {
      case 'invoke': case 'invoke-error': case 'shutdown':
        return { ...step, pushes: { before: at(step.pushes.before), after: at(step.pushes.after) } } as StepRecord
      case 'send': return { ...step, pushes: { before: at(step.pushes.before) } }
      case 'wait': {
        if ('matchedInChannel' in step.pushes) return step
        const matchedInChannel = finishedWaits.get(step.pushes.matched)
        return { ...step, pushes: matchedInChannel === undefined ? { matched: at(step.pushes.matched) } : { matchedInChannel } }
      }
      case 'wait-timeout': return { ...step, pushes: { at: at(step.pushes.at) } }
    }
  })
  return { rest: { ...raw, steps, pushes }, independent }
}

export function toComparable(recorded: RawRecording): ComparableRecording {
  const { rest: raw, independent } = withoutIndependentPushes(recorded)
  const byChannel = new Map<string, unknown[]>(independent)
  const seqByChannel = new Map<string, number[]>()
  for (const push of raw.pushes) {
    const list = byChannel.get(push.channel) ?? []
    // Every Studio push carries one payload argument; keep the array only when it does not.
    list.push(push.args.length === 1 ? push.args[0] : push.args)
    byChannel.set(push.channel, list)
    seqByChannel.set(push.channel, [...(seqByChannel.get(push.channel) ?? []), push.seq])
  }
  const pushes: Record<string, unknown[]> = {}
  const pushSeq: Record<string, number[]> = {}
  for (const channel of [...byChannel.keys()].sort()) {
    pushes[channel] = byChannel.get(channel)!
    // Independent pushes have no cross-channel order to compare under R9.
    if (seqByChannel.has(channel)) pushSeq[channel] = seqByChannel.get(channel)!
  }

  // Step markers: `> n channel` when a step starts, `< n` when it resolves,
  // placed by push watermark.
  const markers: { at: number; order: number; line: string }[] = []
  raw.steps.forEach((step, i) => {
    const n = i + 1
    if (step.kind === 'invoke' || step.kind === 'invoke-error') {
      markers.push({ at: step.pushes.before, order: markers.length, line: `> ${n} ${step.channel}` })
      markers.push({ at: step.pushes.after, order: markers.length, line: `< ${n}${step.kind === 'invoke-error' ? ' (threw)' : ''}` })
    } else if (step.kind === 'shutdown') {
      markers.push({ at: step.pushes.before, order: markers.length, line: `> ${n} shutdown` })
      markers.push({ at: step.pushes.after, order: markers.length, line: `< ${n}` })
    }
  })
  const timelines: Record<string, string[]> = {}
  const byAgent = attribute(raw)
  // App-level pushes (approvals, templates, …) are merged into every agent's
  // timeline, marked `[app]`, so their order against the agent's own events
  // is compared. With no agent at all they get a timeline of their own.
  const appEvents = byAgent.get('app') ?? []
  const agents = [...byAgent.keys()].filter((a) => a !== 'app').sort()
  const keys = agents.length ? agents : appEvents.length ? ['app'] : []
  for (const agent of keys) {
    const own = agent === 'app' ? [] : byAgent.get(agent)!
    const lines: { at: number; order: number; line: string }[] = [
      ...markers,
      // Global seq numbers are not printed: other agents' pushes would shift them.
      ...own.map((e) => ({ at: e.seq - 1, order: Number.MAX_SAFE_INTEGER, line: `  ${e.line}` })),
      ...appEvents.map((e) => ({ at: e.seq - 1, order: Number.MAX_SAFE_INTEGER, line: agent === 'app' ? `  ${e.line}` : `  [app] ${e.line}` })),
    ]
    // A marker at watermark w sits after push w and before push w+1; markers keep step order.
    lines.sort((a, b) => a.at - b.at || a.order - b.order)
    timelines[agent] = lines.map((l) => l.line)
  }
  return {
    scenario: raw.scenario, steps: raw.steps, pushes, pushSeq, timelines, local: raw.local, llm: raw.llm, state: raw.state,
    ...(raw.problems?.length ? { problems: raw.problems } : {}),
  }
}
