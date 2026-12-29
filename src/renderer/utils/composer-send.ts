import { nanoid } from 'nanoid'
import { useAgentStore, selectLoopSlice } from '../stores/agent.store'
import { useDocumentStore } from '../stores/document.store'
import { useMessageQueueStore, sameAgentPath, type QueuedMessage } from '../stores/message-queue.store'
import { startForegroundAgent } from './start-agent'
import { queueOwnerMessage, sendOwnerMessage, sendQueuedMessages, type ComposerDelivery } from './queued-delivery'
import type { ContentBlock } from '../../shared/types/provider.types'
import { attachmentMetadata, attachmentsOf } from '../../shared/utils/file-ref'
import { openAgentKey, windowAgentKey } from './runtime-api'
import type { RuntimeId } from '../../shared/runtime-tag'

/** What a queued message is listed as: its text, else its files' names. */
function queuedText(message: string, content: ContentBlock[]): string {
  return message || attachmentsOf(content).map(a => a.name).join(', ')
}

/** The open loop's states when the owner pressed Send (AgentLoop's store selectors). */
export interface ComposerTarget {
  /** The agent the composer is for, captured at submit so navigation can't redirect the message. */
  filePath: string | null
  /** The agent's runtime (multi-runtime.md §5.2); omitted, the open agent's. */
  runtimeId?: RuntimeId
  loop: string
  loopState: string
  agentState: string
  /** During a turn, send at the next safe step by default or wait for idle. */
  delivery?: ComposerDelivery
  /** The loop's history is being compacted, in a turn or by /compact: the message waits in the queue, whatever `delivery` says. */
  compacting?: boolean
}

/**
 * Who handles a refusal. `queued`: the loop's queue keeps the message if
 * delivery fails, including a mid-turn Send now. `direct`: a refusal ends
 * in the chat's "Not sent" row and the composer gets the message back.
 */
export type SendRoute = 'queued' | 'direct'

/**
 * The composer's one send path: queue, start, invoke. Everything the human
 * sends goes through here, including the message a `/<skill>` command
 * composes, which has to be indistinguishable from the same words typed by
 * hand, because that is the whole of its authority.
 *
 * Callers clear the composer first. An unsent message has one home: when
 * this answers `queued`, the queue entry is it and the composer is not
 * refilled; on `direct`, a "Not sent" row means the composer gets it back
 * (sendWithRecovery).
 */
export async function sendComposerMessage(target: ComposerTarget, message: string, content: ContentBlock[], previews: string[]): Promise<SendRoute> {
  const { filePath, loop, agentState } = target
  // A manual /compact runs on an idle loop, which takes no message either.
  const loopState = target.compacting ? 'active' : target.loopState
  const delivery = target.compacting ? 'queue' : target.delivery
  // Its queue's key: the path on This computer, runtime and path on another runtime.
  const key = filePath ? windowAgentKey(target.runtimeId ?? useDocumentStore.getState().runtimeId, filePath) : null
  // Review gate, provider-at-need, store mirroring: one shared path, for
  // exactly the agent the owner sent to.
  let startError: string | undefined
  const start = async () => {
    const outcome = await startForegroundAgent({ hasUserMessage: true, announce: false, filePath })
    if (!outcome.success) startError = outcome.error
    return outcome.success
  }

  const text = queuedText(message, content)
  const item = { text, content, imagePreviewUrls: previews }
  // Same as "Send now": the runtime inserts this message between steps.
  // Leave messages meant for after the turn alone. On refusal the queue
  // keeps this one too, without resetting a working loop to idle.
  // When waiting for approval, a chat ends the wait as usual. An older
  // queued message must not silently change that choice.
  const turnRunning = loopState === 'active' || loopState === 'suspended'
  if (key && turnRunning && agentState !== 'off' && delivery !== 'queue') {
    sendQueuedMessages(key, loop, [{ id: nanoid(), ...item }])
    return 'queued'
  }

  // A stopped agent with a queue must start before sending it, oldest first.
  const startForQueue = async () => {
    const started = await start()
    if (!started && key) markQueueNotSent(key, loop, startError ?? 'the agent did not start')
    return started
  }
  if (queueOwnerMessage(key, loop, loopState, agentState, item, startForQueue)) {
    return 'queued'
  }

  const agentStore = useAgentStore.getState()
  // Show the user message immediately: the text as typed, attachments as chips.
  const bubbleId = nanoid()
  agentStore.addLogEntry({
    id: bubbleId,
    type: 'user',
    content: message,
    timestamp: Date.now(),
    metadata: attachmentMetadata(content, previews)
  }, loop)

  // If the AGENT (not just this loop) is off, start it first then invoke.
  // Side loops run inside the same process as main, so the gate is agent-level.
  // A start that did not happen (review pending, provider sheet cancelled,
  // real error) leaves the message "Not sent" with the reason.
  if (agentState === 'off' && !(await start())) {
    return notSent(key, loop, bubbleId, { id: nanoid(), text, content, ...(previews.length > 0 ? { imagePreviewUrls: previews } : {}) }, startError ?? 'the agent did not start')
  }

  // Update activity state if still viewing, then always send the invoke
  if (openAgentKey() === key) {
    useAgentStore.getState().setState('active', loop)
  }

  sendOwnerMessage(key, loop, message, content, previews)
  return 'direct'
}

/**
 * A message whose agent did not start. It goes into its loop's queue marked
 * "Not sent" with the reason (the queue's own treatment of a failed send), and
 * the bubble that showed it as sent is taken back; the next send or start
 * sends it first. Without a file to queue it under, the chat's "Not sent" row
 * says so and the composer gets it back.
 */
function notSent(filePath: string | null, loop: string, bubbleId: string, message: QueuedMessage, reason: string): SendRoute {
  console.warn(`[chat] Message to ${filePath ?? 'the open agent'} (${loop}) was not sent: ${reason}`)
  const agentStore = useAgentStore.getState()
  if (!filePath) {
    agentStore.addLogEntry({ id: nanoid(), type: 'error', content: `Not sent: ${reason}`, timestamp: Date.now() }, loop)
    return 'direct'
  }
  useMessageQueueStore.getState().restore(filePath, loop, [message], reason)
  if (!sameAgentPath(openAgentKey(), filePath)) return 'queued'
  const log = selectLoopSlice(agentStore, loop).log
  if (log.some((e) => e.id === bubbleId)) agentStore.setLog(log.filter((e) => e.id !== bubbleId), undefined, loop)
  return 'queued'
}

/** A queue whose agent did not start: every message in it is marked "Not sent" with the reason, in order. */
function markQueueNotSent(filePath: string, loop: string, reason: string): void {
  console.warn(`[queue] ${filePath} (${loop}) did not start; its queue waits: ${reason}`)
  const queue = useMessageQueueStore.getState()
  queue.restore(filePath, loop, queue.take(filePath, loop), reason)
}
