// The terminal app on the daemon's client-session stream (design
// daemon-backend.md D5, GET /client/sessions/:id/events).
//
// The TUI's state model is built on umbilical envelopes, so its session asks
// for them (`umbilical: true`) and they reach the reducer unchanged. Executor
// frames add what the umbilical lacks:
//
//   text / thinking delta batches  the focused agent's tokens, whatever
//                                  `umbilical.stream_deltas` says (the session
//                                  carries no `turn.delta` for that agent); fed
//                                  to the reducer as a synthetic `turn.delta`
//                                  that stays out of the activity log and the
//                                  event tail
//   tool_call_result               the full result (tool.completed carries a
//                                  truncated copy)
//   context_injected               an owner command's record, or a loop_inject row
//                                  (code, skill catalog), keyed by its seq
//   chat_updated                   the loop's display log was replaced
//                                  (compaction, rewrite): reload that transcript
//
// Other agents' `turn.delta` (with `stream_deltas` on) arrive as umbilical
// frames, as on GET /events. Host frames duplicate lifecycle envelopes.
// Tracked-folder pushes invalidate the listing and `daemon_orphan_hold`
// becomes a notice.

import type { ClientFrame, UmbilicalEvent } from '../api/types'
import type { LiveFrame } from './reducer'
import * as commandRowNs from '../../../shared/utils/owner-command-row'
import * as loopParserNs from '../../../shared/utils/loop-parser'
import { cjs } from '../interop'
import type { ContextItem } from './types'

const { parseOwnerCommandRow } = cjs(commandRowNs)
const { classifyInjectedText } = cjs(loopParserNs)

/** Client name the TUI's sessions are opened with (the daemon logs it). */
export const TUI_CLIENT_NAME = 'tui'

const MAIN = 'main'

export interface ClientFrameEffects {
  /** Envelopes for the reducer and the store's event side effects, in order. */
  frames: LiveFrame[]
  /** A full tool result for the transcript's tool item. */
  toolResult?: { agentId: string; loop: string; toolUseId: string; result: string; isError: boolean }
  ownerCommand?: { agentId: string; loop: string; item: ContextItem }
  /** A `loop_inject` row (code or the skill catalog), as history shows it. */
  injected?: { agentId: string; loop: string; item: ContextItem }
  /** Reload this transcript from history. */
  reload?: { agentId: string; loop: string }
  refreshTracked?: boolean
  /** This agent's config changed, or whether its saved models are in effect (which no umbilical event says). */
  configChanged?: string
  /** Something to tell the user (a toast). */
  notice?: { text: string; level: 'info' | 'warn' }
}

const NONE: ClientFrameEffects = { frames: [] }

/** What one client-session frame means for the TUI. Pure. */
export function clientFrameEffects(frame: ClientFrame): ClientFrameEffects {
  if (frame.kind === 'umbilical') return { frames: [{ cursor: frame.cursor, event: frame.event }] }
  if (frame.kind === 'push' && frame.topic === 'daemon_orphan_hold') {
    const payload = frame.payload as { holding: boolean; reason: string }
    return { frames: [], notice: payload.holding ? { text: `The daemon stays up because this app is connected: ${payload.reason}`, level: 'warn' } : { text: 'The daemon is no longer waiting for this app to close', level: 'info' } }
  }
  if (frame.kind === 'push' && (frame.topic === 'tracked_dirs' || frame.topic === 'file_renamed' || frame.topic === 'autostart_overflow')) {
    return { frames: [], refreshTracked: true }
  }
  if (frame.kind === 'push' && frame.topic === 'config_changed' && frame.agentId) return { frames: [], configChanged: frame.agentId }
  if (frame.kind !== 'executor') return NONE
  const { event, agentId } = frame
  const loop = frame.loop ?? event.loop ?? MAIN
  const payload = (event.payload ?? {}) as Record<string, unknown>
  switch (event.type) {
    case 'context_injected': {
      if (payload.category !== 'owner_command') {
        // Reduced for an unfocused agent: the text may be missing, so the row is read from history.
        if (frame.stripped) return payload.delivery === 'next_boundary' ? { frames: [], reload: { agentId, loop } } : NONE
        const row = typeof payload.content === 'string' ? classifyInjectedText(payload.content) : null
        if (row?.metadata.category !== 'injected' || typeof payload.seq !== 'number') return NONE
        return { frames: [], injected: { agentId, loop, item: {
          id: `context:${payload.seq}`, at: event.timestamp, local: true, seq: payload.seq,
          kind: 'context', category: 'injected', text: row.content,
        } } }
      }
      const record = typeof payload.content === 'string' ? parseOwnerCommandRow(payload.content) : null
      if (!record || typeof payload.seq !== 'number') return { frames: [], reload: { agentId, loop } }
      return { frames: [], ownerCommand: { agentId, loop, item: {
        id: `command:${record.header.id}`, at: event.timestamp, local: true, seq: payload.seq,
        kind: 'context', category: 'owner_command', ownerCommand: record.header, text: record.body,
      } } }
    }
    case 'text_delta':
    case 'text_delta_batch':
    case 'thinking_delta':
    case 'thinking_delta_batch': {
      const text = deltaText(payload)
      if (!text) return NONE
      const kind = event.type.startsWith('thinking') ? 'thinking' : 'text'
      // Keyed by the session cursor (no umbilical seq exists for it); built here, so marked synthetic.
      const delta: UmbilicalEvent = {
        seq: frame.cursor,
        event_type: 'turn.delta',
        timestamp: event.timestamp,
        source: `agent:${agentId}`,
        agent_id: agentId,
        ...(loop !== MAIN ? { loop } : {}),
        payload: { kind, text },
      }
      return { frames: [{ cursor: frame.cursor, event: delta, synthetic: true }] }
    }
    case 'tool_call_result': {
      if (frame.stripped) return NONE
      const id = typeof payload.id === 'string' ? payload.id : undefined
      const result = payload.result as { content?: unknown; isError?: unknown } | undefined
      if (!id || typeof result?.content !== 'string') return NONE
      return { frames: [], toolResult: { agentId, loop, toolUseId: id, result: result.content, isError: result.isError === true } }
    }
    case 'chat_updated':
      return { frames: [], reload: { agentId, loop } }
    default:
      return NONE
  }
}

/** The text of a delta event: `{deltas: string[]}` (batches) or `{delta}` / `{text}` (single). */
function deltaText(payload: Record<string, unknown>): string {
  if (Array.isArray(payload.deltas)) return payload.deltas.filter((d): d is string => typeof d === 'string').join('')
  if (typeof payload.delta === 'string') return payload.delta
  return typeof payload.text === 'string' ? payload.text : ''
}
