import { shouldIsolate } from '../services/container-routing'
import { EventEmitter } from 'events'
import { createHash } from 'node:crypto'
import type { CreateMessageOptions, LLMProvider } from '../providers/provider.interface'
import { toolInputRefusal } from '../providers/tool-input'
import type { ToolRegistry } from '../tools/tool-registry'
import { currentCallingApp, currentToolSignal, outsideToolCall, stripInternalToolFlags, untilAborted, withAskingApp } from '../tools/tool-registry'
import type { ApprovalSubject } from '../tools/tool.interface'
import { RECOVERY_DEFAULTS, type AgentConfig, type LoopTokenUsage, type ModelConfig, type TaskApprovalMeta } from '../../shared/types/adf-v02.types'
import type { AgentSession } from './agent-session'
import type { AgentNetworks } from '../services/agent-network'
import { projectMessageMedia, withoutRefusedMedia, type MediaOmissions } from './message-media-projection'
import { MEDIA_KINDS, effectiveMediaSupport, mediaOmissionReason, mediaRefusals, unsupportedMediaInput, type MediaKind, type MediaSupport } from '../providers/media-capabilities'
import type { LoopMedia } from '../../shared/types/media.types'
import { DEFAULT_MEDIA_SIZE_LIMITS, ingestMessageMedia, makeFileRef, mediaPayloadFromBase64, projectFileRefs, requestMediaLimit, requestMediaLimitText, resolveFileRefs, type FileRefsNotSent, type MediaSizeLimits } from './file-ref-media'
import { adfFileUrl, attachmentsOf, fileRefKind, fileRefText, isFileRefBlock, mediaKindOfMime } from '../../shared/utils/file-ref'
import type { FileRefRegistry } from '../adf/file-ref-registry'
import type { ContentBlock, LLMMessage } from '../../shared/types/provider.types'
import type { AgentExecutionEvent, ApprovalEndedBy, ApprovalMeta, ContextBreakdown, ContextBreakdownFileEntry, SystemPromptParts, ToolCallResultTargets } from '../../shared/types/ipc.types'
import { deriveToolTargetPaths } from '../../shared/utils/document-target'
import { withProtectionOverride, type ToolProviderFormat, type ToolResult, type ProtectionDenial } from '../../shared/types/tool.types'
import { withoutSecretEnv } from '../../shared/utils/host-stream-bindings'
import type { SystemScopeHandler } from './system-scope-handler'
import { ALREADY_REFUSED, isRefused, noteHostProgramRefusal, noteRefusal, ownerWrote, refusalAdvice } from './owner-refusals'
import { PreLlmHookError, PreLlmHookRunner, preLlmHookApplies, type PreLlmHookRequest } from './pre-llm-hook'
import {
  type AdfEventDispatch, type AdfBatchDispatch,
  type InboxEventData, type OutboxEventData, type FileChangeEventData, type ChatEventData,
  type TimerEventData, type ToolCallEventData, type TaskCompleteEventData, type LogEntryEventData,
  type LlmCallEventData,
} from '../../shared/types/adf-event.types'
import { getTokenUsageService } from '../services/token-usage.service'
import { MIN_CLAUDE_CODE_VERSION } from '../providers/claude-subscription/claude-code'
import { getFleetBurnService } from '../services/fleet-burn.service'
import { getTokenCounterService } from '../services/token-counter.service'
import { fitCompactionTranscript, buildCompactionUserMessage, COMPACTION_FOOTER } from './compaction-prompt'
import { approvalQuestion } from '../../shared/utils/approval-text'
import { TARGET_SEARCH_CHARS, writtenTarget } from '../../shared/utils/tool-step-label'
import { sliceWellFormed, toWellFormed } from '../../shared/utils/well-formed'
import { DEFAULT_COMPACTION_PROMPT, DEFAULT_DYNAMIC_PROMPTS, DEFAULT_TOOL_PROMPTS } from '../../shared/constants/adf-defaults'
import { nanoid } from 'nanoid'
import { parseLoopToDisplay, formatTurnErrorRow, providerContextCategory } from '../../shared/utils/loop-parser'
import type { HarnessRow } from './harness'
// Shared with deriveLoopConfig — both enforcement points must read a duplicated
// declaration the same way, or a side loop inherits an un-gated copy of a tool
// the executor treats as restricted.
import { dedupeToolDeclarations, mcpToolPrefix, restrictingMcpServer, toolIsRestricted } from '../../shared/utils/tool-declarations'
// Config derivation + the host-loop name + main's loops prompt section; the
// module imports only shared types, so no runtime cycle.
import { MAIN_LOOP, buildMainLoopsSection } from '../adf/derive-loop-config'
import { fileChangeOf, fileChanges, mergeFileChanges } from './file-change-batch'
import { LoopCompactionSupersededError, type AdfWorkspace } from '../adf/adf-workspace'
// Global pending-approval registry (title-bar approvals menu). Registration is
// unconditional: hosts with no UI never subscribe, so it costs one map write.
import { approvalHub, notificationKey, summarizeApprovalArgs, summarizeQuestion, truncateLine } from './approval-hub'
import { assemblePrompt } from './prompt-builder'
import { collectInjectedFiles, resolveInjectedFiles } from './prompt-file-injection'
import { assembleContextBreakdown, calibrateContextBreakdown, findLastCall, measureInjectedFiles, measureToolSchemas } from './context-breakdown'
import { withLoop, withSource, withTurn } from './execution-context'
import { emitUmbilicalEvent } from './emit-umbilical'
import { RuntimeGate } from './runtime-gate'
import { ToolRepetitionMonitor } from './tool-repetition-monitor'
import { ContextOverflowError, isContextOverflow } from '../providers/context-overflow'
import { DEFAULT_COMPACT_THRESHOLD } from '../../shared/utils/context-breakdown'
import { effectiveCompactThreshold, type EffectiveCompactThreshold } from '../../shared/utils/compact-threshold'
import { currentResourceWriter, documentRevision } from './resource-revisions'
import { SystemDispatchQueue, SystemDispatchDroppedError, MAX_QUEUE_DEPTH } from './system-dispatch-limits'
import { isTextMime, isVisionMime, isAudioInputMime, isVideoInputMime, formatSize, mimeToExt } from '../tools/built-in/mime-utils'
import { McpTool } from '../tools/mcp-tool'
import { missingMcpTool } from '../services/mcp-tool-sync'
import { AskInputSchema } from '../tools/built-in/ask.tool'
import { LOOP_RESET_TOOLS, loopResetRefusal, offersAsync } from '../tools/built-in/loop-reset-tools'
import { authorizedCodeIn } from './authorized-code-binding'
import { runTask, type TaskCompletedFn } from './task-run'
import { formatAskAnswers, normalizeAskAnswers, summarizeAsk, type AskAnswer, type AskQuestion } from '../../shared/utils/ask-form'
import {
  callLlmWithMetadata,
  getAttachedLlmCallMetadata,
  generationTiming,
  loopTokensFromLlmMetadata,
  toLlmCallEventData,
} from './llm-call-metadata'

interface SystemPromptDiagnostics {
  promptParts: SystemPromptParts
  injectedFiles: ContextBreakdownFileEntry[]
}

/** `hil.requested` fields telling an owner surface (daemon/TUI) what is asked
 *  and whether "Always approve" is offered — snake_case like the rest of the
 *  payload. The server re-checks on the always-approve call; this is only the affordance. */
function approvalEventFields(meta: ApprovalMeta): { description?: string; can_always_approve: boolean; always_approve_blocked_reason?: string } {
  const description = approvalQuestion(meta).text
  return {
    ...(description ? { description } : {}),
    can_always_approve: meta.canAlwaysApprove,
    ...(meta.alwaysApproveBlockedReason ? { always_approve_blocked_reason: meta.alwaysApproveBlockedReason } : {}),
  }
}

/** The part of the approval metadata kept on the task's row. */
function storedApprovalMeta(meta: ApprovalMeta): string {
  const { reason, protection, description } = meta
  return JSON.stringify({ reason, ...(protection ? { protection } : {}), ...(description ? { description } : {}) } satisfies TaskApprovalMeta)
}

/** A gated call as the owner's question shows it: no runtime flags, and no secret-like environment values of a stream_bind process. */
const shownInput = (input: unknown): unknown => withoutSecretEnv(stripInternalToolFlags(input))

/** True when a dispatch carries an owner-sourced inbox message (fleet map / chat rails). */
function isOwnerInboxDispatch(dispatch: AdfEventDispatch | AdfBatchDispatch): boolean {
  const event = 'event' in dispatch ? dispatch.event : dispatch.events[0]
  if (!event || event.type !== 'inbox') return false
  return (event.data as InboxEventData)?.message?.source === 'user'
}
/**
 * True when the dispatch's content is ALREADY a row in THIS loop's stream, so
 * the turn must inline it into the session without writing a second row.
 *
 * Two producers: `deliverOwnerMessage` (mesh-manager) appends the owner's
 * message at delivery time so it is visible immediately, and the loop pool's
 * `sendToLoop` appends the inter-loop message at send time (RT-F6) so
 * "it will read this on its next run" is literally true. Both ride the row's
 * `loop_seq` on the dispatch so the inlined message keeps its [S<seq>] marker.
 *
 * "THIS loop's" is load-bearing. `skip_loop_append` is set by a producer that
 * addressed one runtime, so it is per-dispatch and needs no further check. An
 * owner inbox event, by contrast, fans out to every matching `on_inbox` target:
 * the row landed in exactly one stream, named by `pre_appended_loop`, and every
 * OTHER loop's dispatch must write its own copy or that loop answers from a
 * stream that never held the message (review M5).
 */
function isPreAppendedDispatch(dispatch: AdfEventDispatch | AdfBatchDispatch): boolean {
  const event = 'event' in dispatch ? dispatch.event : dispatch.events[0]
  const data = event?.data as { skip_loop_append?: boolean; pre_appended_loop?: string } | undefined
  if (data?.skip_loop_append === true) return true
  if (!isOwnerInboxDispatch(dispatch)) return false
  // Absent marker: pre-loops deliverers appended to main, which is also where
  // an untagged dispatch routes.
  const appendedTo = typeof data?.pre_appended_loop === 'string' ? data.pre_appended_loop : MAIN_LOOP
  return appendedTo === (dispatch.loop ?? MAIN_LOOP)
}
/** True for what the owner sent. Another loop's message is a chat too, from `loop:<name>`. */
function isOwnerDispatch(dispatch: AdfEventDispatch | AdfBatchDispatch): boolean {
  const event = 'event' in dispatch ? dispatch.event : dispatch.events[0]
  return event?.type === 'chat' ? !event.source.startsWith('loop:') : isOwnerInboxDispatch(dispatch)
}

/** Companion to isPreAppendedDispatch: the pre-appended row's seq, if any. */
function preAppendedLoopSeq(dispatch: AdfEventDispatch | AdfBatchDispatch): number | undefined {
  if (!isPreAppendedDispatch(dispatch)) return undefined
  const event = 'event' in dispatch ? dispatch.event : dispatch.events[0]
  const data = event?.data as { loop_seq?: number } | undefined
  return typeof data?.loop_seq === 'number' ? data.loop_seq : undefined
}
const MSG_TOOLS = new Set(['msg_send', 'agent_discover', 'msg_list', 'msg_read', 'msg_update'])
/**
 * Crash-recovery record for the turn in flight. Agent-global for MAIN (the key
 * predates loops and `recoverStaleTurnCheckpoint` reads only this one), suffixed
 * per side loop — a reflector's turn must not overwrite main's record, which is
 * the one recovery actually consults. Side-loop checkpoints are therefore
 * write-isolated bookkeeping; per-loop recovery is a later wave.
 */
const TURN_CHECKPOINT_META_KEY = 'adf_runtime_turn_checkpoint'

/** Last sentence of an over-cap notice when there is no code route to name. */
const NARROW_RESULT = 'Request a smaller or more specific result.'
// Sent when a turn answering an owner chat is about to end with nothing the
// owner can see (only thinking, or a bare state change). Written to the loop
// like any other model input.
/** The tool_result of a call the owner's interrupt (or a restarting chat) cut off or never ran. */
export const INTERRUPTED_TOOL_RESULT = '[Tool execution cancelled — user interrupted the turn]'
/** The loop row an owner interrupt (Stop, Esc, POST /interrupt) leaves. */
export const TURN_INTERRUPTED_NOTICE = '[System] Turn interrupted by user.'

/** What the owner sees of a response: its text and its say / ask calls, never thinking. */
function isVisibleToOwner(block: ContentBlock): boolean {
  return (block.type === 'text' && !!block.text?.trim())
    || (block.type === 'tool_use' && (block.name === 'say' || block.name === 'ask'))
}

/** The owner-visible words of a response: its text blocks and `say` messages, in order. Empty when it said nothing. */
export function replyTextOf(content: ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && block.text?.trim()) parts.push(block.text)
    else if (block.type === 'tool_use' && block.name === 'say') {
      const message = (block.input as { message?: unknown } | undefined)?.message
      if (typeof message === 'string' && message.trim()) parts.push(message)
    }
  }
  return parts.join('\n').trim()
}

const SILENT_TURN_NOTICE = 'You ended the turn without replying to your principal. They see your text and `say` messages, never your thinking. Reply now, or end the turn again if no reply is needed.'
// Memory-flush grace turn: after the compaction threshold is crossed the agent
// gets one turn to persist durable learnings to its mind pages before the loop
// is compacted. During that turn the preflight guard compacts only at
// min(threshold + MARGIN, threshold * FACTOR) so the grace turn can't blow the
// model's context window.
const MEMORY_FLUSH_EMERGENCY_MARGIN = 30_000
const MEMORY_FLUSH_EMERGENCY_FACTOR = 1.3
// Compaction summarizer output cap. The briefing's length is steered by the
// prompt ("under 1500 words"), not the cap — the cap only exists to stop a
// runaway call. Reasoning tokens count against max_tokens on OpenRouter-style
// providers, and some models reason even when the request disables it, so the
// cap is text budget + worst-case reasoning allowance; a tight cap can be
// consumed entirely by reasoning, truncating the call before any summary text
// is emitted.
const COMPACTION_TEXT_BUDGET = 8_192
const COMPACTION_REASONING_HEADROOM = 20_000
// For a model whose context limit is known: requests stay below these shares
// of it, since token counts before a call are estimates; and one tool result
// or file read may take this share at most, or two of them would not fit.
const CONTEXT_FILL_LIMIT = 0.95
const COMPACTION_FILL_LIMIT = 0.9
const RESULT_CONTEXT_SHARE = 0.25
/** The least room for history and a reply beside the instructions and tools. */
const MIN_CONTEXT_ROOM = 1_024

/**
 * A tool result's JSON body, parsed once and shared by every media extractor
 * and filter that would otherwise re-parse it (an fs_read of a 5 MB image was
 * parsed four times before reaching the model). `null` means "not a JSON
 * object" — the same thing each helper's own catch used to mean.
 */
type ParsedToolResult = Record<string, unknown> | null

/** A live reference to an image file. */
function isImageRef(block: ContentBlock): boolean {
  return isFileRefBlock(block) && !block.file_ref.deleted && fileRefKind(block.file_ref) === 'image'
}

function parseToolResultJson(result: ToolResult): ParsedToolResult {
  try {
    const value = JSON.parse(result.content)
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

interface TurnCheckpointRecord {
  id: string
  status: 'in_progress' | 'completed' | 'interrupted' | 'failed'
  started_at: number
  updated_at: number
  completed_at?: number
  event_type: string
  scope: string
  replay: 'not_attempted' | 'not_replayed'
  reason?: string
}

interface ToolSnapshot {
  schemas: ToolProviderFormat[]
  enabledNames: Set<string>
}

/** Coarse human-readable span used in crash-recovery notices, e.g. `3h 12m`. */
function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'an unknown amount of time'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

/** Provider response bodies are untrusted input; strip newlines, control
 *  chars, and the `]` that would escape a `[System notice: …]` frame before
 *  embedding one in a durable history notice. */
function sanitizeForNotice(msg: string): string {
  return msg.replace(/[\u0000-\u001f\]]+/g, ' ').slice(0, 150)
}

/** ISO-8601 for a possibly-missing epoch ms field on a persisted record. */
function formatTimestamp(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : 'unknown'
}

interface CachedToolSnapshot {
  updatedAt: string | undefined
  snapshot: ToolSnapshot
  schemaHash: string
  gptBytes: number | undefined
  measurement: ReturnType<typeof measureToolSchemas> | (() => ReturnType<typeof measureToolSchemas>)
}

/**
 * Classify whether a thrown error represents a transient external failure
 * (rate limit, provider outage, network hiccup) vs. a structural executor fault.
 * Transient errors leave the agent idle so triggers/timers can retry; structural
 * errors transition to `error` state.
 *
 * The Vercel AI SDK rewraps provider errors as plain `Error` instances before they
 * reach the executor (see ai-sdk-provider.ts `extractErrorMessage`), so class-based
 * checks (`instanceof APIError`) are unreliable. Pattern-match the message and
 * any preserved properties instead.
 */
/**
 * Walk an error and its `cause` chain, outermost first.
 *
 * undici nests the real reason: a dropped response body surfaces as
 * `TypeError: terminated` whose `cause` is `SocketError: other side closed`
 * carrying `code: 'UND_ERR_SOCKET'`. Classifying only the outer error throws
 * away everything that makes the failure recognizable. Depth-bounded and
 * cycle-guarded — a malformed error must never hang the classifier.
 */
function errorChain(error: unknown, maxDepth = 6): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && chain.length < maxDepth && !seen.has(current)) {
    seen.add(current)
    const obj = current as Record<string, unknown>
    chain.push(obj)
    current = obj.cause
  }
  return chain
}

/** HTTP status preserved on an enriched provider error (or one of its causes), if any. */
function errorStatus(error: unknown): number | null {
  for (const obj of errorChain(error)) {
    const status = typeof obj.status === 'number' ? obj.status
      : typeof obj.statusCode === 'number' ? obj.statusCode
      : typeof obj.responseStatus === 'number' ? obj.responseStatus
      : null
    if (status !== null) return status
  }
  return null
}

/** Uppercased `code` strings found anywhere on the error's cause chain. */
function errorCodes(error: unknown): string[] {
  const codes: string[] = []
  for (const obj of errorChain(error)) {
    if (typeof obj.code === 'string') codes.push(obj.code.toUpperCase())
  }
  return codes
}

/** Lowercased messages of the error's cause chain, joined for substring matching. */
function causeMessages(error: unknown): string {
  return errorChain(error)
    .map(obj => (typeof obj.message === 'string' ? obj.message : ''))
    .filter(Boolean)
    .join(' | ')
    .toLowerCase()
}

/**
 * Node/undici stream-drop wordings. These are connection failures the SDK
 * surfaces with no status code — the response body was cut mid-stream. They
 * used to fall through to the structural branch and brick the agent
 * (2026-09: a bare `terminated` parked a background agent in `error` for 23h).
 *
 * Deliberately NOT here: bare "aborted" / "operation was aborted". Every
 * owner-initiated abort in this executor is short-circuited BEFORE the
 * classifier runs — the catch block returns early on `_interruptRestart`
 * (chat interrupt), `_ownerStateTransitionRequested` (endTurnAndSetState),
 * and `state === 'stopped'` (abort()) — but a bare "aborted" substring is too
 * generic to risk re-classifying a user stop as a retryable outage if a new
 * abort path ever forgets to set one of those flags. The undici-specific
 * `UND_ERR_ABORTED` code is matched instead (see TRANSIENT_ERROR_CODES): it
 * only appears on a socket/body abort, and a DOMException from a user abort
 * carries a numeric `code` (20), never this string.
 */
const STREAM_DROP_PATTERNS = [
  'other side closed',
  'socket closed',
  'premature close',
  'stream closed',
  'connection closed',
  'econnaborted',
  'network connection lost',
  'body timeout',
  'headers timeout',
]

const TRANSIENT_ERROR_CODES = [
  'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE',
  'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_ABORTED',
]

/** Why the executor entered the terminal `error` state. Only 'auth' is a permanent brick. */
export type ExecutorErrorReason = 'auth' | 'tool_mismatch' | 'turn_error'

/**
 * How long a capped-out agent waits before a background trigger may spend
 * itself on another recovery attempt.
 *
 * Without this, a permanent structural fault plus a 1-minute timer flaps the
 * agent error → idle → error every tick: a burning loop, a noisy fleet view,
 * and one wasted provider call per minute. With it, the agent goes quiet after
 * the attempt cap and probes once every 30 minutes — enough to self-heal from
 * an outage that outlasts the backoff window, cheap enough to ignore.
 */
export const ERROR_RECOVERY_COOLDOWN_MS = 30 * 60 * 1000

/** The trigger message a timer delivers. The tick appends exactly this as the
 *  timer's row, and a timer dispatch inlined into a session carries it too. */
export function timerTriggerText(timer: { payload?: string | null }): string {
  const parts = ['A scheduled timer has fired.']
  if (timer.payload) parts.push(`Payload: ${timer.payload}`)
  if (parts.length === 1) parts.push('Check your mind for context on what to do next.')
  return parts.join('\n')
}

export function isTransientProviderError(error: unknown, message: string): boolean {
  // Its message holds token counts, which can read as a status: "12,503".
  if (isContextOverflow(error)) return false
  const msg = message.toLowerCase()

  // A known HTTP status is authoritative: 408/429/5xx are transient, anything
  // else is not — a 400 whose body happens to mention "timeout" or contain a
  // standalone "500" (e.g. a token count) must NOT be retried.
  const status = errorStatus(error)
  if (status !== null) return status === 408 || status === 429 || (status >= 500 && status < 600)

  const codes = errorCodes(error)
  if (codes.some(code => TRANSIENT_ERROR_CODES.includes(code))) return true

  const name = error instanceof Error ? error.name : ''
  if (name === 'AI_RateLimitError' || name === 'AI_RetryError') return true

  // Message matching spans the cause chain, not just the top-level message.
  const chainMsg = `${msg} | ${causeMessages(error)}`
  if (STREAM_DROP_PATTERNS.some(pattern => chainMsg.includes(pattern))) return true
  // Word-boundary match: undici's bare `TypeError: terminated`. Anchored so it
  // cannot fire on "terminated_account" style provider wording.
  if (/\bterminated\b/.test(chainMsg)) return true

  if (/\b(429|500|502|503|504|529)\b/.test(msg)) return true
  if (msg.includes('rate limit') || msg.includes('rate_limit')) return true
  if (msg.includes('too many requests')) return true
  if (msg.includes('overloaded') || msg.includes('server_error') || msg.includes('service_unavailable') || msg.includes('service unavailable')) return true
  if (msg.includes('internal server error') || msg.includes('bad gateway') || msg.includes('gateway timeout')) return true
  if (msg.includes('timed out') || msg.includes('timeout')) return true
  if (msg.includes('fetch failed') || msg.includes('network error') || msg.includes('connection error')) return true
  if (msg.includes('socket hang up') || msg.includes('econnreset') || msg.includes('etimedout')) return true

  return false
}

/**
 * Extract a provider-requested retry delay (ms) from a Retry-After header
 * preserved on the enriched error (see ai-sdk-provider toProviderError).
 * Supports both delta-seconds and HTTP-date forms. Returns null when absent
 * or unparseable.
 */
export function retryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const headers = (error as Record<string, unknown>).responseHeaders
  if (!headers || typeof headers !== 'object') return null
  const raw = Object.entries(headers as Record<string, unknown>)
    .find(([k]) => k.toLowerCase() === 'retry-after')?.[1]
  if (typeof raw !== 'string' || raw === '') return null
  const secs = Number(raw)
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000)
  const date = Date.parse(raw)
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now())
  return null
}

/**
 * Detect provider-side credential / authorization / billing failures.
 *
 * These are *structural* — the agent cannot make progress until the user
 * fixes the API key, account balance, or plan limits. They are NOT transient
 * (no point retrying with the same credentials) and they are NOT generic
 * runtime errors (the user-facing message should be specific and actionable).
 */
export function isAuthError(error: unknown, message: string): boolean {
  const msg = message.toLowerCase()
  const obj = (error && typeof error === 'object') ? error as Record<string, unknown> : null

  const status = errorStatus(error)
  if (status === 401 || status === 403 || status === 402) return true
  // insufficient_quota is checked BEFORE the transient-status guard: OpenAI
  // ships out-of-credits as HTTP 429, but the token is unambiguous (Gemini
  // rate limits say RESOURCE_EXHAUSTED, never this) — retrying is futile.
  if (msg.includes('insufficient_quota')) return true
  // Otherwise a definitive transient status is NEVER an auth failure, no
  // matter what the body says — Gemini/OpenAI 429 rate-limit bodies mention
  // "billing"/"quota" and must not brick the agent with a credentials message.
  if (status === 408 || status === 429 || (status !== null && status >= 500 && status < 600)) return false

  // Common error-code shapes across providers
  // NOTE: invalid_request_error deliberately absent — it is the generic 400
  // family label (context length, malformed request), not a credentials issue.
  const code = typeof obj?.code === 'string' ? obj.code.toLowerCase() : ''
  if (['invalid_api_key', 'authentication_error',
       'insufficient_quota', 'billing_not_active'].includes(code)) return true

  // Message-substring fallback (covers anthropic, openai, openrouter, gemini, etc.)
  if (msg.includes('invalid api key') || msg.includes('invalid_api_key')) return true
  if (msg.includes('incorrect api key')) return true
  if (msg.includes('insufficient_quota') || msg.includes('insufficient credits') || msg.includes('insufficient balance')) return true
  if (msg.includes('authentication') || msg.includes('unauthorized') || msg.includes('unauthenticated')) return true
  if (msg.includes('billing') || msg.includes('payment required') || msg.includes('quota exceeded')) return true
  if (msg.includes('api key not found') || msg.includes('no api key')) return true
  if (msg.includes('forbidden')) return true
  if (msg.includes('out of credits') || msg.includes('spending limit') || msg.includes('spending-limit') || msg.includes('credit balance')) return true
  // Subscription providers (chatgpt/grok) throw statusless token-refresh
  // failures — surface them as auth so the user gets "sign in again", not a
  // generic structural error.
  if (msg.includes('not authenticated') || msg.includes('session expired') || msg.includes('sign in')) return true
  // Claude subscription: Claude Code missing, too old, or signed out.
  if (msg.includes('not logged in') || msg.includes('please run /login') || msg.includes('claude code is not installed')) return true
  if (msg.includes('claude code') && (msg.includes('too old') || msg.includes('or newer') || msg.includes('claude update'))) return true

  return false
}

/**
 * The concrete fix for an auth brick. Subscription providers need a sign-in,
 * not an API key; a completed sign-in recovers the agent automatically.
 */
export function authFixHint(provider: Pick<LLMProvider, 'providerType'> | null | undefined): string {
  switch (provider?.providerType) {
    case 'chatgpt-subscription':
      return 'Sign in to ChatGPT: `adf auth login chatgpt` (or /login chatgpt in the TUI, or Settings → Providers in Studio). The agent recovers once sign-in completes.'
    case 'grok-subscription':
      return 'Sign in to Grok: `adf auth login grok` (or /login grok in the TUI, or Settings → Providers in Studio). The agent recovers once sign-in completes.'
    case 'claude-subscription':
      return `Sign in with Claude in Settings → Providers, or run \`claude auth login\` (requires Claude Code ≥ ${MIN_CLAUDE_CODE_VERSION} — \`claude update\`).`
    default:
      return 'Check the API key, account balance, and plan limits in Settings → Providers, then try again.'
  }
}

/**
 * Serialize the full diagnostic view of a provider/turn error for the UI error
 * inspector (the loop entry is the short message; clicking it opens this).
 * Includes the status/response-body fields preserved by the provider layer.
 */
function buildErrorDetails(error: unknown, message: string): string {
  const details: Record<string, unknown> = { message }
  if (error && typeof error === 'object') {
    const obj = error as Record<string, unknown>
    if (error instanceof Error && error.name && error.name !== 'Error') details.name = error.name
    for (const key of ['statusCode', 'status', 'code', 'url', 'responseBody', 'isRetryable', 'responseHeaders']) {
      if (obj[key] !== undefined) details[key] = obj[key]
    }
    if (error instanceof Error && error.stack) details.stack = error.stack
  }
  let json: string
  try { json = JSON.stringify(details, null, 2) } catch { json = message }
  return json.length > 20_000 ? `${json.slice(0, 20_000)}\n…truncated` : json
}

/**
 * The part of `buildErrorDetails` worth keeping in the loop row: status, code
 * and response body, bounded. The row is model-visible, so stack and headers
 * stay in the live event only. Undefined when the error carries none of them.
 */
export function persistedErrorDetails(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const obj = error as Record<string, unknown>
  const details: Record<string, unknown> = {}
  for (const key of ['statusCode', 'status', 'code', 'url']) {
    if (typeof obj[key] === 'string' || typeof obj[key] === 'number') details[key] = obj[key]
  }
  if (obj.responseBody !== undefined && obj.responseBody !== null) {
    let body: string
    try { body = typeof obj.responseBody === 'string' ? obj.responseBody : JSON.stringify(obj.responseBody) } catch { body = String(obj.responseBody) }
    details.responseBody = body.length > 1500 ? `${body.slice(0, 1500)}…` : body
  }
  if (Object.keys(details).length === 0) return undefined
  return JSON.stringify(details, null, 2)
}

export type AgentState = 'idle' | 'thinking' | 'tool_use' | 'awaiting_approval' | 'awaiting_ask' | 'suspended' | 'error' | 'stopped'

/** @deprecated Use AdfEvent + AdfEventDispatch from adf-event.types.ts instead. */
export interface TriggerContext {
  type: 'document_edit' | 'manual_invoke' | 'message_received' | 'schedule'
    | 'autonomous_start' | 'inbox_notification' | 'startup'
    | 'file_change' | 'chat' | 'inbox' | 'outbox' | 'tool_call' | 'task_complete'
    | 'log_entry'
  scope?: 'agent' | 'system' | 'document'  // 'document' kept for legacy migration only
  content?: string
  userMessage?: string
  fromAgent?: string
  toAgent?: string
  message?: string
  mentioned?: boolean
  inboxSummary?: string
  timerPayload?: string
  batchedItems?: TriggerContext[]
  filePath?: string
  fileEvent?: string
  toolName?: string
  taskId?: string
  taskStatus?: string
  diff?: string    // file_change only: unified diff between previous and current content
  lambda?: string  // system scope only: "path/file.ts:functionName"
  command?: string // system scope only: shell command string (alternative to lambda)
  warm?: boolean   // system scope only: keep sandbox worker alive between invocations
  taskResult?: string   // on_task_complete: tool result
  taskError?: string    // on_task_complete: error message
  origin?: string       // on_tool_call: "agent" or "sys_lambda:lib/something.ts"
  taskArgs?: string     // on_tool_call: JSON-stringified tool arguments
  inboxMessageId?: string                  // on_inbox system: inbox message ID
  inboxParentId?: string                   // on_inbox system: parent message ID for threading
  inboxIntent?: string                     // on_inbox system: message intent
  inboxSourceMeta?: Record<string, unknown> // on_inbox system: platform-specific metadata
  logLevel?: string                          // on_logs: log level
  logOrigin?: string | null                  // on_logs: log origin
  logEvent?: string | null                   // on_logs: log event
  logTarget?: string | null                  // on_logs: log target
}

interface TurnOptions {
  /** History already contains the trigger message (error-recovery retries) — don't add it again. */
  skipTriggerMessage?: boolean
  /** Turn is an automatic provider-error retry: keep the attempt counter and armed-timer state. */
  isRecoveryRetry?: boolean
  /** System notice injected into history before the turn runs, telling the
   *  model what failed and how much time has elapsed (provider recovery). */
  recoveryNotice?: string
  /** Called from INSIDE an active turn (the inline error-recovery retries).
   *  The caller's own slot is still claimed, so the concurrent-turn guard
   *  must not queue this turn behind the very turn that is awaiting it. */
  nested?: boolean
}

const STOPPED_CALL_DENIAL = { approved: false, feedback: 'The turn was stopped.' } as const

export class AgentExecutor extends EventEmitter {
  private state: AgentState = 'idle'
  private provider: LLMProvider | null
  private toolRegistry: ToolRegistry
  private session: AgentSession
  private readonly checkedToolPairs = new WeakMap<LLMMessage[], {
    count: number
    uses: Set<string>
    results: Set<string>
  }>()
  private config: AgentConfig
  private basePrompt: string
  /** Settings' app system prompt, read each turn: an edit applies at the next turn (setBasePromptSource). */
  private basePromptSource: (() => unknown) | null = null
  private toolPrompts: Record<string, string>
  private compactionPrompt: string
  private abortController: AbortController | null = null
  // Ends the calls other apps have running (runtime/harness.ts). They are part
  // of no turn, so an interrupt leaves them; abort() ends them.
  private appCalls = new AbortController()
  private pendingTriggers: (AdfEventDispatch | AdfBatchDispatch)[] = []
  /**
   * Owner chats that arrived while a turn held the slot, oldest first. The
   * first arrival interrupts the running turn; the rest only join the queue.
   * The replay turn runs the head as its trigger and delivers the rest as
   * consecutive user rows before its first model call. Only stop/unload
   * (abort) and a hard `off` discard it, visibly (discardQueuedChats).
   */
  private pendingChats: (AdfEventDispatch | AdfBatchDispatch)[] = []
  /** turnIds of chats delivered into a running turn; reported on its next
   *  non-interrupted turn.completed / agent.error (takeAbsorbedTurnIds). */
  private absorbedTurnIds: string[] = []
  /** turnId of the dispatch the current (outermost) turn is running. */
  private runningTurnId: string | null = null
  /** The current outermost turn's last owner-visible reply (announceFinishedTurn). */
  private turnReply: string | null = null
  /** Counts outermost agent turns, so a late approval can tell whether the
   *  turn that raised it is the one running now. */
  private agentTurnSerial = 0

  /** The turnId of the dispatch the current (outermost) turn runs; null between turns or for a dispatch without one. */
  getRunningTurnId(): string | null {
    return this.runningTurnId
  }

  /** While a `trigger_message` is being emitted: the turnId of the dispatch it announces (the turn's trigger or a queued chat delivered into it). */
  private announcingTurnId: string | null = null

  /** The turnId of the dispatch the `trigger_message` now being emitted announces; null outside that emit or for a dispatch without one. */
  getAnnouncingTurnId(): string | null {
    return this.announcingTurnId
  }

  /** Ids absorbed into the current turn so far (interrupted turns, delivered queued chats); they complete with it. */
  getAbsorbedTurnIds(): readonly string[] {
    return this.absorbedTurnIds
  }

  private emitTriggerMessage(turnId: string | undefined, event: AgentExecutionEvent): void {
    this.announcingTurnId = turnId ?? null
    try { this.emitEvent(event) } finally { this.announcingTurnId = null }
  }
  /** Loop notice for chats discarded while a turn still held the slot —
   *  written once that turn has settled, so it never splits a tool batch. */
  private pendingDiscardNotice: string | null = null
  // Turns running OR already committed to run (see isTurnActive). Not a state
  // machine — a counter, because error-recovery retries nest executeTurn calls
  // and a re-entrant successor claims its slot before its predecessor releases.
  private pendingOwnerCommandRecords: string[] = []
  private ownerCommandRecordsClosed = false
  private activeTurnCount = 0
  // Agent-scope subset of activeTurnCount. The concurrent-turn guard reads THIS
  // one: a system-scope dispatch (lambda handler) never touches the session, so
  // it cannot cause the double compaction the guard exists for — but it does
  // claim an activeTurnCount slot for isTurnActive(). Counting it in the guard
  // queued every agent wake that shared a tick with a lambda target listed
  // before it (aom on_inbox / on_startup, 2026-09-04) and nothing ever drained
  // the queue, because the system-scope path returns before the turn's
  // finally-block drain.
  private activeAgentTurnCount = 0
  // compactNow holds an agent-scope turn slot for its whole summarizer call.
  private manualCompactionActive = false
  private _interruptRestart = false
  // Owner-initiated end of the in-flight turn. Routes the resulting AbortError
  // to the requested lifecycle state instead of 'error' — this interruption
  // is intentional, not structural breakage.
  private _ownerStateTransitionRequested = false
  // Why the owner ended the turn: 'interrupt' (Stop, Esc, POST /interrupt)
  // writes "Turn interrupted"; a fleet state set names the state it went to.
  private _ownerTransitionReason: 'interrupt' | null = null
  // What the in-flight model call has streamed so far (text, thinking). An
  // interrupt saves it to the loop as the model's own output; null between calls.
  private inFlightOutput: { text: string; thinking: string } | null = null
  private _skipNextTriggerEvent = false
  private _isMessageTriggered = false
  // True while an image-content provider error is being recovered. Suppresses
  // the brick-on-error path so a follow-up failure surfaces to the model
  // instead of moving the executor into the terminal `error` state.
  private _inImageRecovery = false
  private _inOverflowRecovery = false
  // Automatic recovery from transient provider errors (config.recovery).
  // The transient-error branch arms a backoff timer that re-runs the failed
  // dispatch; any fresh dispatch, abort, or owner state change cancels it.
  private _recoveryTimer: NodeJS.Timeout | null = null
  // Consecutive transient failures for the current work item. Reset when a
  // fresh (non-retry) turn starts.
  private _recoveryAttempts = 0
  // When the current failure sequence began — the anchor for the elapsed-time
  // notice injected into retry turns. Cleared alongside the attempt counter.
  private _recoveryFirstFailureAt: number | null = null
  // When an attempt was last SPENT — counted against the cap, whether it was
  // armed as a backoff retry or claimed by an incoming trigger. Anchors the
  // post-cap cooldown, so it is deliberately stamped at the moment the attempt
  // is counted rather than when the retry turn actually runs: a retry that was
  // armed and then superseded still consumed the attempt.
  private _lastRecoveryAttemptAt: number | null = null
  // Why the executor last entered the terminal `error` state. 'auth' is a
  // dead end by design (the user must fix credentials); every other reason is
  // eligible for the bounded auto-recovery below, so a background agent does
  // not sit red forever after one bad turn. null means "not in error" or an
  // error entered by a path that predates this bookkeeping — treated as
  // ineligible, i.e. the old drop-everything behavior.
  private _errorReason: ExecutorErrorReason | null = null
  // One `recovery_suppressed` log per error episode. Without the latch, a
  // 1-minute timer against a capped-out agent writes one "why I'm idle" line
  // per tick — the exact loop spam the cooldown exists to prevent. Cleared
  // whenever the executor leaves `error` (see setState).
  private _recoverySuppressedLogged = false
  // The recovery fact last published with state_changed (statePayload), so a
  // change in error re-publishes it once and an unchanged one does not.
  private _publishedRecoveryAt: number | null = null
  // See getModelSeenSeq.
  private modelSeenSeq = 0
  // True once the give-up notice for the current outage has been written, so
  // repeated failing triggers during a dead-provider stretch don't spam the
  // loop with one notice per turn. Cleared on the next provider success.
  private _recoveryGaveUp = false
  private meshContextFn: (() => { handle: string; description: string }[]) | null = null
  private systemScopeHandler: SystemScopeHandler | null = null

  // Per-target backpressure for system-scope dispatches. A burst of on_llm_call
  // events used to fan out one sandbox worker per event; excess dispatches now
  // queue behind their target instead.
  private systemDispatchQueue = new SystemDispatchQueue((level, event, target, message, data) => {
    try { this.session.getWorkspace().insertLog(level, 'lambda', event, target, message, data) } catch { /* best-effort */ }
  })

  // HIL (human-in-the-loop) tool approval — task-native
  private pendingHilTasks = new Map<string, { resolve: (result: { approved: boolean; modifiedArgs?: Record<string, unknown>; feedback?: string; ownerText?: boolean; settled?: boolean }) => void; name: string; input: unknown; meta: ApprovalMeta }>()
  // Pending approvals raised beside the turn (requestApproval restoreState) or
  // with no agent turn running: they block no dispatch, a chat does not deny
  // them, and the agent reads awaiting_approval (not idle) while one is open.
  private besideTurnHilTasks = new Set<string>()

  // Ask tool: pause loop and wait for human answer
  private pendingAsks = new Map<string, { resolve: (answers: AskAnswer[]) => void; questions: AskQuestion[] }>()

  // Suspend flow: pause loop and wait for owner decision
  private pendingSuspend: { resolve: (resume: boolean) => void } | null = null

  // Task lifecycle callbacks (set by the assembler after construction)
  onToolCallIntercepted?: (tool: string, args: string, taskId: string, origin: string, systemScopeHandled?: boolean) => void
  onTaskCreated?: (task: import('../../shared/types/adf-v02.types').TaskEntry) => void
  onTaskCompleted?: TaskCompletedFn
  onLlmCall?: (data: LlmCallEventData) => void

  /** Fires at a real turn boundary — no turn running and none already claimed
   *  by a re-entrant successor. Set by the loop pool to consume a pending wake
   *  (see runClaimedTurn). Must never throw; the executor logs and continues. */
  onTurnSettled?: () => void

  // Delta batching for performance.
  // A single ordered queue preserves arrival order across text/thinking deltas
  // so the renderer never sees out-of-order batches that would split a single
  // logical block into multiple UI entries.
  private deltaQueue: Array<{ type: 'text' | 'thinking', text: string }> = []

  // True once provider.validateConfig() has succeeded for the current credentials.
  // Reset whenever updateProvider() is called or an auth-class error is observed.
  private providerValidated: boolean = false
  private bufferTimer: NodeJS.Timeout | null = null
  private readonly BATCH_WINDOW_MS = 50
  // Whether owner input awaiting a reply (a chat, or answers to an ask) reached
  // this turn, and if so whether the owner has seen anything visible (text,
  // say, ask) that answers it. Visible output shown before the agent has seen
  // any tool results is a status line, not an answer. See noteSilentTurn.
  private ownerChat: 'none' | 'unanswered' | 'answered' = 'none'
  // Since the owner chat arrived, the model has seen the results of a call
  // that isn't visible output. See noteOwnerChatResponse.
  private turnDidWork = false

  // System prompt caching for performance
  private systemPromptCache: {
    injectedFilesHash: string
    configHash: string
    cachedPrompt: string
    /** Tokenized size of the full prompt as sent. Tokenizer choice
     *  follows the provider at rebuild — a provider swap without a config
     *  change keeps the old figure, which is an acceptable approximation. */
    readonly promptTokens: number
    promptHash: string
    gptBytes: number | undefined
    /** Measured on the first diagnostic read of this prompt snapshot. */
    diagnostics: SystemPromptDiagnostics | (() => SystemPromptDiagnostics)
  } | null = null
  private toolSnapshotCache: CachedToolSnapshot | null = null
  /** One dynamic-instruction count, shared by preflight and diagnostics. */
  private dynamicTokenMemo: { text: string; tokenizer: string; tokens: number } | null = null
  /** Fixed-parts fingerprint of the newest main-turn call, keyed by the seq
   *  of the assistant row it produced — the breakdown calibrates to that
   *  row only while the current fixed parts still match. In memory: rows
   *  from an earlier process are never calibrated to. */
  private lastCallFingerprint: { seq: number; fingerprint: string } | null = null

  /** Per-turn short-circuit for buildSystemPrompt — see the guard there. Holds
   *  the systemPromptCache entry it was derived from, so anything that drops
   *  that cache (resetContextState, updateConfig) invalidates this too. */
  private systemPromptMemo: {
    promptCache: object | null
    updatedAt: string | undefined
    snapshots: Map<string, string> | null
    snapshotSize: number
    prompt: string
  } | null = null

  // Session snapshot of files injected via {{<path>}} placeholders (incl. mind.md).
  // Read once and reused across turns; cleared on session reset so edits are
  // picked up at the next reset (compaction / loop_clear) — never mid-session.
  // null = needs (re)snapshotting.
  private injectedFileSnapshots: Map<string, string> | null = null

  // Mesh topology tracking for delta-based dynamic instructions.
  // undefined until the first build, so an empty roster still emits once.
  private lastMeshSnapshot: string | undefined = undefined

  // Compiled on_tool_call glob patterns, keyed by the pattern string.
  private toolTriggerPatterns = new Map<string, RegExp>()

  // Cross-turn deduplication for "No Secrets" context injection.
  // Instance-scoped so the hash survives across executeTurn() calls.
  private lastSystemPromptHash: string | undefined
  private lastDynamicInstructions: string | undefined
  /** Provider input re-sent with every request (`adf.standingContext`) that this loop already shows. */
  private recordedStandingContext = new Set<string>()
  /** What the CURRENT turn actually sends as dynamic instructions (set
   *  unconditionally each turn, unlike the dedup field above). */
  private currentDynamicInstructions: string | undefined
  // Track which compaction warning tier has been emitted so each fires only once.
  // 'none' → 'soft' (15k) → 'imminent' (5k). Reset after compaction.
  private compactionWarningTier: 'none' | 'soft' | 'imminent' = 'none'
  /** One grace turn between crossing the compaction threshold and compacting,
   *  so the agent can flush durable learnings to its mind pages (with [S<seq>]
   *  citations) while the full context is still in the loop. Compaction itself
   *  never writes files. Reset alongside the other context state. */
  private memoryFlushNudgeIssued = false
  /** A new context/config invalidates comparisons with earlier tool batches. */
  private toolObservationEpoch = 0

  /** Detail of the last failed compaction, cleared on the next success. The
   *  failure note is appended to the loop only when the detail CHANGES —
   *  a summarizer that fails the same way on every attempt otherwise writes
   *  one note per tool-loop iteration. adf_logs still records every attempt. */
  private lastCompactionFailureDetail: string | undefined
  /** Set when a compaction attempt fails inside the current turn; the top-of-
   *  loop auto-compact then stands down for the rest of the turn (the
   *  preflight guard still fires as the hard over-window protection). */
  private compactionFailedThisTurn = false


  /** Whether the currently executing turn was triggered by an incoming message. */
  get isMessageTriggered(): boolean {
    return this._isMessageTriggered
  }

  constructor(
    config: AgentConfig,
    provider: LLMProvider,
    toolRegistry: ToolRegistry,
    session: AgentSession,
    basePrompt: string = '',
    toolPrompts: Record<string, string> = {},
    compactionPrompt: string = DEFAULT_COMPACTION_PROMPT,
    private readonly preLlmHookRunner: PreLlmHookRunner | null = null,
    private readonly networks: AgentNetworks,
  ) {
    super()
    this.config = config
    this.provider = provider
    this.toolRegistry = toolRegistry
    this.session = session
    this.basePrompt = basePrompt
    this.toolPrompts = toolPrompts
    this.compactionPrompt = compactionPrompt
  }

  /**
   * Context-window fullness for the fleet map's tile gauge: the persisted
   * context baseline (the same number the auto-compact gate and the status
   * bar trust) against the compact threshold. Zero tokens means no turn has
   * run yet.
   */
  getContextGauge(): { tokens: number; threshold: number } | undefined {
    try {
      return { tokens: this.readContextBaselineTokens() ?? 0, threshold: this.getCompactThreshold().value }
    } catch {
      return undefined
    }
  }

  /**
   * The point this loop compacts at: the owner's setting or the default, and
   * lower when the model's context is too small for it. `fixedTokens`: what
   * the instructions and tools take; without it, the last measured size.
   */
  getCompactThreshold(fixedTokens?: number): EffectiveCompactThreshold {
    const limit = this.provider?.contextLimit?.()
    const fixed = fixedTokens
      ?? (limit && this.systemPromptCache && this.toolSnapshotCache ? this.getRequestOverheadTokens() : 0)
    return effectiveCompactThreshold(this.config.context?.compact_threshold ?? this.config.model.compact_threshold, limit, fixed)
  }

  /** A per-result token limit, lowered when the model's context is small. */
  private fitResultLimit(maxTokens: number): number {
    const limit = this.provider?.contextLimit?.()
    return limit ? Math.min(maxTokens, Math.floor(limit * RESULT_CONTEXT_SHARE)) : maxTokens
  }

  /**
   * The persisted context baseline for this loop (see ContextBaseline).
   * Files written before the baseline existed fall back to the newest
   * assistant row's API usage — the pre-baseline behaviour, which is right
   * for a file that has never been compacted under the new code. Undefined
   * when neither exists (fresh loop): callers then char-estimate the session.
   */
  private readContextBaselineTokens(): number | undefined {
    const workspace = this.session.getWorkspace()
    const baseline = workspace.getContextBaseline()
    if (baseline) return baseline.tokens
    const last = workspace.getLastAssistantTokens()
    return last ? (last.input ?? 0) + (last.output ?? 0) : undefined
  }

  /** Persist the baseline; a meta write must never break a turn. */
  private writeContextBaseline(tokens: number, estimated: boolean): void {
    try {
      this.session.getWorkspace().setContextBaseline(tokens, estimated)
    } catch (error) {
      console.warn('[AgentExecutor] context baseline write failed:', error)
    }
  }

  /**
   * Size of the next request as rebuilt from the loop: char-estimated
   * messages plus the fixed system-prompt + tool-schema overhead, i.e. the
   * same shape as the API-reported input the baseline otherwise carries.
   * Messages-only would read tens of thousands of tokens low for a
   * tool-heavy agent and make the post-compaction gauge lie small.
   */
  private estimateSessionRequestTokens(): number {
    return this.estimateRequestMessageTokens() + this.getRequestOverheadTokens()
  }

  private estimateRequestMessageTokens(): number {
    const support = this.mediaSupport()
    const { messages } = projectMessageMedia(this.session.getMessages(), support)
    const files = projectFileRefs(messages, this.mediaSizeLimits(), support, requestMediaLimit(this.config.context))
    return getTokenCounterService().estimateAppendOnlyMessagesTokens(files.messages)
  }

  /**
   * Match the actual fixed parts even before their first token measurement.
   */
  private fixedPartsFingerprint(): string | null {
    const prompt = this.systemPromptCache
    const tools = this.toolSnapshotCache
    if (!prompt || !tools) return null
    return createHash('sha1')
      .update([
        this.provider?.providerId ?? '', this.provider?.providerType ?? '', this.provider?.modelId ?? '',
        prompt.configHash, prompt.injectedFilesHash, prompt.promptHash, tools.schemaHash,
      ].join('\n'))
      .digest('hex')
  }

  private noteCallFingerprint(seq: number | undefined, fingerprint: string | null): void {
    this.lastCallFingerprint = seq !== undefined && fingerprint !== null ? { seq, fingerprint } : null
  }

  /**
   * Per-request context token breakdown (pulled by clients). Expensive figures (system
   * prompt, tool schemas) come from the builder caches — warmed on demand when
   * no turn has run yet — so a read never re-tokenizes a warm executor.
   * Dynamic-instruction and message figures are cheap and computed per read.
   * When the loop's last call recorded usage, every part is calibrated to that
   * call's real prompt size (see calibrateContextBreakdown); thinking counts
   * the API-reported reasoning tokens where rows recorded them.
   * Never throws: a half-initialized executor returns null.
   */
  getContextBreakdown(): ContextBreakdown | null {
    try {
      this.buildSystemPrompt()
      this.buildToolSnapshot()
      const prompt = this.systemPromptCache
      const tools = this.measureTools()
      if (!prompt || !tools) return null
      if (typeof prompt.diagnostics === 'function') prompt.diagnostics = prompt.diagnostics()
      const tc = getTokenCounterService()
      const workspace = this.session.getWorkspace()
      const rows = workspace.getAssistantTokenRows()
      // Recorded reasoning replaces the thinking-text estimate only where the
      // provider resends it; elsewhere the char estimate stands.
      const reasoningBySeq = new Map<number, number>()
      if (tc.resendsReasoning(this.tokenizerProviderId(), this.provider?.modelId)) {
        for (const row of rows) {
          if (row.tokens.reasoning) reasoningBySeq.set(row.seq, row.tokens.reasoning)
        }
      }
      // A cold agent can be inspected before it receives its first message.
      if (!this.isTurnActive()) this.restoreSessionFromLoop()
      const messages = this.session.getMessages()
      const fingerprint = this.fixedPartsFingerprint()
      const lastCall = findLastCall(
        rows,
        messages,
        workspace.getContextBaseline()?.estimated ?? false,
        (seq) => fingerprint !== null && this.lastCallFingerprint?.seq === seq &&
          this.lastCallFingerprint.fingerprint === fingerprint
      )
      const cut = lastCall ? lastCall.index : messages.length
      const prior = tc.estimateMessagesTokensSplit(messages.slice(0, cut), reasoningBySeq)
      // The reply the call produced counts its exact output (what the gauge
      // adds to the input); only content after it is estimated.
      const replyTokens = lastCall?.replyTokens
      const since = tc.estimateMessagesTokensSplit(messages.slice(replyTokens !== undefined ? cut + 1 : cut), reasoningBySeq)
      if (replyTokens !== undefined) since.reported += replyTokens
      const breakdown = assembleContextBreakdown({
        systemPromptTokens: prompt.promptTokens,
        systemPromptParts: prompt.diagnostics.promptParts,
        injectedFiles: prompt.diagnostics.injectedFiles,
        toolGroups: tools.groups,
        toolsTotalTokens: tools.totalTokens,
        dynamicInstructionsTokens: this.countDynamicInstructionTokens(this.currentDynamicInstructions),
        messagesTokens: prior.estimated + prior.reported + since.estimated + since.reported,
      })
      return lastCall
        ? calibrateContextBreakdown(breakdown, { lastCallTokens: lastCall.promptTokens, prior, since, replyTokens })
        : breakdown
    } catch {
      return null
    }
  }

  /**
   * End the current turn and move the still-running executor to an ordinary
   * runtime state. Trigger eligibility remains owned by TriggerEvaluator.
   */
  endTurnAndSetState(targetState: 'idle' | 'hibernate', opts?: { reason?: 'interrupt' }): void {
    // A turn between its start and its first model call (auto-compact,
    // provider checks) still reads 'idle'; its abort controller says it runs.
    const midTurn = this.state === 'thinking' || this.state === 'tool_use' ||
      this.state === 'awaiting_approval' || this.state === 'awaiting_ask' || this.state === 'suspended' ||
      (this.abortController !== null && this.activeAgentTurnCount > 0)
    // awaiting_approval with no agent turn running is an approval raised
    // beside the turn: there is no turn to end, so the transition applies now
    // and the approval stays open.
    const besideTurnWait = this.state === 'awaiting_approval' && this.activeAgentTurnCount === 0 && this.onlyBesideTurnHilPending()
    if (!midTurn || besideTurnWait) {
      this.applyDeferredStateTransition(targetState)
      return
    }

    this._lastTargetState = targetState
    this._ownerStateTransitionRequested = true
    this._ownerTransitionReason = opts?.reason ?? null
    // Mirror the chat-interrupt teardown (executeTurnImpl's chat branch),
    // minus _interruptRestart. Queued chats are kept: the turn's finally
    // replays them after the transition. Text already streamed is shown in
    // full (flushed, not dropped): the turn saves exactly that to the loop.
    this.flushDeltaBuffer()
    // An interrupt ends the turn's own waits; an approval raised beside the
    // turn (a lambda's) is not the turn's and stays open.
    if (opts?.reason === 'interrupt') this.drainPendingHilTasks({ keepBesideTurn: true, endedBy: 'interrupt' })
    else this.drainPendingHilTasks({ endedBy: 'state' })
    this.drainPendingAsks()
    if (this.pendingSuspend) {
      this.pendingSuspend.resolve(false)
      this.pendingSuspend = null
    }
    this.abortController?.abort()
  }

  getState(): AgentState {
    return this.state
  }

  /**
   * True while ANY turn is running or is already committed to run.
   *
   * `getState()` is not sufficient for external memory reclamation: it reads
   * 'idle' during a turn's pre-thinking awaits (auto-compact, provider
   * validation) and during the whole nextTick gap between a finishing turn and
   * the re-entrant successor it scheduled (interrupt restart, unconsumed
   * interrupt, queued-trigger drain). Those successors never pass through the
   * lifecycle's dispatch() choke point, so `hasInFlightDispatch()` does not see
   * them either. The counter below is claimed synchronously — for a successor
   * BEFORE the current turn releases its own slot — so an outside observer
   * never sees a false 'between turns' window.
   */
  isTurnActive(): boolean {
    return this.activeTurnCount > 0
  }

  /** Whether an agent-scope turn holds the agent (isTurnActive minus system-scope lambda dispatches). */
  isAgentTurnActive(): boolean {
    return this.activeAgentTurnCount > 0
  }

  /** The last target state set by sys_set_state, or null if none. */
  private _lastTargetState: string | null = null
  getLastTargetState(): string | null {
    return this._lastTargetState
  }

  /**
   * Apply a state transition from outside the turn loop (e.g., when task_resolve
   * approves a sys_set_state task after the agent's turn has already ended).
   */
  applyDeferredStateTransition(targetState: string): void {
    // Hard off is never deferred. Aborts the in-flight LLM call, clears all
    // pending state, and signals teardown. This is the security guarantee for
    // remote shutdown — a compromised child cannot keep executing for the
    // remainder of its turn while waiting to be stopped.
    if (targetState === 'off') {
      this._lastTargetState = null
      if (this.getState() !== 'stopped') {
        this.abort()
      }
      this.emitEvent({ type: 'state_changed', payload: { state: 'off' }, timestamp: Date.now() })
      return
    }
    if (this.state === 'thinking' || this.state === 'tool_use' || this.state === 'awaiting_ask') {
      // Mid-turn (an ask is part of the turn): set target state for the finally block to handle
      this._lastTargetState = targetState
    } else {
      // Idle/other: apply immediately
      this.state = 'idle'
      this.cancelScheduledRecovery('state_transition')
      this.pendingTriggers = []
      // Queued owner chats survive: whoever holds the slot (compaction, a
      // scheduled replay) still delivers them.
      this.emitEvent({ type: 'state_changed', payload: { state: targetState }, timestamp: Date.now() })
    }
  }

  /** Returns pending HIL approval requests so the renderer can restore UI after navigation. */
  getPendingApprovals(): Array<{ requestId: string; name: string; input: unknown } & ApprovalMeta> {
    const result: Array<{ requestId: string; name: string; input: unknown } & ApprovalMeta> = []
    for (const [taskId, pending] of this.pendingHilTasks) {
      result.push({ requestId: taskId, name: pending.name, input: pending.input, ...pending.meta })
    }
    return result
  }

  /** Approval meta for a pending request — used to refuse "always approve" server-side. */
  getPendingApprovalMeta(requestId: string): ApprovalMeta | undefined {
    return this.pendingHilTasks.get(requestId)?.meta
  }

  /** The .adf this executor is bound to — the ApprovalHub's jump-to target.
   *  A loop-scoped workspace view delegates to the root, so side loops report
   *  the agent's file, which is what "open this agent" needs. */
  private approvalFilePath(): string {
    try { return this.session.getWorkspace().getFilePath() } catch { return '' }
  }

  /** This executor's cognition stream — 'main' for the host loop. */
  private approvalLoopName(): string {
    const name = this.config.metadata?.loop_name
    return typeof name === 'string' && name.length > 0 ? name : MAIN_LOOP
  }

  /**
   * THE single insert point for `pendingHilTasks`.
   *
   * Every registration site (blocking HIL, async-restricted, and the
   * protection-override conversion inside executeAsyncTool) goes through here
   * so the executor's pending row and the global ApprovalHub row are always
   * created together. A row in one and not the other is the orphan-approval
   * bug the hub exists to prevent.
   */
  private trackPendingHilTask(
    taskId: string,
    entry: {
      resolve: (result: { approved: boolean; modifiedArgs?: Record<string, unknown>; feedback?: string; ownerText?: boolean; settled?: boolean }) => void
      name: string
      input: unknown
      meta: ApprovalMeta
    }
  ): void {
    this.pendingHilTasks.set(taskId, entry)
    approvalHub.register({
      id: this.notificationKeyFor(taskId),
      kind: 'approval',
      requestId: taskId,
      filePath: this.approvalFilePath(),
      agentName: this.config.name,
      loop: this.approvalLoopName(),
      toolName: entry.name,
      // The agent's own `_reason` must not stand in for what would run.
      preview: entry.meta.protection?.kind === 'host_process' ? 'Start a program on this computer' : summarizeApprovalArgs(entry.input),
      input: shownInput(entry.input),
      reason: entry.meta.reason,
      protection: entry.meta.protection,
      description: entry.meta.description,
      canAlwaysApprove: entry.meta.canAlwaysApprove,
      alwaysApproveBlockedReason: entry.meta.alwaysApproveBlockedReason,
      requestedAt: Date.now(),
      // The hub's resolve path IS the in-chat card's path: same method, same
      // tool_approval_resolved event, so resolving on either surface clears both.
      resolve: (approved, feedback) => this.resolveApproval(taskId, approved, feedback),
    })
  }

  /**
   * Drop every pending HIL request as denied (teardown, chat interrupt, owner
   * state transition). The hub row is cleared here, and each card gets a
   * `tool_approval_resolved` with `endedBy` so no client keeps a card nobody
   * can answer and the card can say why it ended.
   */
  private drainPendingHilTasks(opts?: { keepBesideTurn?: boolean; endedBy?: ApprovalEndedBy }): void {
    const entries = [...this.pendingHilTasks.entries()].filter(([taskId]) => !opts?.keepBesideTurn || !this.besideTurnHilTasks.has(taskId))
    // Remove first: a resolve callback that re-enters resolveHilTask must no-op.
    for (const [taskId] of entries) this.pendingHilTasks.delete(taskId)
    for (const [taskId, pending] of entries) {
      approvalHub.unregister(this.notificationKeyFor(taskId))
      this.emitEvent({
        type: 'tool_approval_resolved',
        payload: { requestId: taskId, approved: false, endedBy: opts?.endedBy ?? 'stop' },
        timestamp: Date.now()
      })
      pending.resolve({ approved: false })
    }
  }

  /** The agent turn running now, or null between turns (see agentTurnSerial). */
  private currentAgentTurn(): number | null {
    return this.activeAgentTurnCount > 0 ? this.agentTurnSerial : null
  }

  /**
   * An approval settled. If the turn that raised it is still running, that
   * turn goes back to its tool. Otherwise the state the request set
   * (awaiting_approval) goes back to the one before it, unless an agent turn
   * now owns the state or something else changed it meanwhile. A turn state
   * whose turn has ended comes back as idle: an approval that outlived its
   * turn (a lambda's protection override auto-denied 20 minutes later) must
   * not leave tool_use with no turn behind it — chats would queue forever and
   * Stop would find nothing to end. setState keeps awaiting_approval while
   * another beside-turn approval is open.
   */
  /**
   * A task-backed approval (`_async`, a task's protection override) settled.
   * It held no turn, so with no turn running the agent goes back to idle
   * (setState keeps awaiting_approval while another beside-turn one is open).
   */
  private endTaskApproval(taskId: string): void {
    this.besideTurnHilTasks.delete(taskId)
    if (this.getState() !== 'stopped') this.restoreAfterApproval('idle', null)
  }

  private restoreAfterApproval(priorState: AgentState, raisedInTurn: number | null): void {
    if (raisedInTurn !== null && this.currentAgentTurn() === raisedInTurn) {
      this.setState('tool_use')
      return
    }
    if (this.activeAgentTurnCount > 0 || this.state !== 'awaiting_approval') return
    this.setState(priorState === 'error' ? 'error' : 'idle')
  }

  /**
   * No turn holds the state: idle, or awaiting_approval for approvals raised
   * beside the turn only (the dispatch gate lets work run beside those, so a
   * queued trigger drains as it would from idle).
   */
  private betweenTurns(): boolean {
    return this.state === 'idle' || (this.state === 'awaiting_approval' && this.onlyBesideTurnHilPending())
  }

  /** Every pending approval was raised beside the turn (and at least one is pending). */
  private onlyBesideTurnHilPending(): boolean {
    if (this.pendingHilTasks.size === 0) return false
    for (const taskId of this.pendingHilTasks.keys()) if (!this.besideTurnHilTasks.has(taskId)) return false
    return true
  }

  /**
   * A main loop turn that ended cleanly with a reply goes to the notifications
   * history as 'finished' (the hub skips it while a client has the agent
   * open). The reply is the turn's last owner-visible text: an autonomous
   * agent that replies and then calls sys_set_state idle counts.
   */
  private announceFinishedTurn(): void {
    const reply = this.turnReply
    this.turnReply = null
    if (!reply || this.approvalLoopName() !== MAIN_LOOP) return
    const filePath = this.approvalFilePath()
    if (!filePath) return
    const requestId = `finished_${nanoid(8)}`
    approvalHub.announce({
      id: this.notificationKeyFor(requestId),
      kind: 'finished',
      requestId,
      filePath,
      agentName: this.config.name,
      loop: MAIN_LOOP,
      preview: truncateLine(reply) || 'Turn complete',
      requestedAt: Date.now(),
    })
  }

  /** The hub is keyed per agent+loop+request — `ask_1` is not globally unique. */
  private notificationKeyFor(requestId: string): string {
    return notificationKey(this.approvalFilePath(), this.approvalLoopName(), requestId)
  }

  /**
   * The ask counterpart of trackPendingHilTask. Asks block the executor exactly
   * like approvals do, so they belong in the same menu — but they are answered
   * with prose, so the hub row carries no resolve callback and the UI offers
   * "jump to the agent" rather than a verdict.
   */
  private trackPendingAsk(requestId: string, questions: AskQuestion[], resolve: (answers: AskAnswer[]) => void): void {
    this.pendingAsks.set(requestId, { resolve, questions })
    approvalHub.register({
      id: this.notificationKeyFor(requestId),
      kind: 'ask',
      requestId,
      filePath: this.approvalFilePath(),
      agentName: this.config.name,
      loop: this.approvalLoopName(),
      preview: summarizeQuestion(summarizeAsk(questions)),
      question: summarizeAsk(questions),
      questions,
      requestedAt: Date.now(),
    })
  }

  /** Ask equivalent of drainPendingHilTasks — same silent-teardown problem. */
  private drainPendingAsks(): void {
    const entries = [...this.pendingAsks.entries()]
    this.pendingAsks.clear()
    for (const [requestId, pending] of entries) {
      approvalHub.unregister(this.notificationKeyFor(requestId))
      pending.resolve(pending.questions.map(() => null))
    }
  }

  /**
   * Why an approval prompt is shown and whether "Always approve" is allowed.
   * Always-approve persists {enabled, restricted:false} on the declaration, so
   * it is refused when the declaration is locked, when the tool's MCP server is
   * restricted (the declaration does not lift that), when the approval is a
   * protection override (the lock lives on the target, not the tool), or
   * when the call runs authorized code (the next such call asks regardless).
   */
  private buildApprovalMeta(name: string, protection?: ProtectionDenial, input?: unknown): ApprovalMeta {
    if (protection) {
      return {
        reason: 'protection',
        protection,
        canAlwaysApprove: false,
        alwaysApproveBlockedReason: protection.kind === 'host_process' ? 'Each start on this computer is approved on its own' : `Target is locked (${protection.level})`
      }
    }
    if (authorizedCodeIn(name, input, this.session.getWorkspace()) !== null) {
      return { reason: 'restricted', canAlwaysApprove: false, alwaysApproveBlockedReason: 'Runs authorized code' }
    }
    const server = restrictingMcpServer(name, this.config)
    if (server) {
      return {
        reason: 'restricted',
        canAlwaysApprove: false,
        alwaysApproveBlockedReason: `The MCP server "${server}" needs approval as a whole`,
        description: `The MCP server "${server}" needs your approval as a whole, so each call of a tool named ${mcpToolPrefix(server)}… asks, whatever the tool's own setting is. Change it on the server: in the agent's config under MCP Servers, in the terminal app with /tools, or with adf mcp <agent> approval ${server} off.`,
      }
    }
    if (this.config.tools.find(t => t.name === name)?.locked === true) {
      return { reason: 'restricted', canAlwaysApprove: false, alwaysApproveBlockedReason: 'Tool declaration is locked' }
    }
    return { reason: 'restricted', canAlwaysApprove: true }
  }

  /**
   * The question about a restricted call. `approved` gives what a yes covers,
   * from the setup at the time of the question, also for arguments the
   * approver edited; the registry refuses the call if it would run elsewhere by then.
   */
  private restrictedQuestion(name: string, input: unknown): { meta: ApprovalMeta; approved: (finalInput: unknown) => ApprovalSubject | undefined } {
    const subject = this.toolRegistry.get(name)?.approvalSubject?.(this.session.getWorkspace())
    const meta = this.buildApprovalMeta(name, undefined, input)
    if (subject) meta.description = subject(input).description
    return { meta, approved: (finalInput) => subject?.(finalInput) }
  }

  /**
   * Model input a provider added on its own, recorded so the loop shows
   * everything the model received. `contextInjections` are events (Claude
   * Code's reminders: environment, date, account), each recorded.
   * `standingContext` is re-sent with every request (ChatGPT persistent mode):
   * recorded once per loop, again after resetContextState().
   */
  private recordProviderContext(meta: unknown): void {
    const adfMeta = meta as { contextInjections?: unknown; standingContext?: unknown; contextSource?: unknown } | undefined
    const addedBy = typeof adfMeta?.contextSource === 'string' && adfMeta.contextSource ? adfMeta.contextSource : (this.provider?.name ?? 'provider')
    const standing = Array.isArray(adfMeta?.standingContext)
      ? adfMeta.standingContext.filter((content): content is string => typeof content === 'string' && !this.recordedStandingContext.has(content))
      : []
    for (const content of standing) this.recordedStandingContext.add(content)
    const events = Array.isArray(adfMeta?.contextInjections) ? adfMeta.contextInjections : []
    for (const content of [...events, ...standing]) {
      if (typeof content !== 'string' || !content) continue
      const pcSeq = this.session.appendContextEntry(providerContextCategory(addedBy), content)
      this.emitEvent({
        type: 'context_injected',
        payload: { category: 'provider_context', addedBy, content, ...(pcSeq !== undefined ? { seq: pcSeq } : {}) },
        timestamp: Date.now()
      })
    }
  }

  /** Reset context-injection state after a loop clear. Re-snapshots injected
   *  files ({{mind.md}} etc.) and re-injects system prompt / dynamic
   *  instructions into the loop on the next turn. Called internally by
   *  loop_clear/compaction, and externally when the loop is wiped outside the
   *  executor (UI Clear button) — without it the
   *  dedup hashes and file snapshots survive the wipe, so the cleared loop
   *  never receives the context entries again and the system prompt keeps
   *  stale injected-file content. */
  resetContextState(): void {
    this.toolObservationEpoch++
    this.lastSystemPromptHash = undefined
    this.lastDynamicInstructions = undefined
    this.recordedStandingContext.clear()
    this.currentDynamicInstructions = undefined
    this.dynamicTokenMemo = null
    // A rebuilt context must receive the current topology again, including
    // any delta prepared before a preflight compaction replaced the history.
    this.lastMeshSnapshot = undefined
    this.injectedFileSnapshots = null
    // The cached prompt HOLDS the resolved copies of the files we just dropped,
    // and its key is only ever as good as the set of paths the snapshot scan
    // found. Keeping the prompt while discarding the snapshot lets the two
    // disagree: any placeholder that resolves but does not reach the key (as
    // {{skills-registry.json}} did not, before it was added to the scan) survives
    // reset forever. Clearing both makes reset mean "re-derive everything".
    // Rebuilding is cheap and byte-identical when nothing changed, so the
    // provider's own prompt cache still hits.
    this.systemPromptCache = null
    this.compactionWarningTier = 'none'
    this.memoryFlushNudgeIssued = false
  }

  /** Live config accessor — components that must never gate against a stale
   *  snapshot (e.g. the shell tool) read through this instead of holding their
   *  own copy. Every config fan-out site already calls updateConfig() here. */
  getConfig(): AgentConfig {
    return this.config
  }

  updateConfig(config: AgentConfig): void {
    this.config = config
    this.toolObservationEpoch++
    // Invalidate system prompt cache when config changes
    this.systemPromptCache = null
    this.toolSnapshotCache = null
    // Turning recovery off applies to an already-armed retry, not just the
    // next failure — the toggle means "stop retrying", now.
    if (config.recovery?.auto_retry === false) this.cancelScheduledRecovery('disabled')
    // A new max_attempts can open or close the recovery budget.
    this.publishRecoveryFact()
  }

  updateProvider(provider: LLMProvider): void {
    if (this.provider?.providerId !== provider.providerId) this.provider?.endConversation?.(this.promptCacheKey())
    this.provider = provider
    this.dynamicTokenMemo = null
    // New provider instance — must re-validate on the next turn.
    this.providerValidated = false
    this.providerChangeListener?.(provider)
  }

  /** Reuse a successful startup preflight for the exact provider it checked. */
  confirmProviderValidation(provider: LLMProvider): void {
    if (this.provider === provider) this.providerValidated = true
  }

  private providerChangeListener: ((provider: LLMProvider) => void) | null = null

  /** Called after every updateProvider (one listener; the assembler owns it). */
  setProviderChangeListener(listener: ((provider: LLMProvider) => void) | null): void {
    this.providerChangeListener = listener
  }

  /** Live provider accessor. The loop pool shares MAIN's provider with every
   *  loop that has no model override, and a reference captured at assembly
   *  would keep those loops on the old model after the owner changed the
   *  agent's (review M4d). */
  getProvider(): LLMProvider | null {
    return this.provider
  }

  private modelProviderFactory: ((model: ModelConfig) => LLMProvider | null) | null = null

  /** Builds a provider for another model (the host's model_invoke factory).
   *  Needed only when `context.compaction_model` is set. */
  setModelProviderFactory(factory: ((model: ModelConfig) => LLMProvider | null) | null): void {
    this.modelProviderFactory = factory
  }

  /**
   * The provider that writes the compaction summary. Read from the live config
   * on every compaction, so a changed `context.compaction_model` applies at the
   * next one. An override that cannot be built throws: the compaction fails
   * plainly instead of running on the agent's model behind the owner's back.
   */
  private compactionProvider(): LLMProvider {
    const model = this.config.context?.compaction_model
    if (!model) {
      if (!this.provider) throw new Error('Provider unavailable')
      return this.provider
    }
    const label = `${model.provider}/${model.model_id}`
    if (!this.modelProviderFactory) {
      throw new Error(`context.compaction_model is ${label}, but this runtime cannot build a second provider. Remove compaction_model to compact with the agent's own model.`)
    }
    let built: LLMProvider | null
    try {
      built = this.modelProviderFactory(model)
    } catch (error) {
      throw new Error(`compaction model ${label} is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!built) throw new Error(`compaction model ${label} is unavailable: no provider could be built for it`)
    return built
  }

  /**
   * What this request sends, recorded once per change: getContextBreakdown()
   * reads currentDynamicInstructions, and the system prompt and dynamic
   * instructions are written to the loop so they are visible in the UI and
   * queryable via SQL ("No Secrets").
   */
  private recordRequestContext(systemPrompt: string, dynamicInstructions: string | undefined): void {
    // Unconditional: getContextBreakdown() must see what THIS turn sends
    // (usually nothing). lastDynamicInstructions can't serve that role —
    // it's a dedup high-water mark that intentionally never clears.
    this.currentDynamicInstructions = dynamicInstructions
    if (!dynamicInstructions) this.dynamicTokenMemo = null

    // "No Secrets" context injection — write system prompt and dynamic instructions
    // to the loop so they are visible in the UI and queryable via SQL.
    const currentSPHash = this.systemPromptCache
      ? `${this.systemPromptCache.injectedFilesHash}|${this.systemPromptCache.configHash}`
      : this.hashString(systemPrompt)
    if (currentSPHash !== this.lastSystemPromptHash) {
      const spSeq = this.session.appendContextEntry('system_prompt', systemPrompt)
      this.emitEvent({
        type: 'context_injected',
        payload: {
          category: 'system_prompt',
          content: systemPrompt,
          ...(spSeq !== undefined ? { seq: spSeq } : {})
        },
        timestamp: Date.now()
      })
      this.lastSystemPromptHash = currentSPHash
    }
    if (dynamicInstructions && dynamicInstructions !== this.lastDynamicInstructions) {
      const diSeq = this.session.appendContextEntry('dynamic_instructions', dynamicInstructions)
      this.emitEvent({
        type: 'context_injected',
        payload: {
          category: 'dynamic_instructions',
          content: dynamicInstructions,
          ...(diSeq !== undefined ? { seq: diSeq } : {})
        },
        timestamp: Date.now()
      })
      this.lastDynamicInstructions = dynamicInstructions
    }
  }

  private buildToolSnapshot(): ToolSnapshot {
    const updatedAt = this.config.metadata?.updated_at
    if (this.toolSnapshotCache?.updatedAt === updatedAt) {
      return this.toolSnapshotCache.snapshot
    }

    const declaredTools = this.config.messaging?.receive
      ? this.config.tools
      : this.config.tools.filter(t => !MSG_TOOLS.has(t.name))
    // One declaration per name, first-wins with sticky restricted/locked — a
    // duplicate entry must never be able to unlock or de-restrict an earlier one.
    const { deduped: activeDeclarations, duplicateNames } = dedupeToolDeclarations(declaredTools)
    if (duplicateNames.length > 0) {
      try {
        this.session.getWorkspace().insertLog(
          'warn',
          'executor',
          'duplicate_tool_declaration',
          duplicateNames.join(','),
          `Ignored duplicate tools[] entries for: ${duplicateNames.join(', ')} (first declaration wins; restricted/locked cannot be cleared by a duplicate)`,
        )
      } catch { /* observability must never break the loop */ }
    }
    // adf_shell is presented ALONGSIDE the other tools — enabling it no longer
    // hides anything. A tool's presence in the schema list is governed solely by
    // its own enabled+visible flags (getToolsForAgent). To reclaim the old
    // absorption token-savings (e.g. small-context/local models), toggle the
    // shell-absorbable tools' `visible` flag off — see isAbsorbedByShell for the
    // canonical set. Shell can still call them by name regardless of visibility.
    const tools = this.toolRegistry.getToolsForAgent(activeDeclarations)
    const schemas = tools.map(t => {
      const schema = t.toProviderFormat()
      const props = (schema.input_schema.properties ?? {}) as Record<string, unknown>
      props._reason = { type: 'string', description: 'Why you are calling this tool in ~10 words or less.' }
      if (offersAsync(t.name, { mcp: t instanceof McpTool, restricted: toolIsRestricted(t.name, this.config) })) {
        props._async = { type: 'boolean', default: false, description: 'Run in background as a task. Returns a task_id immediately.' }
      }
      schema.input_schema.properties = props
      return schema
    })

    const snapshot = {
      // Execution is gated on `enabled` only — NOT visibility. An enabled tool is
      // callable from the LLM loop even when `visible: false` (it's just absent from
      // the advertised schema). This is what lets agents drive enabled tools via
      // custom/extended tool schemas. `allTools` is enabled+visible, so build the
      // guard set from the full enabled declaration list instead.
      schemas,
      enabledNames: new Set(activeDeclarations.filter(d => d.enabled).map(d => d.name)),
    }
    // Include the final _reason/_async fields. The enclosing array only
    // increases the byte bound. Never cache a second copy of the payload.
    const counter = getTokenCounterService()
    const provider = this.tokenizerProviderId()
    const tokenizer = counter.resolveTokenizer(provider)
    const json = JSON.stringify(schemas)
    this.toolSnapshotCache = {
      updatedAt, snapshot,
      schemaHash: createHash('sha256').update(json).digest('hex'),
      gptBytes: tokenizer === 'gpt' ? Buffer.byteLength(json) : undefined,
      measurement: () => measureToolSchemas(
        schemas.map((schema, i) => ({ schema, tool: tools[i] })),
        text => counter.countToolSchemaTokens(text, provider, tokenizer)
      ),
    }
    return snapshot
  }

  /** Provider id fed to the tokenizer selection (real tokenizer when known,
   *  char fallback otherwise). Never throws on a half-initialized executor. */
  private tokenizerProviderId(): string {
    // Prefer the factory type (exact tokenizer family); the settings key is opaque.
    return this.provider?.providerType || this.provider?.providerId || this.config.model?.provider || 'unknown'
  }

  private countDynamicInstructionTokens(text: string | undefined): number {
    if (!text) {
      this.dynamicTokenMemo = null
      return 0
    }
    const counter = getTokenCounterService()
    const provider = this.tokenizerProviderId()
    // Resolve every time: opaque settings keys can be re-registered with a
    // different family without replacing the provider instance.
    const tokenizer = counter.resolveTokenizer(provider)
    const cached = this.dynamicTokenMemo
    if (cached?.text === text && cached.tokenizer === tokenizer) return cached.tokens
    const tokens = counter.countTokens(text, provider)
    // Never retain a history of prompts or an unbounded custom template.
    this.dynamicTokenMemo = text.length <= 64 * 1024 ? { text, tokenizer, tokens } : null
    return tokens
  }

  setMeshContext(fn: () => { handle: string; description: string }[]): void {
    this.meshContextFn = fn
  }

  clearMeshContext(): void {
    this.meshContextFn = null
  }

  setSystemScopeHandler(handler: SystemScopeHandler): void {
    this.systemScopeHandler = handler
  }

  /**
   * Request human approval for a tool call. Creates a task in adf_tasks,
   * emits a `tool_approval_request` event, and pauses the executor until
   * the task is resolved via task_resolve (from UI dialog or lambda).
   */
  requestHilApproval(
    name: string,
    input: unknown,
    meta?: ApprovalMeta,
    opts?: { umbilicalReason?: string; setAwaitingState?: boolean; besideTurn?: boolean }
  ): Promise<{ approved: boolean; taskId: string; modifiedArgs?: Record<string, unknown>; feedback?: string; ownerText?: boolean; settled?: boolean; approvedCall?: ApprovalSubject }> {
    const taskId = `task_${nanoid(12)}`
    // Raised beside the turn, or with no agent turn running (a system-scope
    // lambda's protection override): no chat of a later turn denies it.
    if (opts?.besideTurn || this.activeAgentTurnCount === 0) this.besideTurnHilTasks.add(taskId)
    const argsStr = JSON.stringify(input ?? {})
    const originLabel = this.config.id
      ? `hil:${this.config.name}:${this.config.id}`
      : `hil:${this.config.name}`
    const question = meta ? undefined : this.restrictedQuestion(name, input)
    const approvalMeta = meta ?? question!.meta

    // Create task: requires_authorization + executor_managed + pending_approval.
    // Persist the durable approval metadata (reason + protection, which carries
    // the plain-English description) on the row so on_task_create lambdas, the
    // tasks panel, and post-restart reads see WHAT is being approved, not just
    // tool+args. UI-derived fields (canAlwaysApprove/tooltips) stay off the row.
    const workspace = this.session.getWorkspace()
    workspace.insertTask(taskId, name, argsStr, originLabel, true, true, storedApprovalMeta(approvalMeta))
    workspace.updateTaskStatus(taskId, 'pending_approval')

    // Fire on_task_create trigger (so lambdas can dispatch approval requests)
    const task = workspace.getTask(taskId)
    if (task) this.onTaskCreated?.(task)

    if (opts?.setAwaitingState !== false) this.setState('awaiting_approval')
    this.emitEvent({
      type: 'tool_approval_request',
      payload: { requestId: taskId, taskId, name, input: shownInput(input), ...approvalMeta },
      timestamp: Date.now()
    })
    this.emitRuntimeEvent('hil.requested', {
      request_id: taskId,
      task_id: taskId,
      tool: name,
      reason: opts?.umbilicalReason ?? approvalMeta.reason,
      input: shownInput(input),
      ...approvalEventFields(approvalMeta),
    })

    return new Promise((resolve) => {
      this.trackPendingHilTask(taskId, {
        resolve: (r) => {
          this.besideTurnHilTasks.delete(taskId)
          const approvedCall = r.approved ? question?.approved(r.modifiedArgs ?? input) : undefined
          resolve({ ...r, taskId, ...(approvedCall ? { approvedCall } : {}) })
        },
        name, input, meta: approvalMeta
      })
    })
  }

  // requestApproval and requestProtectionApproval are reached from inside a
  // running tool call (a shell pipeline, sandboxed code). Once that call's
  // turn is stopped, interrupted or killed, abort() has already drained the
  // pending approvals; a request raised after it is refused, never parked, so
  // nothing approves work from a stopped turn.

  /** Default auto-deny timeout for protection approvals requested by sandboxed code. */
  private static readonly PROTECTION_APPROVAL_TIMEOUT_MS = 1_200_000

  /**
   * Blocking HIL override request for a protection denial (locked file, meta
   * key, or config field). Used by the shell pipeline and sandboxed code — the
   * caller re-executes the tool itself, so the approval task is closed here.
   * `timeoutMs: null` disables the auto-deny (interactive shell); a number
   * arms an auto-deny so headless code can't hang forever.
   */
  async requestProtectionApproval(
    name: string,
    input: unknown,
    protection: ProtectionDenial,
    opts?: { timeoutMs?: number | null }
  ): Promise<{ approved: boolean; modifiedArgs?: Record<string, unknown>; feedback?: string }> {
    // The owner's functions do not stop with the call that caused them (outsideToolCall): the state tells them.
    if (currentToolSignal()?.aborted || this.getState() === 'stopped') return STOPPED_CALL_DENIAL
    const meta = this.buildApprovalMeta(name, withAskingApp(protection))
    const priorState = this.state
    // Another app's call is part of no turn, also while one runs.
    const byApp = currentCallingApp() !== undefined
    const raisedInTurn = byApp ? null : this.currentAgentTurn()
    // Code and shell calls of a turn share its refusals. A lambda beside it asks for itself.
    if (raisedInTurn !== null && isRefused(this.config.id, name, protection, input)) return { approved: false, feedback: ALREADY_REFUSED }
    const promise = this.requestHilApproval(name, input, meta, byApp ? { besideTurn: true, setAwaitingState: this.activeAgentTurnCount === 0 } : undefined)

    // requestHilApproval registers the pending entry synchronously — find ours
    // by meta identity so the auto-deny timer targets exactly this request.
    let pendingTaskId: string | undefined
    for (const [taskId, pending] of this.pendingHilTasks) {
      if (pending.meta === meta) { pendingTaskId = taskId; break }
    }

    let timer: NodeJS.Timeout | null = null
    let timedOut = false
    const timeoutMs = opts?.timeoutMs === undefined ? AgentExecutor.PROTECTION_APPROVAL_TIMEOUT_MS : opts.timeoutMs
    if (timeoutMs !== null && pendingTaskId !== undefined) {
      const autoDenyTaskId = pendingTaskId
      // resolveHilTask is idempotent (map check), so a late human decision is a no-op.
      timer = setTimeout(() => {
        timedOut = true
        this.resolveHilTask(autoDenyTaskId, false, undefined, 'Auto-denied: no decision within timeout', { timedOut: true })
      }, timeoutMs)
    }

    const { approved, taskId, modifiedArgs, feedback, ownerText } = await promise
    if (timer) clearTimeout(timer)
    const workspace = this.session.getWorkspace()
    if (approved) {
      workspace.updateTaskStatus(taskId, 'completed', 'approved')
    } else {
      workspace.updateTaskStatus(taskId, 'denied', undefined, feedback?.trim() || 'Rejected')
      // Only an answer counts, not a timeout or the end of the turn.
      const answered = !timedOut && !this._interruptRestart && !this._ownerStateTransitionRequested && this.getState() !== 'stopped'
      if (raisedInTurn !== null && answered) noteRefusal(this.config.id, name, protection, input, ownerText)
    }
    if (this.getState() !== 'stopped') this.restoreAfterApproval(priorState, raisedInTurn)
    return { approved, modifiedArgs, feedback }
  }

  /**
   * Boolean HIL approval for tools gated inside a shell pipeline (preflight).
   * The gated tool executes within the shell and reports its result in-band,
   * so unlike the main tool-call flow the approval task is closed here:
   * denied on rejection, completed on approval.
   *
   * `opts.canAlwaysApprove: false` suppresses the "Always approve" affordance for
   * SYNTHETIC approvals whose `name` maps to no declared tool (e.g. the
   * 'mcp_oauth_signin' OAuth sign-in gate). For those, "Always approve" would
   * persist an inert phantom tool declaration and NOT actually suppress future
   * prompts (the gate always re-asks), so only one-shot approve/deny is offered —
   * and the server-side alwaysApproveTool guard refuses it via this meta too.
   *
   * `opts.restoreState: true` is for a request raised outside the turn's own
   * tool flow (the daemon's deferred OAuth sign-in, which runs beside the
   * turn). It never changes the state while a turn is active: the request
   * shows `awaiting_approval` only when raised with no turn running, and on
   * resolution the prior state comes back only if no turn is active and the
   * state is still the one this request set. Never `tool_use`.
   */
  async requestApproval(
    name: string,
    input: unknown,
    opts?: { canAlwaysApprove?: boolean; restoreState?: boolean }
  ): Promise<boolean> {
    if (currentToolSignal()?.aborted) return false
    const priorState = this.state
    const restoreState = opts?.restoreState === true
    const ownsState = !restoreState || !this.isTurnActive()
    // No agent turn to go back to tool_use in: treated as beside the turn.
    const besideTurn = restoreState || this.activeAgentTurnCount === 0
    const raisedInTurn = besideTurn ? null : this.currentAgentTurn()
    const meta: ApprovalMeta | undefined = opts?.canAlwaysApprove === false
      ? { reason: 'restricted', canAlwaysApprove: false, alwaysApproveBlockedReason: 'One-time approval only for this request' }
      : undefined
    const { approved, taskId, feedback, settled } = await this.requestHilApproval(
      name, input, meta, { umbilicalReason: 'shell_gate', setAwaitingState: ownsState, besideTurn }
    )
    const workspace = this.session.getWorkspace()
    if (settled) {
      // settleHilTask already wrote the task: nobody decided.
    } else if (approved) {
      workspace.updateTaskStatus(taskId, 'completed', 'approved')
    } else {
      workspace.updateTaskStatus(taskId, 'denied', undefined, feedback?.trim() || 'Rejected')
    }
    // If the agent was stopped while awaiting approval, don't resurrect it —
    // abort()/teardown resolve pending HIL as denied, and flipping state back
    // to tool_use here would contradict the stopped-agent guarantee.
    if (this.getState() !== 'stopped' && (!besideTurn || ownsState)) this.restoreAfterApproval(priorState, raisedInTurn)
    return approved
  }

  /**
   * Resolve a pending HIL task. Called when task_resolve approves/denies
   * an executor-managed task (routed via onHilApproved callback).
   *
   * `byOwner`: the owner answered, not a timeout or code (task_resolve).
   *
   * Returns true when this executor held the request, so the caller must not
   * report the outcome (onTaskCompleted): a task-backed request reports it
   * itself, and a blocking one gives it to the agent as the tool result. False
   * when nobody waited here.
   */
  resolveHilTask(
    taskId: string,
    approved: boolean,
    modifiedArgs?: Record<string, unknown>,
    feedback?: string,
    opts?: { timedOut?: boolean; byOwner?: boolean }
  ): boolean {
    const pending = this.pendingHilTasks.get(taskId)
    if (pending) {
      this.persistHilDecision(taskId, approved, feedback)
      this.pendingHilTasks.delete(taskId)
      // Clear the global approvals menu too, recording how it ended for the
      // menu's history. No-op when the hub initiated this resolve (it removes
      // its own row first), which is what makes a double-resolve and a
      // resolve-after-timeout idempotent on both sides. An auto-deny is NOT a
      // rejection: nobody decided, so it reads as 'expired'.
      approvalHub.unregister(
        this.notificationKeyFor(taskId),
        opts?.timedOut ? 'expired' : approved ? 'approved' : 'rejected'
      )
      // Dismiss the UI approval dialog (requestId === taskId)
      this.emitEvent({
        type: 'tool_approval_resolved',
        payload: { requestId: taskId, approved },
        timestamp: Date.now()
      })
      this.emitRuntimeEvent('hil.resolved', {
        request_id: taskId,
        task_id: taskId,
        approved,
        ...(feedback ? { feedback } : {}),
        ...(opts?.timedOut ? { timed_out: true } : {}),
      })
      const ownerText = !approved && opts?.byOwner === true && !!feedback?.trim()
      if (ownerText) ownerWrote(this.config.id, 'feedback')
      if (!approved && opts?.byOwner) noteHostProgramRefusal(this.config.id, pending.meta.protection, ownerText)
      pending.resolve({ approved, modifiedArgs, feedback, ownerText })
      return true
    }
    return false
  }

  /**
   * End a pending HIL request that the RUNTIME settles, with no human
   * decision: the request informed the human (the daemon's
   * `mcp_oauth_authorize`, which carries an OAuth page to open) and the work
   * it waited on has finished. The task becomes `completed` with `note` as its
   * result, the approvals menu records `completed`, the card is dismissed, and
   * the waiter resolves with `{ approved: false, settled: true }`. It never
   * reads as an approval. Returns false when the request is already gone.
   */
  settleHilTask(taskId: string, note: string): boolean {
    const pending = this.pendingHilTasks.get(taskId)
    if (!pending) return false
    this.pendingHilTasks.delete(taskId)
    const workspace = this.session.getWorkspace()
    const task = workspace.getTask(taskId)
    if (task && (task.status === 'pending' || task.status === 'pending_approval')) {
      workspace.updateTaskStatus(taskId, 'completed', note)
    }
    approvalHub.unregister(this.notificationKeyFor(taskId), 'completed')
    this.emitEvent({
      type: 'tool_approval_resolved',
      payload: { requestId: taskId, approved: false, settled: true },
      timestamp: Date.now()
    })
    this.emitRuntimeEvent('hil.resolved', { request_id: taskId, task_id: taskId, approved: false, settled: true, feedback: note })
    pending.resolve({ approved: false, settled: true })
    return true
  }

  /**
   * Every decision that reaches resolveHilTask (Studio card, approvals menu,
   * "Always approve", "Approve all", the protection auto-deny timer) must move
   * the task row out of pending_approval BEFORE the approval settles — the
   * same synchronous pending → running / denied transition handleTaskResolve
   * and resolveAgentTask make before they call in here. Otherwise the row
   * stays pending while the approved tool runs, and a later task_resolve
   * (remote approval lambda, timeout sweep) passes its pending check, reports
   * success and writes a false verdict. Rows another resolver already moved
   * are left alone.
   */
  private persistHilDecision(taskId: string, approved: boolean, feedback?: string): void {
    const workspace = this.session.getWorkspace()
    const task = workspace.getTask(taskId)
    if (!task || (task.status !== 'pending' && task.status !== 'pending_approval')) return
    if (approved) {
      workspace.updateTaskStatus(taskId, 'running')
    } else {
      workspace.updateTaskStatus(taskId, 'denied', undefined, feedback?.trim() || 'Rejected')
    }
  }

  /**
   * The owner's answer (chat card, approvals menu).
   * @deprecated Use resolveHilTask instead. Kept for backward compatibility
   * during migration — maps requestId (which is now taskId) to resolveHilTask.
   */
  resolveApproval(requestId: string, approved: boolean, feedback?: string): void {
    this.resolveHilTask(requestId, approved, undefined, feedback, { byOwner: true })
  }

  /**
   * Approve every pending *gated* (reason === 'restricted') HIL task in one
   * action — the "Approve all" affordance for batched tool calls. Protection
   * overrides (reason === 'protection') are NEVER approved here: destructive
   * lock overrides stay deliberate and must each be approved individually.
   * The filter is enforced server-side so a client cannot batch-approve a
   * protection override even if it asks. Returns counts so the UI can report
   * how many protection overrides still need individual attention.
   */
  approveAllGatedHilTasks(): { approved: number; skippedProtection: number } {
    // Collect first — resolveHilTask mutates pendingHilTasks during iteration.
    const restrictedTaskIds: string[] = []
    let skippedProtection = 0
    for (const [taskId, pending] of this.pendingHilTasks) {
      if (pending.meta.reason === 'protection') {
        skippedProtection++
        continue
      }
      restrictedTaskIds.push(taskId)
    }
    for (const taskId of restrictedTaskIds) {
      this.resolveHilTask(taskId, true)
    }
    return { approved: restrictedTaskIds.length, skippedProtection }
  }

  /** Returns pending ask requests so the renderer can restore UI after navigation. */
  getPendingAsks(): Array<{ requestId: string; question: string; questions: AskQuestion[] }> {
    const result: Array<{ requestId: string; question: string; questions: AskQuestion[] }> = []
    for (const [requestId, pending] of this.pendingAsks) {
      result.push({ requestId, question: summarizeAsk(pending.questions), questions: pending.questions })
    }
    return result
  }

  /**
   * Request human input for an ask tool call. Emits an `ask_request`
   * event and pauses the executor until the user responds via `resolveAsk`.
   */
  private requestAsk(questions: AskQuestion[]): { requestId: string; answers: Promise<AskAnswer[]> } {
    const requestId = `ask_${nanoid(12)}`
    const question = summarizeAsk(questions)
    this.setState('awaiting_ask')
    this.emitEvent({
      type: 'ask_request',
      payload: { requestId, question, questions },
      timestamp: Date.now()
    })
    this.emitRuntimeEvent('ask.requested', { request_id: requestId, question, questions })
    const answers = new Promise<AskAnswer[]>((resolve) => {
      this.trackPendingAsk(requestId, questions, resolve)
    })
    return { requestId, answers }
  }

  /**
   * Resolve a pending ask request with one answer per question (`null` =
   * skipped). Throws AskAnswerError when the payload does not fit the form;
   * the ask stays pending.
   */
  resolveAsk(requestId: string, answers: unknown): void {
    const pending = this.pendingAsks.get(requestId)
    if (pending) {
      const normalized = normalizeAskAnswers(pending.questions, answers)
      this.pendingAsks.delete(requestId)
      // Clear the global menu row too — the ask is answered.
      approvalHub.unregister(this.notificationKeyFor(requestId), 'answered')
      // The human's answers are not leaked wholesale onto the umbilical — taps
      // get shape (counts, a bounded preview), not the full text.
      const answered = normalized.filter((a) => a !== null).length
      const text = answered > 0 ? formatAskAnswers(pending.questions, normalized) : ''
      this.emitRuntimeEvent('ask.resolved', {
        request_id: requestId,
        has_response: answered > 0,
        answered,
        skipped: normalized.length - answered,
        response_length: text.length,
        ...(text.length > 0 ? { preview: sliceWellFormed(text, 0, 200) } : {}),
      })
      if (answered > 0) ownerWrote(this.config.id)
      pending.resolve(normalized)
    }
  }

  hasPendingSuspend(): boolean {
    return this.pendingSuspend !== null
  }

  /** Default suspend timeout: 20 minutes */
  private static readonly SUSPEND_TIMEOUT_MS = 1_200_000

  /**
   * Request owner decision when max_active_turns is hit.
   * Emits a `suspend_request` event and pauses until resolved.
   * Auto-rejects after the configured suspend timeout (default 20 min).
   */
  private requestSuspendApproval(): Promise<boolean> {
    this.setState('suspended')
    this.emitEvent({
      type: 'suspend_request',
      payload: { reason: 'max_active_turns' },
      timestamp: Date.now()
    })
    this.emitRuntimeEvent('suspend.requested', { reason: 'max_active_turns' })
    const timeoutMs = this.config.limits?.suspend_timeout_ms ?? AgentExecutor.SUSPEND_TIMEOUT_MS
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingSuspend) {
          this.pendingSuspend = null
          this.emitRuntimeEvent('suspend.resolved', { resumed: false, timed_out: true })
          resolve(false)
        }
      }, timeoutMs)
      this.pendingSuspend = {
        resolve: (resume: boolean) => {
          clearTimeout(timer)
          resolve(resume)
        }
      }
    })
  }

  /**
   * Resolve a pending suspend (RuntimeService.resolveAgentSuspend).
   * @param resume true = resume (→ active), false = shut down (→ off)
   */
  resolveSuspend(resume: boolean): void {
    if (this.pendingSuspend) {
      const pending = this.pendingSuspend
      this.pendingSuspend = null
      this.emitRuntimeEvent('suspend.resolved', { resumed: resume })
      pending.resolve(resume)
    }
  }

  /**
   * Execute a single agent turn:
   * 1. Build messages from session + trigger context
   * 2. Call LLM with tools
   * 3. If tool_use, execute tools, append results, loop
   * 4. If end_turn, done
   *
   * Thin wrapper establishes the AsyncLocalStorage context for this turn so
   * every umbilical event emitted during the turn carries source=agent:<turnId>.
   * All recursive self-calls (process.nextTick path) start a new turn and
   * therefore a new context with a fresh turn id — that is the intended semantic.
   */
  async executeTurn(dispatch: AdfEventDispatch | AdfBatchDispatch, opts?: TurnOptions): Promise<void> {
    // Claim the turn slot synchronously, before the first await, so a caller
    // that only awaits the returned promise can never observe isTurnActive()
    // as false for a turn it has already started.
    this.activeTurnCount++
    if (dispatch.scope !== 'system') this.claimAgentSlot()
    return this.runClaimedTurn(dispatch, opts)
  }

  /** Claim an agent-scope turn slot. While a turn holds the agent, an agent
   *  in error offers no recovery attempt (recoveryAt), so the gate is told:
   *  the attempt's own activity (its error_recovery_trigger log) must not
   *  wake it again before it leaves error. */
  private claimAgentSlot(): void {
    this.activeAgentTurnCount++
    this.publishRecoveryFact()
  }

  /** Run a turn whose activeTurnCount slot is ALREADY claimed, releasing it
   *  when the turn (including its finally-block bookkeeping) has settled. */
  private async runClaimedTurn(
    dispatch: AdfEventDispatch | AdfBatchDispatch,
    opts?: TurnOptions,
  ): Promise<void> {
    const turnId = nanoid(10)
    try {
      // Bind every turn to its own loop, main included: a turn dispatched from
      // an inner loop's async context (loop_send wake, trigger) must not
      // inherit that loop's name.
      const loop = this.umbilicalLoop()
      const run = () => this.executeTurnImpl(dispatch, opts, turnId)
      // `turn_id` on this turn's events: the API request's id when the
      // dispatch carries one (it survives an interrupt replay), else ours.
      const correlated = () => withTurn(dispatch.turnId ?? turnId, () => loop ? withLoop(loop, run) : run())
      // Outside the tool call that set the turn off, if any: interrupting
      // the agent that made it must not stop this turn's calls.
      return await outsideToolCall(() => withSource(`agent:${turnId}`, this.config.id, correlated))
    } finally {
      this.activeTurnCount--
      if (dispatch.scope !== 'system') {
        this.activeAgentTurnCount--
        // The agent may have been left in error: once no turn holds it, the
        // gate may offer it a recovery attempt.
        if (this.activeAgentTurnCount === 0) this.publishRecoveryFact()
      } else if (this.activeAgentTurnCount === 0 && this.betweenTurns()) {
        // A system-scope turn returns before the agent-turn finally block that
        // normally drains the queue. Anything an agent dispatch queued behind
        // this lambda (same-tick sibling target) would otherwise wait for an
        // unrelated agent turn to run — drain it here instead.
        this.drainPendingTriggers()
      }
      if (this.activeTurnCount === 0) this.flushOwnerCommandRecords()
      if (this.activeAgentTurnCount === 0) this.writeDiscardNotice()
      // True turn boundary: a successor scheduled by scheduleReentrantTurn has
      // already claimed its slot, so a zero here means nothing is queued behind
      // this turn. The loop pool consumes its pending wake here — a naive
      // "is it running?" check races the self-scheduling successor and makes
      // inter-loop delivery nondeterministic (LoopPoolApi.sendToLoop contract).
      if (this.activeTurnCount === 0 && this.onTurnSettled) {
        try { this.onTurnSettled() } catch (error) {
          console.error('[AgentExecutor] onTurnSettled hook threw:', error)
        }
      }
    }
  }

  /**
   * Hand the turn loop back to itself for a follow-up dispatch (interrupt
   * restart, unconsumed interrupt, queued-trigger drain).
   *
   * process.nextTick keeps the successor ahead of macrotasks like HTTP handlers.
   * The successor's slot is claimed HERE — synchronously, inside the current
   * turn's finally block — so it is already held when the current turn's own
   * slot is released one microtask later. Without that overlap the nextTick
   * queue (which Node drains only after all pending microtasks) would expose a
   * window where the executor reports 'idle' with no active turn, and the idle
   * sweep would release the session out from under the successor's pre-thinking
   * awaits: the turn is dropped and its trigger never gets a response.
   */
  private scheduleReentrantTurn(
    dispatch: AdfEventDispatch | AdfBatchDispatch,
    opts?: TurnOptions,
  ): void {
    this.activeTurnCount++
    if (dispatch.scope !== 'system') this.claimAgentSlot()
    process.nextTick(() => {
      // Re-entrant turns bypass the lifecycle dispatch() choke point and so
      // miss its rehydrate. Cheap no-op unless the session really is empty.
      try {
        this.rehydrateSessionIfReleased(dispatch)
      } catch (error) {
        console.error('[AgentExecutor] Re-entrant session rehydrate failed:', error)
      }
      void this.runClaimedTurn(dispatch, opts).catch((error) => {
        console.error('[AgentExecutor] Re-entrant turn failed:', error)
      })
    })
  }

  /** Restore an idle-swept (or otherwise externally reset) session from the
   *  loop table. Mirrors the lifecycle dispatch() rehydrate for turn entries
   *  that never pass through it; system-scope dispatches never read the session
   *  so they skip it, avoiding release/rehydrate churn on lambda-heavy agents. */
  private rehydrateSessionIfReleased(dispatch: AdfEventDispatch | AdfBatchDispatch): void {
    if (dispatch.scope === 'system') return
    this.restoreSessionFromLoop()
  }

  /** Refill an empty (idle-swept) session from the loop table. No-op when the
   *  session still holds messages, or when the loop itself is empty. */
  private restoreSessionFromLoop(): boolean {
    if (this.session.getMessages().length > 0) return true
    return this.session.restoreFromLoop() > 0
  }

  /**
   * Compact on demand, from outside the turn loop — Studio's `/compact`.
   *
   * The three in-loop compaction paths (auto, pre-flight guard, voluntary
   * `loop_compact`) all run with a turn in hand; this one does not, so it has
   * two things they do not need:
   *
   *  - it refuses while a turn is active, because forceCompact resets the
   *    session and rewrites the loop table under whatever that turn is doing;
   *  - it refills an idle-swept session first, since summarizing an empty
   *    session and then clearing the loop would delete the history it was
   *    asked to compact.
   */
  async compactNow(reason: string): Promise<{ success: boolean; error?: string }> {
    if (this.manualCompactionActive) {
      return { success: false, error: 'A compaction is already in progress.' }
    }
    if (this.isTurnActive()) {
      return { success: false, error: 'The agent is mid-turn — try again when it settles.' }
    }
    if (!this.restoreSessionFromLoop()) {
      return { success: false, error: 'There is nothing to compact.' }
    }
    // Claim a turn slot synchronously, exactly as executeTurn does, and hold
    // it across the summarizer await. Without the claim this path only
    // CHECKED for a turn: a trigger landing mid-summarization started a real
    // turn, and forceCompact then reset the session under it — the double-
    // compaction failure class (aom 2026-09-03). Held, the concurrent-turn
    // guard sees activeAgentTurnCount > 1: triggers queue, a chat takes the
    // interrupt path (replayed below), the idle sweep leaves the session
    // alone, and a second compactNow is refused above.
    this.activeTurnCount++
    this.claimAgentSlot()
    this.manualCompactionActive = true
    // The summarizer call is passed this.abortController's signal. No turn is
    // active, so it is normally already null; null it explicitly so a chat
    // interrupt (which aborts the in-flight turn call) can never cut the
    // compaction off midway — the chat waits and is replayed after.
    this.abortController = null
    const failedBefore = this.compactionFailedThisTurn
    this.compactionFailedThisTurn = false
    try {
      this.emitEvent({
        type: 'context_injected',
        payload: { category: 'status', content: `Compacting conversation history (${reason})...` },
        timestamp: Date.now()
      })
      await this.forceCompact(reason)
      // forceCompact swallows summarizer failures (history preserved, logged,
      // loop.compaction_failed emitted); surface them to the caller too.
      if (this.compactionFailedThisTurn) {
        return {
          success: false,
          error: `Compaction failed: ${this.lastCompactionFailureDetail ?? 'summarizer error'}. History preserved.`,
        }
      }
      return { success: true }
    } finally {
      this.compactionFailedThisTurn = failedBefore
      this.manualCompactionActive = false
      // Release mirrors runClaimedTurn/executeTurnImpl's finally: chats that
      // arrived mid-compaction queued (+_interruptRestart, with nothing to
      // abort) — replay them all; otherwise drain queued triggers.
      this._interruptRestart = false
      const replayed = this.getState() !== 'stopped' && this.replayQueuedChats()
      this.activeTurnCount--
      this.activeAgentTurnCount--
      if (this.activeAgentTurnCount === 0) this.publishRecoveryFact()
      if (!replayed && this.activeAgentTurnCount === 0 && this.betweenTurns()) {
        this.drainPendingTriggers()
      }
      if (this.activeTurnCount === 0) this.flushOwnerCommandRecords()
      if (this.activeAgentTurnCount === 0) this.writeDiscardNotice()
      if (this.activeTurnCount === 0 && this.onTurnSettled) {
        try { this.onTurnSettled() } catch (error) {
          console.error('[AgentExecutor] onTurnSettled hook threw:', error)
        }
      }
    }
  }

  /**
   * True when this dispatch's pre-appended row is ALREADY in the session, so
   * inlining its content again would show the model the same message twice.
   *
   * The normal case after an idle sweep: `loop_send` (and `deliverOwnerMessage`)
   * write the row at send time, the session is cold, the dispatch rehydrates it
   * from the stream — and then the turn inlines the identical content on top.
   * `injectWithoutWake` already guards the no-wake half of this (empty session ⇒
   * rehydrate covers it ⇒ skip the injection); this is the wake half, and it
   * covers main's ingest path as well as a side loop's (review M6).
   *
   * Keyed on the row's seq rather than on the text: restored messages carry
   * their seq, the seq space is per-stream, and a session only ever holds its
   * own loop's rows. A live session that never saw the row has no message with
   * that seq, so the warm path still inlines exactly once.
   */
  private preAppendedRowAlreadyInSession(dispatch: AdfEventDispatch | AdfBatchDispatch): boolean {
    const seq = preAppendedLoopSeq(dispatch)
    if (seq === undefined) return false
    if (this.session.getMessages().some(message => message.seq === seq)) return true
    // A row that is QUEUED as a context injection (a wake:true loop_send that
    // arrived mid-turn) is already on its way into context: the drain at the
    // next model boundary delivers it. Inlining it here as the trigger message
    // too would put the same row into the session twice (review C1). The
    // boundary "kick" wake is exactly this case — it must add nothing.
    return this.session.peekPendingContextInjections().some(injection => injection.seq === seq)
  }

  /**
   * A dropped dispatch never reached the handler, so nothing downstream emitted
   * a terminal umbilical event for it: `timer.fired` (or the trigger's own
   * event) would sit there with no lambda.started/lambda.completed pair. Close
   * the pair here, then hand the error back so the host's onTriggerError sees
   * it — silently resolving a drop is what made this invisible.
   */
  private reportDroppedDispatch(
    dispatch: AdfEventDispatch | AdfBatchDispatch,
    error: SystemDispatchDroppedError,
  ): SystemDispatchDroppedError {
    const lambda = dispatch.lambda ?? dispatch.command ?? null
    const lastColon = dispatch.lambda ? dispatch.lambda.lastIndexOf(':') : -1
    const filePath = lastColon > 0 ? dispatch.lambda!.slice(0, lastColon) : dispatch.lambda
    const fnName = lastColon > 0 ? dispatch.lambda!.slice(lastColon + 1) : 'main'
    emitUmbilicalEvent({
      event_type: 'lambda.failed',
      agentId: this.config.id, loop: this.umbilicalLoop(),
      source: lambda ? `lambda:${lambda}` : 'lambda:(none)',
      payload: {
        lambda_path: filePath, function_name: fnName, kind: 'system_scope',
        trigger: error.trigger, dropped: true, error: error.message,
      },
    })
    console.error(`[AgentExecutor] ${error.message}`)
    return error
  }

  private async executeTurnImpl(dispatch: AdfEventDispatch | AdfBatchDispatch, opts?: TurnOptions, turnId?: string): Promise<void> {
    // Global kill switch: noop any in-flight microtasks queued before EmergencyStop.
    if (RuntimeGate.stopped) return
    // Hard stop: refuse all execution when the executor has been killed. A
    // chat refused here (sent after the stop, or a replay scheduled just
    // before it) is reported like the rest of the stop's discards.
    if (this.getState() === 'stopped') {
      if (!opts?.nested && 'event' in dispatch && dispatch.event.type === 'chat') {
        this.pendingChats.push(dispatch)
        this.discardQueuedChats('stopped')
      }
      return
    }

    // Extract the event type from dispatch or batch
    const eventType = 'event' in dispatch ? dispatch.event.type : dispatch.events[0]?.type
    const scope = dispatch.scope

    // System scope triggers: execute lambda if handler is configured.
    // Everything below the queue is system scope only — agent turns return past
    // this branch and are never held or dropped by backpressure.
    if (scope === 'system') {
      console.log(`[AgentExecutor] System scope trigger: type=${eventType}, lambda=${'lambda' in dispatch ? dispatch.lambda ?? 'none' : 'none'}, handler=${this.systemScopeHandler ? 'set' : 'NULL'}`)
      if (this.systemScopeHandler && 'event' in dispatch) {
        try {
          await this.systemDispatchQueue.run(dispatch, () => this.systemScopeHandler!.execute(dispatch as AdfEventDispatch))
        } catch (err) {
          if (err instanceof SystemDispatchDroppedError) throw this.reportDroppedDispatch(dispatch, err)
          const errorMsg = err instanceof Error ? err.message : String(err)
          console.error(`[AgentExecutor] Lambda execution error:`, err)
          try { this.session.getWorkspace().insertLog('error', 'executor', 'lambda_error', ('lambda' in dispatch ? dispatch.lambda : null) ?? null, errorMsg.slice(0, 200)) } catch { /* non-fatal */ }
        }
      } else if (this.systemScopeHandler && 'events' in dispatch) {
        try {
          await this.systemDispatchQueue.run(dispatch, () => this.systemScopeHandler!.executeBatch(dispatch as AdfBatchDispatch))
        } catch (err) {
          if (err instanceof SystemDispatchDroppedError) throw this.reportDroppedDispatch(dispatch, err)
          const errorMsg = err instanceof Error ? err.message : String(err)
          console.error(`[AgentExecutor] Lambda batch execution error:`, err)
          try { this.session.getWorkspace().insertLog('error', 'executor', 'lambda_error', ('lambda' in dispatch ? dispatch.lambda : null) ?? null, errorMsg.slice(0, 200)) } catch { /* non-fatal */ }
        }
      } else {
        console.warn(`[AgentExecutor] No SystemScopeHandler — system scope trigger ignored`)
        // A side loop has no SystemScopeHandler by construction (§2.3: system
        // scope runs under main's unattenuated authority), so this branch is
        // the security outcome working as designed — but a console.warn is
        // invisible to the operator. Record the drop where drops are looked
        // for. Main hitting this is a different, rarer condition (no handler
        // wired at all), so it gets its own event name.
        const boundLoop = this.session.getWorkspace().getLoopName()
        try {
          this.session.getWorkspace().insertLog(
            'warn',
            'executor',
            boundLoop === MAIN_LOOP ? 'system_dispatch_unhandled' : 'loop_dispatch_dropped',
            ('lambda' in dispatch ? dispatch.lambda : null) ?? null,
            boundLoop === MAIN_LOOP
              ? `Dropped a system-scope ${eventType ?? 'trigger'} dispatch — this agent has no system-scope handler`
              : `Dropped a system-scope ${eventType ?? 'trigger'} dispatch that reached loop "${boundLoop}" — inner loops never run system scope, and it is never re-pointed at main`,
          )
        } catch { /* observability is never fatal */ }
      }
      return
    }

    // In error state, a manual user message always recovers the agent.
    //
    // Every OTHER agent-scope trigger used to be dropped here, which is what
    // made `error` terminal for background agents: timers, inbox deliveries
    // and adapter events fired into the void until a human noticed. An auth
    // brick still swallows them (retrying a bad key just burns triggers and
    // spams the loop), but a structural/unclassified error now spends the
    // NEXT trigger as its recovery attempt: clear the error through setState
    // so the manager/UI see the transition, then run the trigger normally.
    // A fresh turn also supersedes any armed backoff retry further down, so
    // the trigger and the timer never both fire.
    if (this.state === 'error' && eventType !== 'chat') {
      const recoverable = this._errorReason !== null && this._errorReason !== 'auth'
      // A manual compaction holds a slot but is not a recovery turn: queue the
      // trigger so it can still spend itself as the recovery attempt after.
      if (recoverable && !opts?.nested && this.manualCompactionActive) {
        this.queuePendingTrigger(dispatch, eventType)
        return
      }
      // Bounded by the same fact the trigger gate reads (recoveryAt): never
      // after an auth error, never while another turn holds the agent (this
      // dispatch holds one slot of its own; a nested retry runs inside its
      // caller's), and only within the budget: max_attempts, then one attempt
      // per cooldown. The gate asked with the published fact; this asks again
      // with the live one, since a backoff retry may have spent it since.
      const at = this.recoveryAt(opts?.nested ? this.activeAgentTurnCount : 1)
      if (at === null || at > Date.now()) {
        this.keepPreAppendedRow(dispatch)
        return
      }
      this.beginRecoveryAttempt(eventType)
    }

    // Another turn is in flight when EITHER the state machine says so OR a
    // second slot is claimed. The state alone is not enough: it reads 'idle'
    // during a turn's pre-thinking awaits (provider validateConfig right after
    // startup, the top-of-loop auto-compact), so two dispatches landing in the
    // same tick — a Telegram catch-up, the startup unread sweep — both walked
    // past a state-only check and ran interleaved on one shared session. Both
    // then crossed the compaction threshold together and compacted twice, the
    // second wiping the first's summary and every row written after it
    // (aom 2026-09-03). activeAgentTurnCount is claimed synchronously in
    // executeTurn, so it is already 2 here for the second arrival. Nested
    // recovery retries run inside their caller's slot and are exempt. System-
    // scope turns are not counted (see activeAgentTurnCount): a lambda target
    // listed before the agent target must not queue the agent's own wake.
    const anotherTurnActive = !opts?.nested && this.activeAgentTurnCount > 1
    // An approval raised beside the turn (no turn running) waits on the owner
    // without holding the agent: the dispatch runs and the approval stays open.
    const awaitingTurnApproval = this.state === 'awaiting_approval' && (anotherTurnActive || !this.onlyBesideTurnHilPending())
    if (anotherTurnActive || this.state === 'thinking' || this.state === 'tool_use' || awaitingTurnApproval || this.state === 'awaiting_ask' || this.state === 'suspended') {
      // User messages queue in arrival order. While the agent is working
      // (thinking, running tools) nothing is cut off: the queue is delivered at
      // the next safe step — between tool results, or as the next turn when the
      // current one ends. Stop is the hard interrupt. While the agent waits on
      // the owner (approval, ask, suspend), the message ends that wait: the
      // first one aborts and restarts with the queue; a burst interrupts once.
      if (eventType === 'chat') {
        this.pendingChats.push(dispatch)
        const working = this.state === 'thinking' || this.state === 'tool_use' || (anotherTurnActive && this.state !== 'awaiting_approval' && this.state !== 'awaiting_ask' && this.state !== 'suspended')
        if (working) return
        if (this._interruptRestart) return
        this._interruptRestart = true
        this.abortController?.abort()
        if (this.bufferTimer) { clearTimeout(this.bufferTimer); this.bufferTimer = null }
        this.deltaQueue.length = 0
        this.drainPendingHilTasks({ keepBesideTurn: true, endedBy: 'chat' })
        this.drainPendingAsks()
        if (this.pendingSuspend) {
          this.pendingSuspend.resolve(false)
          this.pendingSuspend = null
        }
        return
      }
      this.queuePendingTrigger(dispatch, eventType)
      return
    }

    // Fresh work supersedes any scheduled provider-error retry — the loop
    // already holds the failed trigger message, so this turn resumes that
    // work naturally. The attempt counter deliberately does NOT reset here:
    // it counts consecutive provider FAILURES and resets only on a successful
    // call, otherwise a recurring trigger (e.g. a 1-minute timer) would reset
    // it every cycle and defeat max_attempts against a dead provider.
    if (!opts?.isRecoveryRetry) {
      this.cancelScheduledRecovery('superseded')
    }

    const checkpointId = turnId ?? nanoid(10)
    this.beginTurnCheckpoint(checkpointId, dispatch, eventType, scope)
    if (!opts?.isRecoveryRetry && isOwnerDispatch(dispatch)) ownerWrote(this.config.id)
    if (!opts?.nested) {
      this.runningTurnId = dispatch.turnId ?? null
      this.agentTurnSerial++
      this.turnReply = null
    }

    this._isMessageTriggered = eventType === 'inbox'
    this.abortController = new AbortController()

    try {
      const triggerContent = this.buildTriggerContent(dispatch)
      const triggerMessage = this.contentBlocksToText(triggerContent)
      // Error-recovery retries re-run the same dispatch against a history that
      // already contains the trigger message — don't add it twice. Neither does
      // a wake whose pre-appended row the session ALREADY holds (review M6).
      const skipTriggerMessage = opts?.skipTriggerMessage === true
        || this.preAppendedRowAlreadyInSession(dispatch)
      // adf_loop seq of the row this trigger was persisted as. Carried on the
      // trigger_message event so the entry the chat panel appends live wears
      // the same `metadata.seq` the reloaded row does.
      let triggerRowSeq: number | undefined
      if (!skipTriggerMessage) {
        // Owner messages were already appended to the loop at delivery time
        // (deliverOwnerMessage) so they're visible immediately — inline them
        // into the session for the LLM without writing a duplicate loop row.
        // The delivery-time row's seq rides the dispatch (loop_seq) so the
        // inlined message still gets its [S<seq>] marker.
        const preAppended = isPreAppendedDispatch(dispatch)
        const triggerMsg: LLMMessage = { role: 'user', content: triggerContent }
        this.session.addMessage(
          triggerMsg,
          undefined,
          { skipLoop: preAppended, seq: preAppendedLoopSeq(dispatch) }
        )
        // addMessage wrote the trigger through to the loop synchronously, so
        // it is on disk the moment the turn starts. This retry-flush only
        // re-attempts the insert if it failed (DB busy).
        this.session.flushToLoop()
        // Read AFTER the retry-flush: a first insert that failed gets its seq
        // stamped onto the same message object when the flush succeeds.
        triggerRowSeq = triggerMsg.seq
      }
      // Provider-recovery retry: tell the model what failed and how long has
      // passed, mirroring the crash-recovery checkpoint notice. Added here —
      // after the re-entrant rehydrate — so an idle-swept session can't lose
      // the history the notice rides on.
      if (opts?.recoveryNotice) this.addRuntimeNotice(opts.recoveryNotice)
      // Skip trigger_message event on interrupt restart — the renderer already has the message.
      if (this._skipNextTriggerEvent || skipTriggerMessage) {
        this._skipNextTriggerEvent = false
      } else {
        const attachments = Array.isArray(triggerContent) ? attachmentsOf(triggerContent) : []
        this.emitTriggerMessage(dispatch.turnId, {
          type: 'trigger_message',
          payload: {
            content: triggerMessage,
            triggerType: eventType ?? 'unknown',
            ...(triggerRowSeq !== undefined ? { seq: triggerRowSeq } : {}),
            ...(attachments.length > 0 ? { attachments } : {})
          },
          timestamp: Date.now()
        })
      }
      // Chats queued behind the trigger (the rest of an interrupting burst,
      // or ones that arrived while this turn was being scheduled) join it as
      // consecutive user rows, in arrival order, before the first model call.
      if (!opts?.nested) {
        this.ownerChat = eventType === 'chat' ? 'unanswered' : 'none'
        this.turnDidWork = false
        this.deliverQueuedChatsAtTurnStart()
      }

      // Claim the turn and persist its input before waiting for boot-time
      // discovery. A Stop must still release this turn immediately.
      const discovery = this.toolRegistry.initialDiscovery
      if (discovery) {
        const signal = this.abortController.signal
        if (!signal.aborted) {
          let release!: () => void
          const stopped = new Promise<void>(resolve => { release = resolve })
          signal.addEventListener('abort', release, { once: true })
          try { await Promise.race([discovery, stopped]) }
          finally { signal.removeEventListener('abort', release) }
        }
      }

      // Seed from the persisted context baseline (API-reported input+output of
      // the last call, or the post-compaction/clear estimate — see
      // ContextBaseline); fall back to a cheap char-based estimate when no
      // prior turn exists. Reading the newest loop row's usage here was the
      // bug: after a voluntary compaction that row honestly reports the
      // pre-compaction context, which re-triggered compaction on a tiny loop.
      let chatTokens = this.readContextBaselineTokens()
        ?? this.estimateRequestMessageTokens()

      let continueLoop = true
      let activeTurns = 0
      this.compactionFailedThisTurn = false
      let attemptedEmergencyCompaction = false
      const maxActiveTurns = this.config.limits?.max_active_turns ?? null
      // Track target state from sys_set_state tool
      let targetState: string | null = null
      // Circuit breaker for autonomous narration loops: consecutive responses
      // with no tool calls. Escalates the continuation nudge, then forces idle.
      let consecutiveTextOnly = 0
      const repetitionMonitor = new ToolRepetitionMonitor()
      let repetitionEpoch = this.toolObservationEpoch
      // The silent-turn notice goes in at most once per turn.
      let silenceNoticed = false
      // Deduplication for context injection ("No Secrets" audit trail)
      // Uses instance-scoped hashes so dedup survives across executeTurn() calls.

      while (continueLoop) {
        // Bail out if the agent was stopped while we were executing tools
        if (this.getState() === 'stopped') break
        // Bail out if a user interrupt triggered a restart
        if (this._interruptRestart) break
        // Bail out if the owner ended the turn with a lifecycle transition
        if (this._ownerStateTransitionRequested) break

        // Check max_active_turns limit
        if (maxActiveTurns !== null && activeTurns >= maxActiveTurns) {
          const resume = await this.requestSuspendApproval()
          // Owner state transition while suspended: use the finally teardown
          // instead of treating the resolved-false as a shutdown decision.
          if (this._ownerStateTransitionRequested) break
          if (resume) {
            // Owner approved: reset counter and continue
            activeTurns = 0
          } else {
            // Owner denied or timeout: shut down agent
            targetState = 'off'
            this._lastTargetState = 'off'
            continueLoop = false
            this.flushDeltaBuffer()
            this.emitEvent({
              type: 'turn_complete',
              payload: { content: [], targetState: 'off' },
              timestamp: Date.now()
            })
            // Mark as stopped so the finally block doesn't transition to idle
            this.setState('stopped')
            break
          }
        }

        activeTurns++

        // Read at every step: the owner can change the model or its context
        // during a turn, and a local model's context is known once it loaded.
        const contextLimit = this.provider?.contextLimit?.()
        const fixedTokens = contextLimit ? this.getRequestOverheadTokens() : 0
        if (contextLimit && fixedTokens + MIN_CONTEXT_ROOM > contextLimit) {
          throw new ContextOverflowError(
            `This agent's instructions and tools take ${fixedTokens.toLocaleString('en-US')} tokens, and the context of ${this.provider?.modelId} is ${contextLimit.toLocaleString('en-US')}. ` +
            'Set a larger context for the model, or turn off tools the agent does not need.', false)
        }
        const { value: compactThreshold, loweredFrom } = this.getCompactThreshold(fixedTokens)
        const loweredNote = loweredFrom === undefined ? ''
          : ` (at ${compactThreshold.toLocaleString('en-US')} tokens, not the ${loweredFrom.toLocaleString('en-US')} set: the model's context is ${contextLimit?.toLocaleString('en-US')})`

        // Auto-compact when the threshold is reached (agent didn't compact
        // voluntarily). NOT gated on the loop_compact tool being in the agent's
        // toolset — summarization only needs the provider, so an agent without
        // that tool still gets protected instead of hard-failing on an
        // over-window request.
        if (chatTokens >= compactThreshold && this.provider && !this.compactionFailedThisTurn) {
          if (!this.memoryFlushNudgeIssued) {
            // Grace turn: let the agent flush durable learnings to its mind
            // pages while the full context is still available. The next
            // iteration compacts regardless; the preflight guard below still
            // protects against runaway growth via MEMORY_FLUSH_EMERGENCY.
            this.memoryFlushNudgeIssued = true
            this.addRuntimeNotice('Context is about to be compacted. Before that happens: write any durable ' +
              'learnings from this loop to your mind pages (update mind.md index + mind/log.md), citing ' +
              'source messages by their [S<seq>] markers. Track unfinished work on an open-thread page. ' +
              'Then continue — compaction follows automatically.')
          } else {
            this.emitEvent({
              type: 'context_injected',
              payload: { category: 'status', content: `Auto-compacting conversation history${loweredNote}...` },
              timestamp: Date.now()
            })
            chatTokens = await this.forceCompact(`auto: ${chatTokens} >= ${compactThreshold}`)
          }
        }

        // System prompt is stable across turns for prompt caching;
        // per-turn dynamic info (inbox, context warning) goes via dynamicInstructions.
        let systemPrompt = this.buildSystemPrompt()
        let dynamicInstructions = this.buildDynamicInstructions(chatTokens, compactThreshold)
        // Audit rows first, so the loop reads in the order the model receives
        // them: prompt context, then the injected and queued rows below.
        this.recordRequestContext(systemPrompt, dynamicInstructions)
        // `loop_inject` may be called by code while this turn is waiting on a
        // tool, HIL, or another trigger. Drain only here: the previous tool
        // batch has been committed in full and the next provider request has
        // not started, so an injected user message can never split a
        // tool_use/tool_result exchange.
        if (this.session.drainContextInjections().length > 0) repetitionMonitor.reset()
        this.flushOwnerCommandRecords()
        // Owner chats that arrived while the agent worked join here, at the
        // same safe boundary, as their own user rows after the tool results.
        // A nested retry is the rest of its turn, so it takes them too.
        if (this.deliverQueuedChats('next_step') > 0) {
          // New owner input starts a fresh response/recovery window. Delivery
          // drains pendingChats, so the post-response queue check cannot see it.
          consecutiveTextOnly = 0
          silenceNoticed = false
          repetitionMonitor.reset()
        }

        // Preflight credential check (UX): if the provider's API key is invalid
        // (missing, revoked, depleted balance, billing failure, etc.) we must NOT enter
        // the 'thinking' state — that shows the user a misleading "agent is working"
        // indicator while the request silently fails. Send a tiny test request via
        // provider.validateConfig() instead, cache the result, and surface a clear,
        // actionable error if the credentials don't work.
        //
        // Steady-state cost: one tiny request unless startup already checked this
        // provider; changing the provider or an auth error clears the result.
        // No per-turn latency once validated.
        if (!this.providerValidated && this.provider) {
          const validation = await this.provider.validateConfig()
          if (!validation.valid) {
            // A transient outage at preflight (429/5xx/network) is NOT a
            // credentials problem. Throw so the catch classifies it and
            // auto-recovery engages; providerValidated stays false, so the
            // retry turn re-preflights. Only genuine auth failures get the
            // "check your API key" brick below.
            const preflightError = validation.error || 'unknown'
            if (!isAuthError(null, preflightError) && isTransientProviderError(null, preflightError)) {
              throw new Error(`Provider preflight failed: ${preflightError}`)
            }
            const providerLabel = this.provider.name || this.provider.providerId || 'provider'
            const friendly = `Your ${providerLabel} provider isn't authenticated. ` +
              authFixHint(this.provider) +
              (validation.error ? `\n\nProvider response: ${validation.error}` : '')
            this.enterErrorState('auth')
            this.emitEvent({
              type: 'error',
              payload: { error: friendly },
              timestamp: Date.now()
            })
            try {
              this.session.getWorkspace().insertLog(
                'error', 'executor', 'provider_credentials_invalid', null,
                (validation.error || 'unknown').slice(0, 300)
              )
            } catch { /* non-fatal */ }
            return
          }
          this.providerValidated = true
        }

        this.setState('thinking')

        // Pre-flight context guard. The threshold check at the top of the loop
        // only sees the LAST completed call's token count. Tool results appended
        // since then are about to be sent but were never measured — a single
        // turn can jump from under-threshold to over the model's context window
        // in one step. Estimate the size of what is ABOUT to be sent and compact
        // *before* the call, instead of letting the provider 400 on it.
        {
          const preflightTokens = this.estimatePreflightTokens(chatTokens, dynamicInstructions, compactThreshold)
          // Surface the pre-flight estimate so the status bar reflects the
          // request that is about to go out — visible even if that request then
          // fails with a context_length error (the post-call response_metadata
          // never fires in that case).
          this.emitEvent({
            type: 'response_metadata',
            payload: {
              model: this.provider?.modelId ?? '',
              usage: { input: preflightTokens, output: 0 },
              estimated: true
            },
            timestamp: Date.now()
          })
          // During the memory-flush grace turn the preflight compacts only at
          // an emergency bound above the normal threshold, so the nudge turn
          // isn't immediately killed by the same threshold that triggered it.
          const emergencyBound = Math.min(
            compactThreshold + MEMORY_FLUSH_EMERGENCY_MARGIN,
            Math.floor(compactThreshold * MEMORY_FLUSH_EMERGENCY_FACTOR),
            contextLimit ? Math.max(compactThreshold, Math.floor(contextLimit * CONTEXT_FILL_LIMIT)) : Infinity,
          )
          const preflightBound = this.memoryFlushNudgeIssued ? emergencyBound : compactThreshold
          const atEmergencyBound = preflightTokens >= emergencyBound
          // Try again only if this turn reaches the emergency bound for the first time.
          if (preflightTokens >= preflightBound && this.provider &&
              (!this.compactionFailedThisTurn || (atEmergencyBound && !attemptedEmergencyCompaction))) {
            attemptedEmergencyCompaction ||= atEmergencyBound
            this.emitEvent({
              type: 'context_injected',
              payload: { category: 'status', content: `Compacting conversation history (context limit reached)${loweredNote}…` },
              timestamp: Date.now()
            })
            const previousPromptCache = this.systemPromptCache
            chatTokens = await this.forceCompact(`preflight: ${preflightTokens} >= ${preflightBound}`)
            // Successful compaction re-snapshots injected files while measuring
            // the rebuilt session. Send that refreshed prefix immediately, not
            // the old one for a single request followed by another cache miss.
            // On failure, preserve the one-shot dynamic warning built above.
            if (this.systemPromptCache !== previousPromptCache) {
              systemPrompt = this.buildSystemPrompt()
              dynamicInstructions = this.buildDynamicInstructions(chatTokens, compactThreshold)
            }
          }
        }

        // After a successful compaction reset the audit marks, this records
        // the refreshed prompt after the compaction rows; otherwise a no-op.
        this.recordRequestContext(systemPrompt, dynamicInstructions)

        // Pre-send guard: detect orphaned tool blocks (e.g. an external session
        // reset landed mid-turn) and repair them instead of letting the provider
        // reject the request. Repair only when an orphan exists — it replaces
        // the array reference, which invalidates the incremental conversion cache.
        this.checkToolPairing()

        // A mid-turn external reset (clear chat / mesh session reset) can leave
        // the history empty after repair. Sending zero messages is a guaranteed
        // provider error — end the turn instead; the next trigger starts fresh.
        if (this.session.getMessages().length === 0) {
          console.warn('[AgentExecutor] Session emptied mid-turn (external reset) — ending turn')
          break
        }

        const thinkingBudget = this.config.model.thinking_budget
        const turnId = 'event' in dispatch ? dispatch.event.id : dispatch.events[0]?.id
        // This snapshot is authoritative for the execution phase below. A hook
        // may alter the provider-facing schema (including exposing another
        // catalog tool), but it can never widen enabledNames/HIL.
        const toolSnapshot = this.buildToolSnapshot()
        const baseRequest: PreLlmHookRequest = {
          system: systemPrompt,
          messages: this.session.getMessages(),
          tools: toolSnapshot.schemas,
          options: {
            maxTokens: this.config.model.max_tokens || undefined,
            temperature: this.config.model.temperature ?? undefined,
            topP: this.config.model.top_p ?? undefined,
            // Persisted config accepts null as "unset", but provider request
            // options and the hook JSON contract must omit null optional values.
            thinkingBudget: thinkingBudget ?? undefined,
            reasoning: this.config.model.reasoning,
            dynamicInstructions,
            providerParams: this.config.model.provider_params,
          },
        }
        // The hook runs after all context repair and immediately before this
        // normal conversational request. It never sees callbacks/AbortSignal,
        // and its cloned replacement never reaches AgentSession/history.
        const transformedRequest = this.transformPreLlmRequest(baseRequest, this.abortController?.signal)
        const request = transformedRequest ? await transformedRequest : baseRequest
        // A hook may rewrite system/tools: the measured fixed parts then do
        // not describe what was sent.
        const callFingerprint = transformedRequest ? null : this.fixedPartsFingerprint()
        // Media the model cannot take becomes placeholder text in this request
        // only; the session keeps the original for a model that can. File
        // references left after that load their bytes from Files.
        const mediaSupport = this.mediaSupport()
        const media = projectMessageMedia(request.messages, mediaSupport)
        const files = await resolveFileRefs(
          media.messages,
          this.fileRefRegistry(),
          path => this.session.getWorkspace().readFileBuffer(path),
          this.mediaSizeLimits(),
          mediaSupport,
          requestMediaLimit(this.config.context),
        )
        if (media.omitted || files.notSent) this.noteMediaOmitted(media.omitted ?? {}, files.notSent, dispatch)
        const callSignal = this.abortController?.signal
        const inFlight = { text: '', thinking: '' }
        this.inFlightOutput = inFlight
        const callStart = performance.now()
        let firstDeltaAt: number | undefined
        /** The call being written, until its target is known. */
        let writingCall: { name: string; json: string } | null = null
        // Every loop row in this request (after the pre-LLM hook) has now
        // been put to the model (modelSeenSeq): a queued kick for one of
        // them owes nothing.
        const requestSeq = request.messages.reduce((max, m) => (typeof m.seq === 'number' && m.seq > max ? m.seq : max), 0)
        if (requestSeq > this.modelSeenSeq) this.modelSeenSeq = requestSeq
        const { response, metadata: llmMetadata } = await this.createMessageWithLlmCall('turn', {
          system: request.system,
          messages: files.messages,
          promptCacheKey: this.promptCacheKey(),
          dynamicInstructions: request.options.dynamicInstructions,
          tools: request.tools,
          maxTokens: request.options.maxTokens,
          temperature: request.options.temperature,
          topP: request.options.topP,
          signal: callSignal,
          thinkingBudget: request.options.thinkingBudget,
          reasoning: request.options.reasoning,
          providerParams: request.options.providerParams,
          onTextDelta: (delta: string) => {
            // After the abort nothing more is the model's output for this call.
            if (callSignal?.aborted) return
            firstDeltaAt ??= performance.now()
            inFlight.text += delta
            this.deltaQueue.push({ type: 'text', text: delta })
            this.scheduleDeltaFlush()
          },
          onThinkingDelta: (delta: string) => {
            if (callSignal?.aborted) return
            firstDeltaAt ??= performance.now()
            inFlight.thinking += delta
            this.deltaQueue.push({ type: 'thinking', text: delta })
            this.scheduleDeltaFlush()
          },
          onToolCallStart: (name: string) => {
            if (callSignal?.aborted) return
            // After the text that came before it.
            this.flushDeltaBuffer()
            this.emitEvent({ type: 'tool_call_writing', payload: { name }, timestamp: Date.now() })
            writingCall = { name, json: '' }
          },
          onToolCallDelta: (json: string) => {
            if (callSignal?.aborted || !writingCall) return
            writingCall.json += json
            const input = writtenTarget(writingCall.name, writingCall.json)
            if (input) this.emitEvent({ type: 'tool_call_writing', payload: { name: writingCall.name, input }, timestamp: Date.now() })
            if (input || writingCall.json.length > TARGET_SEARCH_CHARS) writingCall = null
          }
        }, turnId ? { turn_id: turnId } : undefined)
        const callEnd = performance.now()
        this.inFlightOutput = null
        // A whole reply (a provider's non-streaming fallback) still reaches live
        // chat, which renders only delta batches. Nothing is queued if any text
        // streamed in this call. Whole thinking is queued only if no thinking
        // streamed either: it would otherwise land below the streamed reply.
        if (!inFlight.text) {
          for (const b of response.content) {
            const text = b.type === 'text' ? b.text : b.type === 'thinking' && !inFlight.thinking ? b.thinking : undefined
            if (text) this.deltaQueue.push({ type: b.type === 'text' ? 'text' : 'thinking', text })
          }
        }

        // A successful provider call ends the current outage: the recovery
        // counter tracks CONSECUTIVE failures, so it resets here rather than
        // at turn entry (see the isRecoveryRetry comment above).
        this._recoveryAttempts = 0
        this._recoveryFirstFailureAt = null
        this._recoveryGaveUp = false
        // The compacted request fit: a later one that does not may compact again.
        this._inOverflowRecovery = false
        // A turn that got a real answer clears the cooldown anchor too: the
        // next outage starts from a full attempt budget with no waiting period.
        this._lastRecoveryAttemptAt = null

        // Store provider metadata (e.g. rate limits) on workspace for tool access
        if (response.providerMetadata) {
          this.session.getWorkspace()._providerMeta = response.providerMetadata
        }

        // A response cut off by the output limit before any reply or tool call
        // would otherwise end the turn silently ("ended quietly").
        if (response.stop_reason === 'max_tokens' && !response.content.some(b => (b.type === 'text' && b.text?.trim()) || b.type === 'tool_use')) {
          const limit = request.options.maxTokens
          const notice = `[System] The model reached the output limit${limit ? ` (${limit} tokens)` : ''} before replying — ` +
            `its reasoning or an unfinished tool call used it up. Raise the output limit in the agent's model settings, or lower the reasoning effort.`
          try {
            this.session.getWorkspace().insertLog('warn', 'executor', 'output_limit_reached', null, notice.slice(0, 300))
          } catch { /* observability is never fatal */ }
          const noticeSeq = this.session.appendContextEntry('status', notice)
          this.emitEvent({
            type: 'context_injected',
            payload: { category: 'status', content: notice, ...(noticeSeq !== undefined ? { seq: noticeSeq } : {}) },
            timestamp: Date.now()
          })
        }

        this.recordProviderContext(response.providerMetadata?.adf)

        // Record token usage
        const tokenUsageService = getTokenUsageService()
        // Hot path: skip logging in production to avoid synchronous I/O per turn
        if (process.env.NODE_ENV !== 'production') {
          console.log(`[TokenUsage] Recording: provider=${llmMetadata.provider}, model=${llmMetadata.model}, in=${llmMetadata.input_tokens}, out=${llmMetadata.output_tokens}`)
        }
        tokenUsageService.recordUsage(
          llmMetadata.provider,
          llmMetadata.model,
          llmMetadata.input_tokens,
          llmMetadata.output_tokens,
          {
            cache_read: llmMetadata.cache_read_tokens,
            cache_write: llmMetadata.cache_write_tokens,
            reasoning: llmMetadata.reasoning_tokens,
            // Unset when usage was estimated — no fake dollars in the ledger.
            cost_usd: llmMetadata.cost_usd
          }
        )

        // Fleet map burn rate — keyed by the .adf file path (mesh node id).
        // Must never break a turn.
        try {
          getFleetBurnService().record(
            this.session.getWorkspace().getFilePath(),
            llmMetadata.input_tokens,
            llmMetadata.output_tokens
          )
        } catch { /* non-fatal */ }

        // Update token estimate cheaply from API response (avoids re-tokenizing)
        // and persist it as the loop's context baseline — the number the
        // status bar on reload, the fleet gauge and the next turn's seed read.
        chatTokens = llmMetadata.input_tokens + llmMetadata.output_tokens
        this.writeContextBaseline(chatTokens, false)

        // The renderer patches the entries just streamed. A fast final chunk
        // can still be waiting for the batch timer when the provider finishes.
        this.flushDeltaBuffer()
        // Full breakdown (cache read/write, reasoning) feeds the status-bar tooltip.
        this.emitEvent({
          type: 'response_metadata',
          payload: {
            model: llmMetadata.model,
            usage: loopTokensFromLlmMetadata(llmMetadata),
            timing: generationTiming(callStart, firstDeltaAt, callEnd, llmMetadata)
          },
          timestamp: Date.now()
        })

        const toolUseBlocks = response.content.filter(
          (block): block is ContentBlock & { type: 'tool_use'; id: string; name: string } => {
            if (block.type !== 'tool_use') return false
            if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name) {
              throw new Error('Provider returned a tool call without a valid id and name')
            }
            return true
          }
        )

        const responseVisible = response.content.some(isVisibleToOwner)
        const replyText = replyTextOf(response.content)
        if (replyText) this.turnReply = replyText

        if (toolUseBlocks.length > 0) {
          consecutiveTextOnly = 0
          this.setState('tool_use')

          // One assistant ROW, several display entries (parseLoopToDisplay
          // splits its content blocks): every thinking/text/tool_call entry
          // this row produces shares this seq, live exactly as on reload.
          const assistantMsg: LLMMessage = { role: 'assistant', content: response.content }
          this.session.addMessage(
            assistantMsg,
            { model: llmMetadata.model, tokens: loopTokensFromLlmMetadata(llmMetadata) }
          )
          this.noteCallFingerprint(assistantMsg.seq, callFingerprint)
          const assistantSeq = assistantMsg.seq

          const toolResults: ContentBlock[] = []
          // Calls the renderer saw start, and calls still running in the
          // registry when the turn was interrupted (they report their own end).
          const startedToolIds = new Set<string>()
          const abandonedToolIds = new Set<string>()
          let needsLoopReset = false
          // The owner submitted an ask form with at least one answer.
          let ownerAnswered = false
          let needsCompaction = false
          let compactionInstructions: string | undefined
          // Answer a call that never reaches the registry, so its tool.* pair is written here.
          const refuse = (tb: typeof toolUseBlocks[number], content: string) => {
            const result = { content, isError: true }
            toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content, is_error: true })
            this.emitEvent({ type: 'tool_call_result', payload: { name: tb.name, id: tb.id, result }, timestamp: Date.now() })
            this.emitSyntheticToolEvents(tb.name, tb.id, tb.input, result)
          }
          for (const toolBlock of toolUseBlocks) {
            if (this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped') break

            startedToolIds.add(toolBlock.id)
            this.emitEvent({
              type: 'tool_call_start',
              payload: {
                name: toolBlock.name,
                input: toolBlock.input,
                id: toolBlock.id,
                ...(assistantSeq !== undefined ? { seq: assistantSeq } : {})
              },
              timestamp: Date.now()
            })

            // Guard: reject tool calls not in the enabled set.
            if (!toolSnapshot.enabledNames.has(toolBlock.name)) {
              refuse(toolBlock, `Tool "${toolBlock.name}" is not enabled. Check your agent configuration to enable it.`)
              continue
            }

            // Before the owner is asked: a yes could not make it run.
            const missing = missingMcpTool(toolBlock.name, this.config, this.toolRegistry)
            if (missing) {
              refuse(toolBlock, missing)
              continue
            }

            // Arguments that never fully arrived: say so before anything asks the
            // owner to approve the call. The output limit only cuts off the last block.
            const inputRefusal = toolInputRefusal(toolBlock.name, toolBlock.input,
              response.stop_reason === 'max_tokens' && toolBlock === response.content.at(-1))
            if (inputRefusal) {
              refuse(toolBlock, inputRefusal)
              continue
            }

            // Strip _full, _authorized and _protection_override from LLM tool calls — only
            // allowed from code execution / HIL re-execution. _authorized is injected by
            // adf-call-handler for authorized lambdas; it bypasses file/meta/table protection
            // and must never be forgeable by the LLM.
            const llmInput = toolBlock.input as Record<string, unknown> | undefined
            if (llmInput && ('_full' in llmInput || '_authorized' in llmInput || '_protection_override' in llmInput)) {
              const { _full: _f, _authorized: _a, _protection_override: _p, ...rest } = llmInput
              toolBlock.input = rest
            }

            // Determine restriction status
            // Running or scheduling authorized code (sys_lambda, a timer's or a
            // WebSocket's lambda) is the owner's call, like a restricted tool.
            const runsAuthorizedCode = authorizedCodeIn(toolBlock.name, toolBlock.input, this.session.getWorkspace()) !== null
            const isRestricted = toolIsRestricted(toolBlock.name, this.config) || runsAuthorizedCode

            // _async check BEFORE HIL — async restricted tools create a pending_approval task
            // and return immediately instead of blocking the loop
            const toolInput = toolBlock.input as Record<string, unknown> | undefined
            const wantsAsync = toolInput && (toolInput._async === true || toolInput._async === 'true')
            // A loop reset cannot be completed from a task (loop-reset-tools.ts):
            // refuse, as the sandbox and adf_shell do, rather than report a
            // reset that never happens.
            if (wantsAsync && LOOP_RESET_TOOLS.has(toolBlock.name)) {
              const refusal = loopResetRefusal(toolBlock.name, '_async')
              refuse(toolBlock, refusal)
              continue
            }
            // Honored only where it is offered (offersAsync). Elsewhere the call
            // runs in the turn, as the schema told the model it would.
            const isAsync = wantsAsync && offersAsync(toolBlock.name, {
              mcp: this.toolRegistry.get(toolBlock.name) instanceof McpTool,
              restricted: !!isRestricted,
            })

            if (isAsync && isRestricted) {
              // Async + restricted: create HIL task but don't block — return task reference
              const taskId = `task_${nanoid(12)}`
              const { _async: _, ...cleanInput } = toolInput!
              const argsStr = JSON.stringify(cleanInput)
              const originLabel = this.config.id
                ? `hil:${this.config.name}:${this.config.id}`
                : `hil:${this.config.name}`
              const workspace = this.session.getWorkspace()
              // Async restricted approval — persist the reason so the task row
              // is self-describing like the blocking-HIL path above.
              const { meta: asyncMeta, approved: asyncApproved } = this.restrictedQuestion(toolBlock.name!, cleanInput)
              workspace.insertTask(taskId, toolBlock.name, argsStr, originLabel, true, true, storedApprovalMeta(asyncMeta))
              workspace.updateTaskStatus(taskId, 'pending_approval')
              const asyncTask = workspace.getTask(taskId)
              if (asyncTask) this.onTaskCreated?.(asyncTask)

              // When approved, execute the tool asynchronously
              const asyncToolUseId = toolBlock.id
              // It waits on the owner without holding the agent, like an
              // approval raised beside the turn: a chat that ends another
              // approval, or Stop, leaves it open.
              this.besideTurnHilTasks.add(taskId)
              this.trackPendingHilTask(taskId, {
                resolve: (r) => {
                  this.endTaskApproval(taskId)
                  if (r.approved) {
                    const finalInput = r.modifiedArgs ?? cleanInput
                    // tool.started was already emitted at enqueue (below) so the
                    // real execution suppresses its own — a tap sees exactly one
                    // started + one terminal event per tool_use id.
                    this.executeAsyncTool(taskId, toolBlock.name, finalInput, asyncToolUseId, { suppressStarted: true, approved: asyncApproved(finalInput) })
                  } else {
                    // The authorizer's feedback (Studio "Reject with feedback",
                    // daemon deny `reason`) is what the agent reads on the task.
                    const fb = r.feedback?.trim() || 'Rejected'
                    workspace.updateTaskStatus(taskId, 'denied', undefined, fb)
                    this.onTaskCompleted?.(taskId, toolBlock.name, 'denied', undefined, fb)
                    // Denied before execution: pair the enqueue-time tool.started
                    // with a terminal tool.failed so the in-flight call resolves.
                    this.emitSyntheticToolFailedForStarted(toolBlock.name!, asyncToolUseId, cleanInput, 'Rejected by authorizer')
                  }
                },
                name: toolBlock.name,
                input: cleanInput,
                meta: asyncMeta,
              })

              this.emitEvent({
                type: 'tool_approval_request',
                payload: { requestId: taskId, taskId, name: toolBlock.name, input: shownInput(cleanInput), ...asyncMeta },
                timestamp: Date.now()
              })
              // Registered directly (not via requestHilApproval) — emit the
              // request here so the eventual hil.resolved is not unpaired.
              this.emitRuntimeEvent('hil.requested', {
                request_id: taskId, task_id: taskId, tool: toolBlock.name,
                reason: asyncMeta.reason, input: shownInput(cleanInput),
                ...approvalEventFields(asyncMeta),
              })

              const resultContent = JSON.stringify({ task_id: taskId, status: 'pending_approval', tool: toolBlock.name })
              toolResults.push({
                type: 'tool_result',
                tool_use_id: toolBlock.id,
                content: resultContent,
                is_error: false
              })
              // Studio UI depends on the immediate task-reference result — keep
              // the event. But do NOT emit a synthetic umbilical
              // tool.completed here: the call is only QUEUED, not finished.
              // Emit tool.started only (in-flight); the real execution on
              // approval emits the authoritative tool.completed/tool.failed
              // carrying the same tool_use id (Blocker 5).
              this.emitEvent({
                type: 'tool_call_result',
                payload: { name: toolBlock.name, id: toolBlock.id, result: { content: resultContent, isError: false } },
                timestamp: Date.now()
              })
              this.emitToolStarted(toolBlock.name!, toolBlock.id, cleanInput)
              continue
            }

            // HIL: restricted + enabled tools require approval from the loop (blocking)
            let hilTaskId: string | undefined
            let approvedCall: ApprovalSubject | undefined
            if (isRestricted) {
              const hilResult = await this.requestHilApproval(toolBlock.name, toolBlock.input)
              hilTaskId = hilResult.taskId
              if (!hilResult.approved && (this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped')) {
                // Nobody rejected it: the owner ended the turn. The call gets
                // the interrupted result below, and its task says why.
                this.session.getWorkspace().updateTaskStatus(hilTaskId, 'denied', undefined, 'Turn interrupted')
                break
              }
              if (!hilResult.approved) {
                // Feedback the authorizer typed on rejection is surfaced to the
                // agent in-band so it can course-correct rather than just retry.
                const fb = hilResult.feedback?.trim()
                const rejectionMsg = `Tool call "${toolBlock.name}" was rejected by authorizer.${fb ? ` Feedback: ${fb}` : ''}`
                // Update task to denied (resolveHilTask only resolves the Promise, not the DB)
                if (hilTaskId) {
                  const workspace = this.session.getWorkspace()
                  workspace.updateTaskStatus(hilTaskId, 'denied', undefined, fb || 'Rejected')
                  // Skip onTaskCompleted — agent already gets the rejection in-band as a tool error result.
                  // on_task_complete triggers are only needed for async tools where the agent doesn't have inline context.
                }
                // User/lambda rejected — push an error result and skip execution
                refuse(toolBlock, rejectionMsg)
                // on_tool_call: notify observers of the denial
                if (this.matchesToolCallTrigger(toolBlock.name)) {
                  const argsStr = JSON.stringify(toolBlock.input ?? {})
                  const originLabel = this.config.id
                    ? `agent:${this.config.name}:${this.config.id}`
                    : `agent:${this.config.name}`
                  this.onToolCallIntercepted?.(toolBlock.name, argsStr, hilTaskId ?? '', originLabel)
                }
                continue
              }
              // Approved — apply modified args if provided, restore state and proceed
              if (hilResult.modifiedArgs) {
                toolBlock.input = hilResult.modifiedArgs
              }
              approvedCall = hilResult.approvedCall
              this.setState('tool_use')
            }

            // _async: true (non-restricted) — execute tool in background, return task reference
            if (isAsync) {
              const taskId = `task_${nanoid(12)}`
              const { _async: _, ...cleanInput } = toolInput!
              const argsStr = JSON.stringify(cleanInput)
              this.session.getWorkspace().insertTask(taskId, toolBlock.name, argsStr, 'agent')
              const asyncTask = this.session.getWorkspace().getTask(taskId)
              if (asyncTask) this.onTaskCreated?.(asyncTask)
              // Background execution runs the registry immediately, which emits
              // the authoritative tool.started + tool.completed/failed carrying
              // this tool_use id. No synthetic umbilical pair here — that would
              // double-emit against the registry's own events (Blocker 5).
              this.executeAsyncTool(taskId, toolBlock.name, cleanInput, toolBlock.id)
              const resultContent = JSON.stringify({ task_id: taskId, status: 'running', tool: toolBlock.name })
              toolResults.push({
                type: 'tool_result',
                tool_use_id: toolBlock.id,
                content: resultContent,
                is_error: false
              })
              // Studio UI still needs the immediate task-reference result.
              this.emitEvent({
                type: 'tool_call_result',
                payload: { name: toolBlock.name, id: toolBlock.id, result: { content: resultContent, isError: false } },
                timestamp: Date.now()
              })
              continue
            }

            // Snapshot file content before tool execution for diff computation
            const preWriteContent = this.snapshotBeforeWrite(toolBlock.name, toolBlock.input)

            let rawResult: ToolResult | null
            try {
              if (toolBlock.name === 'ask') {
                // `ask` passes every gate above like any tool; only its run
                // differs: it blocks on the owner instead of the registry.
                const asked = await this.runAsk(toolBlock.id, toolBlock.input)
                // Answers are owner input awaiting a reply, like a chat; a form
                // skipped entirely is not. Applied after this response is folded
                // into the guard (below), since the answers came after it.
                if (asked?.answered) ownerAnswered = true
                rawResult = asked?.result ?? null
              } else {
                rawResult = await this.runTurnTool(toolBlock.name!, toolBlock.input, this.session.getWorkspace(), toolBlock.id, approvedCall)
                // Still running in the registry, which reports its own end.
                if (!rawResult) abandonedToolIds.add(toolBlock.id)
              }
            } catch (toolError) {
              // Abort/quit mid-batch: persist the results already computed
              // before propagating. Discarding them leaves the assistant
              // tool_use batch in the loop with no results, and the restart
              // repair then reports tools that actually ran (with real side
              // effects) as having an unknown outcome.
              this.commitPartialToolResults(toolUseBlocks, toolResults)
              throw toolError
            }
            // The turn ended (interrupt, stop, owner state change) before the
            // call did. An approved call's task ends with it.
            if (!rawResult) {
              if (hilTaskId) this.session.getWorkspace().updateTaskStatus(hilTaskId, 'failed', undefined, 'Turn interrupted')
              break
            }

            // Protection denial → HIL override approval. On approve the exact
            // (possibly human-modified) call re-executes with a one-time bypass;
            // on deny the denial is final until the owner writes (dedupe by tool+target).
            let interrupted = false
            let approvedInput: unknown = toolBlock.input
            while (rawResult.isError && rawResult.protection) {
              const p: ProtectionDenial = rawResult.protection
              if (isRefused(this.config.id, toolBlock.name!, p, toolBlock.input)) {
                rawResult = {
                  content: `${rawResult.content} ${ALREADY_REFUSED}`,
                  isError: true
                }
              } else {
                const hil = await this.requestHilApproval(
                  toolBlock.name!, approvedInput, this.buildApprovalMeta(toolBlock.name!, p)
                )
                const workspace = this.session.getWorkspace()
                if (!hil.approved && (this._interruptRestart || this._ownerStateTransitionRequested)) {
                  // The owner ended the turn while the override waited: the
                  // protection denial stands and the call reads interrupted.
                  workspace.updateTaskStatus(hil.taskId, 'denied', undefined, 'Turn interrupted')
                  interrupted = true
                  break
                }
                if (hil.approved) {
                  this.setState('tool_use')
                  approvedInput = hil.modifiedArgs ?? approvedInput
                  const finalInput = withProtectionOverride(approvedInput, p)
                  // Second execution of the same tool_use — a second tool.*
                  // pair is correct: two executions really did happen.
                  const ran = await this.runTurnTool(toolBlock.name!, finalInput, workspace, toolBlock.id)
                  if (!ran) {
                    workspace.updateTaskStatus(hil.taskId, 'failed', undefined, 'Turn interrupted')
                    abandonedToolIds.add(toolBlock.id)
                    interrupted = true
                    break
                  }
                  rawResult = ran
                  workspace.updateTaskStatus(
                    hil.taskId,
                    rawResult.isError ? 'failed' : 'completed',
                    rawResult.isError ? undefined : 'approved',
                    rawResult.isError ? rawResult.content : undefined
                  )
                  // Only a tool that names its requests may ask again (what was approved changed).
                  if (!rawResult.protection?.request) break
                } else {
                  const fb = hil.feedback?.trim()
                  noteRefusal(this.config.id, toolBlock.name!, p, toolBlock.input, hil.ownerText)
                  workspace.updateTaskStatus(hil.taskId, 'denied', undefined, fb || 'Rejected')
                  rawResult = {
                    content: `Tool call "${toolBlock.name}" was blocked (${p.kind}: "${p.target}" is ${p.level}) and the authorizer rejected the override.${refusalAdvice(fb)}`,
                    isError: true
                  }
                  // on_tool_call: notify observers of the denial (parity with restricted path)
                  if (this.matchesToolCallTrigger(toolBlock.name!)) {
                    const argsStr = JSON.stringify(toolBlock.input ?? {})
                    const originLabel = this.config.id
                      ? `agent:${this.config.name}:${this.config.id}`
                      : `agent:${this.config.name}`
                    this.onToolCallIntercepted?.(toolBlock.name!, argsStr, hil.taskId, originLabel)
                  }
                  if (this.getState() !== 'stopped') this.setState('tool_use')
                }
              }
            }
            if (interrupted) break

            const { result, mediaBlocks, eventImageUrl } = this.shapeToolResult(toolBlock.name, rawResult)

            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolBlock.id,
              content: result.content,
              is_error: result.isError
            })

            // Attach multimodal blocks immediately after tool_result
            for (const block of mediaBlocks) {
              toolResults.push(block)
            }

            this.emitEvent({
              type: 'tool_call_result',
              payload: {
                name: toolBlock.name,
                id: toolBlock.id,
                result,
                ...(eventImageUrl ? { imageUrl: eventImageUrl } : {}),
                ...this.documentTargets(toolBlock.name!, toolBlock.input)
              },
              timestamp: Date.now()
            })

            // Update HIL task to completed/failed after executor runs the tool.
            // Skip onTaskCompleted — the result is already returned inline as a tool_result.
            // on_task_complete triggers are only needed for async tools where the agent
            // doesn't have inline context (see executeAsyncTool).
            if (hilTaskId) {
              const workspace = this.session.getWorkspace()
              if (result.isError) {
                workspace.updateTaskStatus(hilTaskId, 'failed', undefined, result.content)
              } else {
                workspace.updateTaskStatus(hilTaskId, 'completed', result.content)
              }
            }

            // on_tool_call: observational notification (fires AFTER execution, does not block)
            if (this.matchesToolCallTrigger(toolBlock.name)) {
              const argsStr = JSON.stringify(toolBlock.input ?? {})
              const originLabel = this.config.id
                ? `agent:${this.config.name}:${this.config.id}`
                : `agent:${this.config.name}`
              this.onToolCallIntercepted?.(toolBlock.name, argsStr, hilTaskId ?? '', originLabel)
            }

            this.emitToolResultEffects(toolBlock.name, toolBlock.input, result, preWriteContent)

            // Flag loop-clearing tools for session reset after tool results are committed
            if (toolBlock.name === 'loop_compact' || toolBlock.name === 'loop_clear') {
              needsLoopReset = true
              if (toolBlock.name === 'loop_compact') {
                needsCompaction = true
                const compactInput = toolBlock.input as Record<string, unknown>
                compactionInstructions = (compactInput?.instructions as string) || undefined
              }
            }

            // If the agent was stopped, interrupted, or halted mid-tool-execution, stop processing further tools
            if (this.getState() === 'stopped' || this._interruptRestart || this._ownerStateTransitionRequested) break

            // If the tool signals end of turn, stop after submitting results
            if (result.endTurn) {
              // Extract target state from sys_set_state — directly, or driven
              // through adf_shell (`state idle`), whose result carries the same
              // top-level target_state key.
              if (toolBlock.name === 'sys_set_state' || toolBlock.name === 'adf_shell') {
                try {
                  const parsed = JSON.parse(result.content)
                  if (parsed.target_state) {
                    targetState = parsed.target_state
                    this._lastTargetState = targetState
                  }
                } catch { /* ignore parse errors */ }
              }
              continueLoop = false
              break
            }
          }

          // On interrupt restart, an owner state transition or a stop that cut a call off: add placeholder results for unexecuted
          // tool_use blocks (API requires every tool_use to have a corresponding tool_result)
          if (this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped' || abandonedToolIds.size > 0) {
            const executedIds = new Set(
              toolResults
                .filter((r): r is ContentBlock & { type: 'tool_result' } => r.type === 'tool_result')
                .map(r => (r as any).tool_use_id)
            )
            for (const tb of toolUseBlocks) {
              if (!executedIds.has(tb.id)) {
                toolResults.push({
                  type: 'tool_result',
                  tool_use_id: tb.id,
                  content: INTERRUPTED_TOOL_RESULT,
                  is_error: true
                })
                // A call already on screen ends there too. One the registry
                // still runs reports its own tool.* end; the others never
                // reached it, so their pair is written here.
                if (startedToolIds.has(tb.id)) {
                  this.emitEvent({
                    type: 'tool_call_result',
                    payload: { name: tb.name, id: tb.id, result: { content: INTERRUPTED_TOOL_RESULT, isError: true } },
                    timestamp: Date.now()
                  })
                  if (!abandonedToolIds.has(tb.id)) {
                    this.emitSyntheticToolEvents(tb.name, tb.id, tb.input, { content: INTERRUPTED_TOOL_RESULT, isError: true })
                  }
                }
              }
            }
          }

          const toolResultsMsg: LLMMessage = {
            role: 'user',
            content: toolResults
          }
          this.session.addMessage(toolResultsMsg)

          // addMessage writes every entry through to the loop synchronously,
          // so the completed model step (assistant tool_use batch + results)
          // is already durable. This retry-flush re-attempts any insert that
          // failed (DB busy) — and it must run BEFORE the loop_clear /
          // forceCompact paths below wipe the table, so a retried row is
          // wiped with its peers instead of resurrected afterwards.
          this.session.flushToLoop()
          // The tool_result entries were shown one at a time as each tool
          // returned; they all live in the row that was just written. Hand the
          // renderer that row's seq now (metadata only — nothing on screen
          // changes) so a live transcript can still name a pagination cursor.
          this.emitToolResultSeq(toolResultsMsg, toolResults)

          // A tool call is activity, not proof of progress. Observe completed
          // batches only, after their results are durable, and never interrupt
          // terminal actions or fresh input with a stale recovery suggestion.
          if (this.config.autonomous && continueLoop && !needsLoopReset
            && !this._interruptRestart && !this._ownerStateTransitionRequested
            && this.getState() !== 'stopped' && this.pendingChats.length === 0
            && !this.session.hasPendingContextInjections()) {
            if (repetitionEpoch !== this.toolObservationEpoch) {
              repetitionMonitor.reset()
              repetitionEpoch = this.toolObservationEpoch
            }
            const repetition = repetitionMonitor.observe(toolUseBlocks, toolResults)
            if (repetition) {
              // Names/counts only: raw arguments and results may hold secrets.
              const names = repetition.toolNames.slice(0, 6).map(name => sliceWellFormed(name, 0, 80)).join(', ')
              this.addRuntimeNotice(
                `[System] Repeated tool pattern: a sequence of ${repetition.period} tool-call batch(es) ` +
                `has repeated ${repetition.repetitions} times with identical inputs and returned results (${names}). ` +
                'This does not by itself prove that no progress occurred. If this is intentional polling or replication, ' +
                'use an appropriate cadence and a clear condition for new evidence. Otherwise, reassess the latest instructions ' +
                'and results, then try a materially different approach or a discriminating check within the current scope. ' +
                'Do not repeat a completion report or change permissions just to escape this pattern.'
              )
              try {
                this.session.getWorkspace().insertLog('info', 'executor', 'tool_repetition_observed', null,
                  `Repeated ${repetition.period}-batch pattern (${repetition.repetitions} times)`, repetition)
              } catch { /* observability is never fatal */ }
            }
          } else {
            repetitionMonitor.reset()
          }

          // After tool results are committed, reset in-memory session if loop was cleared
          if (needsLoopReset) {
            const workspace = this.session.getWorkspace()

            if (needsCompaction && this.provider) {
              // Voluntary loop_compact: summarize, preserving the current turn
              // (last assistant tool_use batch + the user tool_results just
              // appended) so the agent continues from the same point. The agent
              // decided to compact AT this moment — those messages happened
              // after the decision, so they belong on the post-summary timeline.
              // forceCompact resets context dedup / warning tier internally.
              // preservedFirstMeta is the billing record of THIS call (the one
              // that produced the preserved batch) for the legacy re-append
              // path only; the context baseline is written separately from
              // the post-compaction estimate and never read from that row.
              this.emitEvent({
                type: 'context_injected',
                payload: { category: 'status', content: 'Compacting conversation history...' },
                timestamp: Date.now()
              })
              chatTokens = await this.forceCompact('voluntary loop_compact', {
                instructions: compactionInstructions,
                preserveCount: 2,
                preservedFirstMeta: {
                  model: llmMetadata.model,
                  tokens: loopTokensFromLlmMetadata(llmMetadata)
                }
              })
            } else {
              // Plain loop_clear (no compaction)
              this.session.flushToLoop()
              // Reset in the same tick as the clear commit — an await between
              // them lets a concurrent dispatch land in an inconsistent window.
              await workspace.clearLoop({ onCommitted: () => this.session.reset() })
              const chatData = workspace.readChat()
              if (chatData?.llmMessages) {
                this.session.restoreMessages(chatData.llmMessages)
              }
              // Recalculate token count from the cleared session so the context
              // warning doesn't re-fire with the stale pre-clear value, and
              // reset context dedup so context blocks are re-injected. The
              // wipe deleted the persisted baseline; write the fresh estimate
              // so reload / fleet gauge / next seed all see the post-clear size.
              this.resetContextState()
              chatTokens = this.estimateSessionRequestTokens()
              this.writeContextBaseline(chatTokens, true)
              // Parse proper display entries instead of sending empty uiLog;
              // the baseline rides along so the renderer resets its gauge
              // instead of showing the pre-clear percentage until the next call.
              const loopEntries = workspace.getLoop()
              const displayEntries = parseLoopToDisplay(loopEntries)
              this.emitEvent({
                type: 'chat_updated',
                payload: { uiLog: displayEntries, contextBaseline: chatTokens },
                timestamp: Date.now()
              })
            }
            console.log('[AgentExecutor] Session reset after loop clear/compact')
          }

          // Work: a call the model will see the result of. Not visible output,
          // and not in a response whose turn a call ended (sys_set_state, the
          // shell's `state`, a lambda): that is the tool result's endTurn above,
          // so this guard and end-of-turn handling use one definition.
          this.noteOwnerChatResponse(responseVisible, continueLoop && toolUseBlocks.some(b => !isVisibleToOwner(b)))
          // Owner answers to an ask open a fresh reply window, as a chat
          // delivered at the next step does.
          if (ownerAnswered) {
            this.noteOwnerInput()
            silenceNoticed = false
          }

          // A state change that would end an owner's chat turn with nothing said
          // gets one chance to reply first. 'off' is a deliberate stop.
          if (!continueLoop && !silenceNoticed && targetState !== 'off' && !needsLoopReset && this.noteSilentTurn()) {
            silenceNoticed = true
            continueLoop = true
          }

          // If a tool signalled end-of-turn, emit turn_complete and stop
          if (!continueLoop) {
            // Flush any remaining buffered deltas before signaling completion
            this.flushDeltaBuffer()
            this.emitEvent({
              type: 'turn_complete',
              payload: {
                content: response.content,
                ...(targetState ? { targetState } : {}),
                ...(assistantSeq !== undefined ? { seq: assistantSeq } : {})
              },
              timestamp: Date.now()
            })
          }
        } else {
          // No tool use — raw text response
          const textOnlyMsg: LLMMessage = { role: 'assistant', content: response.content }
          this.session.addMessage(
            textOnlyMsg,
            { model: llmMetadata.model, tokens: loopTokensFromLlmMetadata(llmMetadata) }
          )
          this.noteCallFingerprint(textOnlyMsg.seq, callFingerprint)
          // Write-through already persisted this step; retry-flush any failed
          // insert (see the tool-results flush above for rationale).
          this.session.flushToLoop()

          // Flush any remaining buffered deltas and close out the assistant turn
          // in the UI before continuing or stopping. Every assistant message must
          // be surfaced as a complete turn, regardless of mode.
          this.flushDeltaBuffer()
          this.emitEvent({
            type: 'turn_complete',
            payload: {
              content: response.content,
              // The row for the text/thinking blocks the renderer streamed into
              // place BEFORE it existed. No tool call closed this row, so this
              // is where those entries get their seq.
              ...(textOnlyMsg.seq !== undefined ? { seq: textOnlyMsg.seq } : {})
            },
            timestamp: Date.now()
          })

          this.noteOwnerChatResponse(responseVisible, false)

          // Interactive mode: text without tool calls ends the turn
          // Autonomous mode: text is logged, turn continues
          if (!this.config.autonomous) {
            // A thinking-only answer to an owner chat gets one chance to reply.
            if (!silenceNoticed && response.stop_reason !== 'max_tokens' && this.noteSilentTurn()) silenceNoticed = true
            else continueLoop = false
          } else if (!this._interruptRestart && !this._ownerStateTransitionRequested) {
            consecutiveTextOnly++

            // Circuit breaker: an autonomous agent answering continuation
            // nudges with prose instead of acting is stuck in a narration
            // loop. Force idle — triggers and timers will wake it again.
            if (consecutiveTextOnly >= 4) {
              try {
                this.session.getWorkspace().insertLog(
                  'warn', 'executor', 'narration_loop_break', null,
                  `Forced idle after ${consecutiveTextOnly} consecutive responses without tool calls`
                )
              } catch { /* non-fatal */ }
              continueLoop = false
            } else {
              // Queued owner chats are the next input (delivered at the top of
              // the loop); otherwise add a continuation message so the
              // conversation doesn't end with an assistant message (some
              // providers don't support assistant message prefill). After two
              // text-only responses, escalate the nudge.
              if (this.pendingChats.length > 0) {
                // A user message is fresh input — answering it in prose is
                // legitimate, so it resets the narration counter.
                consecutiveTextOnly = 0
              } else {
                const stateGuidance = this.idleReminderEnabled()
                  ? ' Use sys_set_state to yield only when consistent with your current instructions.'
                  : ''
                const nudge = consecutiveTextOnly >= 2
                  ? `[You have responded ${consecutiveTextOnly} times in a row without calling any tools. Do not reply with another status update. Reassess your latest instructions and use an available tool to make progress.${stateGuidance}]`
                  : `[Continue working autonomously according to your instructions. Use an available tool to advance the work.${stateGuidance}]`
                this.addRuntimeNotice(nudge)
              }
            }
          }
          // If autonomous, continue the loop - agent will think again
        }
      }
    } catch (error) {
      // A turn that threw did not finish, whatever state it settles in. A
      // nested recovery retry that throws fails its outer turn too; one that
      // succeeds sets the reply again.
      this.turnReply = null
      // A model call cut off by an interrupt, an owner state change or a
      // stop: what it already streamed is the model's output and is kept.
      const cutOff = this.inFlightOutput
      this.inFlightOutput = null
      if (cutOff && (this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped')) {
        this.interruptedOutputSeq = this.saveInterruptedOutput(cutOff)
      }
      // Intentional abort from user interrupt — not a real error
      if (this._interruptRestart) {
        // Fall through to finally block which handles the restart
      } else if (this._ownerStateTransitionRequested) {
        // Intentional abort from an owner-requested idle/hibernate transition.
        // The finally block records the boundary and applies the target state.
      } else if (this.getState() === 'stopped') {
        // Intentional shutdown via abort() — not a real error
      } else {
      const errorMsg = error instanceof Error ? error.message
        : (typeof error === 'string' ? error
        : (error && typeof error === 'object' && typeof (error as any).message === 'string'
          ? (error as any).message
          : String(error)))
      const errorDetails = buildErrorDetails(error, errorMsg)

      // A configured pre-LLM hook is a local structural boundary. Handle it
      // before auth classification and every provider-recovery branch: hook text
      // can contain "timeout", "api key", tool mismatch, or image terms, but
      // none of those describe a provider failure. Preserve the authoritative
      // session history, persist the local turn error, and use the established
      // bounded structural recovery path without provider/auth/image/tool
      // cleanup or provider-facing claims.
      if (error instanceof PreLlmHookError) {
        this.enterErrorState('turn_error')
        this.persistTurnError(errorMsg, error)
        try {
          this.session.getWorkspace().insertLog('error', 'executor', 'pre_llm_hook_error', null, errorMsg.slice(0, 300))
        } catch { /* observability is never fatal */ }
        const scheduled = this.scheduleProviderRecovery(dispatch, error, errorMsg, {
          fromErrorState: true,
          kind: 'turn_error',
        })
        if (!scheduled) {
          try {
            this.session.getWorkspace().insertLog(
              'error', 'executor', 'recovery_exhausted', null,
              `Structural recovery exhausted after ${this._recoveryAttempts} attempts — hook failure remains in error state: ${errorMsg.slice(0, 200)}`
            )
          } catch { /* observability is never fatal */ }
        }
        this.emitEvent({
          type: 'error',
          payload: { error: errorMsg, details: errorDetails },
          timestamp: Date.now()
        })
        // Never fall through: this local failure must not be classified as
        // provider auth/transient, trigger image stripping, or clean tool
        // blocks. A scheduled structural retry is the only recovery here.
        return
      } else if (isContextOverflow(error) && error.compactable !== false && !this._inOverflowRecovery && await this.compactAfterOverflow(errorMsg)) {
        // Interrupted or stopped while it compacted: the finally block ends the turn.
        if (this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped') return
        this._inOverflowRecovery = true
        try {
          // Lets the nested turn in without announcing idle: the turn goes on, and
          // clients send what waits for its end when they see one.
          this.state = 'idle'
          // History already contains the original trigger message — don't re-add it.
          await this.executeTurn(dispatch, { skipTriggerMessage: true, nested: true })
          return
        } finally {
          this._inOverflowRecovery = false
        }
      } else if (isAuthError(error, errorMsg)) {
        // Credentials became invalid mid-session (revoked key, depleted balance, etc.).
        // Surface a clear, actionable message and reset the validation flag so the
        // next turn will re-preflight (and re-surface the issue if it's still broken).
        const providerLabel = this.provider?.name || this.provider?.providerId || 'provider'
        this.providerValidated = false
        this.enterErrorState('auth')
        try { this.session.getWorkspace().insertLog('error', 'executor', 'provider_credentials_invalid', null, errorMsg.slice(0, 300)) } catch { /* non-fatal */ }
        const fixHint = authFixHint(this.provider)
        this.persistTurnError(`${providerLabel} provider isn't authenticated: ${errorMsg} — ${fixHint}`, error)
        this.emitEvent({
          type: 'error',
          payload: {
            error: `Your ${providerLabel} provider isn't authenticated. ` +
              `${fixHint}\n\nDetails: ${errorMsg}`,
            details: errorDetails
          },
          timestamp: Date.now()
        })
      } else if (isTransientProviderError(error, errorMsg)) {
        this.setState('idle')
        const scheduled = this.scheduleProviderRecovery(dispatch, error, errorMsg)
        // Severity tracks the outcome: warn while auto-recovery is handling it,
        // error once it gives up (or is disabled) and a human needs to look.
        try { this.session.getWorkspace().insertLog(scheduled ? 'warn' : 'error', 'executor', 'provider_error', null, errorMsg.slice(0, 300)) } catch { /* non-fatal */ }
        if (scheduled) {
          this.emitEvent({
            type: 'error',
            payload: {
              error: `Provider unavailable: ${errorMsg}\n\n` +
                `Auto-recovery: retry ${scheduled.attempt}/${scheduled.maxAttempts} in ~${Math.round(scheduled.delayMs / 1000)}s.`,
              details: errorDetails
            },
            timestamp: Date.now()
          })
        } else {
          const reason = (this.config.recovery?.auto_retry ?? RECOVERY_DEFAULTS.auto_retry)
            ? `Auto-recovery gave up after ${this._recoveryAttempts} retries.`
            : 'Auto-recovery is disabled (recovery.auto_retry).'
          // Leave a durable notice in history so the NEXT turn — whenever a
          // trigger wakes the agent — knows the trigger above went unprocessed
          // and how long ago the outage started. Without this the gap is
          // invisible to the model (same rationale as the crash-checkpoint
          // notice). Written once per outage: during a dead-provider stretch
          // every recurring trigger lands here, and one notice per failing
          // turn would flood the loop.
          if (!this._recoveryGaveUp) {
            this._recoveryGaveUp = true
            const outageStart = this._recoveryFirstFailureAt
            const giveUpNotice =
              `[Provider unavailable ("${sanitizeForNotice(errorMsg)}"). ${reason} ` +
              (outageStart !== null
                ? `Outage began ~${formatElapsed(Date.now() - outageStart)} ago (now ${formatTimestamp(Date.now())}). `
                : `Current time: ${formatTimestamp(Date.now())}. `) +
              `The trigger above was NOT processed — re-attempt unfinished work.]`
            this.addRuntimeNotice(giveUpNotice)
          }
          this.emitEvent({
            type: 'error',
            payload: {
              error: `Provider unavailable: ${errorMsg}\n\n${reason} Agent remains idle; triggers will retry on the next event.`,
              details: errorDetails
            },
            timestamp: Date.now()
          })
        }
      } else if (this._inImageRecovery) {
        // A second failure inside image-recovery retry. Don't brick the agent —
        // images are user content, not executor state, and the model should
        // get a chance to reason about the failure (e.g. switch to shell tools).
        this.setState('idle')
        try { this.session.getWorkspace().insertLog('warn', 'executor', 'image_recovery_followup_error', null, errorMsg.slice(0, 300)) } catch { /* non-fatal */ }
        this.addRuntimeNotice(
          `[System notice: Recovery retry also failed: "${errorMsg.slice(0, 500)}". Stopping automatic image-error recovery. Reason about what happened and try a different approach (e.g. inspect the file with shell or code tools rather than viewing it directly), or wait for new input.]`)
        this.emitEvent({
          type: 'error',
          payload: { error: `Image recovery follow-up error: ${errorMsg}`, details: errorDetails },
          timestamp: Date.now()
        })
      } else {
      // Check if this is a provider mismatch error (tool blocks incompatible)
      const isToolMismatch =
        errorMsg.includes('tool_use_id') ||
        errorMsg.includes('tool_result') ||
        errorMsg.includes("role 'tool' must be a response") ||
        errorMsg.includes('corresponding `tool_use` block') ||
        errorMsg.includes('Tool result is missing') ||
        errorMsg.includes('No tool call found')

      const hasImageBlocks = !isContextOverflow(error) && this.tryStripImageBlocksAndRetry(errorMsg)

      // Image errors are recoverable user-content issues; don't move into the
      // terminal `error` state. Tool-mismatch and unknown errors still brick.
      if (!hasImageBlocks || isToolMismatch) {
        this.enterErrorState(isToolMismatch ? 'tool_mismatch' : 'turn_error')
      }
      try { this.session.getWorkspace().insertLog(hasImageBlocks && !isToolMismatch ? 'warn' : 'error', 'executor', 'turn_error', null, errorMsg.slice(0, 300)) } catch { /* non-fatal */ }

      if (isToolMismatch) {
        // Auto-fix: strip tool blocks from history and retry once
        console.log('[AgentExecutor] Tool compatibility error detected - cleaning history and retrying')

        this.emitEvent({
          type: 'error',
          payload: {
            error: `⚠️ Provider compatibility issue detected. Automatically cleaning chat history and retrying...`
          },
          timestamp: Date.now()
        })

        try {
          // Retry any failed write-through inserts so the loop holds the
          // complete dirty history, then strip tool blocks from BOTH the loop table and the
          // session. Rewriting the loop is what makes the fix survive a
          // restart — the old writeChat() call here was a deprecated no-op,
          // so the rejected tool blocks came back on reload and re-broke the
          // provider. Context entries, model/token metadata, and timestamps
          // are preserved; entries left empty by the strip are dropped.
          this.session.flushToLoop()
          const workspace = this.session.getWorkspace()
          const cleanedEntries = workspace.getLoop()
            .map(e => ({
              ...e,
              content_json: e.content_json.filter(b => b.type !== 'tool_use' && b.type !== 'tool_result')
            }))
            .filter(e => e.content_json.length > 0)
          await workspace.replaceLoop(cleanedEntries.map(e => ({
            role: e.role,
            content: e.content_json,
            model: e.model,
            tokens: e.tokens,
            created_at: e.created_at,
            seq: e.seq,
            ord: e.ord
          })))
          this.session.restoreMessages(cleanedEntries.map(e => ({ role: e.role, content: e.content_json, created_at: e.created_at, seq: e.seq })))

          // Retry the turn with cleaned history. Must leave the 'error' state
          // first: executeTurn returns immediately for non-chat dispatches
          // while state === 'error', which silently no-ops the retry for
          // background triggers (inbox/cron/file_change) and bricks the agent.
          this.setState('idle')
          await this.executeTurn(dispatch, { skipTriggerMessage: true, nested: true })
          return
        } catch (retryError) {
          // If retry also fails, show both errors
          this.persistTurnError(`${errorMsg}\n\nRetry after history cleanup also failed: ${String(retryError)}`, error)
          this.emitEvent({
            type: 'error',
            payload: {
              error: `Failed to auto-fix provider compatibility issue.\n\nOriginal error: ${errorMsg}\n\nRetry error: ${String(retryError)}\n\nRun /compact to compact the conversation history.`,
              details: errorDetails
            },
            timestamp: Date.now()
          })
        }
      } else if (hasImageBlocks) {
        // Auto-fix: the provider choked on image content (corrupted file,
        // model lacks vision, image too large). Strip the offending images,
        // surface the error to the model as a user message, and retry so the
        // agent can reason about it and pick an alternative (e.g. shell tools).
        console.log('[AgentExecutor] Provider error with image blocks present - stripping images, surfacing to model, retrying')
        this._inImageRecovery = true

        this.emitEvent({
          type: 'error',
          payload: {
            error: `⚠️ Provider error with image content. Removing images and surfacing the error to the agent so it can reason about it...`
          },
          timestamp: Date.now()
        })

        try {
          // In-memory only: media blocks are never persisted to the loop
          // (addMessage strips them), so there is nothing to rewrite on disk.
          const cleanedMessages = this.stripImageBlocks(this.session.getMessages())
          this.session.restoreMessages(cleanedMessages)

          this.addRuntimeNotice(
            `[System notice: The previous assistant turn failed because the provider could not process image content: "${errorMsg.slice(0, 500)}". Image attachments have been removed from the conversation. The image may be corrupted, unsupported by this model, or oversized. Reason about what happened and try alternative approaches — for example, inspect the file with shell or code tools instead of viewing it directly.]`)

          // History already contains the original trigger message — don't re-add it.
          await this.executeTurn(dispatch, { skipTriggerMessage: true, nested: true })
          return
        } finally {
          this._inImageRecovery = false
        }
      } else {
        this.persistTurnError(errorMsg, error)
        this.emitEvent({
          type: 'error',
          payload: { error: errorMsg, details: errorDetails },
          timestamp: Date.now()
        })
      }

      // `error` used to be a dead end: the dispatcher drops every agent-scope
      // trigger except `chat`, so a background agent that broke at 03:00 sat
      // red until a human opened it. Arm the SAME bounded backoff transient
      // failures use — a structural turn error is very often an unclassified
      // upstream hiccup, and one retry costs far less than a dead agent.
      // Auth bricks never reach here (they returned in the isAuthError branch
      // above), and an inline auto-fix retry that already returned skips this.
      if (this.state === 'error' && this._errorReason !== 'auth') {
        const scheduled = this.scheduleProviderRecovery(dispatch, error, errorMsg, { fromErrorState: true })
        if (!scheduled) {
          try {
            this.session.getWorkspace().insertLog(
              'error', 'executor', 'recovery_exhausted', null,
              `Auto-recovery exhausted after ${this._recoveryAttempts} attempts — agent stays in error state. Last error: ${errorMsg.slice(0, 200)}`
            )
          } catch { /* non-fatal */ }
        }
      }
      } // end else (structural error path)
      } // end else (!_interruptRestart)
    } finally {
      // Interrupt restart: discard leftover deltas, persist session, restart with user's message
      if (this._interruptRestart) {
        // Discard any remaining buffered deltas from the aborted turn
        if (this.bufferTimer) { clearTimeout(this.bufferTimer); this.bufferTimer = null }
        this.deltaQueue.length = 0

        this.session.flushToLoop()
        this.interruptTurnCheckpoint(checkpointId, 'user_interrupt_restart')
        this._isMessageTriggered = false
        this.abortController = null
        this._interruptRestart = false
        this._ownerStateTransitionRequested = false
        this._ownerTransitionReason = null
        this._lastTargetState = null
        const restartPartialSeq = this.interruptedOutputSeq
        this.interruptedOutputSeq = undefined
        this.emitEvent({
          type: 'turn_complete',
          payload: { content: [], interrupted: true, ...(restartPartialSeq !== undefined ? { partial: true, seq: restartPartialSeq } : {}) },
          timestamp: Date.now()
        })
        // The cut-short request is in history and the replay answers it too:
        // its id completes with the replay (absorbed_turn_ids).
        if (!opts?.nested && dispatch.turnId) this.absorbedTurnIds.push(dispatch.turnId)
        if (!opts?.nested) this.runningTurnId = null
        this.setState('idle')
        this.replayQueuedChats()
        // eslint-disable-next-line no-unsafe-finally -- the catch above handles every error; this return only skips the normal cleanup below.
        return  // Skip normal cleanup
      }

      // An owner-requested lifecycle transition already resolved pending
      // interactions and aborted the call. Discard leftover deltas, record the
      // boundary in the loop, and let the normal target-state path below apply
      // idle or hibernate.
      const ownerTransitioned = this._ownerStateTransitionRequested
      if (this._ownerStateTransitionRequested) {
        this._ownerStateTransitionRequested = false
        if (this.bufferTimer) { clearTimeout(this.bufferTimer); this.bufferTimer = null }
        this.deltaQueue.length = 0
        const partialSeq = this.interruptedOutputSeq
        this.interruptedOutputSeq = undefined
        this.addRuntimeNotice(this._ownerTransitionReason === 'interrupt'
          ? TURN_INTERRUPTED_NOTICE
          : `[System] Turn ended by owner; state set to ${this._lastTargetState ?? 'idle'}.`)
        this._ownerTransitionReason = null
        this.emitEvent({
          type: 'turn_complete',
          // partial: the streamed text above was saved (row `seq`) as interrupted output.
          payload: { content: [], interrupted: true, ...(partialSeq !== undefined ? { partial: true, seq: partialSeq } : {}) },
          timestamp: Date.now()
        })
      }

      // Flush any remaining buffered deltas
      this.flushDeltaBuffer()

      // Retry-flush any loop entries whose write-through insert failed
      this.session.flushToLoop()
      // A turn that landed in error state failed structurally — record it as
      // 'failed', not 'completed', so the checkpoint doesn't misrepresent a
      // broken turn as a clean one. Turns cut off mid-flight by an owner state
      // transition or executor stop are 'interrupted' — they never completed.
      if (this.state === 'error') {
        this.failTurnCheckpoint(checkpointId, 'turn_error')
      } else if (ownerTransitioned) {
        this.interruptTurnCheckpoint(checkpointId, 'owner_state_transition')
      } else if (this.getState() === 'stopped') {
        this.interruptTurnCheckpoint(checkpointId, 'executor_stopped')
      } else if (this._recoveryTimer !== null) {
        // A provider-recovery retry is armed: the turn's work is NOT done.
        // Leave the checkpoint in_progress so a crash/reload during the
        // backoff window surfaces the load-time interrupted-turn notice
        // instead of silently dropping the pending retry. On the normal path
        // the retry turn overwrites this checkpoint when it begins.
      } else {
        this.completeTurnCheckpoint(checkpointId)
        if (!opts?.nested) this.announceFinishedTurn()
      }

      if (!opts?.nested) this.runningTurnId = null
      this._isMessageTriggered = false
      this.abortController = null

      // Only transition to idle and process pending triggers if the agent
      // wasn't explicitly stopped. abort() sets state to 'stopped' and
      // clears pendingTriggers; we must not override that here.
      if (this.getState() !== 'stopped') {
        if (this.state === 'error') {
          // Stay in error state so the UI reflects the failure. Queued
          // triggers stay queued and drain once the agent recovers (their
          // own entry check bounds them). Replay queued owner chats — a user
          // message is what pulls the agent out of error.
          this.replayQueuedChats()
        } else if (this._lastTargetState === 'off') {
          // Deferred sys_set_state('off') from a lambda or HIL approval that
          // arrived mid-turn. Honor it now: hard shutdown, drop everything.
          this.cancelScheduledRecovery('state_transition')
          this.pendingTriggers = []
          this.discardQueuedChats('off')
          this._lastTargetState = null
          this.setState('stopped')
          this.emitEvent({
            type: 'state_changed',
            payload: { state: 'off' },
            timestamp: Date.now()
          })
        } else if (this._lastTargetState && this._lastTargetState !== 'off') {
          // Apply the requested display state. TriggerEvaluator owns which
          // future events can wake it. Ordinary idle remains fully armed, so
          // work already queued behind the interrupted turn drains normally;
          // hibernate deliberately drops that backlog and waits for an
          // eligible new wake.
          const targetState = this._lastTargetState
          this.state = 'idle'
          if (targetState !== 'idle') {
            // Hibernate/suspend deliberately drops the queued backlog —
            // including any armed provider-recovery retry, which would
            // otherwise wake the agent out of the requested state.
            this.cancelScheduledRecovery('hibernate')
            const dropped = this.pendingTriggers.length
            this.pendingTriggers = []
            if (dropped > 0) this.emitRuntimeEvent('trigger.dropped', { reason: 'hibernate', dropped })
          }
          this.emitEvent({
            type: 'state_changed',
            payload: { state: targetState },
            timestamp: Date.now()
          })
          this._lastTargetState = null
          // Owner chats are never part of the dropped backlog: they run next.
          if (!this.replayQueuedChats() && targetState === 'idle') this.drainPendingTriggers()
        } else if (this.pendingChats.length > 0) {
          // Unconsumed chats get priority — they run as the next turn
          this.setState('idle')
          this.replayQueuedChats()
        } else {
          this.setState('idle')

          // Process the next queued trigger.
          this.drainPendingTriggers()
        }
      }
    }
  }

  /**
   * Reconcile a durable in-progress checkpoint left behind by a process crash,
   * app reload, or hard shutdown. This first slice is recovery-only: it never
   * replays the trigger because duplicate timers/lambdas/tool effects are unsafe
   * without idempotency metadata. It records the boundary in the loop so the next
   * provider context is structurally valid and explainable.
   */
  /** This executor's checkpoint meta key — see TURN_CHECKPOINT_META_KEY. */
  private turnCheckpointKey(): string {
    const loop = this.session.getWorkspace().getLoopName()
    return !loop || loop === MAIN_LOOP
      ? TURN_CHECKPOINT_META_KEY
      : `${TURN_CHECKPOINT_META_KEY}:${loop}`
  }

  recoverStaleTurnCheckpoint(): TurnCheckpointRecord | null {
    const workspace = this.session.getWorkspace()
    const raw = workspace.getMeta(this.turnCheckpointKey())
    if (!raw) return null

    const now = Date.now()

    let checkpoint: TurnCheckpointRecord
    try {
      checkpoint = JSON.parse(raw) as TurnCheckpointRecord
    } catch {
      // A notice would make an otherwise cold session look hydrated.
      this.restoreSessionFromLoop()
      workspace.setMeta(this.turnCheckpointKey(), JSON.stringify({
        id: nanoid(10),
        status: 'interrupted',
        started_at: now,
        updated_at: now,
        event_type: 'unknown',
        scope: 'unknown',
        replay: 'not_replayed',
        reason: 'malformed_checkpoint',
      } satisfies TurnCheckpointRecord), 'readonly')
      workspace.insertLog(
        'warn',
        'executor',
        'turn_checkpoint_malformed',
        null,
        'Prior turn checkpoint was unreadable; marked interrupted and not replayed',
      )
      // Same reasoning as the stale branch below: a recovery the model cannot
      // see is a recovery it cannot reason about. The corrupt record carries no
      // timing, so this notice states only what is actually known.
      this.addRuntimeNotice(
        '[System notice: the runtime could not read the previous turn checkpoint (the record was corrupt), ' +
        `so how long ago that turn ran is unknown. The current time is ${formatTimestamp(now)}. ` +
        'The runtime marked it interrupted and did NOT replay the trigger automatically, to avoid duplicate timer/tool/side effects. ' +
        'Treat any work from before this point as unverified, and decide whether to redo it.]')
      this.emitRuntimeEvent('loop.recovered', { reason: 'malformed_checkpoint' })
      return null
    }

    if (checkpoint.status !== 'in_progress') return null

    // Restore before appending the recovery notice, as for a corrupt record.
    this.restoreSessionFromLoop()
    const recovered: TurnCheckpointRecord = {
      ...checkpoint,
      status: 'interrupted',
      updated_at: now,
      completed_at: now,
      replay: 'not_replayed',
      reason: 'stale_checkpoint_recovered_on_load',
    }

    // The interrupted turn began at started_at and last made progress at
    // updated_at; the gap between then and now is how long the agent was gone.
    const offlineMs = typeof checkpoint.started_at === 'number' ? now - checkpoint.started_at : NaN
    const elapsed = formatElapsed(offlineMs)

    workspace.setMeta(this.turnCheckpointKey(), JSON.stringify(recovered), 'readonly')
    workspace.insertLog(
      'warn',
      'executor',
      'turn_checkpoint_recovered',
      checkpoint.event_type,
      `Recovered interrupted ${checkpoint.scope} turn ${checkpoint.id} after ${elapsed}; trigger was not replayed`,
      recovered,
    )
    // Inject as real conversation history (not an audit-only context entry, which
    // restoreMessages strips) so the recovered agent actually sees that its prior
    // turn was cut off and can decide how to proceed.
    this.addRuntimeNotice(
      `[System notice: the previous ${checkpoint.scope} turn ${checkpoint.id} (${checkpoint.event_type}) was interrupted before clean completion — likely a crash, reload, or hard shutdown. ` +
      `That turn started at ${formatTimestamp(checkpoint.started_at)} and last made progress at ${formatTimestamp(checkpoint.updated_at)}; it is now ${formatTimestamp(now)}, so about ${elapsed} has passed since it began. ` +
      'The runtime marked it interrupted and did NOT replay the trigger automatically, to avoid duplicate timer/tool/side effects. ' +
      'If that turn had unfinished work, decide whether to resume it — and account for the elapsed time before acting on anything time-sensitive.]')
    if (this.getState() !== 'stopped') this.setState('idle')
    this.emitRuntimeEvent('loop.recovered', { reason: 'stale_checkpoint' })
    return recovered
  }

  /**
   * Reconcile `adf_tasks` rows a crash left in a non-terminal state.
   *
   * Runs at load, BEFORE any turn of this session, so every row it sees
   * predates this process — nothing legitimately in flight can be swept.
   *
   * Status choice (the enum has no `interrupted`):
   *  - `running` -> `failed`, because the tool may have produced side effects
   *    before the process died; the error text says the outcome is unknown.
   *  - executor-managed `pending_approval` -> `cancelled`, NOT `denied`: no
   *    human ever decided, and `denied` would falsely record a rejection.
   * Non-executor-managed `pending_approval` rows are left alone — those are
   * owned by lambdas/UI and can still be resolved after a restart.
   *
   * Each swept HIL row also emits `hil.resolved`, closing the one-resolve-per-
   * `hil.requested` guarantee for approvals whose request was emitted by the
   * dead process.
   */
  reconcileOrphanedTasks(): { running: number; awaitingApproval: number; reopened: number } {
    const workspace = this.session.getWorkspace()
    const counts = { running: 0, awaitingApproval: 0, reopened: 0 }
    try {
      for (const task of workspace.getTasksByStatus('running')) {
        // Still tracked: a run from before a restart in this process, aborted
        // and not returned yet. It writes its own row when it returns.
        if (workspace.hasTaskRun(task.id)) continue
        workspace.updateTaskStatus(
          task.id, 'failed', undefined,
          'Orphaned: the runtime restarted before this task reported. Outcome unknown.',
        )
        workspace.insertLog(
          'warn', 'executor', 'task_orphaned', task.tool,
          `Task ${task.id} (${task.tool}) was still running at load; marked failed with unknown outcome`,
        )
        counts.running++
      }
      const awaiting = workspace.getTasksByStatus('pending_approval').filter(t => t.executor_managed)
      const handedOut = awaiting.length > 0 ? this.taskIdsHandedToLoop(awaiting.map(t => t.id)) : new Set<string>()
      for (const task of awaiting) {
        // A task-backed approval (`_async` on a restricted tool, or a task's
        // protection override): the agent already holds its task_id and is
        // not waiting in a turn, so the restart orphans nothing. Re-register
        // it; the owner's decision runs or denies the task as it would have.
        if (handedOut.has(task.id)) {
          this.reopenTaskApproval(task)
          counts.reopened++
          continue
        }
        // A blocking approval: the turn that waited on it died with the process.
        workspace.updateTaskStatus(
          task.id, 'cancelled', undefined,
          'Orphaned: the runtime restarted before this approval was resolved.',
        )
        workspace.insertLog(
          'warn', 'executor', 'task_orphaned', task.tool,
          `Approval task ${task.id} (${task.tool}) was awaiting a decision at load; cancelled — nobody was left waiting on it`,
        )
        this.emitRuntimeEvent('hil.resolved', {
          request_id: task.id,
          task_id: task.id,
          approved: false,
          orphaned: true,
        })
        counts.awaitingApproval++
      }
      if (counts.running + counts.awaitingApproval > 0) {
        this.emitRuntimeEvent('loop.recovered', {
          reason: 'orphaned_tasks',
          running: counts.running,
          awaiting_approval: counts.awaitingApproval,
        })
      }
    } catch { /* reconciliation is diagnostic — never block agent load */ }
    return counts
  }

  /**
   * Which of `taskIds` the agent was handed in a tool result: an `_async` call
   * returns `{"task_id": ..., "status": ...}` as its result in the same turn.
   * A blocking approval writes no tool result until it is decided, so an
   * undecided one never appears here.
   */
  private taskIdsHandedToLoop(taskIds: string[]): Set<string> {
    const found = new Set<string>()
    const needles = taskIds.map(id => [id, `"task_id":"${id}"`] as const)
    for (const entry of this.session.getWorkspace().getLoop()) {
      for (const block of entry.content_json) {
        if (block.type !== 'tool_result') continue
        const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')
        for (const [id, needle] of needles) if (text.includes(needle)) found.add(id)
      }
      if (found.size === taskIds.length) break
    }
    return found
  }

  /** Re-register a task-backed approval found at load (see reconcileOrphanedTasks). */
  private reopenTaskApproval(task: import('../../shared/types/adf-v02.types').TaskEntry): void {
    const workspace = this.session.getWorkspace()
    let input: Record<string, unknown> = {}
    try { input = JSON.parse(task.args) as Record<string, unknown> } catch { /* keep {} */ }
    const protection = task.approval_meta?.reason === 'protection'
    // A restricted call is asked about as it would run now, not as before the restart.
    const question = protection ? undefined : this.restrictedQuestion(task.tool, input)
    const meta = question?.meta ?? this.buildApprovalMeta(task.tool, task.approval_meta?.protection as ProtectionDenial | undefined)
    if (question) workspace.setTaskApprovalMeta(task.id, storedApprovalMeta(meta))
    this.besideTurnHilTasks.add(task.id)
    this.trackPendingHilTask(task.id, {
      resolve: (r) => {
        this.endTaskApproval(task.id)
        if (r.approved) {
          const finalInput = (r.modifiedArgs ?? input) as Record<string, unknown>
          this.executeAsyncTool(task.id, task.tool, protection ? withProtectionOverride(finalInput, meta.protection) : finalInput, undefined, { approved: question?.approved(finalInput) })
        } else {
          const fb = r.feedback?.trim() || 'Rejected'
          if (meta.protection) noteRefusal(this.config.id, task.tool, meta.protection, input, r.ownerText)
          workspace.updateTaskStatus(task.id, 'denied', undefined, fb)
          this.onTaskCompleted?.(task.id, task.tool, 'denied', undefined, fb)
        }
      },
      name: task.tool,
      input,
      meta,
    })
    // Show the open approval (setState turns idle into awaiting_approval);
    // never touch any other state the agent loaded in.
    if (this.state === 'idle') this.setState('idle')
    workspace.insertLog(
      'info', 'executor', 'task_approval_reopened', task.tool,
      `Approval task ${task.id} (${task.tool}) was awaiting a decision at load; reopened — the agent holds its task id`,
    )
    this.emitRuntimeEvent('hil.requested', {
      request_id: task.id, task_id: task.id, tool: task.tool,
      reason: meta.reason, input: shownInput(input),
      ...approvalEventFields(meta),
    })
  }

  private beginTurnCheckpoint(
    id: string,
    dispatch: AdfEventDispatch | AdfBatchDispatch,
    eventType: string | undefined,
    scope: string | undefined,
  ): void {
    const now = Date.now()
    const checkpoint: TurnCheckpointRecord = {
      id,
      status: 'in_progress',
      started_at: now,
      updated_at: now,
      event_type: eventType ?? 'unknown',
      scope: scope ?? ('scope' in dispatch ? dispatch.scope : 'unknown'),
      replay: 'not_attempted',
    }
    this.session.getWorkspace().setMeta(this.turnCheckpointKey(), JSON.stringify(checkpoint), 'readonly')
  }

  private completeTurnCheckpoint(id: string): void {
    this.finishTurnCheckpoint(id, 'completed')
  }

  private interruptTurnCheckpoint(id: string, reason: string): void {
    this.finishTurnCheckpoint(id, 'interrupted', reason)
  }

  private failTurnCheckpoint(id: string, reason: string): void {
    this.finishTurnCheckpoint(id, 'failed', reason)
  }

  private finishTurnCheckpoint(id: string, status: 'completed' | 'interrupted' | 'failed', reason?: string): void {
    const workspace = this.session.getWorkspace()
    const raw = workspace.getMeta(this.turnCheckpointKey())
    if (!raw) return

    let existing: Partial<TurnCheckpointRecord> = {}
    try { existing = JSON.parse(raw) as Partial<TurnCheckpointRecord> } catch { /* overwrite malformed checkpoint */ }
    if (existing.id && existing.id !== id) return

    const now = Date.now()
    const checkpoint: TurnCheckpointRecord = {
      id,
      status,
      started_at: typeof existing.started_at === 'number' ? existing.started_at : now,
      updated_at: now,
      completed_at: now,
      event_type: typeof existing.event_type === 'string' ? existing.event_type : 'unknown',
      scope: typeof existing.scope === 'string' ? existing.scope : 'unknown',
      replay: status === 'completed' ? 'not_attempted' : 'not_replayed',
      ...(reason ? { reason } : {}),
    }
    workspace.setMeta(this.turnCheckpointKey(), JSON.stringify(checkpoint), 'readonly')
  }

  /**
   * Queue a dispatch for later execution, deduplicating trigger types where
   * only the latest matters: one inbox trigger, and one file_change trigger
   * with the newest change of each path.
   * Shared by the busy-state queue path.
   */
  private queuePendingTrigger(dispatch: AdfEventDispatch | AdfBatchDispatch, eventType: string | undefined): void {
    if (eventType === 'file_change') {
      // Merged at the place of the entry that waits already, so a later change
      // never delays an earlier one.
      for (const [i, queued] of this.pendingTriggers.entries()) {
        const merged = mergeFileChanges(queued, dispatch)
        if (!merged) continue
        this.pendingTriggers[i] = merged.dispatch
        this.reportSuperseded(eventType, merged.lost)
        return
      }
    } else if (eventType === 'inbox') {
      // Owner messages are content-bearing (inlined verbatim into the turn) —
      // they must never be evicted by the latest-wins inbox dedup, and their
      // own arrival must not evict a queued agent-traffic trigger either.
      if (!isOwnerInboxDispatch(dispatch)) {
        const before = this.pendingTriggers.length
        this.pendingTriggers = this.pendingTriggers.filter(t => {
          const tt = 'event' in t ? t.event.type : t.events[0]?.type
          return tt !== eventType || isOwnerInboxDispatch(t)
        })
        this.reportSuperseded(eventType, before - this.pendingTriggers.length)
      }
    }
    this.pendingTriggers.push(dispatch)
  }

  private reportSuperseded(eventType: string, evicted: number): void {
    for (let i = 0; i < evicted; i++) {
      this.emitRuntimeEvent('trigger.dropped', { trigger_type: eventType, reason: 'superseded' })
    }
  }

  /**
   * Run the next queued trigger — uses process.nextTick so it runs before
   * macrotasks like HTTP handlers (e.g. a chat from the user).
   * Skips stale inbox notifications where all messages were already handled.
   */
  private drainPendingTriggers(): void {
    while (this.pendingTriggers.length > 0) {
      const next = this.pendingTriggers.shift()!
      const nextType = 'event' in next ? next.event.type : next.events[0]?.type
      if (nextType === 'inbox' && next.scope === 'agent') {
        const unread = this.session.getWorkspace().getUnreadCount()
        if (unread === 0) continue // Stale — inbox already handled
      }
      this.scheduleReentrantTurn(next)
      break
    }
  }

  /**
   * Write a failed turn into the loop so it survives a file switch / reload.
   *
   * The `error` event this accompanies lives only in renderer memory: a loop
   * that failed while no client had its file open rehydrated as a bare
   * trigger with no response — a silent no-op where the owner saw an error
   * bubble for their own messages. The row is read back as an `error` display
   * entry (loop-parser TURN_ERROR_MARKER) and is model-visible like any other
   * user-role notice, so the next turn knows the previous one never completed.
   * The error's status and body ride along (`persistedErrorDetails`), so the
   * inspector still has them after a reload.
   */
  private persistTurnError(errorMsg: string, error?: unknown): void {
    try {
      this.session.addMessage({
        role: 'user',
        content: [{ type: 'text', text: formatTurnErrorRow(errorMsg.slice(0, 2000), persistedErrorDetails(error)) }]
      })
      this.session.flushToLoop()
    } catch { /* non-fatal: the live event still fires */ }
  }

  /**
   * Arm a backoff retry of `dispatch` after a transient provider error.
   * Returns the schedule, or null when auto-recovery is disabled or attempts
   * are exhausted. The timer outlives the turn's finally block (the executor
   * sits in 'idle'); the fire-time guard skips the retry if other work claimed
   * the executor in the meantime — that work resumes from the same history.
   */
  private scheduleProviderRecovery(
    dispatch: AdfEventDispatch | AdfBatchDispatch,
    error: unknown,
    errorMsg: string,
    opts?: { fromErrorState?: boolean; kind?: 'provider' | 'turn_error' },
  ): { attempt: number; maxAttempts: number; delayMs: number } | null {
    const recovery = this.config.recovery
    if ((recovery?.auto_retry ?? RECOVERY_DEFAULTS.auto_retry) === false) return null
    const maxAttempts = recovery?.max_attempts ?? RECOVERY_DEFAULTS.max_attempts
    if (this._recoveryAttempts >= maxAttempts) return null
    const recoveryKind = opts?.kind ?? 'provider'
    const isStructuralRecovery = recoveryKind === 'turn_error'

    if (this._recoveryAttempts === 0) this._recoveryFirstFailureAt = Date.now()
    const attempt = ++this._recoveryAttempts
    // Anchor the post-cap cooldown at the moment the attempt is COUNTED, so an
    // armed retry that never fires (superseded, cancelled) still starts the
    // clock — otherwise a capped-out agent whose retries were all superseded
    // would have a null anchor and never cool down.
    this._lastRecoveryAttemptAt = Date.now()
    // The budget changed: an agent in error re-publishes what the gate reads.
    this.publishRecoveryFact()
    const base = recovery?.base_delay_ms ?? RECOVERY_DEFAULTS.base_delay_ms
    const cap = recovery?.max_delay_ms ?? RECOVERY_DEFAULTS.max_delay_ms
    const backoff = Math.min(base * 2 ** (attempt - 1), cap)
    const jittered = Math.round(backoff * (0.8 + Math.random() * 0.4))
    // Honor a provider-requested Retry-After when it asks for MORE than our
    // backoff, still bounded by the configured ceiling. Retrying before the
    // provider asked burns the attempt, so a request above the ceiling is
    // logged — the user's ceiling deliberately wins, but visibly.
    const requested = retryAfterMs(error)
    const delayMs = requested !== null ? Math.min(Math.max(jittered, requested), cap) : jittered
    if (requested !== null && requested > cap) {
      try {
        this.session.getWorkspace().insertLog('warn', 'executor', 'retry_after_capped', null,
          `Provider asked to wait ${Math.round(requested / 1000)}s; capped to recovery.max_delay_ms (${Math.round(cap / 1000)}s)`)
      } catch { /* non-fatal */ }
    }

    this.cancelScheduledRecovery(null)
    const fire = (): void => {
      this._recoveryTimer = null
      // Config may have changed while the timer was armed — honor a live
      // disable instead of running one stray retry.
      if (this.config.recovery?.auto_retry === false) {
        this.emitRuntimeEvent('provider.retry_cancelled', { reason: 'disabled' })
        return
      }
      // Recovery out of a NON-auth `error` state is the one case where a
      // non-idle executor still retries: the whole point is to climb out.
      // Re-checked at fire time, so an auth failure landing during the backoff
      // (which rewrites _errorReason) cancels the retry as before.
      const recoveringFromError = opts?.fromErrorState === true
        && this.state === 'error'
        && this._errorReason !== null
        && this._errorReason !== 'auth'
      // Not idle: an auth error landed during the backoff (error state) or the
      // executor is being torn down. The retry is dead — say so.
      if (this.state !== 'idle' && !recoveringFromError) {
        this.emitRuntimeEvent('provider.retry_cancelled', { reason: 'agent_state' })
        return
      }
      // A turn slot is held. A fresh agent-scope turn would have cancelled this
      // timer at entry, so the holder is a system-scope (lambda) turn that never
      // touches recovery state — re-probe shortly instead of silently dropping
      // the retry (lambda-heavy agents can hold the slot for long stretches).
      if (this.activeTurnCount > 0) {
        this._recoveryTimer = setTimeout(fire, 5_000)
        return
      }
      // Leave `error` through the normal path so RuntimeService and
      // the UI see the agent go live again instead of silently running a turn
      // while the fleet view still shows it red.
      if (recoveringFromError) this.setState('idle')
      const retryEvent = isStructuralRecovery ? 'turn_error_retry_started' : 'provider_retry'
      try { this.session.getWorkspace().insertLog('info', 'executor', retryEvent, null, `${isStructuralRecovery ? 'Structural' : 'Provider'} recovery retry ${attempt}/${maxAttempts}`) } catch { /* non-fatal */ }
      // Keep the established provider.retry transport envelope for consumers;
      // `kind` makes local structural retries distinguishable without adding a
      // new public event family.
      this.emitRuntimeEvent('provider.retry_started', {
        attempt, max_attempts: maxAttempts, kind: recoveryKind,
      })
      const elapsed = this._recoveryFirstFailureAt !== null
        ? formatElapsed(Date.now() - this._recoveryFirstFailureAt)
        : 'an unknown time'
      const recoveryNotice = isStructuralRecovery
        ? `[Turn error ("${sanitizeForNotice(errorMsg)}") — structural recovery retry ${attempt}/${maxAttempts}, ` +
          `~${elapsed} since the first failure (now ${formatTimestamp(Date.now())}). Retry the unfinished turn.]`
        : `[Provider error ("${sanitizeForNotice(errorMsg)}") — auto-recovery retry ${attempt}/${maxAttempts}, ` +
          `~${elapsed} since the first failure (now ${formatTimestamp(Date.now())}). ` +
          `Account for the delay if anything is time-sensitive.]`
      this.scheduleReentrantTurn(dispatch, { skipTriggerMessage: true, isRecoveryRetry: true, recoveryNotice })
    }
    this._recoveryTimer = setTimeout(fire, delayMs)

    const scheduledEvent = isStructuralRecovery ? 'turn_error_retry_scheduled' : 'provider_retry_scheduled'
    try {
      this.session.getWorkspace().insertLog('warn', 'executor', scheduledEvent, null,
        `${isStructuralRecovery ? 'Structural' : 'Provider'} recovery retry ${attempt}/${maxAttempts} in ${Math.round(delayMs / 1000)}s`)
    } catch { /* non-fatal */ }
    // Preserve the established transport event name while labelling the local
    // recovery kind for consumers that need to distinguish it from provider
    // failures.
    this.emitRuntimeEvent('provider.retry_scheduled', {
      attempt, max_attempts: maxAttempts, delay_ms: delayMs, next_retry_at: Date.now() + delayMs,
      kind: recoveryKind,
    })
    return { attempt, maxAttempts, delayMs }
  }

  /** Disarm a pending provider-recovery retry. Pass a reason to surface the
   *  cancellation on the umbilical; null cancels silently (internal re-arm). */
  private cancelScheduledRecovery(reason: string | null): void {
    if (!this._recoveryTimer) return
    clearTimeout(this._recoveryTimer)
    this._recoveryTimer = null
    if (reason) this.emitRuntimeEvent('provider.retry_cancelled', { reason })
  }

  /**
   * Return a transformed normal-turn request when this stream is selected.
   * `preLlmHookApplies` also validates a present config, so malformed hook
   * configuration fails closed instead of becoming a silently unhooked call.
   */
  private transformPreLlmRequest(
    request: PreLlmHookRequest,
    signal?: AbortSignal,
  ): Promise<PreLlmHookRequest> | null {
    const loopName = this.session.getWorkspace().getLoopName()
    if (!preLlmHookApplies(this.config, loopName)) return null
    if (!this.preLlmHookRunner) {
      return Promise.reject(new PreLlmHookError('runtime has no code-execution bridge for this configured hook'))
    }
    return this.preLlmHookRunner.transform(this.config, request, signal).then(transformed => {
      const limited = this.networks.paramsRefusal(this.config.id, this.config, { provider_params: transformed.options.providerParams })
      if (limited) throw new PreLlmHookError(limited)
      return transformed
    })
  }

  private async createMessageWithLlmCall(
    source: LlmCallEventData['source'],
    options: CreateMessageOptions,
    extra?: Pick<LlmCallEventData, 'turn_id'>,
    provider: LLMProvider | null = this.provider,
  ) {
    if (!provider) throw new Error('Provider unavailable')
    try {
      const result = await callLlmWithMetadata(provider, {
        ...options,
        messages: withoutRefusedMedia(options.messages, block => this.networks.mediaRefusal(this.config.id, block)),
      })
      const eventData = toLlmCallEventData(result.metadata, source, extra)
      this.onLlmCall?.(eventData)
      this.emitLlmCallEvent(eventData)
      return result
    } catch (error) {
      const metadata = getAttachedLlmCallMetadata(error)
      if (metadata) {
        const eventData = toLlmCallEventData(metadata, source, extra)
        this.onLlmCall?.(eventData)
        this.emitLlmCallEvent(eventData)
      }
      throw error
    }
  }

  private emitLlmCallEvent(data: LlmCallEventData): void {
    const { source, ...rest } = data
    emitUmbilicalEvent({
      event_type: data.stop_reason === 'error' ? 'llm.failed' : 'llm.completed',
      agentId: this.config.id, loop: this.umbilicalLoop(),
      payload: { ...rest, call_source: source },
    })
  }

  /**
   * Check if a tool name matches any on_tool_call trigger filter.
   * Used for observational notification after tool execution.
   */
  private matchesToolCallTrigger(toolName: string): boolean {
    const cfg = this.config.triggers?.on_tool_call
    if (!cfg?.enabled) return false
    const targets = cfg.targets ?? []
    for (const target of targets) {
      if (!target.filter?.tools) continue
      for (const pattern of target.filter.tools) {
        if (this.toolTriggerPattern(pattern).test(toolName)) return true
      }
    }
    return false
  }

  /** Compiled `on_tool_call` glob, memoized — this runs up to three times per
   *  tool call and the pattern set is tiny and settings-static. */
  private toolTriggerPattern(pattern: string): RegExp {
    let regex = this.toolTriggerPatterns.get(pattern)
    if (!regex) {
      regex = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$')
      this.toolTriggerPatterns.set(pattern, regex)
    }
    return regex
  }

  /**
   * Execute a tool asynchronously (fire-and-forget) as task `taskId`: runs the
   * tool in the background through runTask, which settles the task.
   */
  private executeAsyncTool(
    taskId: string,
    toolName: string,
    input: unknown,
    toolUseId?: string,
    options?: { suppressStarted?: boolean; approved?: ApprovalSubject }
  ): void {
    const workspace = this.session.getWorkspace()
    runTask(workspace, taskId, toolName, (...a) => this.onTaskCompleted?.(...a), async (signal) => {
      const preWriteContent = this.snapshotBeforeWrite(toolName, input)
      // Thread explicit provenance: this runs OUTSIDE any withSource scope
      // (resumed from an approval callback), so the registry stamps agentId +
      // the tool_use id from here. suppressStarted avoids a second tool.started
      // when the enqueue site already emitted one (async-restricted path).
      const rawResult = await this.toolRegistry.executeTool(toolName, input, workspace, {
        agentId: this.config.id,
        ...(toolUseId ? { toolUseId } : {}),
        ...(options?.suppressStarted ? { suppressStarted: true } : {}),
        signal,
        taskId,
        approved: options?.approved,
      })

      // Protection denial → convert the task to a pending override approval
      // instead of failing. Non-blocking: the loop already returned the task
      // reference; approval re-runs the call with a one-time bypass.
      if (rawResult.isError && rawResult.protection) {
        const { protection } = rawResult
        if (isRefused(this.config.id, toolName, protection, input)) return { content: `${rawResult.content} ${ALREADY_REFUSED}`, isError: true }
        const meta = this.buildApprovalMeta(toolName, rawResult.protection)
        const asked = stripInternalToolFlags(input)
        // Asked again after an approval, which may have edited the arguments.
        if ((input as Record<string, unknown> | undefined)?._protection_override) workspace.updateTaskArgs(taskId, JSON.stringify(asked))
        // The row now asks for a protection override, not the original
        // restricted-tool approval: rewrite its durable metadata (and require
        // authorized resolvers) BEFORE it becomes pending again, so readers
        // of the row (on_task_create/remote-approval lambdas, the tasks
        // panel) never see a protection override labelled 'restricted'.
        workspace.setTaskApprovalMeta(taskId, storedApprovalMeta(meta))
        workspace.setTaskRequiresAuthorization(taskId, true)
        workspace.updateTaskStatus(taskId, 'pending_approval')
        workspace.setTaskExecutorManaged(taskId, true)
        this.besideTurnHilTasks.add(taskId)
        this.trackPendingHilTask(taskId, {
          resolve: (r) => {
            this.endTaskApproval(taskId)
            if (r.approved) {
              const finalInput = withProtectionOverride(r.modifiedArgs ?? asked, rawResult.protection)
              // Re-run with a one-time bypass. Keep the tool_use id so the
              // authoritative tool.completed still correlates; the re-run
              // emits its own tool.started (the denied attempt already paired).
              this.executeAsyncTool(taskId, toolName, finalInput, toolUseId)
            } else {
              const fb = r.feedback?.trim() || 'Rejected'
              noteRefusal(this.config.id, toolName, protection, input, r.ownerText)
              workspace.updateTaskStatus(taskId, 'denied', undefined, fb)
              this.onTaskCompleted?.(taskId, toolName, 'denied', undefined, fb)
            }
          },
          name: toolName,
          input: asked,
          meta,
        })
        this.emitEvent({
          type: 'tool_approval_request',
          payload: { requestId: taskId, taskId, name: toolName, input: shownInput(asked), ...meta },
          timestamp: Date.now()
        })
        this.emitRuntimeEvent('hil.requested', {
          request_id: taskId, task_id: taskId, tool: toolName,
          reason: meta.reason, input: shownInput(input),
          ...approvalEventFields(meta),
        })
        return null
      }

      const { result } = this.shapeToolResult(toolName, rawResult)
      this.emitToolResultEffects(toolName, input, result, preWriteContent)
      return result
    }).catch(err => {
      console.error(`[AgentExecutor] Async tool ${toolName} (task ${taskId}) unhandled error:`, err)
    })
  }

  abort(): void {
    // Kill the in-flight LLM request and all pending state FIRST —
    // data flushing is best-effort and must never prevent shutdown.
    this._interruptRestart = false
    this._ownerStateTransitionRequested = false
    this._ownerTransitionReason = null
    this.abortController?.abort()
    this.appCalls.abort()
    this.appCalls = new AbortController()
    this.provider?.endConversation?.(this.promptCacheKey())
    this.cancelScheduledRecovery('abort')
    this._recoveryAttempts = 0
    this._lastRecoveryAttemptAt = null
    this.pendingTriggers = []
    this.discardQueuedChats('stopped')
    // Queued system dispatches never survive teardown — waking them here would
    // resurrect work the agent was stopped in the middle of.
    this.systemDispatchQueue.clear()
    this.drainPendingHilTasks()
    this.drainPendingAsks()
    if (this.pendingSuspend) {
      this.pendingSuspend.resolve(false)
      this.pendingSuspend = null
    }
    this.provider = null
    this.setState('stopped')

    // Best-effort: flush any buffered data to disk. Errors (e.g. corrupt DB) are swallowed.
    try { this.flushDeltaBuffer() } catch { /* ignore */ }
    try { this.session.flushToLoop() } catch { /* ignore */ }
  }

  /** Aborted when the executor stops: for a tool call of another app (runtime/harness.ts). */
  getAppCallSignal(): AbortSignal {
    return this.appCalls.signal
  }

  private scheduleDeltaFlush(): void {
    if (this.bufferTimer) return
    this.bufferTimer = setTimeout(() => {
      this.bufferTimer = null
      this.flushDeltaBuffer()
    }, this.BATCH_WINDOW_MS)
  }

  private flushDeltaBuffer(): void {
    if (this.bufferTimer) {
      clearTimeout(this.bufferTimer)
      this.bufferTimer = null
    }
    if (this.deltaQueue.length === 0) return

    const queue = this.deltaQueue.splice(0)
    // turn.delta is opt-in (umbilical.stream_deltas) — streaming every batch to
    // taps is high-volume and off by default.
    const streamDeltas = this.config.umbilical?.stream_deltas === true
    const flushBatch = (kind: 'text' | 'thinking', deltas: string[]): void => {
      this.emitEvent({
        type: kind === 'text' ? 'text_delta_batch' : 'thinking_delta_batch',
        payload: { deltas },
        timestamp: Date.now()
      })
      if (streamDeltas) {
        this.emitRuntimeEvent('turn.delta', { kind, text: deltas.join('') })
      }
    }

    // Coalesce adjacent same-type entries into one batch event each, preserving
    // arrival order. Mixed [thinking, text, thinking] stays as 3 ordered batches.
    let runType = queue[0].type
    let runDeltas: string[] = [queue[0].text]
    for (let i = 1; i < queue.length; i++) {
      const entry = queue[i]
      if (entry.type === runType) {
        runDeltas.push(entry.text)
      } else {
        flushBatch(runType, runDeltas)
        runType = entry.type
        runDeltas = [entry.text]
      }
    }
    flushBatch(runType, runDeltas)
  }

  /**
   * Context-aware filtering for fs_read results in the LLM loop.
   * Binary files: strip content (metadata only). Text files: apply truncation guards.
   * Must run before enforceToolResultLimit to avoid truncating base64 or oversized text into garbage.
   */
  /** Media this agent's model takes: the provider's, narrowed by the model toggles. */
  private mediaSupport(): MediaSupport {
    return effectiveMediaSupport(this.config.model, this.provider)
  }

  /** This loop's effective media and why the rest is refused (Studio's composer gates on it). */
  getLoopMedia(): LoopMedia {
    return { support: this.mediaSupport(), refusals: mediaRefusals(this.config.model, this.provider) }
  }

  /** Whether a modality reaches the model (toggle on and the provider carries it). */
  private isMultimodalEnabled(modality: MediaKind): boolean {
    return this.mediaSupport()[modality]
  }

  /**
   * Why new input cannot go to this loop's model, or null. Chat boundaries
   * (the HTTP API) refuse such input instead of sending it without its
   * attachments.
   */
  mediaInputError(content: readonly ContentBlock[] | undefined): string | null {
    // A reference's kind is its stored file's type, not what the sender said.
    const workspace = this.session.getWorkspace()
    const checked = content?.map((block): ContentBlock => {
      if (!isFileRefBlock(block)) return block
      const mime = workspace.getFileMeta(block.file_ref.path)?.mime_type
      return mime ? { ...block, file_ref: { ...block.file_ref, mime_type: mime } } : block
    })
    return unsupportedMediaInput(checked, this.config.model, this.provider)
  }

  /**
   * Why new input's file references cannot be sent, or null: a reference must
   * name a file in this agent's Files. Chat boundaries refuse it (HTTP 400
   * `file_not_found`) rather than store a reference to nothing.
   */
  fileRefInputError(content: readonly ContentBlock[] | undefined): string | null {
    if (!content?.length) return null
    const workspace = this.session.getWorkspace()
    const missing = content.filter(isFileRefBlock).map(block => block.file_ref.path).filter(path => !workspace.fileExists(path))
    return missing.length > 0 ? `Not in this agent's files: ${missing.join(', ')}. Upload the file first.` : null
  }

  /** The dispatch whose turn already showed the media notice. */
  private mediaNoticeDispatch: unknown = undefined

  /** Say once per turn which attachments a request leaves out, and why. */
  private noteMediaOmitted(omitted: MediaOmissions, files: FileRefsNotSent | null, dispatch: unknown): void {
    if (this.mediaNoticeDispatch === dispatch) return
    this.mediaNoticeDispatch = dispatch
    const counted = (count: number, kind: MediaKind) => `${count} ${kind}${count === 1 ? '' : 's'}`
    const unsupported = (kind: MediaKind) => (omitted[kind] ?? 0) + (files?.unsupported[kind] ?? 0)
    const parts = MEDIA_KINDS.filter(kind => unsupported(kind) > 0).map(kind =>
      `${counted(unsupported(kind), kind)} (${mediaOmissionReason(kind, this.config.model, this.provider)})`)
    const limits = this.mediaSizeLimits()
    for (const kind of MEDIA_KINDS) {
      const over = files?.oversize[kind]
      if (over) parts.push(`${counted(over, kind)} (over the ${formatSize(limits[kind])} limit, limits.max_${kind}_size_bytes)`)
    }
    for (const kind of MEDIA_KINDS) {
      const older = files?.overLimit[kind]
      if (older) parts.push(`${counted(older, kind)} (older than the request media limit: ${requestMediaLimitText(requestMediaLimit(this.config.context))})`)
    }
    const notice = `[System] Not sent to this model: ${parts.join(', ')}. The originals stay in history.`
    const seq = this.session.appendContextEntry('status', notice)
    this.emitEvent({
      type: 'context_injected',
      payload: { category: 'status', content: notice, ...(seq !== undefined ? { seq } : {}) },
      timestamp: Date.now()
    })
  }

  private promptCacheKeyMemo: { id: string; loop: string | undefined; key: string } | undefined

  /** A stable, opaque cache-routing key for this agent's loop. */
  private promptCacheKey(): string {
    const id = this.config.id
    const loop = this.umbilicalLoop()
    const memo = this.promptCacheKeyMemo
    if (memo && memo.id === id && memo.loop === loop) return memo.key
    const key = `adf-${createHash('sha256').update(`${id}\0${loop ?? 'main'}`).digest('hex').slice(0, 32)}`
    this.promptCacheKeyMemo = { id, loop, key }
    return key
  }

  /**
   * The reference an fs_read of a media file leaves in history: any image,
   * audio or video file a model could take, whatever this model takes now.
   * Each request decides what is sent (projectMessageMedia, size limits). The
   * bytes the tool just read prime the request cache when this model takes
   * the kind, so the next request reads nothing.
   */
  private fsReadFileRef(result: ToolResult, parsed?: ParsedToolResult): ContentBlock | null {
    if (result.isError) return null
    const row = parsed !== undefined ? parsed : parseToolResultJson(result)
    if (!row || typeof row.path !== 'string' || typeof row.mime_type !== 'string') return null
    const kind = mediaKindOfMime(row.mime_type)
    if (!kind) return null
    const size = typeof row.size === 'number' ? row.size : 0
    if (typeof row.content === 'string' && row.content && this.mediaSupport()[kind] && size <= this.mediaSizeLimits()[kind]) {
      this.fileRefRegistry().media.set(row.path, mediaPayloadFromBase64(kind, row.mime_type, size, row.content))
    }
    return { type: 'file_ref', file_ref: { path: row.path, mime_type: row.mime_type, size } }
  }

  /**
   * Media files read via the shell (`cat` on image/audio/video mimes) arrive
   * as a media[] manifest in the adf_shell result; the shell never puts
   * base64 in stdout. Each becomes a reference, as for fs_read.
   */
  private shellFileRefs(result: ToolResult): ContentBlock[] {
    if (result.isError) return []
    let media: Array<{ path?: string; mime_type?: string }>
    try {
      const parsed = JSON.parse(result.content)
      if (!Array.isArray(parsed.media)) return []
      media = parsed.media
    } catch {
      return []
    }
    const refs: ContentBlock[] = []
    const seen = new Set<string>()
    const workspace = this.session.getWorkspace()
    for (const entry of media.slice(0, 8)) {
      if (!entry?.path || seen.has(entry.path)) continue // `cat a.png a.png` → one reference
      seen.add(entry.path)
      const ref = makeFileRef(workspace, entry.path)
      if (ref) refs.push(ref)
    }
    return refs
  }

  /** Per-file size limits for media a request carries (`limits.max_*_size_bytes`). */
  private mediaSizeLimits(): MediaSizeLimits {
    const limits = this.config.limits
    return {
      image: limits?.max_image_size_bytes ?? DEFAULT_MEDIA_SIZE_LIMITS.image,
      audio: limits?.max_audio_size_bytes ?? DEFAULT_MEDIA_SIZE_LIMITS.audio,
      video: limits?.max_video_size_bytes ?? DEFAULT_MEDIA_SIZE_LIMITS.video,
    }
  }

  private fileRefRegistry(): FileRefRegistry {
    return this.session.getWorkspace().getDatabase().getFileRefRegistry()
  }

  /**
   * Save media items from an MCP tool result to adf_files.
   * Returns metadata for each successfully saved file.
   */
  private persistMcpMedia(
    rawResult: ToolResult,
    toolName: string,
    shared?: ParsedToolResult
  ): Array<{ path: string; mimeType: string; type: 'image' | 'audio' | 'resource' }> {
    if (rawResult.isError) return []

    const parsed = (shared !== undefined ? shared : parseToolResultJson(rawResult)) as {
      images?: Array<{ data: string; mimeType: string }>
      audio?: Array<{ data: string; mimeType: string }>
      resources?: Array<{ data: string; mimeType: string; uri: string }>
    } | null
    if (!parsed) return []

    const hasMedia = parsed.images?.length || parsed.audio?.length || parsed.resources?.length
    if (!hasMedia) return []

    const workspace = this.session.getWorkspace()
    const maxBytes = this.config.limits?.max_file_write_bytes ?? 5_000_000

    // Look up the McpTool for server/tool names
    const registeredTool = this.toolRegistry.get(toolName)
    const server = registeredTool instanceof McpTool ? registeredTool.getServerName() : 'unknown'
    const mcpToolName = registeredTool instanceof McpTool ? registeredTool.getMcpToolName() : toolName
    const ts = Date.now()
    const saved: Array<{ path: string; mimeType: string; type: 'image' | 'audio' | 'resource' }> = []

    const persist = (items: Array<{ data: string; mimeType: string }>, type: 'image' | 'audio' | 'resource') => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        const buf = Buffer.from(item.data, 'base64')
        if (buf.length > maxBytes) continue
        const ext = mimeToExt(item.mimeType)
        const path = `mcp/${server}/${mcpToolName}_${ts}_${i + 1}${ext}`
        try {
          workspace.writeFileBuffer(path, buf, item.mimeType)
          saved.push({ path, mimeType: item.mimeType, type })
        } catch (e) {
          console.warn(`[MCP] Failed to persist media to ${path}:`, e)
        }
      }
    }

    if (parsed.images?.length) persist(parsed.images, 'image')
    if (parsed.audio?.length) persist(parsed.audio, 'audio')
    if (parsed.resources?.length) persist(
      parsed.resources.map(r => ({ data: r.data, mimeType: r.mimeType })),
      'resource'
    )

    return saved
  }

  /**
   * Strip base64 media data from MCP tool results for the LLM loop.
   * When files were saved to adf_files, includes VFS paths as durable references.
   * The agent can revisit saved files later via fs_read.
   */
  private filterMcpMediaResult(
    result: ToolResult,
    savedFiles?: Array<{ path: string; mimeType: string; type: 'image' | 'audio' | 'resource' }>,
    shared?: ParsedToolResult
  ): ToolResult {
    if (result.isError) return result

    const parsed = (shared !== undefined ? shared : parseToolResultJson(result)) as {
      text?: string
      images?: Array<{ data: string; mimeType: string }>
      audio?: Array<{ data: string; mimeType: string }>
      resources?: Array<{ data: string; mimeType: string; uri: string }>
    } | null
    if (!parsed) return result  // not structured JSON — return as-is

    const hasMedia = parsed.images?.length || parsed.audio?.length || parsed.resources?.length
    if (!hasMedia) return result

    // Index saved files by type for lookup
    const savedByType = { image: [] as typeof savedFiles, audio: [] as typeof savedFiles, resource: [] as typeof savedFiles }
    for (const f of savedFiles ?? []) {
      savedByType[f.type]!.push(f)
    }

    const parts: string[] = []
    if (parsed.text) parts.push(parsed.text)

    const refs: string[] = []

    const addRefs = (
      items: Array<{ data: string; mimeType: string }> | undefined,
      type: 'image' | 'audio' | 'resource',
      saved: typeof savedFiles
    ) => {
      if (!items?.length) return
      let savedIdx = 0
      for (let i = 0; i < items.length; i++) {
        if (savedIdx < saved!.length && saved![savedIdx]!.mimeType === items[i].mimeType) {
          refs.push(`[${type}: ${saved![savedIdx]!.path} (${items[i].mimeType})]`)
          savedIdx++
        } else {
          // Oversized or failed to save — show size hint
          const rawBytes = items[i].data.length * 0.75
          refs.push(`[${type}: ${items[i].mimeType}, ${formatSize(rawBytes)} — exceeds file size limit, call in code to access]`)
        }
      }
    }

    addRefs(parsed.images, 'image', savedByType.image)
    addRefs(parsed.audio, 'audio', savedByType.audio)
    addRefs(parsed.resources, 'resource', savedByType.resource)

    if (refs.length) parts.push(refs.join('\n'))

    return { content: parts.join('\n'), isError: false }
  }

  /** fs_write's target content before the write, for the document diff. */
  private snapshotBeforeWrite(toolName: string, input: unknown): string | null {
    if (toolName !== 'fs_write') return null
    const path = (input as Record<string, unknown> | undefined)?.path as string | undefined
    if (!path) return null
    const workspace = this.session.getWorkspace()
    return path === 'README.md' || path === 'document.md' ? workspace.readDocument() : workspace.readFile(path)
  }

  /**
   * Turn a tool's raw result into what the model sees: media become file
   * references, binary/oversized reads are tombstoned or truncated, and the
   * result limit applies. One implementation for the turn and for tasks
   * (`_async`) — a task keeps the shaped text; it has no place for mediaBlocks.
   */
  private shapeToolResult(toolName: string, rawResult: ToolResult): { result: ToolResult; mediaBlocks: ContentBlock[]; eventImageUrl?: string } {
    // Ask answers are the owner's words, uncapped like a chat message.
    if (toolName === 'ask') return { result: rawResult, mediaBlocks: [] }
    // Extract multimodal blocks — from fs_read binary content or MCP media responses.
    // Every extractor and filter below reads the same JSON body, so it is
    // parsed once here and handed over (a 5 MB base64 payload used to be
    // parsed up to four times per tool call).
    const isMcpTool = toolName.startsWith('mcp_')
    let sharedParse: ParsedToolResult | undefined
    const parsedResult = (): ParsedToolResult => {
      if (sharedParse === undefined) sharedParse = parseToolResultJson(rawResult)
      return sharedParse
    }
    // Media a tool read or produced is a reference to its file in
    // adf_files, attached after the tool result. History keeps the
    // reference; each request loads the bytes (resolveFileRefs) for a
    // model that takes them, so a later model switch loses nothing.
    const mediaBlocks: ContentBlock[] = []
    let filteredResult: ToolResult
    let savedFiles: Array<{ path: string; mimeType: string; type: 'image' | 'audio' | 'resource' }> | undefined
    if (toolName === 'fs_read') {
      const ref = this.fsReadFileRef(rawResult, parsedResult())
      if (ref) mediaBlocks.push(ref)
      filteredResult = this.filterFsReadResult(rawResult, parsedResult())
    } else if (isMcpTool) {
      savedFiles = this.persistMcpMedia(rawResult, toolName, parsedResult())
      for (const saved of savedFiles) {
        const ref = saved.type === 'resource' ? null : makeFileRef(this.session.getWorkspace(), saved.path)
        if (ref) mediaBlocks.push(ref)
      }
      filteredResult = this.filterMcpMediaResult(rawResult, savedFiles, parsedResult())
    } else if (toolName === 'adf_shell') {
      mediaBlocks.push(...this.shellFileRefs(rawResult))
      filteredResult = rawResult
    } else {
      filteredResult = rawResult
    }
    const result = this.enforceToolResultLimit(filteredResult, toolName, this.toolResultRemedy(toolName))

    // Use the image's actual file reference even when another media item comes first.
    const imagePath = mediaBlocks.find(isImageRef)?.file_ref?.path ?? savedFiles?.find(f => f.type === 'image')?.path
    const eventImageUrl = imagePath ? adfFileUrl(imagePath) : undefined
    return { result, mediaBlocks, eventImageUrl }
  }

  /** Renderer notifications a tool result implies. Shared by the turn and by tasks (`_async`). */
  private emitToolResultEffects(toolName: string, input: unknown, result: ToolResult, preWriteContent: string | null): void {
    // Notify the renderer when the document changes. Every OTHER file —
    // mind.md and soul.md included — is covered by the `file_updated`
    // event raised from the workspace's file-change choke point (see
    // assemble-agent.ts), which catches writes this tool loop never sees:
    // shell redirection, sys_code, lambdas.
    //
    // Note that mind.md is a session-start snapshot: a mid-session write
    // lands on disk (and in the tab) but does not refresh the injected
    // copy, which is re-read on the next session reset (compaction or
    // loop_clear).
    if (toolName === 'fs_write') {
      const path = (input as Record<string, unknown> | undefined)?.path as string | undefined
      if (path && (path === 'README.md' || path === 'document.md')) {
        const docWorkspace = this.session.getWorkspace()
        const docContent = docWorkspace.readDocument()
        // W3-F: the revision this content took, and who wrote it, so an
        // editor holding unsaved text can say the agent changed it.
        const { revision, writer } = documentRevision(docWorkspace, currentResourceWriter())
        this.emitEvent({
          type: 'document_updated',
          payload: { content: docContent, previousContent: preWriteContent ?? undefined, revision, writer },
          timestamp: Date.now()
        })
      }
    }

    // Notify when a new ADF file is created so tracked dirs refresh
    if (toolName === 'sys_create_adf' && !result.isError) {
      const pathMatch = result.content.match(/\nPath: (.+)/)
      const newFilePath = pathMatch?.[1]?.trim()
      this.emitEvent({
        type: 'adf_file_created',
        payload: newFilePath ? { filePath: newFilePath } : {},
        timestamp: Date.now()
      })
    }
  }

  private filterFsReadResult(result: ToolResult, shared?: ParsedToolResult): ToolResult {
    if (result.isError) return result

    // Copied when shared: the branches below rewrite `content` in place, and a
    // caller that handed us its own parse must not see that mutation.
    const row: Record<string, unknown> | null = shared !== undefined
      ? (shared && { ...shared })
      : parseToolResultJson(result)
    if (!row) return result

    // Binary files: tombstone content for LLM — raw data accessible via code execution.
    // Use [type: path (mime)] format for media so loop-parser can extract adf-file:// URLs.
    if (!isTextMime(row.mime_type as string | undefined)) {
      const mime = row.mime_type as string | undefined
      const path = row.path as string
      const size = formatSize(row.size as number ?? 0)
      if (isVisionMime(mime)) {
        row.content = `[image: ${path} (${mime})]`
      } else if (isAudioInputMime(mime)) {
        row.content = `[audio: ${path} (${mime})]`
      } else if (isVideoInputMime(mime)) {
        row.content = `[video: ${path} (${mime})]`
      } else {
        row.content = `[binary content: ${path} (${mime ?? 'unknown type'}, ${size})]`
      }
      return { ...result, content: JSON.stringify(row) }
    }

    // Text files: apply truncation guards
    const content = row.content as string
    if (!content) return result

    const lines = content.split('\n')
    const totalLines = lines.length
    const totalChars = content.length
    const approxTokens = Math.ceil(totalChars / 4)
    const maxTokens = this.fitResultLimit(this.config.limits?.max_file_read_tokens ?? 30000)

    // Token limit guard
    if (approxTokens > maxTokens) {
      const maxChars = maxTokens * 4
      const truncated = content.slice(0, maxChars)
      const truncatedLines = truncated.split('\n')
      truncatedLines.pop() // don't include partial last line
      row.content = truncatedLines.join('\n')
        + `\n\n--- TRUNCATED at ~${maxTokens.toLocaleString()} tokens (file has ${totalLines} lines, ${formatSize(totalChars)}) ---\n`
        + `Use start_line/end_line to read specific sections.`
      return { ...result, content: JSON.stringify(row) }
    }

    // 300-line preview guard
    const LINE_THRESHOLD = 300
    if (totalLines > LINE_THRESHOLD) {
      const sizeStr = formatSize(Buffer.byteLength(content, 'utf8'))
      const preview = lines.slice(0, 50).join('\n')
      row.content = `[Large file: ${totalLines} lines, ${sizeStr}, ~${approxTokens.toLocaleString()} tokens]\n`
        + `Use start_line/end_line to read sections (e.g. start_line=1, end_line=100).\n\n`
        + `--- Preview (first 50 lines) ---\n`
        + preview
      return { ...result, content: JSON.stringify(row) }
    }

    return result
  }

  /**
   * Truncate oversized tool results to protect the context window.
   * Uses a fast char-based pre-filter; only tokenizes when borderline.
   */
  /** Apply the configured tool-result bounds before retaining a command result. */
  boundToolResult(content: string, label: string): string {
    return this.enforceToolResultLimit({ content, isError: false }, label).content
  }

  recordOwnerCommand(text: string): { deferred: boolean; seq?: number } {
    if (this.ownerCommandRecordsClosed) {
      try { this.session.getWorkspace().insertLog('warn', 'command', 'record_discarded', null, 'Command completed after executor disposal.') } catch { /* closed workspace */ }
      return { deferred: false }
    }
    if (this.isTurnActive()) {
      this.pendingOwnerCommandRecords.push(text)
      return { deferred: true }
    }
    const content: ContentBlock[] = [{ type: 'text', text }]
    const seq = this.session.getWorkspace().appendToLoop('user', content)
    if (this.session.getMessages().length > 0) this.session.addMessage({ role: 'user', content }, undefined, { skipLoop: true, seq })
    this.emitEvent({ type: 'context_injected', payload: { category: 'owner_command', content: text, seq }, timestamp: Date.now() })
    return { deferred: false, seq }
  }

  /**
   * Take in rows that another app's turn added to the loop (writeHarnessTurn).
   * Runs in the same tick as the write, with no agent turn active. An empty session
   * stays empty: the next dispatch restores it from the loop.
   */
  adoptHarnessRows(rows: HarnessRow[]): void {
    if (this.session.getMessages().length > 0) {
      for (const { role, content, seq } of rows) this.session.addMessage({ role, content }, undefined, { skipLoop: true, seq })
    }
    const workspace = this.session.getWorkspace()
    const shown = workspace.getLoopTail(200)
    this.emitEvent({
      type: 'chat_updated',
      payload: { uiLog: parseLoopToDisplay(shown), earlierCount: Math.max(0, workspace.getLoopCount() - shown.length) },
      timestamp: Date.now(),
    })
  }

  private flushOwnerCommandRecords(): void {
    while (this.pendingOwnerCommandRecords.length > 0) {
      const text = this.pendingOwnerCommandRecords[0]
      const message: LLMMessage = { role: 'user', content: [{ type: 'text', text }] }
      // System-scope work can hold an active slot while the idle-swept
      // session is empty. Keep it empty so the next model dispatch restores
      // the complete durable history rather than seeing only this record.
      let seq: number | undefined
      if (this.session.getMessages().length === 0) {
        seq = this.session.getWorkspace().appendToLoop('user', message.content as ContentBlock[])
      } else {
        this.session.addMessage(message)
        this.session.flushToLoop()
        seq = message.seq
      }
      this.pendingOwnerCommandRecords.shift()
      this.emitEvent({ type: 'context_injected', payload: { category: 'owner_command', content: text, seq }, timestamp: Date.now() })
    }
  }

  /** What the agent can do to get at a tool result that was over the cap. */
  private toolResultRemedy(toolName: string): string {
    // Name the code route only for a result that isn't the agent's own code
    // (sys_code, sys_lambda), when sys_code is enabled and registered (it isn't
    // on a host without a sandbox service), and when inline code may make the
    // call: inline code is refused a tool that any declaration marks restricted,
    // as the turn's dedupe reads it. Any other refusal the gate gives says why.
    const declaration = (name: string) => this.config.tools.find(t => t.name === name)
    if (toolName === 'sys_code' || toolName === 'sys_lambda') return NARROW_RESULT
    if (!declaration('sys_code')?.enabled || !this.toolRegistry.get('sys_code')) return NARROW_RESULT
    if (toolIsRestricted(toolName, this.config)) return NARROW_RESULT
    return `Calls made from code are not capped: if running it again is safe, try it from sys_code (\`await adf[${JSON.stringify(toolName)}]({...})\` with the same arguments, without \`_async\`) and return only the part you need.`
  }

  private enforceToolResultLimit(result: ToolResult, toolName: string, remedy = NARROW_RESULT): ToolResult {
    const maxTokens = this.fitResultLimit(this.config.limits?.max_tool_result_tokens ?? 16000)
    const content = result.content

    // Fast path: if chars/4 is well under limit, definitely safe
    if (content.length <= maxTokens * 3) return result

    // Far path: 20 chars/token is far past what any BPE tokenizer averages even
    // on its most compressible input (long whitespace runs), so content this
    // large is over the limit whatever the exact count is. Confirming it by
    // running a multi-megabyte tool result through the real tokenizer costs
    // seconds on the main thread; the estimate only feeds the "~N tokens" note.
    let tokenCount: number
    if (content.length > maxTokens * 20) {
      tokenCount = Math.ceil(content.length / 4)
    } else {
      // Borderline — count actual tokens
      const tokenCounter = getTokenCounterService()
      tokenCount = tokenCounter.countTokens(content, this.tokenizerProviderId(), this.provider?.modelId)
      if (tokenCount <= maxTokens) return result
    }

    // Over limit - replace with summary plus configurable head/tail preview.
    const previewChars = this.config.limits?.max_tool_result_preview_chars ?? 5000
    const preview = this.buildToolResultPreview(content, previewChars)
    return {
      ...result,
      content:
        `[TRUNCATED] Tool "${toolName}" returned ~${tokenCount.toLocaleString()} tokens ` +
        `(limit: ${maxTokens.toLocaleString()}). The full result was discarded to protect the context window. ` +
        `${remedy}\n\n` +
        preview
    }
  }

  private buildToolResultPreview(content: string, maxChars: number): string {
    const limit = Math.max(1, Math.floor(maxChars))
    if (content.length <= limit) {
      return `Preview (${content.length.toLocaleString()} chars):\n${content}`
    }

    const headChars = Math.ceil(limit / 2)
    const tailChars = Math.floor(limit / 2)
    const head = content.slice(0, headChars)
    const tail = tailChars > 0 ? content.slice(-tailChars) : ''
    const omittedChars = Math.max(0, content.length - head.length - tail.length)

    return (
      `Preview (first ${head.length.toLocaleString()} chars, last ${tail.length.toLocaleString()} chars; ` +
      `${omittedChars.toLocaleString()} chars omitted):\n` +
      `${head}\n\n[... ${omittedChars.toLocaleString()} chars omitted ...]` +
      `${tail ? `\n\n${tail}` : ''}`
    )
  }

  /** Apply the same char limit used by enforceToolResultLimit to arbitrary trigger/context strings. */
  private applyContentLimit(text: string): string {
    const maxTokens = this.fitResultLimit(this.config.limits?.max_tool_result_tokens ?? 16000)
    const charLimit = maxTokens * 3
    if (text.length <= charLimit) return text
    return text.slice(0, charLimit) + `\n\n[TRUNCATED — content exceeded ${maxTokens.toLocaleString()} token limit]`
  }

  private setState(state: AgentState): void {
    // An approval raised beside the turn is still open: the agent waits on the
    // owner, not idle (the fleet keeps its approval badge).
    if (state === 'idle' && this.besideTurnHilTasks.size > 0) state = 'awaiting_approval'
    // Leaving `error` ends the episode: the next brick records its own reason
    // and gets its own single suppression notice.
    if (state !== 'error') {
      this._errorReason = null
      this._recoverySuppressedLogged = false
    }
    if (state !== 'stopped') this.ownerCommandRecordsClosed = false
    this.state = state
    this.emitEvent({
      type: 'state_changed',
      payload: this.statePayload(state),
      timestamp: Date.now()
    })
    if (state === 'error') this.announceRecoverySuppressed()
  }

  /** A state_changed payload. In `error` it carries the recovery fact the
   *  trigger gate reads (`recovery_at`, see recoveryAt): the runtime's
   *  evaluator and the UI both read it from this event. */
  private statePayload(state: string): { state: string; recovery_at?: number | null } {
    if (state !== 'error') return { state }
    this._publishedRecoveryAt = this.recoveryAt()
    return { state, recovery_at: this._publishedRecoveryAt }
  }

  /**
   * The recovery fact the trigger gate reads in `error`: the earliest time an
   * agent-scope trigger may run as a recovery attempt. 0 (now) while the
   * budget has attempts left, the end of the cooldown once it is spent, or
   * null while it may not run at all: an auth error, an error with no reason,
   * or a turn still holding the agent (`heldSlots` are the caller's own).
   */
  private recoveryAt(heldSlots = 0): number | null {
    if (this._errorReason === null || this._errorReason === 'auth') return null
    if (this.activeAgentTurnCount > heldSlots) return null
    if (this._recoveryAttempts < this.recoveryMaxAttempts()) return 0
    return this._lastRecoveryAttemptAt === null ? null : this._lastRecoveryAttemptAt + ERROR_RECOVERY_COOLDOWN_MS
  }

  /**
   * Leave `error` for a trigger the entry check admitted. Every turn that
   * leaves error spends the budget once: a backoff retry is counted when it is
   * armed (scheduleProviderRecovery), and a trigger that runs instead of an
   * armed retry takes that retry's place (the turn supersedes it). Past the
   * cap the count stays at max_attempts: an attempt after the cooldown only
   * restarts the cooldown.
   */
  private beginRecoveryAttempt(eventType: string | undefined): void {
    const afterCooldown = this._recoveryAttempts >= this.recoveryMaxAttempts()
    if (!this._recoveryTimer && !afterCooldown) this._recoveryAttempts++
    this._lastRecoveryAttemptAt = Date.now()
    try {
      this.session.getWorkspace().insertLog(
        'warn', 'executor', 'error_recovery_trigger', eventType ?? null,
        `Agent was in error state (${this._errorReason}); running this ${eventType ?? 'trigger'} as a recovery attempt` +
        (afterCooldown ? ' after cooldown' : '')
      )
    } catch { /* non-fatal */ }
    this.emitRuntimeEvent('error.recovery_trigger', {
      reason: this._errorReason, trigger: eventType ?? null, after_cooldown: afterCooldown,
    })
    this.setState('idle')
  }

  /**
   * A declined dispatch whose row is already in this loop's stream (a timer
   * the tick appended, a loop_send wake): a live session never re-reads the
   * stream, so queue the row as context for the next turn rather than leave it
   * invisible. A pending injection of that row loses its `wake` mark: no
   * kick will run for it, and the idle sweep may release it (the row replays).
   */
  private keepPreAppendedRow(dispatch: AdfEventDispatch | AdfBatchDispatch): void {
    const seq = preAppendedLoopSeq(dispatch)
    if (seq === undefined) return
    if (this.session.unmarkWakeInjection(seq) || this.session.getMessages().some(m => m.seq === seq)) return
    const text = this.contentBlocksToText(this.buildTriggerContent(dispatch))
    const event = 'event' in dispatch ? dispatch.event : dispatch.events[0]
    this.session.queueContextInjection({ role: 'user', text, category: 'loop', origin: event?.source ?? 'trigger', seq })
  }

  private recoveryMaxAttempts(): number {
    return this.config.recovery?.max_attempts ?? RECOVERY_DEFAULTS.max_attempts
  }

  /** Whether the system-scope lane this dispatch runs in has room for it, on
   *  top of `reserved` dispatches the caller has committed to but the lane
   *  cannot see yet, so it would not be dropped by backpressure. Ignores free
   *  active slots: it holds early, never late. */
  systemLaneHasRoom(dispatch: AdfEventDispatch | AdfBatchDispatch, reserved = 0): boolean {
    return this.systemDispatchQueue.pendingFor(dispatch) + reserved < MAX_QUEUE_DEPTH
  }

  /** Re-publish the recovery fact when it changes while the agent stays in error. */
  private publishRecoveryFact(): void {
    if (this.state !== 'error' || this.recoveryAt() === this._publishedRecoveryAt) return
    this.emitEvent({ type: 'state_changed', payload: this.statePayload('error'), timestamp: Date.now() })
    this.announceRecoverySuppressed()
  }

  /** Say why the agent is sitting still once its budget is spent: once per
   *  error episode, not per trigger (held triggers never reach the executor). */
  private announceRecoverySuppressed(): void {
    const at = this.recoveryAt()
    if (this._recoverySuppressedLogged || at === null || at <= Date.now()) return
    this._recoverySuppressedLogged = true
    const maxAttempts = this.recoveryMaxAttempts()
    try {
      this.session.getWorkspace().insertLog(
        'warn', 'executor', 'recovery_suppressed', null,
        `Recovery attempts exhausted (${this._recoveryAttempts}/${maxAttempts}). ` +
        'Recovery budget spent: timers stay due and inbox messages stay unread; the next trigger after the cooldown, or a chat message, is the recovery attempt. Other trigger events are dropped.'
      )
    } catch { /* non-fatal */ }
    this.emitRuntimeEvent('error.recovery_suppressed', {
      reason: this._errorReason, trigger: null,
      attempts: this._recoveryAttempts, max_attempts: maxAttempts,
    })
  }

  /** The newest loop seq included in a model request for a turn. A row
   *  above it is unread, even if it is already in the session (a reload with
   *  no model call after it, as compactNow does). A row at or below it owes
   *  no kick unless its injection is still pending (LoopPool). */
  getModelSeenSeq(): number {
    return this.modelSeenSeq
  }

  /** The recovery fact last published with `error` (null when parked or not in error), for a start/re-attach snapshot. */
  getRecoveryAt(): number | null {
    return this.state === 'error' ? this._publishedRecoveryAt : null
  }

  /**
   * Enter the terminal `error` state, recording WHY.
   *
   * The reason decides whether the agent can climb out on its own: 'auth'
   * stays bricked until the user fixes credentials (retrying the same key is
   * pointless and noisy), everything else is eligible for bounded auto-
   * recovery and for the next agent-scope trigger to act as a recovery turn.
   * Routes through setState so `state_changed` still reaches the background
   * manager and the UI.
   */
  private enterErrorState(reason: ExecutorErrorReason): void {
    // Reason first: setState emits state_changed synchronously, and a listener
    // that asks why must not observe a null reason. setState only clears the
    // reason when the target state is NOT 'error', so this survives the call.
    this._errorReason = reason
    this.setState('error')
  }

  /** The reason for the current `error` state, or null when not bricked. */
  getErrorReason(): ExecutorErrorReason | null {
    return this.state === 'error' ? this._errorReason : null
  }

  /**
   * Leave an `auth` brick because the credentials were fixed outside the
   * agent (e.g. a subscription sign-in completed). Same exit the recovery
   * trigger path uses — setState('idle'), so state_changed reaches the
   * manager/UI — but runs no turn: the next trigger works normally, and the
   * provider re-preflights on it. Logged and announced (`agent.recovered`).
   * Returns false (no-op) unless this executor is bricked on auth.
   */
  recoverFromAuthError(notice: string): boolean {
    if (this.state !== 'error' || this._errorReason !== 'auth') return false
    this.providerValidated = false
    this._recoveryAttempts = 0
    this._lastRecoveryAttemptAt = null
    try { this.session.getWorkspace().insertLog('info', 'executor', 'auth_recovered', null, notice.slice(0, 300)) } catch { /* non-fatal */ }
    this.setState('idle')
    this.emitRuntimeEvent('agent.recovered', { reason: 'auth', state: 'idle', notice })
    return true
  }

  private checkToolPairing(): void {
    const messages = this.session.getMessages()
    // AgentSession appends in place and replaces the array whenever it rewrites
    // a prefix. The checked prefix has no orphans, so only new blocks need to
    // be checked against the IDs from the prefix plus the new suffix.
    const scan = this.checkedToolPairs.get(messages) ?? { count: 0, uses: new Set<string>(), results: new Set<string>() }
    for (let index = scan.count; index < messages.length; index++) {
      const { content } = messages[index]
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type === 'tool_use' && block.id) scan.uses.add(block.id)
        else if (block.type === 'tool_result' && block.tool_use_id) scan.results.add(block.tool_use_id)
      }
    }

    let hasOrphan = false
    for (let index = scan.count; index < messages.length; index++) {
      const { content } = messages[index]
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type === 'tool_result' && block.tool_use_id && !scan.uses.has(block.tool_use_id)) {
          hasOrphan = true
          console.error(`[AgentExecutor] Orphan tool_result before createMessage (tool_use_id=${block.tool_use_id}, msgIndex=${index}/${messages.length}) — repairing`)
        } else if (block.type === 'tool_use' && block.id && !scan.results.has(block.id)) {
          hasOrphan = true
          console.error(`[AgentExecutor] Orphan tool_use before createMessage (id=${block.id}, msgIndex=${index}/${messages.length}) — repairing`)
        }
      }
    }

    if (hasOrphan) {
      this.checkedToolPairs.delete(messages)
      try { this.session.getWorkspace().insertLog('warn', 'executor', 'orphan_tool_repair', null, 'Repaired orphaned tool blocks before LLM call') } catch { /* non-fatal */ }
      this.session.repairToolPairing()
    } else {
      scan.count = messages.length
      this.checkedToolPairs.set(messages, scan)
    }
  }

  /**
   * Estimate the token size of the request that is ABOUT to be sent, so the
   * loop can compact *before* the call instead of letting the provider reject
   * an over-window request.
   *
   * `baselineTokens` is the accurate context size as of the last completed
   * 'turn' call (real API input+output, which includes the system prompt and
   * tool schemas) or the last compaction — it is reset small by forceCompact,
   * so it never lingers stale after a wipe. The char-based estimate of the
   * current message set covers messages only, so the cached fixed overhead
   * (system prompt + tool schemas) is added to it; the message part grows as
   * tool_results are appended mid-turn — the exact gap that let pure
   * tool-call agents blow past the window between the top-of-loop check and
   * the send.
   *
   * Taking the max keeps whichever is safer: the accurate baseline right after
   * a call/compaction, and the growing overhead-inclusive estimate once
   * tool_results pile up.
   * Using the persisted `adf_loop.tokens` directly was rejected here (and is
   * now rejected everywhere — see ContextBaseline): after a voluntary
   * loop_compact the preserved assistant row still carries its pre-compaction
   * (huge) input count, which would falsely re-trigger compaction and destroy
   * the turn it just preserved.
   */
  private estimatePreflightTokens(baselineTokens: number, dynamicInstructions?: string, threshold = 0): number {
    const estimated = this.estimateRequestMessageTokens()
    // Fixed overhead (system prompt + tool schemas + this turn's dynamic
    // instructions) goes on the char-estimate side ONLY: baselineTokens is the
    // last call's real API input+output, which already includes that overhead —
    // adding it there would double-count. This makes big-toolset agents compact
    // earlier than the old message-only estimate did, which is correct: the
    // real request was always that big (~40k larger for MCP-heavy agents).
    const headroom = baselineTokens < threshold ? threshold - estimated : 0
    return Math.max(baselineTokens, estimated + this.getRequestOverheadTokens(dynamicInstructions, headroom))
  }

  private measureTools() {
    const cache = this.toolSnapshotCache
    if (!cache) return undefined
    if (typeof cache.measurement === 'function') cache.measurement = cache.measurement()
    return cache.measurement
  }

  private getRequestOverheadTokens(dynamicInstructions?: string, headroom = 0): number {
    try {
      this.buildSystemPrompt()
      this.buildToolSnapshot()
    } catch { /* overhead measurement must never break the loop */ }
    const prompt = this.systemPromptCache
    const tools = this.toolSnapshotCache
    // GPT BPE starts with at most one token per UTF-8 byte. Skip loading the
    // vocabulary only when even that upper bound cannot trigger compaction.
    // The smaller estimate is for the provisional status event alone.
    if (prompt?.gptBytes !== undefined && tools?.gptBytes !== undefined &&
        typeof tools.measurement === 'function' && headroom > 0 &&
        getTokenCounterService().resolveTokenizer(this.tokenizerProviderId()) === 'gpt') {
      const bytes = prompt.gptBytes + tools.gptBytes + Buffer.byteLength(dynamicInstructions ?? '')
      if (bytes < headroom) return Math.ceil(bytes / 4)
    }
    return (prompt?.promptTokens ?? 0) + (this.measureTools()?.totalTokens ?? 0) +
      this.countDynamicInstructionTokens(dynamicInstructions)
  }

  /** adf_loop seq of the interrupted output the current turn saved, until its turn_complete names it. */
  private interruptedOutputSeq: number | undefined = undefined

  /**
   * Save what a cut-off model call streamed as the model's own assistant
   * message, each block marked `interrupted`, so the loop shows it after a
   * reload and the next call sees what it already said. It never holds a
   * tool_use (those exist only in a finished response), so the pairing is
   * untouched; the runtime notice that follows keeps the roles alternating.
   * A partial thinking block has no provider signature: providers drop it
   * when they send history, as they drop any unsigned thinking. Returns the
   * row's seq, or undefined when nothing was streamed.
   */
  private saveInterruptedOutput(partial: { text: string; thinking: string }): number | undefined {
    const content: ContentBlock[] = []
    if (partial.thinking.trim()) content.push({ type: 'thinking', thinking: partial.thinking, interrupted: true })
    if (partial.text.trim()) content.push({ type: 'text', text: partial.text, interrupted: true })
    if (content.length === 0) return undefined
    try {
      const message: LLMMessage = { role: 'assistant', content }
      this.session.addMessage(message, { model: this.provider?.modelId ?? this.config.model.model_id })
      return message.seq
    } catch {
      // A closing workspace (stop) must not turn the save into a turn error.
      return undefined
    }
  }

  /**
   * Run an `ask` call: show the form and wait for the owner. Null when the
   * turn ended (interrupt, stop) instead of an answer arriving. The registry never sees an
   * ask, so its tool.* pair is emitted here.
   */
  private async runAsk(toolUseId: string, input: unknown): Promise<{ result: ToolResult; answered: boolean } | null> {
    const parsed = AskInputSchema.safeParse(input)
    if (!parsed.success) {
      const content = `Invalid ask input: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`
      this.emitSyntheticToolEvents('ask', toolUseId, input, { content, isError: true })
      return { result: { content, isError: true }, answered: false }
    }
    const { questions } = parsed.data
    const ask = this.requestAsk(questions)
    const answers = await ask.answers
    // A Stop drains the form with no answers: it ends the call, as an
    // interrupt does, and must not be overwritten by the state below.
    if (this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped') return null
    this.setState('tool_use')
    const content = formatAskAnswers(questions, answers)
    this.emitEvent({
      type: 'ask_response',
      payload: { requestId: ask.requestId, result: content },
      timestamp: Date.now()
    })
    this.emitSyntheticToolEvents('ask', toolUseId, input, { content, isError: false })
    return { result: { content, isError: false }, answered: answers.some(a => a !== null) }
  }

  /**
   * Run one tool call of the turn. The turn's abort signal (owner interrupt,
   * a chat that restarts the turn, stop) goes to the tool, which stops on it
   * where it can (host shells are killed, MCP requests cancelled), and it
   * also ends the wait: a tool that ignores it finishes in the background
   * without holding the turn. Null: the turn ended before the call did.
   */
  private async runTurnTool(name: string, input: unknown, workspace: AdfWorkspace, toolUseId: string, approved?: ApprovalSubject): Promise<ToolResult | null> {
    const signal = this.abortController?.signal
    if (!signal) return this.toolRegistry.executeTool(name, input, workspace, { toolUseId, approved })
    if (signal.aborted) return null
    return untilAborted(signal, this.toolRegistry.executeTool(name, input, workspace, { toolUseId, signal, approved }))
  }

  /**
   * A tool batch died mid-flight (abort, quit, tool crash). Persist the
   * results already computed; tool calls without a result get an explicit
   * interrupted marker. No-op when nothing completed — the restore-time
   * orphan repair already handles a fully result-less batch.
   */
  private commitPartialToolResults(
    toolUseBlocks: Array<ContentBlock & { type: 'tool_use' }>,
    toolResults: ContentBlock[]
  ): void {
    if (toolResults.length === 0) return
    for (const tb of toolUseBlocks) {
      const hasResult = toolResults.some(r => r.type === 'tool_result' && r.tool_use_id === tb.id)
      if (!hasResult) {
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tb.id,
          content: '[System: This tool call was interrupted before completion.]',
          is_error: true
        })
      }
    }
    const msg: LLMMessage = { role: 'user', content: toolResults }
    this.session.addMessage(msg)
    this.emitToolResultSeq(msg, toolResults)
  }

  /**
   * The engine refused a request that does not fit its context. True when the
   * history is now compacted, or the turn was ended while it compacted.
   */
  private async compactAfterOverflow(detail: string): Promise<boolean> {
    if (!this.provider || this.compactionFailedThisTurn) return false
    this.emitEvent({
      type: 'context_injected',
      payload: { category: 'status', content: `Compacting conversation history and trying again. ${detail}` },
      timestamp: Date.now()
    })
    await this.forceCompact(`overflow: ${detail}`)
    // Ending the turn aborts the summary, which then counts as failed.
    return !this.compactionFailedThisTurn || this._interruptRestart || this._ownerStateTransitionRequested || this.getState() === 'stopped'
  }

  /**
   * Summarize the conversation, clear the loop, and restore from the summary.
   * Shared by the top-of-loop auto-compact, the pre-flight context guard, and
   * the voluntary loop_compact tool. A failed summary preserves history.
   * Successful compaction resets context dedup / warning tier internally.
   *
   * @param reason Human-readable trigger, for logs.
   * @param opts.instructions       Optional agent-supplied compaction guidance.
   * @param opts.preserveCount      Trailing messages to keep out of the summary
   *   and re-append after it (voluntary path preserves the current turn = 2).
   * @param opts.preservedFirstMeta Model/token metadata for the first preserved
   *   message (the assistant batch) so its loop entry keeps its token cost on
   *   the legacy clear + re-append path. Billing only — loop rows are summed
   *   as spend — never a context baseline (that row honestly reports the
   *   pre-compaction input; the baseline is written from the estimate below).
   * @returns New estimated request size after compaction (messages + fixed
   *   overhead), also persisted as the loop's context baseline.
   */
  private async forceCompact(
    reason: string,
    opts?: {
      instructions?: string
      preserveCount?: number
      preservedFirstMeta?: { model: string; tokens: LoopTokenUsage }
      /** The summary request itself did not fit: send less of the history. */
      afterOverflow?: boolean
    }
  ): Promise<number> {
    const workspace = this.session.getWorkspace()
    const tokenCounter = getTokenCounterService()
    const allMessages = this.session.getMessages()
    const preserveCount = Math.min(opts?.preserveCount ?? 0, allMessages.length)
    const sourceMessages = preserveCount > 0
      ? allMessages.slice(0, allMessages.length - preserveCount)
      : allMessages
    const preservedMessages = preserveCount > 0
      ? allMessages.slice(allMessages.length - preserveCount)
      : []

    let summaryText = ''
    // Captured so the compaction call's usage lands on the [Loop Compacted]
    // marker row (loop rows are the durable per-call usage record).
    let compactionModel: string | undefined
    let compactionTokens: LoopTokenUsage | undefined
    let compactionTranscriptChars = 0
    // Named before the try so a failed build is logged against the override.
    const override = this.config.context?.compaction_model
    const defaultOutputBudget = COMPACTION_TEXT_BUDGET + COMPACTION_REASONING_HEADROOM
    let compactionMaxTokens = override?.max_tokens && override.max_tokens > 0
      ? Math.min(defaultOutputBudget, Math.floor(override.max_tokens))
      : defaultOutputBudget
    let compactionInputBudget = 0
    let compactionInputTokens = 0
    let summarizer: LLMProvider | null = null
    try {
      summarizer = this.compactionProvider()
      // This is a planning allowance, not discovered model capacity. A small
      // trigger can mean "compact often", so keep a modest input floor. A
      // different summarizer must not blindly inherit a large host allowance.
      const hostAllowance = this.config.context?.compact_threshold ?? this.config.model.compact_threshold ?? DEFAULT_COMPACT_THRESHOLD
      const sameModel = !override || (override.provider === this.config.model.provider
        && override.model_id === this.config.model.model_id)
      const allowance = override?.compact_threshold
        ?? (sameModel ? hostAllowance : Math.min(hostAllowance, 100_000))
      const contextLimit = summarizer.contextLimit?.()
      if (contextLimit) {
        // The capacity is known: plan with it, not with the allowance.
        compactionMaxTokens = Math.min(compactionMaxTokens, Math.floor(contextLimit / 4))
        compactionInputBudget = Math.floor(contextLimit * COMPACTION_FILL_LIMIT) - compactionMaxTokens
        if (override?.compact_threshold) compactionInputBudget = Math.min(compactionInputBudget, override.compact_threshold)
      } else {
        compactionInputBudget = Math.max(8_192, Math.floor(allowance - compactionMaxTokens - 1_024))
      }
      if (opts?.afterOverflow) compactionInputBudget = Math.floor(compactionInputBudget * 0.6)
      const tokenizerProvider = summarizer.providerType ?? summarizer.providerId
        ?? override?.provider ?? this.config.model.provider
      // Serialize conversation history as a text transcript. Role tags carry
      // the loop seq when known ([USER S137]) so the summary can cite [S<seq>]
      // provenance markers that survive compaction.
      const transcriptLines: string[] = []
      for (const msg of sourceMessages) {
        const role = msg.seq != null ? `${msg.role.toUpperCase()} S${msg.seq}` : msg.role.toUpperCase()
        if (typeof msg.content === 'string') {
          transcriptLines.push(`[${role}] ${msg.content}`)
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block.type === 'text' && block.text) {
              transcriptLines.push(`[${role}] ${block.text}`)
            } else if (block.type === 'tool_use') {
              const inputStr = block.input === undefined ? '' : JSON.stringify(block.input)
              transcriptLines.push(`[${role}] [Called ${block.name} id=${block.id ?? '?'} (${inputStr})]`)
            } else if (block.type === 'tool_result') {
              transcriptLines.push(`[${role}] [Result id=${block.tool_use_id ?? '?'}${block.is_error ? ' error' : ''}: ${block.content ?? ''}]`)
            } else if (block.type === 'thinking' && block.thinking) {
              transcriptLines.push(`[${role}] [Thinking: ${block.thinking}]`)
            } else if (isFileRefBlock(block)) {
              transcriptLines.push(`[${role}] ${fileRefText(block.file_ref)}`)
            }
          }
        }
      }

      // Tool output can itself carry lone surrogates (a tool truncated its own
      // result mid-character); repair them so the summarizer request is valid.
      const completeTranscript = toWellFormed(transcriptLines.join('\n'))
      const entryCount = workspace.getLoopCount()
      const fitted = fitCompactionTranscript(completeTranscript, {
        maxInputTokens: compactionInputBudget,
        system: this.compactionPrompt,
        entryCount,
        instructions: opts?.instructions,
        countTokens: text => tokenCounter.countTokens(text, tokenizerProvider, summarizer!.modelId),
      })
      const transcript = fitted.transcript
      compactionTranscriptChars = transcript.length
      compactionInputTokens = fitted.inputTokens
      // The log row is the file's record of the compaction prompt text sent
      // (spec §1.5) and of the loop range it summarized.
      let seqFirst: number | undefined
      let seqLast: number | undefined
      for (const m of sourceMessages) {
        if (m.seq == null) continue
        seqFirst = Math.min(seqFirst ?? m.seq, m.seq)
        seqLast = Math.max(seqLast ?? m.seq, m.seq)
      }
      try {
        workspace.insertLog('info', 'runtime', 'compaction_input', summarizer.modelId,
          `Prepared ${compactionInputTokens} input tokens; omitted ${fitted.omittedCharacters} transcript characters`, {
            input_budget_tokens: compactionInputBudget,
            estimated_input_tokens: compactionInputTokens,
            original_transcript_chars: completeTranscript.length,
            transcript_chars: compactionTranscriptChars,
            omitted_characters: fitted.omittedCharacters,
            max_output_tokens: compactionMaxTokens,
            system_prompt: this.compactionPrompt,
            ...(opts?.instructions ? { instructions: opts.instructions } : {}),
            ...(seqFirst != null ? { seq_first: seqFirst, seq_last: seqLast } : {}),
          })
      } catch { /* observability is never fatal */ }

      const { response: compactionResponse, metadata: compactionMetadata } = await this.createMessageWithLlmCall('compaction', {
        system: this.compactionPrompt,
        messages: [{
          role: 'user',
          content: buildCompactionUserMessage(transcript, entryCount, opts?.instructions)
        }],
        maxTokens: compactionMaxTokens,
        signal: this.abortController?.signal,
        oneShot: true
      }, undefined, summarizer)

      // Record compaction token usage
      const compactionTokenUsage = getTokenUsageService()
      compactionTokenUsage.recordUsage(
        compactionMetadata.provider,
        compactionMetadata.model,
        compactionMetadata.input_tokens,
        compactionMetadata.output_tokens,
        {
          cache_read: compactionMetadata.cache_read_tokens,
          cache_write: compactionMetadata.cache_write_tokens,
          reasoning: compactionMetadata.reasoning_tokens,
          cost_usd: compactionMetadata.cost_usd
        }
      )
      // Fleet map burn rate — compaction burns tokens too. Never fatal.
      try {
        getFleetBurnService().record(
          this.session.getWorkspace().getFilePath(),
          compactionMetadata.input_tokens,
          compactionMetadata.output_tokens
        )
      } catch { /* non-fatal */ }
      compactionModel = compactionMetadata.model
      compactionTokens = loopTokensFromLlmMetadata(compactionMetadata)

      summaryText = compactionResponse.content
        .filter(b => b.type === 'text' && b.text)
        .map(b => b.text!)
        .join('\n')
      if (!summaryText.trim()) {
        throw new Error(
          `summarizer returned no text (model ${compactionMetadata.model}, ` +
          `output ${compactionMetadata.output_tokens} tokens, ` +
          `${compactionMetadata.reasoning_tokens ?? 0} reasoning)`
        )
      }
      if (compactionResponse.stop_reason === 'max_tokens' || compactionResponse.stop_reason === 'tool_use') {
        throw new Error(`summarizer did not finish its briefing (stop reason: ${compactionResponse.stop_reason}); history preserved`)
      }
    } catch (error) {
      if (isContextOverflow(error) && !opts?.afterOverflow) return this.forceCompact(reason, { ...opts, afterOverflow: true })
      // No summary → no compaction. Wiping history behind a blank briefing
      // costs the agent its entire context; aborting only costs a retry at the
      // next threshold check.
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 300)
      console.error(`[AgentExecutor] Compaction aborted (${reason}):`, error)
      // The log row is what the agent (and the owner) reads to act on the
      // failure, so it carries the request shape, not just the provider's
      // one-line rejection: which model/provider summarized, how big the
      // transcript was, the HTTP status, and whether a retry can succeed.
      const err = (error ?? {}) as { statusCode?: unknown; status?: unknown; responseBody?: unknown; isRetryable?: unknown }
      const statusCode = typeof err.statusCode === 'number' ? err.statusCode
        : typeof err.status === 'number' ? err.status : undefined
      const responseBody = typeof err.responseBody === 'string' ? err.responseBody.slice(0, 500) : undefined
      try {
        const failedProvider = summarizer ?? (override ? null : this.provider)
        const failedModel = compactionModel ?? failedProvider?.modelId ?? override?.model_id
        workspace.insertLog('error', 'runtime', 'compaction_failed', failedModel ?? null, detail, {
          trigger: reason,
          model: failedModel,
          provider: failedProvider?.providerId ?? failedProvider?.name ?? override?.provider,
          status_code: statusCode,
          response_body: responseBody,
          retryable: typeof err.isRetryable === 'boolean' ? err.isRetryable : undefined,
          source_messages: sourceMessages.length,
          preserved_messages: preservedMessages.length,
          transcript_chars: compactionTranscriptChars,
          input_budget_tokens: compactionInputBudget,
          estimated_input_tokens: compactionInputTokens,
          max_tokens: compactionMaxTokens,
        })
      } catch { /* non-fatal */ }
      this.compactionFailedThisTurn = true
      // One note per distinct failure.
      if (this.lastCompactionFailureDetail !== detail) {
        this.lastCompactionFailureDetail = detail
        this.addRuntimeNotice(`[System] Compaction failed: ${detail}. Your history is preserved; compaction will be retried.`)
      } else {
        // The model knows; the owner's view still has to learn that this attempt ended.
        this.emitEvent({
          type: 'context_injected',
          payload: { category: 'status', content: `Compaction failed again: ${detail}` },
          timestamp: Date.now()
        })
      }
      this.emitRuntimeEvent('loop.compaction_failed', { reason: detail, trigger: reason })
      return this.estimateRequestMessageTokens()
    }
    this.lastCompactionFailureDetail = undefined

    const summaryWithFooter = summaryText + COMPACTION_FOOTER

    // Flush, then compact. Preferred path: compactLoop keeps the preserved
    // tail rows physically in place (seqs/model/tokens untouched) and inserts
    // the summary with an ord override so it sorts first. Requires every
    // preserved message to carry its loop seq — a buffered-write failure can
    // leave one undefined, in which case fall back to the legacy
    // clear + re-append (renumbers, but compaction never fails on mechanics).
    this.session.flushToLoop()
    const marker = workspace.getAuditConfig().loop ? '[Loop Compacted, audited]' : '[Loop Compacted]'
    const summaryContent = [{ type: 'text' as const, text: `${marker} ${summaryWithFooter}` }]
    // Rows appended from outside the turn whose injection has not drained yet
    // (a timer, a loop_send) are in the stream but not in the session: keep
    // them, or compaction deletes an occurrence the agent never read.
    const pendingRowSeqs = this.session.peekPendingContextInjections()
      .flatMap(i => typeof i.seq === 'number' && workspace.hasLoopSeq(i.seq) ? [i.seq] : [])
    const preservedSeqs = [...preservedMessages.map(pm => pm.seq), ...pendingRowSeqs]
    // A write still buffered after the flush has no seq: the source range
    // (sourceMaxSeq below) would not cover it, and compactLoop would keep it
    // after the summary as well as summarize it. Use the legacy path then.
    const allSeqsKnown = !this.session.hasPendingWrites() && preservedSeqs.every((s): s is number => typeof s === 'number')

    // The newest row this summary was built from. If it is gone by the time
    // the exclusive loop op runs, another compaction (or a clear) landed while
    // the summarizer call was in flight — this summary describes rows that are
    // already archived, and committing it would archive the winner's summary
    // plus every row written since. compactLoop checks inside its guarded
    // read and throws LoopCompactionSupersededError; the legacy path below
    // has no such hook, so it gets a best-effort pre-check.
    let sourceMaxSeq: number | undefined
    for (const m of sourceMessages) {
      if (typeof m.seq === 'number' && (sourceMaxSeq === undefined || m.seq > sourceMaxSeq)) sourceMaxSeq = m.seq
    }

    let compacted = false
    if (allSeqsKnown) {
      try {
        await workspace.compactLoop(
          preservedSeqs,
          { content: summaryContent, model: compactionModel, tokens: compactionTokens },
          { requireSeq: sourceMaxSeq }
        )
        compacted = true
      } catch (error) {
        if (error instanceof LoopCompactionSupersededError) {
          return this.finishSupersededCompaction(reason, error.message)
        }
        // Stale seqs (e.g. an external clear raced this compaction): the
        // preserved rows no longer exist in the DB, so fall back to the
        // legacy path which re-creates them from the in-memory session.
        console.warn('[AgentExecutor] compactLoop rejected preserved seqs, using legacy fallback:', error)
      }
    }
    if (!compacted && sourceMaxSeq !== undefined && !workspace.hasLoopSeq(sourceMaxSeq)) {
      return this.finishSupersededCompaction(reason, `source seq ${sourceMaxSeq} no longer exists (legacy path)`)
    }
    if (!compacted) {
      // Re-append summary + preserved messages in the same tick as the clear
      // commit — an await between clear and re-append lets a concurrent
      // dispatch observe (or append into) a half-rebuilt loop.
      await workspace.clearLoop({ onCommitted: () => {
        workspace.appendToLoop('user', summaryContent, compactionModel, compactionTokens)

        // Re-append preserved current-turn messages so the agent continues from
        // the same point. The first preserved entry (assistant batch) carries
        // model + token metadata from the LLM call that produced it.
        for (let i = 0; i < preservedMessages.length; i++) {
          const pm = preservedMessages[i]
          const content = Array.isArray(pm.content)
            ? pm.content
            : [{ type: 'text' as const, text: String(pm.content) }]
          if (i === 0 && pm.role === 'assistant' && opts?.preservedFirstMeta) {
            workspace.appendToLoop('assistant', content, opts.preservedFirstMeta.model, opts.preservedFirstMeta.tokens)
          } else {
            workspace.appendToLoop(pm.role as 'user' | 'assistant', content)
          }
        }
      } })
    }

    const newChatTokens = this.reloadSessionFromLoop()
    console.log(`[AgentExecutor] Compaction complete (${reason}), new token count: ${newChatTokens}`)
    this.emitRuntimeEvent('loop.compacted', { reason, new_token_count: newChatTokens })
    return newChatTokens
  }

  /**
   * Reset the in-memory session and reload it from the loop table after a
   * loop-shaped change (compaction commit, or discovering that another
   * compaction already committed). Undelivered context injections (a
   * wake:true loop_send that arrived mid-turn) exist only in memory — they are
   * in neither the preserved messages nor the rebuilt stream — so carry them
   * across the reset or the delivery is silently destroyed (review C2).
   * Returns the char-estimated token count of the reloaded session.
   */
  private reloadSessionFromLoop(): number {
    const workspace = this.session.getWorkspace()
    const undelivered = this.session.peekPendingContextInjections().slice()
    this.session.reset()
    // Re-queued BEFORE the restore, so restoreMessages applies its rules to
    // them: keyed rows coalesce, and one whose row the stream restores is not
    // delivered twice.
    for (const injection of undelivered) this.session.queueContextInjection(injection)
    const loopEntries = workspace.getLoop()
    const llmMessages = loopEntries.map(e => ({ role: e.role, content: e.content_json, created_at: e.created_at, seq: e.seq }))
    this.session.restoreMessages(llmMessages)

    // Reset context dedup so context blocks are re-injected after loop wipe,
    // then measure the rebuilt session and persist it as the loop's context
    // baseline. compactLoop keeps the preserved rows in place — their
    // (honest, pre-compaction) usage must not be what the gauge reads next.
    this.resetContextState()
    const newChatTokens = this.estimateSessionRequestTokens()
    this.writeContextBaseline(newChatTokens, true)

    const displayEntries = parseLoopToDisplay(loopEntries)
    this.emitEvent({
      type: 'chat_updated',
      payload: { uiLog: displayEntries, contextBaseline: newChatTokens },
      timestamp: Date.now()
    })
    return newChatTokens
  }

  /**
   * Another compaction (or a clear) archived the rows this summary was built
   * from while the summarizer call was in flight. Discard the summary — the
   * loop already holds the winner's — and resync the session to the table so
   * this turn continues from the same context the winner left behind, instead
   * of from a stale in-memory copy of the pre-compaction history.
   */
  private finishSupersededCompaction(reason: string, detail: string): number {
    console.warn(`[AgentExecutor] Compaction superseded (${reason}): ${detail}`)
    try {
      this.session.getWorkspace().insertLog('warn', 'runtime', 'compaction_superseded', null, detail, { trigger: reason })
    } catch { /* non-fatal */ }
    const newChatTokens = this.reloadSessionFromLoop()
    this.emitRuntimeEvent('loop.compaction_superseded', { reason, detail, new_token_count: newChatTokens })
    return newChatTokens
  }

  /**
   * Emit a `tool.started` + `tool.completed`/`tool.failed` pair for a tool
   * outcome the loop synthesized itself — i.e. one that never reached
   * `ToolRegistry.executeTool` and therefore never emitted from the choke
   * point. Keeps every LLM-visible tool_result observable on the umbilical.
   */
  private emitSyntheticToolEvents(
    name: string,
    id: string | undefined,
    input: unknown,
    result: { content: string; isError: boolean }
  ): void {
    try {
      const base: Record<string, unknown> = {
        filePath: this.session.getWorkspace().getFilePath(),
        name,
        ...(id ? { id } : {}),
        input: stripInternalToolFlags(input),
      }
      emitUmbilicalEvent({ event_type: 'tool.started', agentId: this.config.id, loop: this.umbilicalLoop(), payload: base })
      emitUmbilicalEvent({
        event_type: result.isError ? 'tool.failed' : 'tool.completed',
        agentId: this.config.id, loop: this.umbilicalLoop(),
        payload: { ...base, result: { content: result.content, isError: result.isError }, isError: result.isError },
      })
    } catch { /* observability must never break the loop */ }
  }

  /**
   * Emit ONLY `tool.started` for a call that is now in-flight but whose terminal
   * event is emitted later by the real execution (async-restricted approval).
   * Stamps the executor's agent id so a callback-driven resume still reaches the
   * per-agent bus. See executeAsyncTool + Blocker 5.
   */
  private emitToolStarted(name: string, id: string | undefined, input: unknown): void {
    try {
      emitUmbilicalEvent({
        event_type: 'tool.started',
        agentId: this.config.id, loop: this.umbilicalLoop(),
        payload: {
          filePath: this.session.getWorkspace().getFilePath(),
          name,
          ...(id ? { id } : {}),
          input: stripInternalToolFlags(input),
        },
      })
    } catch { /* observability must never break the loop */ }
  }

  /**
   * Pair a previously-emitted enqueue-time `tool.started` with a terminal
   * `tool.failed` for a call that was denied before it ever ran (async-restricted
   * rejection). Keeps the one-started-one-terminal invariant per tool_use id.
   */
  private emitSyntheticToolFailedForStarted(name: string, id: string | undefined, input: unknown, reason: string): void {
    try {
      emitUmbilicalEvent({
        event_type: 'tool.failed',
        agentId: this.config.id, loop: this.umbilicalLoop(),
        payload: {
          filePath: this.session.getWorkspace().getFilePath(),
          name,
          ...(id ? { id } : {}),
          input: stripInternalToolFlags(input),
          result: { content: reason, isError: true },
          isError: true,
        },
      })
    } catch { /* observability must never break the loop */ }
  }

  /**
   * Hand the renderer the `adf_loop` seq of the row that now holds this batch's
   * tool results. Pure metadata: nothing on screen changes, and nothing is
   * emitted when the insert was buffered for retry (no seq exists yet) or when
   * the batch produced no tool_result blocks.
   */
  private emitToolResultSeq(msg: LLMMessage, blocks: ContentBlock[]): void {
    if (typeof msg.seq !== 'number') return
    const toolUseIds = blocks
      .filter((b): b is ContentBlock & { type: 'tool_result'; tool_use_id: string } =>
        b.type === 'tool_result' && typeof b.tool_use_id === 'string')
      .map((b) => b.tool_use_id)
    if (toolUseIds.length === 0) return
    this.emitEvent({
      type: 'loop_seq',
      payload: { seq: msg.seq, toolUseIds },
      timestamp: Date.now()
    })
  }

  /**
   * Write targets for a `tool_call_result` payload, plus this agent's document
   * path, so the chat panel can skip the document re-read for writes that did
   * not touch it. Returns `{}` when the target is not determinable — the
   * renderer then refreshes exactly as it always did. Paths only: the write's
   * `content` must never ride along.
   */
  private documentTargets(name: string, input: unknown): ToolCallResultTargets {
    const targetPaths = deriveToolTargetPaths(name, input)
    if (!targetPaths) return {}
    try {
      return { targetPaths, documentPath: this.session.getWorkspace().getDocumentPath() }
    } catch {
      // Workspace gone mid-turn — "target known, document unknown" already
      // means "refresh anyway" on the renderer side.
      return { targetPaths }
    }
  }

  /**
   * This executor's loop name for umbilical stamping. Main returns 'main'
   * explicitly (emitUmbilicalEvent leaves it off the envelope) so it is never
   * mistaken for "not given" and filled from an inherited inner-loop context.
   */
  private umbilicalLoop(): string | undefined {
    try {
      return this.session.getWorkspace().getLoopName() || 'main'
    } catch {
      return undefined
    }
  }

  /** Umbilical emission from executor state transitions — never fatal. */
  private emitRuntimeEvent(eventType: string, payload: Record<string, unknown>): void {
    try {
      // Stamp the executor's own agent id explicitly. Resolvers driven from an
      // HTTP callback (resolveHilTask/resolveAsk/resolveSuspend) run with no
      // withSource scope, so the async-local agent id is null and the event
      // would otherwise be dropped by the per-agent bus.
      emitUmbilicalEvent({ event_type: eventType, agentId: this.config.id, loop: this.umbilicalLoop(), payload })
    } catch { /* best-effort */ }
  }

  private emitEvent(event: AgentExecutionEvent): void {
    this.emit('event', event)
    // Route executor events onto the umbilical as well. This is the ONLY place
    // executor state transitions reach taps and external /events consumers — the
    // raw `agent.event` daemon envelope that used to mirror every executor event
    // has been retired, so each observable transition must map to a typed event
    // here (or be deliberately excluded — see the default branch).
    const rawPayload = (event.payload as Record<string, unknown>) ?? {}
    const payload = { filePath: this.session.getWorkspace().getFilePath(), ...rawPayload }
    const agentId = this.config.id
    const loop = this.umbilicalLoop()
    switch (event.type) {
      // tool_call_start / tool_call_result deliberately do NOT map onto the
      // umbilical here. `ToolRegistry.executeTool` is the choke point that emits
      // tool.* for every invocation (LLM loop, sandbox, shell). Mapping here as
      // well would double-emit for LLM-driven calls. Synthetic tool outcomes
      // that never reach the registry (ask intercept, disabled tool, HIL denial,
      // async task references) go through emitSyntheticToolEvents instead.
      case 'turn_complete':
        // An interrupted turn answered nothing: its absorbed ids ride on to
        // the replay that does.
        emitUmbilicalEvent({ event_type: 'turn.completed', agentId, loop, timestamp: event.timestamp, payload: { ...payload, ...(rawPayload.interrupted === true ? {} : this.takeAbsorbedTurnIds()) } })
        break
      case 'state_changed':
        emitUmbilicalEvent({ event_type: 'agent.state.changed', agentId, loop, timestamp: event.timestamp, payload })
        break
      case 'error':
        emitUmbilicalEvent({ event_type: 'agent.error', agentId, loop, timestamp: event.timestamp, payload: { event, ...this.takeAbsorbedTurnIds() } })
        break
      case 'context_injected': {
        // A system prompt / dynamic-instructions / loop_inject payload was added
        // to the loop. Emit provenance only — the raw content can hold the full
        // system prompt or injected user text, which must not leak to external
        // /events subscribers (same policy as config.changed).
        const contentLen = typeof rawPayload.content === 'string'
          ? Buffer.byteLength(rawPayload.content, 'utf-8')
          : undefined
        emitUmbilicalEvent({
          event_type: 'context.injected',
          agentId,
          loop,
          timestamp: event.timestamp,
          payload: {
            filePath: payload.filePath,
            ...(rawPayload.category !== undefined ? { category: rawPayload.category } : {}),
            ...(rawPayload.origin !== undefined ? { origin: rawPayload.origin } : {}),
            ...(rawPayload.key !== undefined ? { key: rawPayload.key } : {}),
            ...(rawPayload.delivery !== undefined ? { delivery: rawPayload.delivery } : {}),
            ...(contentLen !== undefined ? { bytes: contentLen } : {}),
          },
        })
        break
      }
      default:
        // Deliberately NOT mapped onto the umbilical:
        //  - document_updated / file_updated: already covered by
        //    the workspace's file.written event (these fire only on fs_write,
        //    which writes through workspace.writeFile → file.written).
        //  - inter_agent_message: covered by message.received / message.sent /
        //    message.queued, emitted from the workspace inbox/outbox choke point
        //    (this executor type is UI-only and not emitted here).
        //  - trigger_message: the turn it initiates is observable via
        //    turn.completed; message-driven triggers are covered by message.received.
        //  - loop_seq: a renderer bookkeeping stamp (which adf_loop row already
        //    holds entries the chat panel showed before the row existed). It
        //    carries no content and no state transition.
        //  - chat_updated, autosaved, response_metadata: UI-only. Model-call
        //    metadata is already carried by llm.completed. text/thinking delta
        //    batches are opt-in via turn.delta.
        break
    }
  }

  /** `absorbed_turn_ids` for the turn's terminal event: interrupts it answered in-turn. */
  private takeAbsorbedTurnIds(): { absorbed_turn_ids?: string[] } {
    if (this.absorbedTurnIds.length === 0) return {}
    const ids = this.absorbedTurnIds
    this.absorbedTurnIds = []
    return { absorbed_turn_ids: ids }
  }

  private hashString(str: string): string {
    let hash = 0
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i)
      hash = ((hash << 5) - hash) + char
      hash = hash & hash // Convert to 32bit integer
    }
    return hash.toString(36)
  }

  /**
   * Snapshot files referenced by {{<path>}} placeholders in `sources` (incl.
   * mind.md) and hash their contents for the prompt cache key. See
   * prompt-file-injection.ts for resolution semantics (files-only, single pass).
   */
  private snapshotInjectedFiles(sources: string): { hash: string; referenced: string[] } {
    if (this.injectedFileSnapshots === null) this.injectedFileSnapshots = new Map()
    const snap = this.injectedFileSnapshots
    const ws = this.session.getWorkspace()
    const referenced = collectInjectedFiles(sources, (p) => ws.readFile(p), snap)
    const hash = this.hashString(referenced.map(p => `${p}\x02${snap.get(p)}`).join('\x01'))
    return { hash, referenced }
  }

  /**
   * Replace {{<path>}} placeholders with the snapshotted contents of the named
   * adf_files entry. Single pass — injected content is not re-scanned, so a file
   * cannot chain-inject another (no recursion). Resolves only against adf_files
   * via the workspace file API, never adf_identity / adf_meta / adf_config, so it
   * cannot surface gated rows. A missing path renders a visible marker so typos
   * are auditable rather than silently empty.
   */
  private resolveFilePlaceholders(text: string): string {
    if (this.injectedFileSnapshots === null) this.injectedFileSnapshots = new Map()
    const ws = this.session.getWorkspace()
    return resolveInjectedFiles(text, (p) => ws.readFile(p), this.injectedFileSnapshots)
  }

  private buildSystemPrompt(): string {
    const live = this.basePromptSource?.()
    if (typeof live === 'string' && live !== this.basePrompt) {
      this.basePrompt = live
      this.systemPromptMemo = null
    }
    // Short-circuit for the steady state: nothing that feeds the prompt has
    // moved since the last build, so re-deriving the cache key (assemblePrompt,
    // a placeholder scan, a char-loop hash over every injected file and a
    // JSON.stringify of the config projection) would only prove that again.
    // `updated_at` is the same config-change signal buildToolSnapshot keys on;
    // the snapshot map identity+size covers injected files, which are read once
    // per session and cleared (map → null) on reset/compaction; and the cached
    // entry itself is dropped by resetContextState/updateConfig.
    const memo = this.systemPromptMemo
    if (
      memo &&
      memo.promptCache === this.systemPromptCache &&
      memo.updatedAt === this.config.metadata?.updated_at &&
      memo.snapshots === this.injectedFileSnapshots &&
      memo.snapshotSize === (this.injectedFileSnapshots?.size ?? -1)
    ) {
      return memo.prompt
    }

    const prompt = this.assembleSystemPrompt()
    this.systemPromptMemo = {
      promptCache: this.systemPromptCache,
      updatedAt: this.config.metadata?.updated_at,
      snapshots: this.injectedFileSnapshots,
      snapshotSize: this.injectedFileSnapshots?.size ?? -1,
      prompt,
    }
    return prompt
  }

  /**
   * Read the app system prompt from the host's settings at every turn, so an
   * edit applies at the next turn, not the next start. A non-string value
   * keeps the prompt the executor has.
   */
  setBasePromptSource(read: (() => unknown) | null): void {
    this.basePromptSource = read
  }

  /** The app system prompt this executor assembles with now. */
  getBasePrompt(): string {
    return this.basePrompt
  }

  private assembleSystemPrompt(): string {
    const enabledToolNames = this.config.tools
      .filter(t => t.enabled)
      .map(t => t.name)
      .sort()
    const enabledTools = new Set(enabledToolNames)

    // Assemble the conditional sections BEFORE snapshotting. Placeholders do not
    // live only in the base prompt and the instructions: a tool prompt can carry
    // one too (`_skills` embeds {{skills-registry.json}}). Scanning only
    // basePrompt+instructions left those files out of injectedFilesHash, so the
    // cache key never moved when they changed and the model kept the first
    // snapshot for the life of the process. assemblePrompt is a pure string
    // join, so running it on the cache-hit path costs nothing worth saving.
    // Bare prompt: the system prompt is the agent's own instructions and nothing
    // else. Every block below that the RUNTIME contributes is skipped. Per-turn
    // dynamic instructions are NOT part of this — the four
    // `context.dynamic_instructions` checkboxes are their only gate.
    //
    // The base+sections text is assembled even when the mode omits it: the
    // composition receipt in the config panel prices every layer so the owner
    // can compare modes without switching. Only what actually reaches the
    // prompt is snapshotted/hashed (see below); the off-mode measurement
    // resolves against a throwaway copy of the snapshot.
    const bare = this.config.bare_prompt === true
    const includeBase = !bare && this.config.include_base_prompt !== false
    const fullSections = assemblePrompt({
      config: this.config,
      basePrompt: this.basePrompt,
      toolPrompts: this.toolPrompts,
      enabledTools,
      shellEnabled: enabledTools.has('adf_shell'),
      network: this.networks.get(this.config.id),
    })
    const assembledSections = includeBase ? fullSections : ''

    // Snapshot files referenced via {{<path>}} across everything that actually
    // reaches the prompt (mind.md among them). Read once per session and cleared
    // on reset, so the injected copy is stable mid-session and refreshes only on
    // compaction/clear. In bare mode only the instructions reach the prompt, so
    // only they are scanned — a {{path}} the owner wrote there still resolves.
    const { hash: injectedFilesHash } = this.snapshotInjectedFiles(
      bare
        ? this.config.instructions
        : `${this.basePrompt}\n${assembledSections}\n${this.config.instructions}`
    )

    const configHash = this.hashString(
      JSON.stringify({
        name: this.config.name,
        instructions: this.config.instructions,
        // The app system prompt can change mid-session (setBasePromptSource).
        base_prompt: this.hashString(this.basePrompt),
        include_base_prompt: this.config.include_base_prompt,
        bare_prompt: this.config.bare_prompt,
        tools: enabledToolNames,
        autonomous: this.config.autonomous,
        idle_reminder: this.config.context?.dynamic_instructions?.idle_reminder !== false,
        compute_browser: shouldIsolate(this.config, this.networks.get(this.config.id)) && this.config.compute?.browser !== false,
        // Loop roster + loop_manage drive the '## Your Loops' section below.
        // `undefined` for the loop-less majority, so JSON.stringify drops the
        // key entirely and their hash is unchanged from before loops existed.
        loops: this.config.loops?.length
          ? this.config.loops.map(l => `${l.name}:${l.enabled === false ? 0 : 1}:${l.goal}`)
          : undefined,
      })
    )

    // Check cache
    let cachedPrompt: string
    if (
      this.systemPromptCache &&
      this.systemPromptCache.injectedFilesHash === injectedFilesHash &&
      this.systemPromptCache.configHash === configHash
    ) {
      // Cache hit!
      cachedPrompt = this.systemPromptCache.cachedPrompt
    } else {
      // Cache miss - build prompt. mind.md is injected via the {{mind.md}}
      // placeholder (resolved below), not a bespoke block.
      const SEP = '\n\n---\n\n'
      const parts: string[] = []
      if (assembledSections.trim()) {
        parts.push(assembledSections)
      }
      // Bare mode drops the heading too: it is our text, not the owner's.
      const instructionsBlock = this.config.instructions.trim()
        ? (bare
            ? this.config.instructions
            : `## Agent-Specific Instructions\n\n${this.config.instructions}`)
        : ''
      if (instructionsBlock) parts.push(instructionsBlock)

      // Runtime-authored blocks: identity, loops, multimodal. Built regardless
      // of mode so the receipt can price them; only appended when not bare.
      const runtimeBlocks: string[] = []

      // Agent identity — include model/provider so the agent knows what it's
      // running on.
      const identityLines = [`Your name is "${this.config.name}".`]
      if (this.config.model?.provider) identityLines.push(`Provider: ${this.config.model.provider}.`)
      if (this.config.model?.model_id) identityLines.push(`Model: ${this.config.model.model_id}.`)
      runtimeBlocks.push(`## Your Identity\n\n${identityLines.join(' ')}`)

      // Inner loops — main only. A side loop gets its own preamble through
      // `instructions`, and its derived config carries `loops: []`: with
      // loop_manage granted, this section would tell it that it is main with
      // no loops yet. Null (nothing added) for main only with no loops AND
      // loop_manage off — the opt-out that keeps its prompt byte-identical to
      // the pre-loops one.
      const isSideLoop = this.approvalLoopName() !== MAIN_LOOP
      const loopsSection = isSideLoop ? null : buildMainLoopsSection(this.config.loops, {
        loopManageEnabled: enabledTools.has('loop_manage'),
        loopSendEnabled: enabledTools.has('loop_send'),
        loopListEnabled: enabledTools.has('loop_list')
      })
      if (loopsSection) runtimeBlocks.push(loopsSection)

      // Multimodal perception guidance (only when at least one modality is enabled)
      const enabledModalities: string[] = []
      if (this.isMultimodalEnabled('image')) enabledModalities.push('image')
      if (this.isMultimodalEnabled('audio')) enabledModalities.push('audio')
      if (this.isMultimodalEnabled('video')) enabledModalities.push('video')
      if (enabledModalities.length > 0) {
        const modalityList = enabledModalities.join(', ')
        runtimeBlocks.push(
          '## Multimodal Perception\n\n' +
          `You have native ${modalityList} perception enabled. ` +
          'Two ways to perceive media:\n\n' +
          '1. **MCP content blocks** — MCP tools that return media as proper content blocks (type: image/audio) are automatically provided to you.\n' +
          '2. **fs_read** — if you have base64-encoded media data (e.g. from a tool that returns it as text), ' +
          'save it to a file using `fs_write` with `encoding: "base64"` and the appropriate `mime_type`, ' +
          'then read it back with `fs_read`. The runtime will detect the media type and attach it natively so you can see/hear it.'
        )
      }

      // Runtime-authored, so bare mode omits them like everything else.
      if (!bare) parts.push(...runtimeBlocks)

      // State management guidance is provided by the 'state_management' tool
      // prompt section (assemblePrompt), gated on sys_set_state and on
      // include_base_prompt so disabling the base prompt drops it too.

      // Messaging guidance is provided by the '_messaging' tool prompt section
      // (assemblePrompt), gated on messaging.receive. Mesh topology is injected
      // separately via dynamic instructions to avoid cache invalidation.

      // Resolve {{<path>}} file placeholders over the whole assembled prompt
      // (single pass — injected content is not re-scanned, so no recursion).
      // The autonomous sections are appended after resolution, so a {{path}}
      // in their settings text stays literal.
      const autonomousSuffix = this.autonomousSuffix()
      cachedPrompt = this.resolveFilePlaceholders(parts.join(SEP)) + (bare ? '' : autonomousSuffix)

      const counter = getTokenCounterService()
      const provider = this.tokenizerProviderId()
      const countTokens = counter.bindTokenizer(provider)
      let promptTokens: number | undefined
      const snapshot = this.injectedFileSnapshots ?? new Map<string, string>()

      this.systemPromptCache = {
        injectedFilesHash,
        configHash,
        cachedPrompt,
        gptBytes: counter.resolveTokenizer(provider) === 'gpt' ? Buffer.byteLength(cachedPrompt) : undefined,
        promptHash: createHash('sha256').update(cachedPrompt).digest('hex'),
        get promptTokens() { return promptTokens ??= countTokens(cachedPrompt) },
        diagnostics: () => {
          const workspace = this.session.getWorkspace()
          // Price every layer in its rendered form. Off-mode placeholder
          // reads stay in this copy and never change the sent prompt.
          const scratch = new Map(snapshot)
          const measureLayer = (text: string): number => text.trim()
            ? countTokens(resolveInjectedFiles(text, (path) => workspace.readFile(path), scratch))
            : 0
          return {
            promptParts: {
              base_and_sections: measureLayer(fullSections),
              runtime_blocks: measureLayer(runtimeBlocks.join(SEP)) + countTokens(autonomousSuffix),
              instructions: measureLayer(instructionsBlock),
            },
            injectedFiles: measureInjectedFiles(snapshot, countTokens),
          }
        },
      }
    }

    return cachedPrompt
  }

  /**
   * Autonomous-mode sections, runtime-authored like the other runtime blocks
   * (bare mode omits them). Appended outside assemblePrompt so they apply even
   * when the base prompt is excluded; text is settings-editable like any
   * other section.
   */
  private autonomousSuffix(): string {
    if (!this.config.autonomous) return ''
    const sections = [this.toolPrompts['_autonomous'] ?? DEFAULT_TOOL_PROMPTS['_autonomous'] ?? '']
    if (this.idleReminderEnabled()) sections.push(this.toolPrompts['_idle_reminder'] ?? DEFAULT_TOOL_PROMPTS['_idle_reminder'] ?? '')
    return sections.filter(text => text.trim()).map(text => '\n\n---\n\n' + text).join('')
  }

  /** The owner's idle-reminder checkbox, for an agent that can actually yield. */
  private idleReminderEnabled(): boolean {
    return this.config.context?.dynamic_instructions?.idle_reminder !== false && this.canSetState()
  }

  /**
   * Build per-turn dynamic instructions (inbox status, context limit warning).
   * Returned as a string to be injected via `dynamicInstructions` on the
   * provider call, keeping the system prompt stable for prompt caching.
   */
  private buildDynamicInstructions(chatTokens: number, compactThreshold: number): string | undefined {
    // Deliberately NOT gated on bare_prompt: the composition setting governs
    // the static system prompt only. Every per-turn injection below has its
    // own `context.dynamic_instructions` checkbox, and those are the one place
    // an owner turns them off (the v30 migration ticked all four off for
    // agents that were already bare, so their behaviour did not move).
    const parts: string[] = []
    const di = this.config.context?.dynamic_instructions

    // Inbox status — only prompt about unread messages (read messages are already processed)
    if (di?.inbox_hints !== false && this.config.messaging?.inbox_mode) {
      const workspace = this.session.getWorkspace()
      const unread = workspace.getUnreadCount()
      if (unread > 0) {
        let inboxHint = this.dynamicPrompt('dyn_inbox_hint', { unread: String(unread) })
        // When adapters are configured, add reply guidance
        if (this.config.adapters && Object.keys(this.config.adapters).length > 0) {
          const routing = this.dynamicPrompt('dyn_inbox_reply_routing')
          if (routing) inboxHint = inboxHint ? `${inboxHint} ${routing}` : routing
        }
        if (inboxHint) parts.push(inboxHint)
      }
    }

    // Context limit warnings — tiered, each fires only once.
    // 'none' → 'soft' (15k before threshold) → 'imminent' (5k before threshold).
    if (di?.context_warning !== false && this.toolRegistry.get('loop_compact')) {
      const tokensUntilThreshold = compactThreshold - chatTokens
      const warningVars = () => ({
        chat_tokens: chatTokens.toLocaleString(),
        threshold: compactThreshold.toLocaleString(),
        tokens_until: tokensUntilThreshold.toLocaleString(),
      })
      // In a small model context the fixed distances would warn from the first request on.
      const scale = this.provider?.contextLimit?.() ? Math.min(1, compactThreshold / DEFAULT_COMPACT_THRESHOLD) : 1
      const softAt = 15000 * scale
      const imminentAt = 5000 * scale
      if (tokensUntilThreshold <= imminentAt && tokensUntilThreshold > 0 && this.compactionWarningTier !== 'imminent') {
        this.compactionWarningTier = 'imminent'
        const warning = this.dynamicPrompt('dyn_context_warning_imminent', warningVars())
        if (warning) parts.push(warning)
      } else if (tokensUntilThreshold <= softAt && tokensUntilThreshold > imminentAt && this.compactionWarningTier === 'none') {
        this.compactionWarningTier = 'soft'
        const warning = this.dynamicPrompt('dyn_context_warning_soft', warningVars())
        if (warning) parts.push(warning)
      }
    }

    // Mesh topology — injected as dynamic instructions to keep the system prompt stable.
    // Only emits when the topology changes (agent joins/leaves/updates).
    if (di?.mesh_updates !== false && this.meshContextFn && this.config.messaging?.receive) {
      const agents = this.meshContextFn()
      // Snapshot ONLY what is rendered below. It used to stringify whatever the
      // provider returned — full signed agent cards, whose `signed_at` moves on
      // every build — so the comparison never matched and this block shipped
      // with every request instead of on topology change.
      const currentSnapshot = JSON.stringify(agents.map(a => [a.handle, a.description]))
      if (currentSnapshot !== this.lastMeshSnapshot) {
        this.lastMeshSnapshot = currentSnapshot
        if (agents.length > 0) {
          const agentList = agents.map(a => `- **${a.handle}**: ${a.description}`).join('\n')
          const update = this.dynamicPrompt('dyn_mesh_update', { agent_list: this.applyContentLimit(agentList) })
          if (update) parts.push(update)
        } else {
          const update = this.dynamicPrompt('dyn_mesh_update_empty')
          if (update) parts.push(update)
        }
      }
    }

    return parts.length > 0 ? parts.join('\n\n') : undefined
  }

  // Registration alone does not grant a tool: disabled tools remain in the
  // registry. Hidden tools can still be invoked through code or the shell.
  private canSetState(): boolean {
    return this.config.tools.find(t => t.name === 'sys_set_state')?.enabled === true
      && this.toolRegistry.get('sys_set_state') !== undefined
  }

  /**
   * Resolve a dynamic instruction template (settings override → default) and
   * substitute `{{token}}` placeholders. Lenient: tokens without a provided
   * value are left as-is, and a blanked template suppresses that injection.
   */
  private dynamicPrompt(key: string, vars?: Record<string, string>): string {
    let text = this.toolPrompts[key] ?? DEFAULT_DYNAMIC_PROMPTS[key] ?? ''
    if (!text.trim()) return ''
    if (vars) {
      for (const [token, value] of Object.entries(vars)) {
        text = text.split(`{{${token}}}`).join(value)
      }
    }
    return text
  }

  /**
   * Take every queued owner chat, oldest first, for delivery into the running
   * turn. Their ids complete with that turn (absorbed_turn_ids); `chat.delivered`
   * says so right away, so a client stops showing them as queued.
   */
  private takeQueuedChats(delivery: 'turn_start' | 'next_step'): (AdfEventDispatch | AdfBatchDispatch)[] {
    const chats = this.pendingChats.splice(0)
    if (chats.length === 0) return chats
    const ids = chats.flatMap(chat => chat.turnId ? [chat.turnId] : [])
    this.absorbedTurnIds.push(...ids)
    this.emitRuntimeEvent('chat.delivered', { delivery, count: chats.length, turn_ids: ids })
    return chats
  }

  /**
   * Fold one model response into the owner-chat state. `didWork`: the model
   * will see results of calls in it that aren't visible output. The turn's
   * first such response makes everything the owner saw so far, that response
   * included, a status line: it all came before any tool results. Otherwise
   * visible output answers, including in the response that ends the turn,
   * whose tool results the model never sees.
   */
  private noteOwnerChatResponse(visible: boolean, didWork: boolean): void {
    if (this.ownerChat === 'none') return
    if (didWork && !this.turnDidWork) {
      this.ownerChat = 'unanswered'
      this.turnDidWork = true
    } else if (visible) {
      this.ownerChat = 'answered'
    }
  }

  /**
   * The owner said something mid-turn and is waiting for a reply: a delivered
   * chat, or answers to an ask. It has not been worked on yet, so the next
   * status line shown for it does not answer it either.
   */
  private noteOwnerInput(): void {
    this.ownerChat = 'unanswered'
    this.turnDidWork = false
  }

  /**
   * The turn is about to end with nothing the owner can see since their chat:
   * only thinking, or a bare state change. Tell the model, through the loop
   * like any other input, so it can reply. Returns whether the notice went in.
   */
  private noteSilentTurn(): boolean {
    if (this.ownerChat !== 'unanswered') return false
    if (this.getState() === 'stopped' || this._interruptRestart || this._ownerStateTransitionRequested) return false
    try {
      this.session.getWorkspace().insertLog('warn', 'executor', 'silent_turn', null, 'Turn would have ended without a reply to the owner; asked the model to reply')
    } catch { /* observability is never fatal */ }
    this.addRuntimeNotice(`[System] ${SILENT_TURN_NOTICE}`)
    return true
  }

  /**
   * Model input the runtime writes itself (nudges, recovery notices). It goes
   * into history as a user row and to the live view with the exact text the
   * model receives; parseLoopToDisplay shows the row as a System notice.
   * Its text must start with one of RUNTIME_NOTICE_PREFIXES.
   */
  private addRuntimeNotice(text: string): void {
    const message: LLMMessage = { role: 'user', content: [{ type: 'text', text }] }
    this.session.addMessage(message)
    this.session.flushToLoop()
    this.emitEvent({
      type: 'context_injected',
      payload: { category: 'runtime', content: text, ...(message.seq !== undefined ? { seq: message.seq } : {}) },
      timestamp: Date.now()
    })
  }

  /** Deliver queued chats as consecutive user rows after the turn's trigger. */
  private deliverQueuedChatsAtTurnStart(): void {
    // They queued while nothing was working (a scheduled successor, a manual
    // compaction): delivering them here is the restart they asked for.
    if (this.deliverQueuedChats('turn_start') > 0) this._interruptRestart = false
  }

  /**
   * Deliver every queued chat, oldest first, as its own user row with its full
   * content — at turn start, or at a model boundary mid-turn (after the tool
   * results the agent was working on). Rows already in the loop are not
   * written twice. Returns how many chats were taken.
   */
  private deliverQueuedChats(delivery: 'turn_start' | 'next_step'): number {
    const chats = this.takeQueuedChats(delivery)
    if (chats.length > 0) this.noteOwnerInput()
    if (chats.some(isOwnerDispatch)) ownerWrote(this.config.id)
    for (const chat of chats) {
      if (this.preAppendedRowAlreadyInSession(chat)) continue
      const content = this.buildTriggerContent(chat)
      const message: LLMMessage = { role: 'user', content }
      this.session.addMessage(message, undefined, { skipLoop: isPreAppendedDispatch(chat), seq: preAppendedLoopSeq(chat) })
      this.session.flushToLoop()
      const attachments = Array.isArray(content) ? attachmentsOf(content) : []
      this.emitTriggerMessage(chat.turnId, {
        type: 'trigger_message',
        payload: {
          content: this.contentBlocksToText(content),
          triggerType: 'chat',
          ...(message.seq !== undefined ? { seq: message.seq } : {}),
          ...(attachments.length > 0 ? { attachments } : {})
        },
        timestamp: Date.now()
      })
    }
    return chats.length
  }

  /** Run the oldest queued chat as the next turn; the rest ride it
   *  (deliverQueuedChatsAtTurnStart). False when nothing is queued. */
  private replayQueuedChats(): boolean {
    const next = this.pendingChats.shift()
    if (!next) return false
    // The replay raises the chat's trigger event; only the session that sent it
    // skips it (echoOrigin).
    this._skipNextTriggerEvent = false
    this.scheduleReentrantTurn(next)
    return true
  }

  /**
   * Stop/unload/off: the only paths that may drop queued owner chats, and
   * never silently. `chat.discarded` names the undelivered ids (`turn_ids`)
   * and the delivered ones whose turn was cut off (`unanswered_turn_ids`);
   * a System notice goes to the live transcript, adf_logs and the loop.
   */
  private discardQueuedChats(reason: 'stopped' | 'off'): void {
    // An in-flight tool result must close its exchange before records land.
    if (this.activeAgentTurnCount === 0) this.flushOwnerCommandRecords()
    this.ownerCommandRecordsClosed = true
    const chats = this.pendingChats.splice(0)
    const unanswered = this.absorbedTurnIds.splice(0)
    if (this.runningTurnId && !unanswered.includes(this.runningTurnId)) unanswered.push(this.runningTurnId)
    if (chats.length === 0 && unanswered.length === 0) return
    const ids = chats.flatMap(chat => chat.turnId ? [chat.turnId] : [])
    this.emitRuntimeEvent('chat.discarded', {
      reason, count: chats.length, turn_ids: ids,
      ...(unanswered.length > 0 ? { unanswered_turn_ids: unanswered } : {}),
    })
    if (chats.length === 0) return
    const quoted = chats.map((chat) => {
      const text = this.contentBlocksToText(this.buildTriggerContent(chat)).replace(/\s+/g, ' ').trim()
      return JSON.stringify(text.length > 200 ? `${text.slice(0, 199)}…` : text)
    })
    const notice = `[System] ${chats.length} queued owner message${chats.length === 1 ? ' was' : 's were'} discarded undelivered ` +
      `(${reason === 'off' ? 'agent turned off' : 'agent stopped'}): ${quoted.join(', ')}`
    try {
      this.session.getWorkspace().insertLog('warn', 'executor', 'chat_discarded', null, notice.slice(0, 500), { reason, turn_ids: ids })
    } catch { /* observability is never fatal */ }
    this.emitEvent({ type: 'context_injected', payload: { category: 'runtime', content: notice }, timestamp: Date.now() })
    this.pendingDiscardNotice = this.pendingDiscardNotice ? `${this.pendingDiscardNotice}\n${notice}` : notice
    if (this.activeAgentTurnCount === 0) this.writeDiscardNotice()
  }

  /** Persist the discard notice once no turn can still be writing rows. */
  private writeDiscardNotice(): void {
    const text = this.pendingDiscardNotice
    if (!text) return
    this.pendingDiscardNotice = null
    try {
      this.session.addMessage({ role: 'user', content: [{ type: 'text', text }] })
      this.session.flushToLoop()
    } catch (error) {
      console.warn('[AgentExecutor] discard notice write failed:', error)
    }
  }

  private buildTriggerMessage(dispatch: AdfEventDispatch | AdfBatchDispatch): string {
    // Batch dispatch: summarize the batch
    if ('events' in dispatch) {
      const types = dispatch.events.map(e => e.type)
      const header = `A batch of ${dispatch.count} events fired: ${[...new Set(types)].join(', ')}.`
      const changes = fileChanges(dispatch)?.map(fileChangeOf)
      if (!changes) return `${header} Check your inbox/tasks for details.`
      const files = changes.map(d => `- ${d.operation}: ${d.path}`).join('\n')
      const diffs = changes.flatMap(d => d.diff || []).join('\n')
      return diffs
        ? `${header}\n\n${this.applyContentLimit(`${files}\n\nChanges:\n\n${diffs}`)}\n\nUse fs_read to see the full files if you need more context.`
        : `${header}\n\n${this.applyContentLimit(files)}`
    }

    const { event } = dispatch
    switch (event.type) {
      case 'chat': {
        const d = event.data as ChatEventData
        const textBlock = d.message.content_json?.find((b: ContentBlock) => b.type === 'text')
        return (textBlock && 'text' in textBlock ? textBlock.text : null)
          ?? 'The user has manually triggered you. Review the document and respond.'
      }
      case 'inbox': {
        const d = event.data as InboxEventData
        // Owner-originated messages (fleet map group command) are direct
        // instructions from the principal — inline them verbatim like chat
        // instead of hiding them behind the msg_read summary. No prefix: the
        // user role already says who's speaking.
        if (d.message.source === 'user') {
          return this.applyContentLimit(String(d.message.content))
        }
        // Agent scope: build summary from inbox state
        if (dispatch.scope === 'agent') {
          return this.buildInboxSummaryMessage()
        }
        return `You received a message from agent "${d.message.from}": ${this.applyContentLimit(d.message.content)}`
      }
      case 'timer': {
        return timerTriggerText((event.data as TimerEventData).timer)
      }
      case 'startup':
        return 'Agent started. Review your mind for context and take any startup actions.'
      case 'file_change': {
        const d = event.data as FileChangeEventData
        const header = `A file has been ${d.operation}: ${d.path}`
        if (d.diff) {
          return `${header}\n\nChanges:\n\n${this.applyContentLimit(d.diff)}\n\nUse fs_read to see the full file if you need more context.`
        }
        return header
      }
      case 'outbox': {
        const d = event.data as OutboxEventData
        return `An outbound message was sent to "${d.message.to}": ${this.applyContentLimit(d.message.content)}`
      }
      case 'tool_call': {
        const d = event.data as ToolCallEventData
        return [
          `A tool call has been intercepted.`,
          `Tool: ${d.toolName}`,
          `Args: ${this.applyContentLimit(JSON.stringify(d.args))}`,
          `The call is pending. Use db_query on adf_tasks to monitor, or wait for on_task_complete.`
        ].join('\n')
      }
      case 'task_create': {
        const d = event.data as import('../../shared/types/adf-event.types').TaskCreateEventData
        const parts = [
          `A task has been created.`,
          `Task ID: ${d.task.id}`,
          `Tool: ${d.task.tool}`,
          `Status: ${d.task.status}`
        ]
        if (d.task.requires_authorization) parts.push(`Requires authorized code to resolve.`)
        return parts.join('\n')
      }
      case 'task_complete': {
        const d = event.data as TaskCompleteEventData
        const parts = [
          `A task has completed.`,
          `Task ID: ${d.task.id}`,
          `Tool: ${d.task.tool}`,
          `Status: ${d.task.status}`
        ]
        if (d.task.result) parts.push(`Result: ${this.applyContentLimit(d.task.result)}`)
        if (d.task.error) parts.push(`Error: ${d.task.error}`)
        return parts.join('\n')
      }
      case 'log_entry': {
        const d = event.data as LogEntryEventData
        const parts = [
          `A log entry has been recorded.`,
          `Level: ${d.entry.level}`,
        ]
        if (d.entry.origin) parts.push(`Origin: ${d.entry.origin}`)
        if (d.entry.event) parts.push(`Event: ${d.entry.event}`)
        if (d.entry.target) parts.push(`Target: ${d.entry.target}`)
        parts.push(`Message: ${this.applyContentLimit(d.entry.message)}`)
        return parts.join('\n')
      }
      case 'llm_call': {
        const d = event.data as LlmCallEventData
        const parts = [
          `An LLM call completed.`,
          `Provider: ${d.provider}`,
          `Model: ${d.model}`,
          `Source: ${d.source}`,
          `Tokens: ${d.input_tokens} input, ${d.output_tokens} output`,
          `Latency: ${d.duration_ms}ms`,
          `Stop reason: ${d.stop_reason}`,
        ]
        if (d.cache_read_tokens !== undefined) parts.push(`Cache read tokens: ${d.cache_read_tokens}`)
        if (d.cache_write_tokens !== undefined) parts.push(`Cache write tokens: ${d.cache_write_tokens}`)
        if (d.reasoning_tokens !== undefined) parts.push(`Reasoning tokens: ${d.reasoning_tokens}`)
        // Provider-reported cost is exact; only a pricing-table figure is an estimate.
        if (d.cost_usd !== undefined) {
          parts.push(`${d.cost_source === 'provider' ? 'Cost' : 'Estimated cost'}: $${d.cost_usd.toFixed(6)}`)
        }
        return parts.join('\n')
      }
      default:
        return 'You have been triggered. Review the current state and respond.'
    }
  }

  private buildTriggerContent(dispatch: AdfEventDispatch | AdfBatchDispatch): string | ContentBlock[] {
    if ('event' in dispatch && dispatch.event.type === 'chat') {
      const d = dispatch.event.data as ChatEventData
      if (Array.isArray(d.message.content_json) && d.message.content_json.length > 0) {
        // Attachments live in Files; the message keeps references. Stored back
        // on the event so a second read neither decodes nor writes again.
        d.message.content_json = ingestMessageMedia(this.session.getWorkspace(), d.message.content_json)
        return d.message.content_json
      }
    }
    return this.buildTriggerMessage(dispatch)
  }

  private contentBlocksToText(content: string | ContentBlock[]): string {
    if (typeof content === 'string') return content
    const text = content
      .filter((b) => b.type === 'text' && b.text)
      .map((b) => b.text)
      .join('\n')
    return text || 'The user has manually triggered you. Review the attached content and respond.'
  }

  /** Build inbox summary for agent-scope inbox triggers. */
  private buildInboxSummaryMessage(): string {
    const workspace = this.session.getWorkspace()
    // Counts and the per-sender grouping come from SQL — the summary never
    // reads a body, so it must not pull every row (and attachment) into JS.
    const counts = workspace.getInboxCounts()
    const { bySender } = workspace.getUnreadInboxSummary()

    const summary = JSON.stringify({
      unread: counts.unread,
      read: counts.read,
      unread_by_sender: bySender,
    }, null, 2)

    return `[Inbox notification] New messages.\n\n${summary}\n\nRead with msg_read; reply with msg_send(parent_id: <inbox id>).`
  }

  /**
   * Strip tool_use and tool_result blocks from messages to fix provider compatibility issues.
   * Keeps text content and other non-tool blocks.
   */
  /**
   * Check if image_url blocks exist in the current session messages.
   * Used to decide whether stripping images is worth trying as an error recovery.
   */
  private tryStripImageBlocksAndRetry(_errorMsg: string): boolean {
    // A reference only reaches the provider as an image when this model takes images.
    const imagesSent = this.mediaSupport().image
    const messages = this.session.getMessages()
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'image_url') return true
          if (imagesSent && isImageRef(block)) return true
        }
      }
    }
    return false
  }

  /**
   * Strip image_url blocks from messages. Used when a provider chokes on image
   * content (malformed image, no vision support, etc).
   */
  private stripImageBlocks(messages: LLMMessage[]): LLMMessage[] {
    return messages.map((msg) => {
      if (typeof msg.content === 'string') return msg
      if (!Array.isArray(msg.content)) return msg

      // Preserve identity/metadata (seq, created_at) — dropping them here
      // would erase every [S<seq>] marker and timestamp for the rest of the
      // session and break the prompt-cache prefix.
      // References become text in this session only: the loop rows keep them.
      const filtered = msg.content
        .filter((block) => block.type !== 'image_url')
        .map((block): ContentBlock => isImageRef(block)
          ? { type: 'text', text: `[image removed after a provider error: ${fileRefText(block.file_ref!)}]` }
          : block)
      if (filtered.length === 0) {
        return { ...msg, content: '[Image content removed — provider does not support it]' }
      }
      return { ...msg, content: filtered }
    }).filter((msg) => {
      if (typeof msg.content === 'string' && msg.content === '[Image content removed — provider does not support it]') {
        return false
      }
      return true
    })
  }

}
