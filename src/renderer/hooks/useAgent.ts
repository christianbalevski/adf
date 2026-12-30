import { isOwnerCommandRow } from '../../shared/utils/owner-command-row'
import { toDisplayState } from '../../shared/utils/display-state'
import { useEffect } from 'react'
import type { DisplayAttachment } from '../../shared/utils/file-ref'
import { useAgentStore, selectLoopSlice, MAIN_LOOP, type AgentState, type AgentLogEntry } from '../stores/agent.store'
import { useDocumentStore } from '../stores/document.store'
import { useEditorTabsStore } from '../stores/editor-tabs.store'
import { AGENT_STATES, type AgentConfig } from '../../shared/types/adf-v02.types'
import type { ResourceWriter } from '../../shared/types/resource-revision.types'
import type { AgentExecutionEvent, LoopSeqPayload, ResponseMetadataPayload, ToolApprovalRequestPayload, ToolApprovalResolvedPayload } from '../../shared/types/ipc.types'
import { classifyInjectedText, detectTriggerType, parseLoopSendStamp } from '../../shared/utils/loop-parser'
import { shouldRefreshDocument } from '../../shared/utils/document-target'
import { nanoid } from 'nanoid'
import type { AskQuestion } from '../../shared/utils/ask-form'
import { findApprovalTargetEntry } from './approval-target'
import { interruptedBlockIndexes, lacksSeq, pendingBlockIndexes, pendingToolResultIndexes } from './live-seq'
import { deliverAfterCompaction, deliverQueuedMessages } from '../utils/queued-delivery'
import { compactsBetweenTurns } from '../utils/loop-activity'
import type { WatchedTurn } from '../utils/turn-times'
import { openAgentKey, openApi, useOpenRuntime } from '../utils/runtime-api'
import { captureAgentView, isCurrentAgentView } from '../utils/agent-view'

/**
 * Search backwards for the last entry of the given type, but only if it's
 * the most recent content entry (ignoring nothing). Stops at any other
 * content type — tool calls, tool results, system messages, etc.
 * This ensures text/thinking deltas only merge into an immediately adjacent
 * same-type entry, never across intervening tool calls or other blocks.
 */
function findLastStreamingEntry(log: AgentLogEntry[], type: 'text' | 'thinking'): number {
  const last = log.length > 0 ? log[log.length - 1] : undefined
  if (!last || last.type !== type) return -1
  // A persisted block or a quiet-turn marker ends the stream, even when
  // an autonomous loop immediately opens another block of the same type.
  if (!lacksSeq(last) || last.metadata?.quietTurn) return -1
  return log.length - 1
}

function findLastIndex(log: AgentLogEntry[], match: (entry: AgentLogEntry) => boolean): number {
  for (let i = log.length - 1; i >= 0; i--) if (match(log[i])) return i
  return -1
}

export { toDisplayState }

/**
 * Apply a re-read document/config only when it actually differs. The turn-end
 * and meta refreshes re-read the same bytes most of the time, and handing the
 * store a fresh identity for unchanged content costs a structuredClone of the
 * whole AgentConfig plus a re-render of every panel derived from it — and, for
 * the document, marks a file the agent never touched dirty.
 */
export function applyDocument(content: string, revision?: number): void {
  const store = useDocumentStore.getState()
  if (store.documentContent === content) return
  // W3-F: a re-read after an agent tool call; its revision is the README tab's next base.
  store.setDocumentContent(content, revision !== undefined ? { revision, writer: { kind: 'agent' } } : undefined)
}

export function applyConfig(config: AgentConfig | null): void {
  const store = useAgentStore.getState()
  if (store.config === config) return
  if (store.config && config && JSON.stringify(store.config) === JSON.stringify(config)) return
  store.setConfig(config)
}

/** After one of these the model no longer writes the call `tool_call_writing` announced. */
const ENDS_WRITING_CALL: ReadonlySet<AgentExecutionEvent['type']> = new Set([
  'state_changed', 'text_delta', 'text_delta_batch', 'thinking_delta', 'thinking_delta_batch',
  'tool_call_start', 'turn_complete', 'error', 'chat_updated',
])

/**
 * Build the agent-event handler.
 *
 * Extracted from the hook so the live transcript path is exercisable without a
 * React tree: the returned function IS what `onAgentEvent` receives, closure
 * (the held loop deliveries) and all. The hook below is now only the
 * subscription wiring.
 */
export function createAgentEventHandler(): (event: AgentExecutionEvent) => void {
  // A loop_send delivery that arrives while main is mid-block would splice into
  // the streaming text/thinking entry: the next delta no longer finds a
  // contiguous streaming entry (the loop card is now the tail) and starts a
  // fresh bubble, cutting the assistant's block in two. Hold deliveries while a
  // block is streaming and flush them as clean cards once it ends. Keyed by
  // loop; the map lives for the subscription's lifetime via this closure.
  const pendingLoopDeliveries = new Map<string, AgentLogEntry[]>()
  // Keyed by the open agent's file AS WELL AS the loop: the map outlives an
  // agent switch, and a loop name ('main') is not agent-scoped, so a card held
  // for agent A must never flush into agent B's log (review S6/P7/C8). A
  // stale key for another file simply sits until that file is open again.
  const deliveryKey = (loop: string): string =>
    `${useDocumentStore.getState().filePath ?? ''}:${loop}`
  const isBlockStreaming = (log: AgentLogEntry[]): boolean =>
    findLastStreamingEntry(log, 'text') >= 0 || findLastStreamingEntry(log, 'thinking') >= 0
  const deliverLoopMessage = (entry: AgentLogEntry, loop: string, active: boolean, log: AgentLogEntry[]): void => {
    // Only hold while the block is genuinely mid-stream (loop active AND a
    // streaming text/thinking entry at the tail). An idle agent with a leftover
    // text entry must show the delivery now, not wait for the next turn.
    if (active && isBlockStreaming(log)) {
      const key = deliveryKey(loop)
      const buf = pendingLoopDeliveries.get(key) ?? []
      buf.push(entry)
      pendingLoopDeliveries.set(key, buf)
    } else {
      useAgentStore.getState().addLogEntry(entry, loop)
    }
  }
  const flushLoopDeliveries = (loop: string): void => {
    const key = deliveryKey(loop)
    const buf = pendingLoopDeliveries.get(key)
    if (!buf || buf.length === 0) return
    pendingLoopDeliveries.delete(key)
    const store = useAgentStore.getState()
    for (const e of buf) if (!rowShown(e.metadata, loop)) store.addLogEntry(e, loop)
  }

  /** The loop's log already holds this row: a history read (open, resync)
   *  that returned it overlaps its live event. */
  const rowShown = (meta: { seq?: unknown } | undefined, loop: string): boolean =>
    typeof meta?.seq === 'number' && selectLoopSlice(useAgentStore.getState(), loop).log.some((e) => e.metadata?.seq === meta.seq)

  /**
   * A `loop_inject` card. Its row is written at once, so while a block is
   * streaming it precedes the assistant row that block becomes: the card goes
   * before the block, where a reload shows it, and the block stays whole.
   */
  const addInjectedContext = (entry: AgentLogEntry, loop: string, active: boolean, log: AgentLogEntry[]): void => {
    const store = useAgentStore.getState()
    if (!active || !isBlockStreaming(log)) { store.addLogEntry(entry, loop); return }
    const at = pendingBlockIndexes(log).find((i) => !log.slice(i).some((e) => e.metadata?.quietTurn)) ?? log.length
    store.setLog([...log.slice(0, at), entry, ...log.slice(at)], undefined, loop)
  }

  /**
   * The assistant row that produced the text/thinking blocks currently at the
   * tail has just been persisted — give those entries its seq, the same one
   * `parseLoopToDisplay` gives them on reload. A text row can use the stamp to
   * finish painting its Markdown.
   */
  const stampStreamedBlocks = (seq: unknown, loop: string): void => {
    if (typeof seq !== 'number') return
    const store = useAgentStore.getState()
    const log = selectLoopSlice(store, loop).log
    store.stampSeq(pendingBlockIndexes(log), seq, loop)
  }

  /** Notes on the turn's last row when it ran: the rows alone lose the start of a turn whose history was compacted. */
  const endWatchedTurn = (endedAt: number, loop: string): void => {
    const store = useAgentStore.getState()
    const { workingSince, log } = selectLoopSlice(store, loop)
    if (workingSince === null) return
    const turn: WatchedTurn = { ...(workingSince && { startedAt: workingSince }), endedAt }
    store.updateEntryAt(log.length - 1, (entry) => { entry.metadata = { ...entry.metadata, turn } }, loop)
    store.setWorkingSince(null, loop)
  }

  /** `metadata.seq` for an entry whose row was persisted before the event. */
  const seqMeta = (payload: { seq?: unknown }): { seq: number } | undefined =>
    typeof payload.seq === 'number' ? { seq: payload.seq } : undefined

  return (event: AgentExecutionEvent) => {
    const view = captureAgentView()
    const agentStore = useAgentStore.getState()
    // Uniform router (§6.2): every event belongs to exactly one loop, and an
    // emitter that predates loops (or a main-loop emitter) simply omits it.
    // `slice` is main's store root for 'main' and an isolated per-loop slice
    // otherwise, so side-loop streams can never splice into main's log.
    const loop = event.loop ?? MAIN_LOOP
    const slice = selectLoopSlice(agentStore, loop)
    if (ENDS_WRITING_CALL.has(event.type)) agentStore.setWritingCall(null, loop)
    const compacting = compactsBetweenTurns(slice)

    switch (event.type) {
      case 'state_changed': {
        const payload = event.payload as { state: string; recovery_at?: number | null }
        const displayState = toDisplayState(payload.state)
        const running = displayState === 'active' || displayState === 'suspended'
        if (running && slice.workingSince === null) agentStore.setWorkingSince(event.timestamp, loop)
        else if (!running) endWatchedTurn(event.timestamp, loop)
        agentStore.setState(payload.state, loop, payload.recovery_at)

        // The executor stopped waiting on its ask (answered, stop, interrupt):
        // a drained ask sends no ask_response, so the form goes with the state.
        if (payload.state !== 'awaiting_ask') agentStore.clearPendingAsks(loop)

        // Safety net: a stream that ends without a turn_complete (error, reset)
        // must not strand a held loop delivery. Flush on any settled state.
        if (displayState === 'idle' || displayState === 'error' || displayState === 'off') {
          flushLoopDeliveries(loop)
        }

        // Auto-send queued messages when the loop goes idle. The queue is the
        // open agent's (foreground events are only ever about the open file).
        if (displayState === 'idle') {
          const currentFile = openAgentKey()
          if (currentFile) deliverQueuedMessages(currentFile, loop, { automatic: true })
        }
        break
      }

      case 'trigger_message': {
        const payload = event.payload as { content: string; triggerType: string; seq?: number; attachments?: DisplayAttachment[] }
        // An inter-loop delivery (loop_send) rides in as a `chat` trigger —
        // the wake dispatch is a chat event — but it is NOT owner input.
        // Tag it here so the live path renders exactly what parseLoopToDisplay
        // produces for the same row after a reload.
        const loopSend = parseLoopSendStamp(payload.content)
        if (loopSend) {
          deliverLoopMessage({
            id: nanoid(),
            type: 'context',
            content: loopSend.body,
            timestamp: event.timestamp,
            metadata: { ...seqMeta(payload), category: 'loop', fromLoop: loopSend.fromLoop }
          }, loop, slice.state === 'active', slice.log)
          break
        }
        // Skip for manual_invoke — the UI already added it optimistically in handleSubmit
        if (payload.triggerType === 'chat') {
          // A chat read between the row's write and this event has it already.
          if (rowShown(payload, loop)) break
          // Owner chat that arrived from OUTSIDE the chat panel (fleet
          // command bar) — no optimistic echo happened, so render the
          // user's own words as a user bubble, not a trigger chip.
          const attachments = payload.attachments ?? []
          agentStore.addLogEntry({
            id: nanoid(),
            type: 'user',
            content: payload.content,
            timestamp: event.timestamp,
            metadata: {
              ...seqMeta(payload),
              ...(attachments.length > 0 ? { attachments } : {})
            }
          }, loop)
        } else if (payload.triggerType !== 'manual_invoke') {
          agentStore.addLogEntry({
            id: nanoid(),
            type: 'trigger',
            content: payload.content,
            timestamp: event.timestamp,
            // Named from the text, as on reload, so a wake reads the same either way.
            metadata: { ...seqMeta(payload), triggerType: detectTriggerType(payload.content) ?? payload.triggerType }
          }, loop)
        }
        break
      }

      case 'thinking_delta':
      case 'thinking_delta_batch': {
        const payload = event.payload as { delta?: string; deltas?: string[] }
        const text = payload.deltas ? payload.deltas.join('') : payload.delta!
        const idx = findLastStreamingEntry(slice.log, 'thinking')
        if (idx >= 0) {
          agentStore.updateEntryAt(idx, (e) => { e.content += text }, loop)
        } else {
          agentStore.addLogEntry({
            id: nanoid(),
            type: 'thinking',
            content: text,
            timestamp: event.timestamp
          }, loop)
        }
        break
      }

      case 'text_delta':
      case 'text_delta_batch': {
        const payload = event.payload as { delta?: string; deltas?: string[] }
        const text = payload.deltas ? payload.deltas.join('') : payload.delta!
        const idx = findLastStreamingEntry(slice.log, 'text')
        if (idx >= 0) {
          agentStore.updateEntryAt(idx, (e) => { e.content += text }, loop)
        } else {
          agentStore.addLogEntry({
            id: nanoid(),
            type: 'text',
            content: text,
            timestamp: event.timestamp
          }, loop)
        }
        break
      }

      case 'tool_call_writing': {
        // Sent again with `input` once the model has written what the call is for.
        const { name, input } = event.payload as { name: string; input?: unknown }
        const begun = input === undefined ? null : selectLoopSlice(agentStore, loop).writingCall
        agentStore.setWritingCall({ tool: name, since: begun?.tool === name ? begun.since : event.timestamp, ...(input !== undefined && { input }) }, loop)
        break
      }

      case 'tool_call_start': {
        const payload = event.payload as { name: string; input: unknown; id?: string; seq?: number }
        // This tool call closes the assistant row: the text/thinking blocks
        // streamed ahead of it belong to the SAME row and share its seq —
        // exactly how parseLoopToDisplay splits that row on reload.
        stampStreamedBlocks(payload.seq, loop)
        // The streaming text/thinking block just ended — a held loop delivery
        // lands here, after the block and before this tool call.
        flushLoopDeliveries(loop)
        agentStore.addLogEntry({
          id: nanoid(),
          type: 'tool_call',
          content: `Calling ${payload.name}`,
          timestamp: event.timestamp,
          metadata: { ...seqMeta(payload), name: payload.name, input: payload.input, ...(payload.id ? { tool_id: payload.id } : {}) }
        }, loop)
        break
      }

      case 'loop_seq': {
        // The tool results shown one-by-one during the batch all landed in one
        // adf_loop row, which only exists now. Pure bookkeeping — no entry is
        // added, removed or redrawn; the transcript just gains the pagination
        // cursor a rehydrated window would have had.
        const payload = event.payload as LoopSeqPayload
        if (typeof payload?.seq !== 'number' || !Array.isArray(payload.toolUseIds)) break
        const log = selectLoopSlice(useAgentStore.getState(), loop).log
        agentStore.stampSeq(pendingToolResultIndexes(log, payload.toolUseIds), payload.seq, loop)
        break
      }

      case 'tool_call_result': {
        const payload = event.payload as {
          name: string
          id?: string
          result: { content: string; isError: boolean }
          imageUrl?: string
          targetPaths?: string[]
          documentPath?: string
        }
        agentStore.addLogEntry({
          id: nanoid(),
          type: 'tool_result',
          content: payload.result.content,
          timestamp: event.timestamp,
          metadata: { name: payload.name, isError: payload.result.isError, ...(payload.id ? { tool_use_id: payload.id } : {}), ...(payload.imageUrl ? { imageUrl: payload.imageUrl } : {}) }
        }, loop)

        // A write may have changed the displayed document — re-read it. Reads
        // cannot, so they no longer trigger an IPC round-trip. Main now derives
        // the write's target path(s) where it can, so a write to some other
        // file costs nothing; when it cannot (shell redirection, sys_code /
        // sys_lambda writes, unknown tool shapes) this still refreshes, because
        // a stale document on screen is worse than an extra read.
        // README.md/document.md also arrive via `document_updated`, but an agent
        // whose document path is neither is covered ONLY here — `file_updated`
        // refreshes open editor tabs, not the document store.
        if (shouldRefreshDocument(payload)) {
          openApi().getDocument().then((r) => {
            if (!isCurrentAgentView(view)) return
            applyDocument(r.content, r.revision)
          }).catch((err) => console.warn('[Agent] Document refresh failed:', err))
        }
        // If agent changed its own config, refresh it
        if (payload.name === 'sys_update_config') {
          openApi().getAgentConfig().then((config) => {
            if (!isCurrentAgentView(view)) return
            useAgentStore.getState().setConfig(config)
          }).catch((err) => console.warn('[Agent] Config refresh failed:', err))
        }
        // If agent updated meta, refresh status text
        if (payload.name === 'sys_set_meta' || payload.name === 'sys_delete_meta') {
          openApi().getHeader().then((header) => {
            if (!isCurrentAgentView(view)) return
            useAgentStore.getState().setStatusText(header.statusText ?? '')
          }).catch((err) => console.warn('[Agent] Status refresh failed:', err))
        }
        break
      }

      case 'response_metadata': {
        const rmPayload = event.payload as ResponseMetadataPayload
        // A pre-flight estimate is the size of the request about to go out.
        // It lives in its own store field so it never clobbers the last real
        // call's cache/cost breakdown, and it stays visible even if that
        // request then fails with a context_length error (the post-call
        // response_metadata never fires in that case). No completed turn to
        // annotate yet — only the status bar updates.
        // Usage is CURRENT context, and context is per-executor: it lands on
        // the emitting loop's slice. `main` patches the store root, so every
        // pre-existing reader of `s.tokenUsage` / `s.tokenEstimate` keeps
        // seeing main and only main (RT-F12). What this still does NOT build
        // is cross-loop cumulative spend — nothing here sums the slices,
        // because no event carries that.
        if (rmPayload.estimated) {
          agentStore.setTokenEstimate((rmPayload.usage.input ?? 0) + (rmPayload.usage.output ?? 0), loop)
          break
        }
        // Real post-call usage (full breakdown incl. cache/cost) replaces the
        // last call's figures and retires the pre-flight estimate.
        agentStore.setTokenUsage({ ...rmPayload.usage, input: rmPayload.usage.input ?? 0, output: rmPayload.usage.output ?? 0 }, loop)
        agentStore.setTokenEstimate(null, loop)
        if (rmPayload.timing) agentStore.setGenerationTiming(rmPayload.timing, loop)
        // Patch the entries produced by this response. `usage` is the
        // whole call's figures, so it lands on ONE entry — the last block
        // of the response (a pure tool-call turn has no text entry) — the
        // same placement parseLoopToDisplay uses on reload. Every thinking
        // block gets the call's exact reasoning count when the provider
        // reported one; stamping the full output count there read as if
        // it were the thinking size.
        const log = slice.log
        let whole: number | null = null
        for (let i = log.length - 1; i >= 0; i--) {
          const entry = log[i]
          // Stop at any boundary that predates this response
          if (entry.type === 'user' || entry.type === 'system' || entry.type === 'tool_result') break
          if (entry.type !== 'text' && entry.type !== 'thinking' && entry.type !== 'tool_call') continue
          if (whole === null) whole = i
          const metadata: Record<string, unknown> = { ...entry.metadata, model: rmPayload.model }
          if (entry.type === 'thinking' && typeof rmPayload.usage.reasoning === 'number') {
            metadata.reasoningTokens = rmPayload.usage.reasoning
          }
          if (i === whole) metadata.tokens = rmPayload.usage
          log[i] = { ...entry, metadata }
        }
        // Bump version so UI re-renders
        agentStore.setLog([...log], undefined, loop)
        break
      }

      case 'turn_complete': {
        const turnPayload = event.payload as { targetState?: string; seq?: number; interrupted?: boolean; partial?: boolean }

        if (turnPayload.interrupted && turnPayload.partial && typeof turnPayload.seq === 'number') {
          // The interrupted call's streamed text was saved as its own row
          // (before the interrupt notice): stamp it and label it, as a reload shows it.
          const partialSeq = turnPayload.seq
          for (const index of interruptedBlockIndexes(selectLoopSlice(useAgentStore.getState(), loop).log)) {
            agentStore.updateEntryAt(index, (entry) => {
              entry.metadata = { ...entry.metadata, seq: partialSeq, interrupted: true }
            }, loop)
          }
        } else {
          // No tool call closed this assistant row, so this is where the
          // text/thinking blocks it streamed get their adf_loop seq.
          stampStreamedBlocks(turnPayload.seq, loop)
        }

        // A turn that produced NOTHING visible — no text, no tool call.
        // Reasoning alone does not count: a model that thinks and then
        // returns an empty message (gpt-5.6 does this in side loops) has
        // still ended the turn with nothing said, and the tab would trail
        // off after the thinking block, indistinguishable from a crash or a
        // dropped stream. The marker is an EMPTY assistant entry, which the
        // loop renders as a muted "ended quietly (no output)" one-liner.
        //
        // The boundary is this loop's last inbound row (owner message,
        // trigger, injected context): anything after it belongs to the turn
        // that just ended. Trailing thinking entries are skipped before the
        // check. Ambiguous cases resolve as "it produced something", so this
        // under-reports rather than inventing endings.
        const currentLog = selectLoopSlice(useAgentStore.getState(), loop).log
        let tailIdx = currentLog.length - 1
        while (tailIdx >= 0 && currentLog[tailIdx].type === 'thinking') tailIdx--
        const lastEntry = tailIdx >= 0 ? currentLog[tailIdx] : undefined
        // An interrupted turn ends on its interrupt notice, not quietly.
        const producedOutput = !lastEntry || turnPayload.interrupted === true
          || (lastEntry.type !== 'user' && lastEntry.type !== 'trigger' && lastEntry.type !== 'context')
        if (!producedOutput) {
          // Tagged so a subsequent turn's deltas can't merge into this empty
          // marker (see findLastStreamingEntry). Live-only: rehydrate /
          // compaction don't reconstruct it, which is fine — it's a
          // presentational stand-in, not stream content.
          agentStore.addLogEntry({
            id: nanoid(),
            type: 'text',
            content: '',
            timestamp: event.timestamp,
            metadata: { quietTurn: true }
          }, loop)
        }
        // Drain any deliveries held during the final block AFTER the quiet-turn
        // check has read the tail: a delivery is only ever held while a
        // text/thinking block is streaming, so flushing first would put a
        // `context` entry at the tail and mis-flag a turn that demonstrably
        // produced output as "ended quietly" (review C4).
        flushLoopDeliveries(loop)

        // If sys_set_state set a target state, apply it as the display state.
        // This overrides the executor's idle fallback.
        if (turnPayload.targetState) {
          const target = turnPayload.targetState as AgentState
          if ([...AGENT_STATES, 'error'].includes(target)) {
            // Before the state: off forgets the turn's start.
            if (target === 'off') endWatchedTurn(event.timestamp, loop)
            agentStore.setState(target, loop)
          }
        }

        // Final sync: fetch document, config and status text in one IPC call
        // to ensure UI reflects everything the agent wrote during this turn.
        // The header, not the full batch: the loop is already live in the
        // store, so the 200 parsed rows the batch carries were serialized,
        // cloned across the bridge and dropped on every single turn end.
        // Nothing in the batch is per-loop (document, agent-level config,
        // status text are all main's), so scope it to main (B11): a side
        // loop's turn firing this fanned setConfig's fresh identity into the
        // status/title/tab-strip ~6x AND, via setDocumentContent, marked the
        // open document dirty on a turn that never touched it.
        if (loop === MAIN_LOOP) {
          openApi()?.getHeader().then((header) => {
            if (!isCurrentAgentView(view)) return
            applyDocument(header.document)
            applyConfig(header.agentConfig)
            useAgentStore.getState().setStatusText(header.statusText ?? '')
          }).catch((err) => console.warn('[Agent] Header refresh failed:', err))
        }

        // Loop history is persisted via adf_loop table by AgentSession.
        // No need to send UI log back — DOC_SET_CHAT is a no-op in v0.2.
        break
      }

      case 'error': {
        const payload = event.payload as { error: string; details?: string }
        agentStore.addLogEntry({
          id: nanoid(),
          type: 'error',
          content: payload.error,
          timestamp: event.timestamp,
          metadata: payload.details ? { details: payload.details } : undefined
        }, loop)
        break
      }

      case 'autosaved': {
        // Main process autosaved — clear dirty flag
        useDocumentStore.getState().setDirty(false)
        break
      }

      case 'document_updated': {
        // Agent wrote to README.md — update store immediately with provided content
        const payload = event.payload as { content: string; revision?: number; writer?: ResourceWriter | null }
        // W3-F: the revision and writer reach the README tab, which keeps unsaved text and names the writer.
        useDocumentStore.getState().setDocumentContent(payload.content, payload.revision !== undefined ? { revision: payload.revision, writer: payload.writer } : undefined)
        break
      }

      case 'chat_updated': {
        // This loop was compacted — replace ITS log with the compacted
        // version. Scoped to `loop` so a side loop's compaction never wipes
        // main's view (IMPL-5 / RT-F17).
        const payload = event.payload as { uiLog: any[]; contextBaseline?: number; earlierCount?: number }
        // `earlierCount`: entries older than this page that scroll-back can
        // still load. A resync repaints the newest page only; a compaction
        // sends the whole loop and no count (0).
        agentStore.setLog(payload.uiLog, typeof payload.earlierCount === 'number' ? payload.earlierCount : 0, loop)
        // A compaction / clear re-measured the context: reset the gauge to
        // the post-rebuild estimate (shown with the "~" marker) instead of
        // keeping the pre-compaction figure until the next call. The last
        // call's breakdown described a context that no longer exists, so
        // it goes too — the same state a reload lands in. A plain repaint
        // (no baseline) leaves the figures alone.
        if (typeof payload.contextBaseline === 'number') {
          agentStore.setTokenUsage({ input: 0, output: 0 }, loop)
          agentStore.setTokenEstimate(payload.contextBaseline, loop)
        }
        break
      }

      case 'tool_approval_request': {
        const payload = event.payload as ToolApprovalRequestPayload
        const approvalMeta = {
          input: payload.input,
          reason: payload.reason,
          protection: payload.protection,
          description: payload.description,
          canAlwaysApprove: payload.canAlwaysApprove,
          alwaysApproveBlockedReason: payload.alwaysApproveBlockedReason
        }
        // Bind to the in-flight tool_call entry for THIS tool (see
        // findApprovalTargetEntry for why "the last entry" was wrong).
        let targetId = findApprovalTargetEntry(
          slice.log,
          payload.name,
          (id) => slice.pendingApprovals.has(id)
        ) ?? undefined
        // No entry for this call — synthesize one so the prompt is always
        // visible and names the tool that actually needs approval.
        if (!targetId) {
          targetId = nanoid()
          agentStore.addLogEntry({
            id: targetId,
            type: 'tool_call',
            content: `Calling ${payload.name}`,
            timestamp: event.timestamp,
            metadata: { name: payload.name, input: payload.input, outOfBand: true }
          }, loop)
        }
        agentStore.addPendingApproval(targetId, payload.requestId, approvalMeta, loop)
        break
      }

      case 'tool_approval_resolved': {
        const payload = event.payload as ToolApprovalResolvedPayload
        // pendingApprovals maps logEntryId -> info — find by requestId value
        for (const [logEntryId, info] of slice.pendingApprovals) {
          if (info.requestId === payload.requestId) {
            // Drained with no decision (a chat message, a state change, a
            // stop): the card says why instead of reading as a denial.
            if (payload.endedBy) agentStore.markApprovalEnded(logEntryId, payload.endedBy, loop)
            // Synthesized (outOfBand) entries have no tool_result to land —
            // stamp the decision so they don't render as "running…" forever.
            // `settled`: the runtime ended it (no human decision) — not a denial.
            else agentStore.markApprovalOutcome(logEntryId, payload.settled ? 'completed' : payload.approved, loop)
            agentStore.removePendingApproval(logEntryId, loop)
            break
          }
        }
        break
      }

      case 'ask_request': {
        const { requestId, questions } = event.payload as { requestId: string; questions: AskQuestion[] }
        const lastAskIndex = findLastIndex(slice.log, (entry) =>
          entry.type === 'tool_call' && entry.metadata?.name === 'ask'
        )
        if (lastAskIndex >= 0) {
          agentStore.addPendingAsk(slice.log[lastAskIndex].id, requestId, questions, loop)
        } else {
          const askEntryId = nanoid()
          agentStore.addLogEntry({
            id: askEntryId,
            type: 'system',
            content: '',
            timestamp: event.timestamp,
            metadata: { isAsk: true, questions }
          }, loop)
          agentStore.addPendingAsk(askEntryId, requestId, questions, loop)
        }
        break
      }

      case 'ask_response': {
        // Ask was resolved — remove from pending (the log entry remains).
        // `result` is the Q:/A: text the agent got.
        const { requestId, result } = event.payload as { requestId: string; result: string }
        const idx = findLastIndex(slice.log, (entry) => entry.metadata?.askRequestId === requestId)
        if (idx >= 0) {
          agentStore.updateEntryAt(idx, (entry) => {
            entry.metadata = { ...entry.metadata, askAnswer: result }
          }, loop)
        }
        for (const [logEntryId, ask] of slice.pendingAsks) {
          if (ask.requestId === requestId) agentStore.removePendingAsk(logEntryId, loop)
        }
        break
      }

      case 'suspend_request': {
        const suspendEntryId = nanoid()
        agentStore.addLogEntry({
          id: suspendEntryId,
          type: 'system',
          content: 'Agent reached max active turns limit and has been suspended.',
          timestamp: event.timestamp,
          metadata: { isSuspend: true }
        }, loop)
        agentStore.setPendingSuspend(suspendEntryId, loop)
        break
      }

      // timer_fired removed — agent-scope timers already produce trigger_message;
      // system-scope timers are captured in adf_logs.

      // inter_agent_message is not a loop row: the message is in the inbox, not
      // the agent's context, until msg_read brings it in. The fleet map still
      // shows it as activity (useMeshGraph).

      case 'context_injected': {
        const payload = event.payload as { category: string; content: string; addedBy?: string; seq?: number }
        if (!isOwnerCommandRow(payload.content) && rowShown(payload, loop)) break
        // A no-wake loop_send lands in the target's context rather than
        // starting a turn; same stamp, same block.
        const injectedLoopSend = parseLoopSendStamp(payload.content)
        // loop_inject sends its row text, marker and all: read it as reload does.
        const stamped = injectedLoopSend || isOwnerCommandRow(payload.content) || payload.content.startsWith('[Context: ') ? classifyInjectedText(payload.content) : null
        // A trigger row injected mid-turn (a timer that fired during the turn)
        // renders as the trigger it is, as on reload (detectTriggerType).
        const injectedTrigger = stamped ? null : detectTriggerType(payload.content)
        if (injectedTrigger && injectedTrigger !== 'manual_invoke') {
          agentStore.addLogEntry({ id: nanoid(), type: 'trigger', content: payload.content, timestamp: event.timestamp, metadata: { ...seqMeta(payload), triggerType: injectedTrigger } }, loop)
          break
        }
        const injectedEntry: AgentLogEntry = {
          id: nanoid(),
          type: 'context',
          content: stamped ? stamped.content : payload.content,
          timestamp: event.timestamp,
          metadata: stamped
            ? { ...seqMeta(payload), ...stamped.metadata }
            : { ...seqMeta(payload), category: payload.category, ...(payload.addedBy ? { addedBy: payload.addedBy } : {}) }
        }
        // Loop deliveries defer to the block boundary and loop_inject context
        // goes before the streaming block; other injections are inline.
        if (injectedLoopSend) deliverLoopMessage(injectedEntry, loop, slice.state === 'active', slice.log)
        else if (injectedEntry.metadata?.category === 'owner_command') agentStore.settleOwnerCommand(injectedEntry, loop)
        else if (injectedEntry.metadata?.category === 'injected') addInjectedContext(injectedEntry, loop, slice.state === 'active', slice.log)
        else agentStore.addLogEntry(injectedEntry, loop)
        break
      }

      case 'file_updated': {
        const payload = event.payload as { path: string; content: string; revision?: number; writer?: ResourceWriter | null }
        // W3-F: an open tab with unsaved text keeps it and shows who changed the file.
        useEditorTabsStore.getState().updateTabFromExternal(payload.path, payload.content, payload.revision !== undefined ? { revision: payload.revision, writer: payload.writer } : undefined)
        break
      }
    }

    if (compacting && !compactsBetweenTurns(selectLoopSlice(useAgentStore.getState(), loop))) {
      const key = openAgentKey()
      if (key) deliverAfterCompaction(key, loop)
    }
  }
}

/**
 * Hook that listens to agent events from the main process
 * and updates the Zustand stores accordingly.
 *
 * All store mutations go through getState() so the callback
 * never becomes stale — the useEffect runs only once.
 */
export function useAgentEvents() {
  // The open agent's runtime: its events come from there (multi-runtime.md §4.1).
  const runtime = useOpenRuntime()
  useEffect(() => {
    if (!openApi()) return
    // One reference for every subscription this effect makes — they all share
    // the same lifetime and the same cleanup.
    const api = openApi()

    const unsubscribe = api.onAgentEvent(createAgentEventHandler())

    // Refresh agent config when an MCP server connects (tools may have been discovered)
    const unsubMcp = api.onMcpServerStatusChanged?.((event: { name: string; status: string }) => {
      if (event.status === 'connected') {
        const view = captureAgentView()
        api.getAgentConfig().then((config) => {
          if (!isCurrentAgentView(view)) return
          if (config) useAgentStore.getState().setConfig(config)
        }).catch((err) => console.warn('[Agent] MCP config refresh failed:', err))
      }
    })

    // The runtime changed the config on its own — `loop_manage` adding or
    // removing an inner loop, `sys_update_config`, anything else that goes
    // through the assembled agent's config choke point. Without this the store
    // (and everything derived from it: the loop tab strip, the config panel's
    // Loops section) stayed on the pre-change config until the user switched
    // agents and back.
    //
    // Main suppresses this for Studio-originated saves, so applying the payload
    // cannot clobber an edit the user has in flight. The filePath check is the
    // second guard: a change emitted just before a file switch must not land on
    // the incoming agent.
    const unsubConfig = api.onAgentConfigChanged?.((data) => {
      const openPath = useDocumentStore.getState().filePath
      if (openPath && data.filePath && openPath !== data.filePath) return
      if (!data.config) return
      const store = useAgentStore.getState()
      // A loop REMOVED from config (deleted, not merely disabled — a disabled
      // loop stays in the list) leaves a stale slice behind: its stream and any
      // dead pending approvals. Left in place, a later same-name recreate would
      // resurrect that old stream. Drop those slices before applying the new
      // config (B17). Disabled-but-present loops keep their slice.
      const liveNames = new Set((data.config.loops ?? []).map((l) => l.name))
      for (const name of Object.keys(store.sideLoops)) {
        if (!liveNames.has(name)) store.dropLoop(name)
      }
      // W3-F: the config panel saves over this revision from now on; a save
      // still based on the one before is refused and shows the notice.
      store.applyConfigAnswer(data)
      store.setConfig(data.config)
    })

    return () => {
      unsubscribe()
      unsubMcp?.()
      unsubConfig?.()
    }
  }, [runtime])
}
