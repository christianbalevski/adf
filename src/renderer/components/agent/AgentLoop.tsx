import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, memo, lazy, Suspense, type RefObject } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { useAgentStore, selectLoopSlice, liveHeadOf, MAIN_LOOP, type AgentLogEntry, type PendingApprovalInfo, type PendingAsk } from '../../stores/agent.store'
import { useDocumentStore } from '../../stores/document.store'
import { agentNameOf } from '../../stores/failure-notices.store'
import { useMessageQueueStore, selectQueue, MAX_AUTOMATIC_SENDS } from '../../stores/message-queue.store'
import { useAppStore, selectChatColumnCapped, selectCanPromoteChat, type AppState } from '../../stores/app.store'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { lacksSeq, pickOldestSeq } from '../../hooks/live-seq'
import { rebindPendingRequests } from '../../hooks/approval-target'
import { captureAgentView, isCurrentAgentView } from '../../utils/agent-view'
import { deliverAfterCompaction, sendQueuedMessages, type ComposerDelivery } from '../../utils/queued-delivery'
import { sendComposerMessage, type SendRoute } from '../../utils/composer-send'
import { composerMedia, gateAttachments, type RefusedAttachment } from '../../utils/attachment-gate'
import type { LoopMedia } from '../../../shared/types/media.types'
import { nanoid } from 'nanoid'
import { MarkdownEntry } from './MarkdownEntry'
import { loopColor } from '../../utils/loop-color'
import { getLoopActivity, isSystemNotice } from '../../utils/loop-activity'
import { contextLabel, describeWake } from '../../utils/loop-labels'
import { createTranscriptRows, isLoopMessageEntry, TranscriptProjection, type DisplayItem, type FindToolPair, type TranscriptActivity } from '../../utils/transcript-projection'
import { LOOP_ERROR_ACTION_LABELS, actionableErrorId, errorAction, isMissingProvider, missingLocalModel, type LoopErrorAction } from '../../utils/loop-error'
import { runLocalModels } from '../local-models/local-models-state'
import { openLocalModels } from '../local-models/open-local-models'
import { StepLine } from './StepLine'
import { restoreDraft, sendWithRecovery } from '../../utils/send-recovery'
import { SKILLS_REGISTRY_PATH, parseSkillsRegistry, type RegistryEntry } from '../../utils/skills-panel'
import {
  buildSlashCommands,
  completionText,
  composeSkillMessage,
  filterSlashCommands,
  isSlashInput,
  matchSlashCommand,
  needsArgument,
  parseSkillInterface,
  skillInterfacePath,
  slashQuery,
  type SlashCommand,
} from '../../utils/slash-commands'
import { Button } from '../ui'
import { Tooltip } from '../common/Tooltip'
import { changeAgentConfig } from '../../utils/edit-conflict'
import { newLoop, newLoopBlocker } from '../../utils/new-loop'
import { openConfigLoop } from '../../utils/open-config-section'
import { deleteLoopConsequence, loopMenuState, patchLoopByName, removeLoopByName } from '../../utils/loop-menu'
import type { AgentConfig, LoopConfig } from '../../../shared/types/adf-v02.types'
import { ContextMenu, type ContextMenuItem } from '../common/ContextMenu'
import { useConfirm } from '../common/ConfirmDialog'
import { useKeyboardContextMenu } from '../../hooks/useKeyboardContextMenu'
import { composerEnter, escStopsTurn } from '../../utils/keyboard'
import { IS_MAC } from '../../utils/platform'
import { formatKey, QUEUE_MESSAGE } from '../../../shared/constants/keyboard-shortcuts'
import { interruptOpenTurn } from '../../utils/turn-interrupt'
import { ApprovalControls, OverrideBadge } from './ApprovalControls'
import { AskCard, type AskDraft } from './AskForm'
import { askQuestions, type AskAnswer, type AskQuestion } from '../../../shared/utils/ask-form'
import { ApprovalReviewDialog, type ReviewCall } from './ApprovalReviewDialog'
import { submitOwnerCommand } from '../../utils/owner-command-submit'
import { approvalFits, approvalText, approvalView } from '../../../shared/utils/approval-text'
import { writeOut } from '../../../shared/utils/review-text'
import { formatWorked, longTurns } from '../../utils/turn-times'
import { ranOn, toolStepLabel, type StepPhase } from '../../../shared/utils/tool-step-label'
import { ApprovalText, useWholeOnScreen } from './ApprovalText'
import { parseAuthorizeToken } from '../../../shared/utils/agent-commands'
import { OwnerCommandRow } from './OwnerCommandRow'
import { SlashCommandPalette } from './SlashCommandPalette'
import { AttachedImage, AttachmentList } from './ChatAttachments'
import { type DisplayAttachment } from '../../../shared/utils/file-ref'
import {
  TOOL_FAMILY_STYLES,
  ATTENTION_TOOL_STYLE,
  ERROR_TOOL_STYLE,
  getToolFamily,
  getToolTarget,
  isShellFailure,
  formatActivityDuration,
  type ToolFamily,
} from './tool-presentation'
import type { ContentBlock } from '../../../shared/types/provider.types'
import { selectionCommentHeader, withSelectionComments, type SelectionComment } from '../../utils/selection-comment'
import { CommentPopover, type PopoverAnchor } from '../common/CommentPopover'
import type { ApprovalEndedBy } from '../../../shared/types/ipc.types'
import { openApi, providerSheetReaches, useOpenAgentKey, useOpenRuntime } from '../../utils/runtime-api'

const MAX_INPUT_ROWS = 10

// Opened from a click on a row, so it (and its diff library) loads on first use.
const ToolCallModal = lazy(() => import('./ToolCallModal').then((m) => ({ default: m.ToolCallModal })))
/** One empty list, so the composer's comments selector is stable when there are none. */
const NO_COMMENTS: SelectionComment[] = []
/** What an error row's Retry now sends: a message of the owner's, shown like any other. */
const RETRY_MESSAGE = 'Try again.'
type UploadKind = 'image' | 'audio' | 'video' | 'file'

interface PendingAttachment {
  id: string
  name: string
  path: string
  mimeType: string
  size: number
  kind: UploadKind
  /** The `file_ref` part this attachment is in the message. */
  contentBlock: ContentBlock
}

/**
 * The parts one send carries: the text exactly as typed, then one `file_ref`
 * part per attachment. The runtime adds each file's path and size for the
 * model when it builds the request; the owner's text never holds them.
 */
function buildContentBlocks(message: string, items: PendingAttachment[]): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (message) blocks.push({ type: 'text', text: message })
  for (const item of items) blocks.push(item.contentBlock)
  return blocks
}

/** Copy-to-clipboard button for the error inspector modal header. */
function CopyErrorButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      onClick={() => {
        navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        }).catch(() => { /* clipboard unavailable */ })
      }}
      className="px-2 py-0.5 text-[11px] font-medium rounded-full shrink-0 border border-neutral-200 dark:border-neutral-700 text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
      title="Copy full error to clipboard"
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  )
}

function sanitizeUploadName(name: string): string {
  return (name || 'upload')
    .replace(/[/\\]/g, '-')
    .replace(/[^\w.\- ]+/g, '')
    .trim()
    .replace(/\s+/g, '-')
    || 'upload'
}

function inferMimeType(file: File): string {
  if (file.type) return file.type
  const ext = file.name.split('.').pop()?.toLowerCase()
  const byExt: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
  }
  return ext ? byExt[ext] ?? 'application/octet-stream' : 'application/octet-stream'
}

function uploadKind(mimeType: string): UploadKind {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('audio/')) return 'audio'
  if (mimeType.startsWith('video/')) return 'video'
  return 'file'
}

/** Compact fallback for older tool calls that do not provide `_reason`. */
function summarizeToolInput(input: unknown): string {
  if (!input) return 'Called tool'
  try {
    const summary = JSON.stringify(input)
    return summary.length > 100 ? `${summary.slice(0, 100)}\u2026` : summary
  } catch {
    return 'Called tool'
  }
}

function getToolInputRecord(entry: AgentLogEntry): Record<string, unknown> | null {
  const input = entry.metadata?.input
  return input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null
}

function getToolReason(entry: AgentLogEntry): string {
  const rawReason = getToolInputRecord(entry)?._reason
  if (rawReason == null) return ''
  return (typeof rawReason === 'string' ? rawReason : String(rawReason)).trim()
}

const loopTimeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const loopDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const loopDateWithYearFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** Format a unix-ms timestamp without repeating date detail the user already knows. */
function formatLoopTime(ms: number): string {
  if (!ms) return ''
  const date = new Date(ms)
  const now = new Date()
  const time = loopTimeFormatter.format(date)
  const isToday = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  if (isToday) return time

  const datePart = date.getFullYear() === now.getFullYear()
    ? loopDateFormatter.format(date)
    : loopDateWithYearFormatter.format(date)
  return `${datePart}, ${time}`
}

// Reasoning traces are mostly plain text, but reasoning summaries (OpenAI
// codex models) mark section headlines as **bold**. Render just that marker —
// full markdown would mangle arbitrary reasoning prose.
const ThinkingContent = memo(({ content }: { content: string }) => {
  const nodes = useMemo(
    () => content.split(/\*\*([^*\n]+)\*\*/g).map((seg, i) => (i % 2 === 1 ? <strong key={i}>{seg}</strong> : seg)),
    [content]
  )
  return <div className="whitespace-pre-wrap">{nodes}</div>
})

/**
 * A compaction summary: a fixed-height preview that expands into a scrollable
 * box. Above a live summary, a line marks where the model's context begins;
 * an archived summary sits inside history and gets none.
 */
function CompactionBlock({ entry, expanded, onToggle }: {
  entry: AgentLogEntry
  expanded: boolean
  onToggle: (id: string) => void
}) {
  const audited = entry.metadata?.audited === true
  const archived = entry.metadata?.archived === true
  const bodyRef = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(true)
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el || expanded) return
    setOverflows(el.scrollHeight > el.clientHeight + 1)
  }, [entry.content, expanded])
  const collapsible = overflows || expanded
  const header = (
    <>
      <span className="text-[11px] font-semibold text-[var(--ink-muted)]">
        Loop compacted{audited ? <> &middot; Prior context audited</> : null}
      </span>
      <span className="flex items-center gap-2 text-[10px] text-[var(--adf-ui-text-subtle)]">
        {entry.timestamp > 0 && formatLoopTime(entry.timestamp)}
        {collapsible && <span>{expanded ? 'Collapse' : 'Expand'}</span>}
      </span>
    </>
  )
  const headerClass = 'flex w-full items-center justify-between gap-2 rounded-t-lg px-2.5 pb-1.5 pt-2.5 text-left'
  return (
    <div className="space-y-1">
      {!archived && (
        <div className="flex items-center gap-2 text-[10px] text-[var(--ink-faint)]">
          <span className="h-px flex-1 bg-[var(--rule)]" />
          <span>Previous messages not in context{audited ? <> &middot; Archived in adf_audit</> : null}</span>
          <span className="h-px flex-1 bg-[var(--rule)]" />
        </div>
      )}
      <div className="rounded-lg border border-[var(--rule)] bg-[var(--paper-sunken)]">
        {collapsible
          ? <button onClick={() => onToggle(entry.id)} aria-expanded={expanded} className={`${headerClass} ${LOG_ROW_HOVER}`}>{header}</button>
          : <div className={headerClass}>{header}</div>}
        <div
          ref={bodyRef}
          // Wheel inside the expanded box scrolls the box only: the outer
          // loop must not read it as the user leaving the tail.
          onWheel={expanded ? (e) => e.stopPropagation() : undefined}
          className={`px-2.5 pb-2.5 ${expanded
            ? 'max-h-96 overflow-y-auto overscroll-contain'
            : `max-h-24 overflow-hidden${overflows ? ' [mask-image:linear-gradient(to_bottom,black_60%,transparent)]' : ''}`}`}
        >
          <MarkdownEntry content={entry.content} className="break-words text-xs text-[var(--ink-muted)]" />
        </div>
      </div>
    </div>
  )
}

/** The line between loaded archived history and the live loop. */
const ARCHIVE_END_ITEM: DisplayItem = {
  kind: 'entry',
  id: 'archive-end',
  entry: { id: 'archive-end', type: 'system', content: 'End of archived messages', timestamp: 0 }
}

const LOW_SIGNAL_ACTIVITY_TOOLS = new Set(['msg_update', 'sys_get_meta', 'sys_set_meta', 'sys_delete_meta'])

/** How a call ended; `running` without a result. */
function stepPhase(isError: boolean | null | undefined, input: Record<string, unknown> | null): StepPhase {
  if (isError === true) return 'failed'
  // A background call returned only its task.
  return isError === false && input?._async !== true ? 'done' : 'running'
}

/** A step group's header: its last call that says something, and the reason the agent gave for it. */
function getActivitySummary(entries: AgentLogEntry[], isError: (call: AgentLogEntry) => boolean | null, findPair: FindToolPair): { label: string; reason: string; family: ToolFamily } {
  const calls = entries.filter((entry) => entry.type === 'tool_call')
  const call = [...calls].reverse().find((entry) => {
    const name = entry.metadata?.name as string | undefined
    return name && !LOW_SIGNAL_ACTIVITY_TOOLS.has(name)
  }) ?? calls.at(-1)
  if (call) {
    const name = (call.metadata?.name as string | undefined) ?? 'tool'
    const input = getToolInputRecord(call)
    const target = ranOn(name, input, findPair(call.id)?.result?.content)
    return { label: toolStepLabel(name, target ? { ...input, target } : input, stepPhase(isError(call), input)), reason: getToolReason(call), family: getToolFamily(name) }
  }

  const lastEntry = entries.at(-1)
  if (lastEntry?.type === 'context') return { label: contextLabel(lastEntry), reason: '', family: 'neutral' }
  return { label: lastEntry?.type === 'thinking' ? 'Thinking' : 'Working', reason: '', family: 'neutral' }
}

function getActivityDurationMs(entries: AgentLogEntry[], findPair: FindToolPair): number | null {
  let startedAt = Number.POSITIVE_INFINITY
  let completedAt = 0

  for (const entry of entries) {
    if (entry.timestamp > 0) startedAt = Math.min(startedAt, entry.timestamp)

    if (entry.type === 'tool_call') {
      const result = findPair(entry.id)?.result
      if (!result) return null
      completedAt = Math.max(completedAt, result.timestamp || entry.timestamp)
    } else {
      completedAt = Math.max(completedAt, entry.timestamp)
    }
  }

  if (!Number.isFinite(startedAt) || completedAt <= 0) return null
  return Math.max(0, completedAt - startedAt)
}

/** A pending approval card's decision: in flight, or the reason it did not land. */
type ApprovalStatus = { busy?: boolean; error?: string }

/** Why an approval card ended with no decision. */
const APPROVAL_ENDED_TEXT: Record<ApprovalEndedBy, string> = {
  chat: 'Ended: owner message',
  state: 'Ended: state change',
  interrupt: 'Ended: turn stopped',
  stop: 'Ended: agent stopped',
}

/** What the approval card, and one call in the review list, show in full: width in characters, and lines. */
const CARD_COLUMNS = 56
const CARD_LINES = 18
const REVIEW_COLUMNS = 80
const REVIEW_LINES = 40
/** Height kept free for the "Review N calls" bar, and of the line above the first row. */
const REVIEW_BAR_ROOM = 48
const BOUNDARY_HEIGHT = 28

/** Runs `step` now and in the next `frames` frames, until it returns false: new rows have estimated heights until they are measured. */
function settleOver(frame: RefObject<number | null>, frames: number, step: () => boolean): void {
  frame.current = step() && frames > 0 ? requestAnimationFrame(() => settleOver(frame, frames - 1, step)) : null
}

/** Brand §10 "Tool calls, logs": sunken, hairline, ink-muted mono. Standalone
 *  log rows get the box; rows inside an activity group sit in the group's box. */
const LOG_BOX = 'overflow-hidden rounded-lg border border-[var(--rule)] bg-[var(--paper-sunken)]'
const LOG_ROW_HOVER = 'transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] hover:bg-[color-mix(in_srgb,var(--rule)_55%,transparent)]'

export const LogEntryRow = memo(({
  entry,
  expandedThinking,
  onToggleThinking,
  expandedTriggers,
  onToggleTrigger,
  expandedContexts,
  onToggleContext,
  onToolClick,
  pendingApprovalRequestId,
  pendingApprovalMeta,
  onApprovalRespond,
  onAlwaysApprove,
  approvalStatus,
  pendingAsk,
  onAskRespond,
  onAskDraftsChange,
  isSuspendEntry,
  onSuspendRespond,
  toolResultIsError,
  toolRanOn,
  toolResultImageUrl,
  toolResultAttachments,
  askAnswer,
  compact = false,
  continuing = false,
  streamingText = false,
  errorAction: rowErrorAction = null,
  onErrorAction
}: {
  entry: AgentLogEntry
  expandedThinking: Set<string>
  onToggleThinking: (id: string) => void
  expandedTriggers: Set<string>
  onToggleTrigger: (id: string) => void
  expandedContexts: Set<string>
  onToggleContext: (id: string) => void
  onToolClick: (entry: AgentLogEntry) => void
  pendingApprovalRequestId?: string
  pendingApprovalMeta?: PendingApprovalInfo
  onApprovalRespond?: (requestId: string, approved: boolean, feedback?: string) => void
  onAlwaysApprove?: (requestId: string, toolName: string) => void
  /** The pending card's decision in flight, or why it did not land. */
  approvalStatus?: ApprovalStatus
  pendingAsk?: PendingAsk
  /** Answer a pending ask; resolves with an error message when it did not land. */
  onAskRespond?: (requestId: string, answers: AskAnswer[]) => Promise<string | null>
  /** Keep a pending ask's entered answers in the store (the row can unmount on scroll). */
  onAskDraftsChange?: (logEntryId: string, drafts: AskDraft[]) => void
  isSuspendEntry?: boolean
  onSuspendRespond?: (resume: boolean) => void
  toolResultIsError?: boolean | null
  /** Where a command ran, when its input does not say (ranOn). */
  toolRanOn?: string
  toolResultImageUrl?: string | null
  /** References the tool result carries (a deleted one shows `[deleted: name]`). */
  toolResultAttachments?: DisplayAttachment[] | null
  /** An answered ask's tool result (Q:/A: text). */
  askAnswer?: string | null
  compact?: boolean
  /** The agent is still working from this step, even if its tool has returned. */
  continuing?: boolean
  streamingText?: boolean
  /** The error row's one action, when it is the latest unresolved error. */
  errorAction?: LoopErrorAction | null
  onErrorAction?: (action: LoopErrorAction, entry: AgentLogEntry) => void
}) => {
  const toolName = (entry.metadata?.name as string | undefined) ?? 'tool'
  const toolInput = entry.metadata?.input
  // An ask's questions: the tool call's input (old `{ question }` calls too),
  // or, for an ask with no tool row, what its request carried.
  const askCardQuestions = useMemo<AskQuestion[]>(() => {
    if (entry.type === 'tool_call' && toolName === 'ask') return askQuestions(toolInput)
    if (entry.type === 'system' && entry.metadata?.isAsk) return entry.metadata.questions as AskQuestion[]
    return []
  }, [entry.type, entry.metadata?.isAsk, entry.metadata?.questions, toolName, toolInput])
  const askCard = askCardQuestions.length > 0 && (
    <AskCard
      questions={askCardQuestions}
      result={askAnswer}
      drafts={pendingAsk?.drafts}
      onDraftsChange={onAskDraftsChange && ((drafts) => onAskDraftsChange(entry.id, drafts))}
      onSubmit={pendingAsk && onAskRespond ? (answers) => onAskRespond(pendingAsk.requestId, answers) : undefined}
    />
  )
  const toolInputRecord = getToolInputRecord(entry)
  const toolReason = getToolReason(entry)
  // The call stands in full above the approval controls. A row without them
  // has the question as its title, which is one line.
  const pendingCall = useMemo(
    () => pendingApprovalMeta && approvalView({ tool: toolName, args: pendingApprovalMeta.input, meta: pendingApprovalMeta }),
    [pendingApprovalMeta, toolName],
  )
  const shown = useWholeOnScreen()
  const fits = !!pendingCall && approvalFits(pendingCall, CARD_COLUMNS, CARD_LINES)
  // Approves only what is on screen at that moment; else it opens the whole call.
  const approveShown = (approve: () => void) => { if (shown.now()) approve(); else onToolClick(entry) }
  const approvalDescription = pendingApprovalRequestId && onApprovalRespond ? undefined : approvalText(pendingApprovalMeta)
  const phase = stepPhase(toolResultIsError, toolInputRecord)
  const inputTarget = getToolTarget(toolName, toolInputRecord)
  const stepLabel = toolStepLabel(toolName, toolRanOn ? { ...toolInputRecord, target: toolRanOn } : toolInput, phase, inputTarget)
  // What the label leaves out: its target or, with neither target nor reason, the input itself.
  const unnamedTarget = stepLabel === toolStepLabel(toolName, undefined, phase) ? inputTarget : ''
  const hasInput = !!toolInputRecord && Object.keys(toolInputRecord).length > 0
  const toolSummary = writeOut(approvalDescription || stepLabel)
  const toolDetail = approvalDescription ? '' : writeOut(toolReason || unnamedTarget
    || (hasInput && stepLabel === toolStepLabel(toolName, undefined, phase) ? summarizeToolInput(toolInput) : ''))
  const toolTarget = !approvalDescription && toolReason ? writeOut(unnamedTarget) : ''
  const toolFamilyStyle = TOOL_FAMILY_STYLES[getToolFamily(toolName)]
  const toolAccent = toolResultIsError === true
    ? ERROR_TOOL_STYLE
    : pendingApprovalRequestId
      ? ATTENTION_TOOL_STYLE
      : toolFamilyStyle
  // Neutral steps stay transparent — a per-step left rail only appears when it
  // carries signal (an error, or a pending approval).
  const toolRail = toolResultIsError === true || pendingApprovalRequestId
    ? toolAccent.rail
    : 'border-transparent'
  // Terminal state for synthesized (outOfBand) approval entries — they never
  // get a paired tool_result (the gated call runs inside the shell/code that
  // raised the approval), so the human's decision is the entry's outcome.
  const overrideOutcome = entry.metadata?.overrideOutcome as 'approved' | 'denied' | 'completed' | undefined
  // The wait ended with no decision (useAgent's tool_approval_resolved).
  const approvalEndedBy = entry.metadata?.approvalEndedBy as ApprovalEndedBy | undefined
  const statusValue = toolName === 'sys_set_meta' && toolInputRecord?.key === 'status' && typeof toolInputRecord.value === 'string'
    ? toolInputRecord.value.trim()
    : ''
  const showStatusChange = entry.type === 'tool_call' && statusValue.length > 0 && toolResultIsError === false
  const message = entry.type === 'user' || entry.type === 'text' || (entry.type === 'tool_call' && toolName === 'say')

  return (
    <div data-agent-continuing={continuing || undefined} data-chat-message={message || undefined}
      className={`${message ? 'text-[15px] leading-[23px] py-0.5' : 'text-sm'} ${compact ? 'px-1' : 'px-3'}`}>
      {continuing && <span className="sr-only">Agent continuing</span>}
      {entry.type === 'user' && (
        <div className="flex flex-col items-end gap-0.5">
          {entry.content && (
            <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-[var(--paper-sunken)] px-3 py-2 text-[var(--ink)]">
              {entry.content}
            </div>
          )}
          {Array.isArray(entry.metadata?.imagePreviewUrls) && entry.metadata.imagePreviewUrls.length > 0 && (
            <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
              {(entry.metadata.imagePreviewUrls as string[]).map((url, index) => (
                <AttachedImage
                  key={`${url}-${index}`}
                  url={url}
                  alt="uploaded image"
                  className="max-h-64 max-w-full rounded-lg border border-[var(--rule)]"
                />
              ))}
            </div>
          )}
          {Array.isArray(entry.metadata?.attachments) && (
            <AttachmentList attachments={entry.metadata.attachments as DisplayAttachment[]} />
          )}
          {entry.timestamp > 0 && (
            <span className="mr-1 text-[10px] text-[var(--ink-faint)]">
              {formatLoopTime(entry.timestamp)}
            </span>
          )}
        </div>
      )}
      {entry.type === 'thinking' && (() => {
        const encrypted = entry.metadata?.encryptedReasoning === true
        const preserved = entry.metadata?.preservedReasoning === true
        const hasText = entry.content.trim().length > 0
        // Exact reasoning count when the provider reported one; otherwise a
        // chars/4 guess, marked as such. Never the call's whole output count —
        // that includes the visible answer and every tool call.
        const reasoningTokens = entry.metadata?.reasoningTokens
        const thinkingSize = typeof reasoningTokens === 'number'
          ? `${reasoningTokens.toLocaleString()} tokens`
          : `~${Math.ceil(entry.content.length / 4).toLocaleString()} tokens`
        return (
        <div className={compact ? 'overflow-hidden' : LOG_BOX}>
          <button
            onClick={() => onToggleThinking(entry.id)}
            className={`flex w-full items-center gap-1.5 px-1.5 py-1 font-mono text-xs text-[var(--ink-muted)] ${LOG_ROW_HOVER}`}
          >
            <span>Thinking{encrypted ? ' (encrypted)' : ''}</span>
            <span className="ml-auto flex items-center gap-2 text-[var(--ink-faint)]">
              {hasText
                ? thinkingSize
                : (encrypted ? '\uD83D\uDD12 not human-readable' : thinkingSize)}
            </span>
          </button>
          {expandedThinking.has(entry.id) && (
            <div className="max-h-64 overflow-y-auto px-1.5 pb-2 pt-1 text-xs text-[var(--ink-muted)]">
              {hasText && <ThinkingContent content={entry.content} />}
              {(encrypted || (preserved && !hasText)) && (
                <p className="mt-1 text-[10px] italic text-[var(--ink-faint)]">
                  {encrypted
                    ? 'Encrypted reasoning \u2014 not human-readable. The provider returns only an opaque/signed block; it is retained and sent back to the model to preserve tool-call continuity.'
                    : 'Reasoning preserved for tool-call continuity. Displayed traces are provider-side summaries, not the full reasoning.'}
                </p>
              )}
            </div>
          )}
        </div>
        )
      })()}
      {entry.type === 'text' && (() => {
        // An assistant turn that ended with no content at all — the "end
        // quietly" pattern loop prompting encourages, and what a model that
        // spends its turn on reasoning alone produces. Rendered as a muted
        // one-liner rather than nothing: an invisible row makes a correct quiet
        // ending indistinguishable from a crash or a dropped stream.
        // Cheap emptiness test — trim() allocates a full copy of the (growing)
        // streamed string on every render, so this ran O(n²) over a turn (B15).
        if (entry.content.length === 0 || !/\S/.test(entry.content)) {
          return (
            <div className="px-1 py-1 text-[11px] italic leading-5 text-[var(--adf-ui-text-subtle)]">
              ended quietly (no output)
              {entry.timestamp > 0 && (
                <span className="ml-1.5 not-italic">{formatLoopTime(entry.timestamp)}</span>
              )}
            </div>
          )
        }
        // Output the model streamed before the turn was stopped: kept, and labelled.
        const interrupted = entry.metadata?.interrupted === true
        return (
          <div>
            <MarkdownEntry content={entry.content} streaming={streamingText} />
            {(entry.timestamp > 0 || interrupted) && (
              <div className="mt-0.5 flex items-center gap-1.5 px-1 text-[10px] text-[var(--ink-faint)]">
                {entry.timestamp > 0 && <span>{formatLoopTime(entry.timestamp)}</span>}
                {interrupted && (
                  <Tooltip tip="Cut off when the turn was stopped" className="flex">
                    <span data-interrupted className="rounded-[var(--radius-sm)] border border-[var(--rule)] px-1 text-[var(--ink-muted)]">Interrupted</span>
                  </Tooltip>
                )}
              </div>
            )}
          </div>
        )
      })()}
      {entry.type === 'tool_call' && toolName === 'say' && (
        <div>
          <MarkdownEntry
            content={(entry.metadata?.input as { message?: string })?.message ?? entry.content}
          />
        </div>
      )}
      {showStatusChange && (
        <div className="px-1.5 py-1 font-mono text-xs leading-5 text-[var(--ink-muted)]">
          <span>{statusValue}</span>
        </div>
      )}
      {entry.type === 'tool_call' && toolName !== 'say' && !showStatusChange && (
        <>
          <div
            className={`group cursor-pointer overflow-hidden ${
              compact ? `rounded border-l ${toolRail}` : `rounded-lg border ${toolRail === 'border-transparent' ? 'border-[var(--rule)]' : toolRail}`
            } transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] ${
              pendingApprovalRequestId
                ? 'bg-[var(--adf-ui-warning-subtle)] text-[var(--adf-ui-warning)]'
                : toolResultIsError === true
                  ? 'bg-red-50/70 hover:bg-red-50 dark:bg-red-950/20 dark:hover:bg-red-950/30'
                  : compact
                    ? 'hover:bg-[color-mix(in_srgb,var(--rule)_55%,transparent)]'
                    : 'bg-[var(--paper-sunken)] hover:bg-[color-mix(in_srgb,var(--rule)_55%,var(--paper-sunken))]'
            }`}
            onClick={() => onToolClick(entry)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              // Only the card itself: keys inside its approval controls are theirs.
              if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
              e.preventDefault()
              onToolClick(entry)
            }}
          >
            <div className="flex min-w-0 items-center gap-2 px-1.5 py-1">
              <span
                className="min-w-0 flex-1 truncate font-mono text-xs leading-5 text-[var(--ink-muted)]"
                title={[toolName, toolSummary, toolDetail].filter(Boolean).join(' · ')}
              >
                <span className={continuing ? 'inline-block max-w-full truncate align-bottom' : undefined}>
                  {toolSummary}
                  {toolDetail && <span className="ml-2 text-[var(--ink-faint)]">{toolDetail}</span>}
                </span>
              </span>
              {toolTarget && (
                <span
                  className="max-w-[40%] shrink-0 truncate font-mono text-[11px] text-[var(--ink-faint)]"
                  title={toolTarget}
                >
                  {toolTarget}
                </span>
              )}
              {/* Named where the owner decides. */}
              {(approvalDescription || pendingApprovalRequestId) && (
                <span className={`max-w-[35%] shrink-0 truncate font-mono text-[11px] ${toolAccent.name}`} title={toolName}>
                  {toolName}
                </span>
              )}
              {toolResultIsError === true && <span className="shrink-0 text-[var(--adf-ui-danger)]" title="Error">&#x2718;</span>}
            </div>
            {!pendingApprovalRequestId && overrideOutcome && (
              <div className="px-1.5 pb-1">
                <span className={`text-[10px] font-medium ${
                  overrideOutcome === 'approved' || overrideOutcome === 'completed'
                    ? 'text-[var(--status-stable)]'
                    : 'text-[var(--status-deprecated)]'
                }`}>
                  {overrideOutcome === 'approved' ? 'Approved — ran in the calling shell/code' : overrideOutcome === 'completed' ? 'Completed' : 'Denied'}
                </span>
              </div>
            )}
            {!pendingApprovalRequestId && approvalEndedBy && (
              <div className="px-1.5 pb-1 text-[10px] font-medium text-[var(--ink-muted)]">
                {APPROVAL_ENDED_TEXT[approvalEndedBy] ?? APPROVAL_ENDED_TEXT.stop}
              </div>
            )}
            {pendingApprovalRequestId && onApprovalRespond && (
              <div className="border-t border-[color:var(--adf-ui-warning)]/15 px-1 pb-1 pt-1">
                {pendingCall && <div className="px-0.5 pb-1"><ApprovalText ref={shown.ref} view={pendingCall} clipped={!fits} /></div>}
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-[10px] font-medium text-[var(--adf-ui-warning)]">
                    {pendingApprovalMeta?.reason === 'protection' && <OverrideBadge />}
                    <span className="truncate">Awaiting approval</span>
                  </span>
                  <span className="shrink-0">
                    <ApprovalControls
                      compact
                      overlay
                      busy={approvalStatus?.busy}
                      toolName={toolName}
                      onApprove={() => approveShown(() => onApprovalRespond(pendingApprovalRequestId, true))}
                      onAlwaysApprove={() => approveShown(() => onAlwaysApprove?.(pendingApprovalRequestId, toolName))}
                      onReview={fits && shown.whole ? undefined : () => onToolClick(entry)}
                      onReject={(feedback) => onApprovalRespond(pendingApprovalRequestId, false, feedback)}
                      alwaysApproveDisabled={pendingApprovalMeta?.canAlwaysApprove === false}
                      alwaysApproveDisabledReason={pendingApprovalMeta?.alwaysApproveBlockedReason}
                    />
                  </span>
                </div>
                {approvalStatus?.error && (
                  <div role="alert" className="px-0.5 pt-0.5 text-[10px] text-[var(--adf-ui-danger)]">
                    {approvalStatus.error}
                  </div>
                )}
              </div>
            )}
          </div>
          {entry.metadata?.name === 'ask' && askCard && <div className="mt-1">{askCard}</div>}
          {entry.metadata?.name !== 'ask' && toolResultImageUrl && (
            <div className="mt-1">
              <AttachedImage
                url={toolResultImageUrl}
                alt={(entry.metadata?.input as { path?: string })?.path ?? 'image'}
                className="max-h-64 max-w-full rounded-lg border border-[var(--rule)]"
              />
            </div>
          )}
          {entry.metadata?.name !== 'ask' && toolResultAttachments && (
            <div className="mt-1">
              <AttachmentList attachments={toolResultAttachments} align="start" deletedOnly />
            </div>
          )}
        </>
      )}
      {/* tool_result entries are merged into their tool_call block above */}
      {entry.type === 'error' && (
        <div className="flex items-start gap-2 rounded-lg bg-red-50 p-2 text-xs text-red-700 transition-colors hover:bg-red-100 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/30">
          <button
            type="button"
            onClick={() => onToolClick(entry)}
            title="Show full error"
            className="min-w-0 flex-1 whitespace-pre-wrap break-words text-left"
          >
            {entry.content}
          </button>
          {rowErrorAction && onErrorAction && (
            <button
              type="button"
              onClick={() => onErrorAction(rowErrorAction, entry)}
              className="shrink-0 rounded-[var(--radius-sm)] border border-red-300 px-2 py-0.5 font-medium transition-colors hover:bg-red-200/60 dark:border-red-800 dark:hover:bg-red-900/40"
            >
              {LOOP_ERROR_ACTION_LABELS[rowErrorAction]}
            </button>
          )}
        </div>
      )}
      {entry.type === 'trigger' && (() => {
        // What woke the agent: the line that opens the turn. Expanded, the
        // exact text the model received.
        const { tag, detail } = describeWake(entry)
        const isExpanded = expandedTriggers.has(entry.id)
        return (
          <div>
            <button
              onClick={() => onToggleTrigger(entry.id)}
              aria-expanded={isExpanded}
              className="flex w-full min-w-0 items-center gap-2 py-1 text-left text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink)]"
            >
              <span aria-hidden className="h-px w-3 shrink-0 bg-[var(--rule)]" />
              <span className="shrink-0 font-medium text-[var(--ink)]">{tag}</span>
              {detail && <span className="min-w-0 truncate">{`· ${detail}`}</span>}
              <span aria-hidden className="h-px min-w-3 flex-1 bg-[var(--rule)]" />
              {entry.timestamp > 0 && (
                <span className="shrink-0 text-[10px] text-[var(--ink-faint)]">
                  {formatLoopTime(entry.timestamp)}
                </span>
              )}
            </button>
            {isExpanded && (
              <div className={`${LOG_BOX} max-h-64 overflow-y-auto whitespace-pre-wrap px-2.5 py-2 font-mono text-xs text-[var(--ink-muted)]`}>
                {entry.content}
              </div>
            )}
          </div>
        )
      })()}
      {isLoopMessageEntry(entry) && (() => {
        // Inter-loop delivery. Same card as an inter-agent message — an inbound
        // message from another cognition stream, explicitly not owner input.
        // The rail + label carry the SENDER's identity colour, so main's thread
        // (where deliveries from every inner loop land) is readable at a glance.
        const fromLoop = entry.metadata?.fromLoop as string
        const sender = loopColor(fromLoop)
        return (
        // Sides are coloured individually on purpose: a blanket `border-neutral-*`
        // also sets border-left-color, and which of the two wins would then
        // depend on Tailwind's emit order rather than on intent.
        <div className={`rounded-lg border-y border-r border-l-2 border-y-[var(--rule)] border-r-[var(--rule)] bg-[var(--paper)] px-2.5 py-2 ${sender.rail}`}>
          <div className="mb-1 flex items-center gap-1.5">
            <span className={`font-mono text-[11px] ${sender.label}`}>
              {`from loop:${fromLoop}`}
            </span>
            {entry.timestamp > 0 && (
              <span className="ml-auto text-[10px] text-[var(--ink-faint)]">
                {formatLoopTime(entry.timestamp)}
              </span>
            )}
          </div>
          <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-snug text-[var(--ink)]">
            {entry.content}
          </div>
        </div>
        )
      })()}
      {entry.metadata?.category !== 'owner_command' && isSystemNotice(entry) && (() => {
        // A notice is shown as it is, never folded. `runtime` is input the
        // model received; `status` is for the owner and never reached it.
        const forOwner = entry.metadata?.category === 'status'
        return (
          <div className={`rounded-lg border px-2.5 py-1.5 text-xs text-[var(--ink-muted)] ${forOwner ? 'border-dashed border-[var(--rule)]' : 'border-[var(--rule)]'}`}>
            <div className="mb-0.5 flex items-center gap-2 text-[11px]">
              <span className={forOwner ? 'text-[var(--ink-faint)]' : 'font-medium text-[var(--ink)]'}>
                {forOwner ? 'Not sent to the model' : 'Runtime → agent'}
              </span>
              {entry.timestamp > 0 && (
                <span className="ml-auto shrink-0 text-[10px] text-[var(--ink-faint)]">
                  {formatLoopTime(entry.timestamp)}
                </span>
              )}
            </div>
            <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words">
              {entry.content.replace(/^\[System\] /, '')}
            </div>
          </div>
        )
      })()}
      {entry.metadata?.category === 'owner_command' && <OwnerCommandRow entry={entry} />}
      {entry.type === 'context' && entry.metadata?.category !== 'owner_command' && !isLoopMessageEntry(entry) && !isSystemNotice(entry) && (() => {
        const label = contextLabel(entry)
        const isExpanded = expandedContexts.has(entry.id)
        return (
          <div className={compact ? 'overflow-hidden' : LOG_BOX}>
            <button
              onClick={() => onToggleContext(entry.id)}
              className={`flex w-full items-center gap-1.5 px-1.5 py-1 text-left font-mono text-xs text-[var(--ink-muted)] ${LOG_ROW_HOVER}`}
            >
              <span>{label}</span>
              <span className="ml-auto text-[var(--ink-faint)]">
                {`~${Math.ceil(entry.content.length / 4).toLocaleString()} tokens`}
              </span>
            </button>
            {isExpanded && (
              <div className="max-h-64 overflow-y-auto whitespace-pre-wrap px-1.5 pb-2 pt-1 font-mono text-xs text-[var(--ink-muted)]">
                {entry.content}
              </div>
            )}
          </div>
        )
      })()}
      {entry.type === 'compaction' && (
        <CompactionBlock
          entry={entry}
          expanded={expandedContexts.has(entry.id)}
          onToggle={onToggleContext}
        />
      )}
      {entry.type === 'system' && Boolean(entry.metadata?.isAsk) && askCard}
      {entry.type === 'system' && !isSuspendEntry && !entry.metadata?.isAsk && (
        <div className="text-center text-xs text-[var(--ink-faint)]">
          {entry.content}
        </div>
      )}
      {entry.type === 'system' && isSuspendEntry && onSuspendRespond && (
        <div className="space-y-2 rounded-[var(--adf-ui-dialog-radius)] border border-[var(--adf-ui-warning)]/35 bg-[var(--adf-ui-warning-subtle)] p-3">
          <div className="text-xs font-semibold text-[var(--adf-ui-warning)]">Agent Suspended</div>
          <div className="text-sm text-[var(--adf-ui-text)]">
            The agent has reached its maximum active turns limit and has been paused.
          </div>
          <div className="flex gap-2">
            <Button
              onClick={() => onSuspendRespond(true)}
              size="compact"
              variant="primary"
            >
              Resume
            </Button>
            <Button
              onClick={() => onSuspendRespond(false)}
              size="compact"
              variant="danger"
            >
              Shut Down
            </Button>
          </div>
        </div>
      )}
    </div>
  )
})

function QueueIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M4 5.25h12M4 10h12M4 14.75h7.5" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" />
    </svg>
  )
}

/**
 * One loop's stream + composer. `loop` selects the store slice AND the target
 * of every send, so main's tab is byte-for-byte the pre-loops behaviour and a
 * side loop's tab is fully isolated from it.
 */
function LoopStream({ loop }: { loop: string }) {
  const compactComposer = useCompactWebLayout()
  const isMainLoop = loop === MAIN_LOOP
  const filePath = useDocumentStore((s) => s.filePath)
  const setDraftInput = useDocumentStore((s) => s.setDraftInput)
  // Each loop tab keeps its own composer draft, under the agent's key: an agent of another runtime with the same path has its own.
  const draftAgentKey = useOpenAgentKey()
  const draftKey = draftAgentKey ? (isMainLoop ? draftAgentKey : `${draftAgentKey}#loop:${loop}`) : null
  // Select the draft STRING, not the record: the writer rebuilds the record on
  // every keystroke, so selecting it would re-render this whole stream for a
  // draft belonging to another tab.
  const input = useDocumentStore((s) => (draftKey ? s.draftInputs[draftKey] ?? '' : ''))
  const setInput = useCallback((value: string) => {
    if (draftKey) setDraftInput(draftKey, value)
  }, [draftKey, setDraftInput])
  const log = useAgentStore((s) => selectLoopSlice(s, loop).log)
  const logVersion = useAgentStore((s) => selectLoopSlice(s, loop).logVersion)
  const structuralVersion = useAgentStore((s) => selectLoopSlice(s, loop).structuralVersion)
  const appendGeneration = useAgentStore((s) => selectLoopSlice(s, loop).logAppendGeneration)
  const earlierCount = useAgentStore((s) => selectLoopSlice(s, loop).earlierCount)
  const prependLog = useAgentStore((s) => s.prependLog)
  const setEarlierCount = useAgentStore((s) => s.setEarlierCount)
  const archive = useAgentStore((s) => selectLoopSlice(s, loop).archive)
  const patchArchive = useAgentStore((s) => s.patchArchive)
  const prependArchive = useAgentStore((s) => s.prependArchive)
  const state = useAgentStore((s) => selectLoopSlice(s, loop).state)
  /** Agent-level state (= main's, §6.3) — governs the off/start gate for every tab. */
  const agentState = useAgentStore((s) => s.state)
  const pendingApprovals = useAgentStore((s) => selectLoopSlice(s, loop).pendingApprovals)
  const removePendingApproval = useAgentStore((s) => s.removePendingApproval)
  const markApprovalOutcome = useAgentStore((s) => s.markApprovalOutcome)
  const pendingAsks = useAgentStore((s) => selectLoopSlice(s, loop).pendingAsks)
  const setAskDrafts = useAgentStore((s) => s.setAskDrafts)
  const pendingSuspend = useAgentStore((s) => selectLoopSlice(s, loop).pendingSuspend)
  const setPendingSuspend = useAgentStore((s) => s.setPendingSuspend)
  // Keyed by agent file, not held in the view: a queue outlives an agent switch.
  // The agent's key (multi-runtime.md §5.2): its path on This computer, runtime and path on another runtime.
  const agentKeyOpen = useOpenAgentKey()
  const openRuntime = useOpenRuntime()
  const messageQueue = useMessageQueueStore((s) => selectQueue(s, agentKeyOpen, loop))
  const removeQueued = useMessageQueueStore((s) => s.remove)
  const setLog = useAgentStore((s) => s.setLog)
  // Parts of the config, not the config: AgentConfig replaces it on every
  // keystroke, and selecting it re-rendered this whole stream on each.
  const hasConfig = useAgentStore((s) => s.config !== null)
  const model = useAgentStore((s) => s.config?.model)
  const compactionModel = useAgentStore((s) => s.config?.context?.compaction_model)
  const writingCall = useAgentStore((s) => selectLoopSlice(s, loop).writingCall)
  const commands = useAgentStore((s) => s.config?.commands)
  const hostAutonomous = useAgentStore((s) => s.config?.autonomous === true)
  const sideLoopConfig = useAgentStore((s) => (isMainLoop ? undefined : s.config?.loops?.find((l) => l.name === loop)))
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [expandedThinking, setExpandedThinking] = useState<Set<string>>(new Set())
  const [expandedTriggers, setExpandedTriggers] = useState<Set<string>>(new Set())
  const [expandedContexts, setExpandedContexts] = useState<Set<string>>(new Set())
  const [inspectedToolCall, setInspectedToolCall] = useState<AgentLogEntry | null>(null)
  const [attachments, setAttachments] = useState<PendingAttachment[]>([])
  /** Comments on file selections, waiting to go out with the next send (selection-comment.ts). */
  const selectionComments = useDocumentStore((s) => (agentKeyOpen && s.draftComments[agentKeyOpen]) || NO_COMMENTS)
  const setSelectionComments = (comments: SelectionComment[]) => {
    if (agentKeyOpen) useDocumentStore.getState().setDraftComments(agentKeyOpen, comments)
  }
  const [editingComment, setEditingComment] = useState<{ comment: SelectionComment; anchor: PopoverAnchor } | null>(null)
  const [draggingOverInput, setDraggingOverInput] = useState(false)
  const [uploadingFiles, setUploadingFiles] = useState(false)
  /** Files refused before upload, with the reason: shown until dismissed or the next pick. */
  const [refusedFiles, setRefusedFiles] = useState<Array<RefusedAttachment & { id: string }>>([])
  /** This loop's effective media from the runtime; null before the agent runs. */
  const [loopMedia, setLoopMedia] = useState<LoopMedia | null>(null)
  const starting = useAppStore((s) => agentKeyOpen ? s.startingFilePaths.has(agentKeyOpen) : false)
  // Center stage with both side panels collapsed spans the whole window; the
  // `comfortable` default caps the stream + composer to a reading column. The
  // cap is a width on an inner wrapper, not on the scroller, so the scrollbar
  // stays at the panel edge and code blocks keep their own overflow scroll.
  const capColumn = useAppStore(selectChatColumnCapped)
  const columnClass = capColumn ? 'mx-auto w-full max-w-3xl' : 'w-full'

  // Per-request decision state: in flight, or why it did not land. The card
  // stays up until main confirms, so a refused decision is never hidden.
  const [approvalStatuses, setApprovalStatuses] = useState<Record<string, ApprovalStatus>>({})
  const setApprovalStatus = useCallback((requestId: string, status: ApprovalStatus | null) => {
    setApprovalStatuses((prev) => {
      const next = { ...prev }
      if (status) next[requestId] = status
      else delete next[requestId]
      return next
    })
  }, [])
  const statusFor = (requestId: string | undefined): ApprovalStatus | undefined =>
    requestId ? approvalStatuses[requestId] : undefined
  // Forget the state of cards that are gone (decided here or elsewhere).
  useEffect(() => {
    setApprovalStatuses((prev) => {
      const live = new Set([...pendingApprovals.values()].map((info) => info.requestId))
      const stale = Object.keys(prev).filter((id) => !live.has(id))
      if (stale.length === 0) return prev
      const next = { ...prev }
      for (const id of stale) delete next[id]
      return next
    })
  }, [pendingApprovals])

  // Clear the card once main took the decision. The removal races ahead of
  // the tool_approval_resolved round-trip, so the outOfBand outcome stamp
  // must happen here too — the event handler will find nothing.
  const settleApprovalCard = useCallback((requestId: string, approved: boolean) => {
    for (const [logEntryId, info] of selectLoopSlice(useAgentStore.getState(), loop).pendingApprovals.entries()) {
      if (info.requestId === requestId) {
        markApprovalOutcome(logEntryId, approved, loop)
        removePendingApproval(logEntryId, loop)
        break
      }
    }
  }, [removePendingApproval, markApprovalOutcome, loop])

  /** Resolves true when main took the decision; otherwise the card shows why. */
  const handleApprovalRespond = useCallback(async (requestId: string, approved: boolean, feedback?: string): Promise<boolean> => {
    setApprovalStatus(requestId, { busy: true })
    try {
      const result = await openApi()?.respondToolApproval(requestId, approved, feedback)
      if (result && result.success === false) {
        setApprovalStatus(requestId, { error: result.error ?? 'Could not resolve this approval' })
        return false
      }
    } catch {
      setApprovalStatus(requestId, { error: 'Could not reach the agent runtime' })
      return false
    }
    setApprovalStatus(requestId, null)
    settleApprovalCard(requestId, approved)
    return true
  }, [setApprovalStatus, settleApprovalCard])

  // "Always approve" — server-side: the main process drops the HIL gate on the
  // tool (enabled, un-restricted), persists + propagates the config, then
  // approves the pending request. Refused there when the declaration is locked
  // or the approval is a protection override; on refusal the request stays
  // pending, the card says why, and the user can still Approve once.
  const handleAlwaysApprove = useCallback(async (requestId: string, toolName: string): Promise<boolean> => {
    setApprovalStatus(requestId, { busy: true })
    try {
      const result = await openApi()?.alwaysApproveTool(requestId, toolName)
      if (result && !result.success) {
        setApprovalStatus(requestId, { error: `Always approve refused: ${result.error ?? 'unknown reason'}` })
        return false
      }
    } catch {
      setApprovalStatus(requestId, { error: 'Could not reach the agent runtime' })
      return false
    }
    setApprovalStatus(requestId, null)
    settleApprovalCard(requestId, true)
    // The tool's gate is gone for good: say so in the loop.
    useAgentStore.getState().addLogEntry({
      id: nanoid(),
      type: 'system',
      content: `Approval no longer required for ${toolName}`,
      timestamp: Date.now()
    }, loop)
    return true
  }, [setApprovalStatus, settleApprovalCard, loop])

  // The ask_response event marks the card answered; only a refusal shows here.
  const handleAskRespond = useCallback(async (requestId: string, answers: AskAnswer[]): Promise<string | null> => {
    const api = openApi()
    if (!api) return 'This agent is not connected.'
    const result = await api.respondAsk(requestId, answers)
    return result && result.success === false ? result.error ?? 'The answer was not accepted.' : null
  }, [])

  const handleAskDraftsChange = useCallback((logEntryId: string, drafts: AskDraft[]) => {
    setAskDrafts(logEntryId, drafts, loop)
  }, [setAskDrafts, loop])

  const handleSuspendRespond = useCallback((resume: boolean) => {
    openApi()?.respondSuspend(resume)
    setPendingSuspend(null, loop)
  }, [setPendingSuspend, loop])

  // Whether the view follows the tail. Only the user leaving the bottom turns
  // it off (wheel up, an upward key, a scrollbar or touch drag); reaching the
  // bottom again, or sending, turns it back on. Content growing never does:
  // a row being measured or a step landing opens a gap below a pinned view for
  // a frame, and reading that gap as "the user scrolled away" is what dropped
  // the tail under the composer.
  const followTail = useRef(true)
  const userDragging = useRef(false)
  const [showScrollBtn, setShowScrollBtn] = useState(false)
  // Whether the user has scrolled up to the top of the loaded window — the
  // earlier-entries boundary banner only shows there.
  const [atTop, setAtTop] = useState(false)

  // Only structural appends advance the cached projection. A prepend,
  // replacement or earlier edit changes the store's generation.
  const previousProjection = useRef<{ generation: object; projection: TranscriptProjection } | undefined>(undefined)
  const liveProjection = useMemo(() => {
    const previous = previousProjection.current
    const projection = previous?.generation === appendGeneration && previous.projection.length <= log.length
      ? previous.projection : new TranscriptProjection()
    projection.append(log)
    previousProjection.current = { generation: appendGeneration, projection }
    return projection
  }, [log, structuralVersion, appendGeneration])
  // Archived and live entries pair only among themselves.
  const archivedProjection = useMemo(() => {
    const projection = new TranscriptProjection()
    projection.append(archive.entries)
    return projection
  }, [archive.entries])
  const findPair: FindToolPair = useCallback((id: string) =>
    liveProjection.findPair(id) ?? archivedProjection.findPair(id), [liveProjection, archivedProjection])
  const isActive = state === 'active'
  // A turn that can be stopped: working, or waiting on the owner (approval, question, suspend).
  const turnRunning = state === 'active' || state === 'suspended'
  /** How long a long turn worked, by the item it ended on. */
  const workedFor = useMemo(() => {
    const times = new Map<string, number>()
    const add = (projection: TranscriptProjection, turns: Map<string, number>) => {
      for (const [entryId, ms] of turns) times.set(projection.groupFor(entryId)?.id ?? projection.displayId(entryId), ms)
    }
    add(archivedProjection, longTurns(archive.entries, true))
    add(liveProjection, longTurns(log, turnRunning || starting))
    return times
  }, [archivedProjection, archive.entries, liveProjection, log, structuralVersion, turnRunning, starting])
  // Side loops never inherit the host's autonomy (derive-loop-config).
  const autonomous = isMainLoop ? hostAutonomous : sideLoopConfig?.autonomous === true
  // The main process refuses a send to a disabled loop ("loop is disabled"),
  // so its composer says so up front instead of letting the send fail.
  const loopDisabled = sideLoopConfig?.enabled === false

  // Every step stays in the transcript, including calls whose results have
  // not arrived. Agent activity outlives a tool's execution and result.
  const activity = useMemo(() => getLoopActivity(log, {
    active: isActive,
    starting,
    waiting: pendingApprovals.size > 0 || pendingAsks.size > 0 || pendingSuspend !== null,
    autonomous,
    writingCall,
  }), [log, structuralVersion, isActive, starting, pendingApprovals, pendingAsks, pendingSuspend, autonomous, writingCall])
  // No message reaches the model until the history is rewritten: the composer only queues.
  const compacting = activity.step?.kind === 'compacting'

  // The streaming entry is mutated in place, so the grouping passes above hold
  // the object it had when it was appended. Swap the live one back in at the
  // point of use — O(1), and the only place a content delta is visible.
  // Read fresh on every render; `logVersion` above is what schedules them.
  const tailEntry = log.length > 0 ? log[log.length - 1] : null
  const liveEntry = (entry: AgentLogEntry): AgentLogEntry =>
    tailEntry !== null && tailEntry.id === entry.id ? tailEntry : entry
  const [expandedActivityGroups, setExpandedActivityGroups] = useState<Set<string>>(new Set())
  const [collapsedActivityGroups, setCollapsedActivityGroups] = useState<Set<string>>(new Set())
  const groupFacts = useRef(new WeakMap<TranscriptActivity, {
    revision: number
    duration: number | null
    summary: ReturnType<typeof getActivitySummary>
    hasError: boolean
  }>())
  /** Whether the call failed; null without a result. */
  const callIsError = useCallback((call: AgentLogEntry): boolean | null => {
    const result = findPair(call.id)?.result
    return result ? result.metadata?.isError === true || isShellFailure((call.metadata?.name as string | undefined) ?? '', result) : null
  }, [findPair])
  const getGroupFacts = useCallback((group: TranscriptActivity) => {
    const cached = groupFacts.current.get(group)
    if (cached?.revision === group.revision) return cached
    const facts = {
      revision: group.revision,
      duration: getActivityDurationMs(group.entries, findPair),
      summary: getActivitySummary(group.entries, callIsError, findPair),
      hasError: group.entries.some((entry) => callIsError(entry) === true),
    }
    groupFacts.current.set(group, facts)
    return facts
  }, [findPair, callIsError])
  const pendingGroups = useMemo(() => {
    const groups = new Set<TranscriptActivity>()
    for (const id of [...pendingApprovals.keys(), ...pendingAsks.keys()]) {
      const group = liveProjection.groupFor(id)
      if (group) groups.add(group)
    }
    return groups
  }, [pendingApprovals, pendingAsks, liveProjection, log, structuralVersion])
  const activeGroup = activity.entryId === null ? undefined : liveProjection.groupFor(activity.entryId)
  const isGroupExpanded = useCallback((group: TranscriptActivity) =>
    pendingGroups.has(group) || ((group === activeGroup || expandedActivityGroups.has(group.id)
      || liveProjection.imageGroups.has(group) || archivedProjection.imageGroups.has(group))
      && !collapsedActivityGroups.has(group.id)),
  [activeGroup, archivedProjection, collapsedActivityGroups, expandedActivityGroups, liveProjection, pendingGroups])
  const rows = useMemo(() => {
    const expanded = new Set<TranscriptActivity>()
    const add = (group: TranscriptActivity | undefined) => {
      if (group && isGroupExpanded(group)) expanded.add(group)
    }
    add(activeGroup)
    pendingGroups.forEach(add)
    archivedProjection.imageGroups.forEach(add)
    liveProjection.imageGroups.forEach(add)
    for (const id of expandedActivityGroups) add(liveProjection.groupFor(id) ?? archivedProjection.groupFor(id))
    return createTranscriptRows(archivedProjection, liveProjection, ARCHIVE_END_ITEM, expanded)
  }, [archivedProjection, liveProjection, log, structuralVersion, activeGroup, pendingGroups, expandedActivityGroups, isGroupExpanded])

  const getVirtualItemKey = useCallback((index: number) => rows.rowAt(index)?.key ?? index, [rows])
  // React focus events from an inline approval's portal bubble to the owning
  // row even when the dialog lives under document.body.
  const [focusedStep, setFocusedStep] = useState<{ key: string; element: HTMLDivElement } | null>(null)
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range)
    if (!focusedStep?.element.isConnected) return indexes
    const { key, element } = focusedStep
    const priorIndex = Number(element.dataset.index)
    const focusedIndex = rows.rowAt(priorIndex)?.key === key ? priorIndex : rows.indexOf(key)
    if (rows.rowAt(focusedIndex)?.key === key && !indexes.includes(focusedIndex)) {
      indexes.push(focusedIndex)
      indexes.sort((a, b) => a - b)
    }
    return indexes
  }, [rows, focusedStep])
  // Batched approvals fatigue the user one-by-one. "Review N calls" resolves
  // the pending GATED (restricted) approvals at once; protection/lock overrides
  // are excluded server-side and still require individual review.
  const gatedPendingCount = useMemo(() => {
    let count = 0
    for (const info of pendingApprovals.values()) {
      if (info.reason === 'restricted') count++
    }
    return count
  }, [pendingApprovals])
  // Room for "Review N calls", which floats over the end of the log.
  const reviewBar = gatedPendingCount >= 2 ? REVIEW_BAR_ROOM : 0
  const archiveBoundary = archive.hasMore === true || archive.error !== null || archive.unreadable > 0
  const hasBoundary = earlierCount > 0 || archiveBoundary
  const virtualizer = useVirtualizer({
    count: rows.count,
    paddingEnd: reviewBar,
    // Offsets count from the list, which starts below the boundary line.
    scrollPaddingEnd: (hasBoundary ? BOUNDARY_HEIGHT : 0) + (reviewBar || 8),
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => rows.rowAt(index)?.child === undefined ? 60 : 28,
    getItemKey: getVirtualItemKey,
    rangeExtractor,
    overscan: 8,
    // A soft keyboard can resize both the scroller and the rows during
    // one layout pass. Let WebKit finish it before applying measurements.
    useAnimationFrameWithResizeObserver: compactComposer,
  })

  const scrollAnchor = useRef<{ key: string; firstStep?: string; offset: number } | null>(null)
  const anchorFrame = useRef<number | null>(null)
  const cancelAnchorCorrection = useCallback(() => {
    if (anchorFrame.current !== null) cancelAnimationFrame(anchorFrame.current)
    anchorFrame.current = null
  }, [])
  const committedRows = useRef(rows)
  const transcriptListRef = useRef<HTMLDivElement>(null)
  const listOffset = useCallback(() => {
    const scroller = scrollRef.current
    const list = transcriptListRef.current
    return scroller && list ? list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop : 0
  }, [])
  const captureScrollAnchor = useCallback(() => {
    scrollAnchor.current = null
    const top = (scrollRef.current?.scrollTop ?? 0) - listOffset()
    const item = virtualizer.getVirtualItemForOffset(top)
    const row = item && committedRows.current.rowAt(item.index)
    if (item && row) {
      const firstStep = row.item.kind === 'activity' && row.child === undefined ? row.item.entries[0].id : undefined
      scrollAnchor.current = { key: row.key, firstStep, offset: top - item.start }
    }
  }, [listOffset, virtualizer])
  useLayoutEffect(() => {
    committedRows.current = rows
    const anchor = scrollAnchor.current
    if (!anchor) return
    scrollAnchor.current = null
    let index = rows.indexOf(anchor.key)
    if (index < 0 && anchor.firstStep !== undefined) index = rows.indexOf(anchor.firstStep)
    if (index < 0) return
    const restore = () => {
      const offset = virtualizer.getOffsetForIndex(index, 'start')
      const scroller = scrollRef.current
      if (!offset || !scroller || userDragging.current) return false
      const top = offset[0] + listOffset() + anchor.offset
      if (Math.abs(top - scroller.scrollTop) > 1) virtualizer.scrollToOffset(top)
      return true
    }
    // The new rows start with estimated heights. Correct the anchor after
    // their ResizeObserver measurements land, while the scroll settles.
    settleOver(anchorFrame, 3, restore)
    return cancelAnchorCorrection
  }, [rows, listOffset, virtualizer, cancelAnchorCorrection])

  // Width toggle (comfortable ↔ full) reflows the column, so every row's height
  // changes. The stream no longer remounts on a width change (B5), so nudge the
  // virtualiser to re-measure — otherwise rows keep their old estimated sizes
  // and overlap. The per-row measureElement ResizeObserver catches visible rows;
  // measure() also refreshes the ones scrolled out of view.
  useEffect(() => {
    virtualizer.measure()
  }, [capColumn, virtualizer])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    if (atBottom) {
      followTail.current = true
      setShowScrollBtn(false)
    } else if (userDragging.current) {
      followTail.current = false
    }
    setAtTop(el.scrollTop < 40)
  }, [])

  // Brings the end of an approval card, with its buttons, into view. A gesture
  // of the user ends it.
  const approvalFrame = useRef<number | null>(null)
  const cancelApprovalScroll = useCallback(() => {
    if (approvalFrame.current !== null) cancelAnimationFrame(approvalFrame.current)
    approvalFrame.current = null
  }, [])
  const scrollToApproval = useCallback((logEntryId: string) => {
    cancelApprovalScroll()
    // Stop pinning. Landing at the bottom (the usual case) resumes following.
    followTail.current = false
    settleOver(approvalFrame, 10, () => {
      const scroller = scrollRef.current
      const index = committedRows.current.indexOf(logEntryId)
      const end = index < 0 ? scroller?.scrollHeight : virtualizer.getOffsetForIndex(index, 'end')?.[0]
      if (scroller && end !== undefined && Math.abs(end - scroller.scrollTop) > 1) scroller.scrollTop = end
      return true
    })
  }, [cancelApprovalScroll, virtualizer])

  // The user's own scroll gestures — the only things that stop following.
  const handleWheel = useCallback((e: React.WheelEvent) => {
    cancelAnchorCorrection()
    cancelApprovalScroll()
    const el = scrollRef.current
    if (e.deltaY < 0 && el && el.scrollTop > 0) followTail.current = false
  }, [cancelAnchorCorrection, cancelApprovalScroll])
  const handleScrollKey = useCallback((e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement
    if (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
    if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home' || (e.key === ' ' && e.shiftKey)) {
      cancelAnchorCorrection()
      cancelApprovalScroll()
      followTail.current = false
    }
  }, [cancelAnchorCorrection, cancelApprovalScroll])
  // A scrollbar drag or touch pan: scroll events while it lasts are the user's.
  // A press on the scrollbar targets the scroller itself; one on a row (a
  // block header click) targets the row and is not a scroll gesture.
  const startUserDrag = useCallback(() => {
    cancelAnchorCorrection()
    cancelApprovalScroll()
    userDragging.current = true
    const end = (): void => { userDragging.current = false }
    window.addEventListener('pointerup', end, { once: true })
    window.addEventListener('touchend', end, { once: true })
  }, [cancelAnchorCorrection, cancelApprovalScroll])
  const handleScrollbarPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.target === e.currentTarget) startUserDrag()
  }, [startUserDrag])

  // The active (first, in log order) pending approval. Auto-scroll keys on its
  // requestId so we only move the viewport when a NEW approval becomes active
  // (one resolves, the next takes its place) — never on unrelated re-renders,
  // so we don't fight a user who has scrolled away.
  const activeApproval = useMemo(() => {
    if (pendingApprovals.size === 0) return null
    for (const entry of liveProjection.visible) {
      const info = pendingApprovals.get(entry.id)
      if (info) return { logEntryId: entry.id, requestId: info.requestId }
    }
    return null
  }, [liveProjection, log, structuralVersion, pendingApprovals])

  const lastScrolledApprovalRef = useRef<string | undefined>(undefined)
  const lastReviewBarRef = useRef(0)
  useEffect(() => {
    const barCame = reviewBar > lastReviewBarRef.current
    lastReviewBarRef.current = reviewBar
    if (!activeApproval) {
      lastScrolledApprovalRef.current = undefined
      return
    }
    if (lastScrolledApprovalRef.current === activeApproval.requestId) {
      // The bar that just came covers the end of the card: move by its height.
      const index = barCame ? rows.indexOf(activeApproval.logEntryId) : -1
      const end = index >= 0 ? virtualizer.getOffsetForIndex(index, 'end')?.[0] : undefined
      const under = end === undefined ? 0 : end - (scrollRef.current?.scrollTop ?? 0)
      if (under > 0 && under <= reviewBar) scrollToApproval(activeApproval.logEntryId)
      return
    }
    lastScrolledApprovalRef.current = activeApproval.requestId
    cancelAnchorCorrection()
    scrollToApproval(activeApproval.logEntryId)
  }, [activeApproval, rows, reviewBar, virtualizer, cancelAnchorCorrection, scrollToApproval])

  const [approveAllNote, setApproveAllNote] = useState<string | null>(null)
  // "Review N calls": the list is frozen when the dialog opens, and the
  // confirm approves exactly those calls, each once. Protection overrides are
  // never in it (one-time, one card at a time).
  const [review, setReview] = useState<{ calls: ReviewCall[]; overrideCount: number; leftOut: number; busy: boolean; error: string | null } | null>(null)
  const openReview = useCallback(() => {
    const slice = selectLoopSlice(useAgentStore.getState(), loop)
    const calls: ReviewCall[] = []
    let overrideCount = 0
    let leftOut = 0
    for (const [logEntryId, info] of slice.pendingApprovals.entries()) {
      if (info.reason === 'protection') { overrideCount++; continue }
      if (info.reason !== 'restricted') continue
      const entry = slice.log.find((e) => e.id === logEntryId)
      const toolName = (entry?.metadata?.name as string | undefined) ?? 'tool'
      const view = approvalView({ tool: toolName, args: info.input, meta: info })
      if (approvalFits(view, REVIEW_COLUMNS, REVIEW_LINES)) calls.push({ requestId: info.requestId, view })
      else leftOut++
    }
    setReview({ calls, overrideCount, leftOut, busy: false, error: null })
  }, [loop])
  const confirmReview = useCallback(async () => {
    if (!review) return
    setReview({ ...review, busy: true, error: null })
    const outcomes = await Promise.all(review.calls.map((call) => handleApprovalRespond(call.requestId, true)))
    const failed = review.calls.filter((_, i) => !outcomes[i])
    if (failed.length > 0) {
      // Keep the dialog on the calls that did not land.
      setReview({ ...review, calls: failed, busy: false, error: `${failed.length} of ${review.calls.length} could not be approved` })
      return
    }
    const approved = review.calls.length
    const remaining = review.overrideCount
    setReview(null)
    setApproveAllNote(
      remaining > 0
        ? `Approved ${approved} tool call${approved === 1 ? '' : 's'} — ${remaining} protection override${remaining === 1 ? '' : 's'} still need your review`
        : null
    )
  }, [review, handleApprovalRespond])

  // Clear the post-batch note once every remaining approval is resolved.
  useEffect(() => {
    if (pendingApprovals.size === 0 && approveAllNote) setApproveAllNote(null)
  }, [pendingApprovals, approveAllNote])

  // Side-loop streams are not part of the initial `getBatch()` payload (that
  // one carries main's loop only), so hydrate this tab's history the first time
  // it is opened. Main is already loaded by useAdfFile — never re-fetch it.
  const [sideLoopLoaded, setSideLoopLoaded] = useState(isMainLoop)
  useEffect(() => {
    if (isMainLoop || sideLoopLoaded) return
    let cancelled = false
    void Promise.resolve(openApi()?.getChat(loop))
      .then((result) => {
        if (cancelled) return
        const history = result?.chatHistory
        if (history?.uiLog?.length) {
          // An approval or ask this loop raised before its tab first opened is
          // bound to an entry the history replaces: carry it over.
          const before = selectLoopSlice(useAgentStore.getState(), loop)
          setLog(history.uiLog as AgentLogEntry[], history.earlierCount ?? 0, loop)
          rebindPendingRequests(before, loop)
        }
      })
      .catch(() => { /* stream unavailable — the tab just starts empty */ })
      .finally(() => { if (!cancelled) setSideLoopLoaded(true) })
    return () => { cancelled = true }
  }, [isMainLoop, sideLoopLoaded, loop, setLog])

  // Scroll to bottom on mount (component remounts per-agent via key prop)
  useEffect(() => {
    const timer = setTimeout(() => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight
        // Short logs can't scroll — the top boundary is already visible
        setAtTop(scrollRef.current.scrollTop < 40)
      }
    }, 50)
    return () => clearTimeout(timer)
  }, [])

  // One pin per frame. Both triggers below (new content, and the total size
  // growing once rows are measured) want the same "keep the tail visible"
  // write, and a delta lands ~20×/s — scheduling on rAF collapses the pair into
  // a single scrollHeight read + scrollTop write per painted frame. The
  // stick-to-bottom rule is unchanged: a user who has scrolled up is never
  // yanked, because `followTail` is re-checked when the frame runs.
  const pinFrame = useRef<number | null>(null)
  const schedulePin = useCallback(() => {
    if (pinFrame.current !== null) return
    pinFrame.current = requestAnimationFrame(() => {
      pinFrame.current = null
      const el = scrollRef.current
      if (el && followTail.current) el.scrollTop = el.scrollHeight
    })
  }, [])
  // Clear the id with the frame: schedulePin treats a non-null id as "a pin is
  // already coming", so a cancelled id left behind (StrictMode's mount-cleanup-
  // mount, a hot reload) would block every later pin and the log would stop
  // following for good.
  useEffect(() => () => {
    if (pinFrame.current !== null) cancelAnimationFrame(pinFrame.current)
    pinFrame.current = null
    cancelApprovalScroll()
  }, [cancelApprovalScroll])

  // Auto-scroll to bottom when new content arrives
  useEffect(() => {
    if (!scrollRef.current) return
    if (followTail.current) schedulePin()
    else setShowScrollBtn(true)
  }, [logVersion, schedulePin])

  // Keep the tail visible while pinned.
  // The logVersion effect above pins for the content itself, but rows use
  // estimateSize 60 and are only measured by ResizeObserver afterwards — when
  // measured sizes exceed the estimate, getTotalSize() grows after the scroll
  // and pushes the tail under the fold. Re-pin whenever the total changes, but
  // only if the user was already at the bottom (never fight a scrolled-up user).
  const virtualTotalSize = virtualizer.getTotalSize()
  const showsStep = activity.step !== null
  useEffect(() => {
    if (followTail.current) schedulePin()
  }, [virtualTotalSize, showsStep, schedulePin])

  // The composer grows as the user types (up to MAX_INPUT_ROWS), shrinking the
  // log viewport above it. scrollTop doesn't move on resize, so without this
  // the tail slides under the composer instead of the log lifting to stay
  // pinned. Re-pin on every viewport height change while at the bottom.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (followTail.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const scrollToBottom = useCallback(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
    }
    setShowScrollBtn(false)
  }, [])

  // Sending is an explicit "take me to the tail": pin immediately (even if the
  // user had scrolled up to read) so the logVersion / total-size effects keep
  // the new entry in view rather than raising the scroll-to-bottom button.
  const pinToBottom = useCallback(() => {
    followTail.current = true
    setShowScrollBtn(false)
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [])

  // Auto-resize textarea to fit content, up to MAX_INPUT_ROWS lines
  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const lineHeight = parseInt(getComputedStyle(el).lineHeight) || 20
    const maxHeight = lineHeight * MAX_INPUT_ROWS
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`
  }, [])

  useEffect(() => {
    resizeTextarea()
  }, [input, resizeTextarea])

  const addLogEntry = useAgentStore((s) => s.addLogEntry)

  const setState = useAgentStore((s) => s.setState)

  // The connector's media narrowed by the toggles, asked of the runtime (no
  // copy of the connector table here). Re-asked when the model, the loop or
  // its state changes: a model switch rebuilds the connector.
  useEffect(() => {
    let cancelled = false
    void Promise.resolve(openApi()?.getAgentStatus({ mediaFor: loop }))
      .then((status) => { if (!cancelled) setLoopMedia(status?.media ?? null) })
      .catch(() => { if (!cancelled) setLoopMedia(null) })
    return () => { cancelled = true }
  }, [model, sideLoopConfig, loop, state, filePath])

  const media = useMemo(() => composerMedia(loopMedia, {
    image: model?.multimodal?.image ?? model?.vision ?? false,
    audio: model?.multimodal?.audio ?? false,
    video: model?.multimodal?.video ?? false,
  }), [model, loopMedia])


  // Side loops are addressed as `agent:loop` (e.g. "aom:reflection") so the
  // composer placeholder names who actually receives the message.
  const agentName = isMainLoop
    ? (filePath ? agentNameOf(filePath) : 'the agent')
    : `${filePath ? agentNameOf(filePath) : 'agent'}:${loop}`

  // --- `/` command palette (design doc §5) --------------------------------
  //
  // Built-ins run a Studio/runtime action directly; skill commands only ever
  // compose a message and hand it to the ordinary send path. Nothing here
  // executes skill text — the catalog is read as data and painted as labels.
  const [skillEntries, setSkillEntries] = useState<RegistryEntry[]>([])
  const slashCommands = useMemo(() => buildSlashCommands(skillEntries, commands ?? [], { agentRunning: agentState !== 'off' }), [skillEntries, commands, agentState])
  const [slashActive, setSlashActive] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)

  // A pending `ask` is answered in its card; the composer is locked meanwhile.
  const askPending = pendingAsks.size > 0

  const slashOpen = !askPending && !slashDismissed && isSlashInput(input)
  const slashRows = useMemo(
    () => (slashOpen ? filterSlashCommands(slashCommands, slashQuery(input)) : []),
    [slashOpen, slashCommands, input]
  )
  const slashIndex = slashRows.length > 0 ? Math.min(slashActive, slashRows.length - 1) : 0

  // Editing re-arms the palette: Escape hides it only until the next keystroke.
  useEffect(() => {
    setSlashActive(0)
    setSlashDismissed(false)
  }, [input])

  // The catalog belongs to the open agent, so it is re-read on every open
  // rather than cached — the indexer rewrites it whenever skills/ changes.
  useEffect(() => {
    setSkillEntries([])
  }, [filePath])
  useEffect(() => {
    if (!slashOpen) return
    let cancelled = false
    void (async () => {
      try {
        const file = await openApi()?.readInternalFile(SKILLS_REGISTRY_PATH)
        if (cancelled || file?.binary) return
        setSkillEntries(parseSkillsRegistry(file?.content)?.entries ?? [])
      } catch { /* no catalog: the built-ins still work */ }
    })()
    return () => { cancelled = true }
  }, [slashOpen, filePath])

  /** Local, display-only feedback for a command. Never reaches the model. */
  const say = useCallback((text: string) => {
    addLogEntry({ id: nanoid(), type: 'system', content: text, timestamp: Date.now() }, loop)
  }, [addLogEntry, loop])

  /**
   * The composer's Stop (and Esc, and `/stop`): end this loop's running turn.
   * The agent stays on. The runtime cancels the model call and the running
   * tools and writes "Turn interrupted" into the loop; a refusal is said here.
   */
  const interruptingRef = useRef(false)
  const [interrupting, setInterrupting] = useState(false)
  const handleInterrupt = useCallback(async () => {
    if (!filePath || interruptingRef.current) return
    interruptingRef.current = true
    setInterrupting(true)
    let error: string | null = null
    try {
      // On the open agent's runtime (multi-runtime.md §4.1).
      error = await interruptOpenTurn(filePath, loop)
    } finally {
      interruptingRef.current = false
      setInterrupting(false)
    }
    if (error) addLogEntry({ id: nanoid(), type: 'system', content: `Turn not interrupted: ${error}`, timestamp: Date.now() }, loop)
  }, [filePath, loop, addLogEntry])

  /** The `/compact` command, also behind an error row's Compact. */
  const runCompact = useCallback(async () => {
    // The status line shows the one that runs.
    if (compacting) return
    try {
      const result = await openApi()?.compactLoop()
      if (!result?.success) say(`/compact — ${result?.error ?? 'no agent is running.'}`)
    } finally {
      if (agentKeyOpen) deliverAfterCompaction(agentKeyOpen, loop)
    }
  }, [say, compacting, agentKeyOpen, loop])

  const buildAttachment = useCallback(async (file: File): Promise<PendingAttachment | null> => {
    const mimeType = inferMimeType(file)
    const kind = uploadKind(mimeType)
    const bytes = new Uint8Array(await file.arrayBuffer())
    const result = await openApi()?.uploadFile(
      `loop-upload/${sanitizeUploadName(file.name)}`, bytes, mimeType, { unique: true })
    if (!result?.success || !result.path) return null
    const uploadPath = result.path
    // The message refers to the uploaded file; the runtime loads its bytes for
    // each request (within the agent's size limits), so the model sees it for
    // as long as history holds it.
    return {
      id: nanoid(),
      name: file.name,
      path: uploadPath,
      mimeType,
      size: bytes.length,
      kind,
      contentBlock: { type: 'file_ref', file_ref: { path: uploadPath, mime_type: mimeType, size: bytes.length } },
    }
  }, [])

  const handleFilesSelected = useCallback(async (picked: File[]) => {
    if (picked.length === 0) return
    // Refused before upload: a media type this loop's model cannot take.
    const { accepted: files, refused } = gateAttachments(picked, (file) => uploadKind(inferMimeType(file)), media)
    setRefusedFiles(refused.map((item) => ({ ...item, id: nanoid() })))
    if (files.length === 0) return
    setUploadingFiles(true)
    try {
      const uploaded = (await Promise.all(files.map((file) => buildAttachment(file))))
        .filter((item): item is PendingAttachment => item != null)
      if (uploaded.length === 0) return

      setAttachments((current) => [...current, ...uploaded])
    } finally {
      setUploadingFiles(false)
    }
  }, [buildAttachment, media])

  const removeAttachment = useCallback((id: string) => {
    setAttachments((current) => current.filter((item) => item.id !== id))
  }, [])

  const handleInterruptSend = useCallback((id: string) => {
    if (!agentKeyOpen) return
    const msg = removeQueued(agentKeyOpen, loop, id)
    // A send main does not take puts it back in the queue, marked "Not sent".
    if (msg) sendQueuedMessages(agentKeyOpen, loop, [msg])
  }, [removeQueued, agentKeyOpen, loop])

  const handleCancelQueued = useCallback((id: string) => {
    if (agentKeyOpen) removeQueued(agentKeyOpen, loop, id)
  }, [removeQueued, agentKeyOpen, loop])

  const buildSubmitContent = useCallback(
    (message: string, items: PendingAttachment[] = attachments): ContentBlock[] => buildContentBlocks(message, items),
    [attachments]
  )

  // Attachments show as chips from the message's own parts; no separate previews.
  const imagePreviewUrls: string[] = []

  /**
   * The one send path (composer-send.ts): everything the human sends goes
   * through it, including the message a `/<skill>` command composes. The
   * target agent and the loop's states are captured at submit time, so
   * navigation can't redirect the message. Callers clear the composer first.
   */
  const sendUserMessage = async (message: string, content: ContentBlock[], previews: string[], delivery: ComposerDelivery = 'send'): Promise<SendRoute> => {
    pinToBottom()
    return sendComposerMessage({ filePath, runtimeId: openRuntime, loop, loopState: state, agentState, delivery, compacting }, message, content, previews)
  }

  // A failed send puts what the owner wrote back in the composer (this tab's
  // draft, by its key, so it lands even after a tab switch), ahead of anything
  // typed since. The chat still shows why it was not sent.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const restoreFailedSend = (text: string, items: PendingAttachment[], comments: SelectionComment[] = []) => {
    if (draftKey) {
      const docs = useDocumentStore.getState()
      docs.setDraftInput(draftKey, restoreDraft(docs.draftInputs[draftKey] ?? '', text))
    }
    if (mountedRef.current && items.length > 0) setAttachments((current) => [...items, ...current])
    // Ahead of any added since, under the agent the message was for (this render's).
    if (agentKeyOpen && comments.length > 0) {
      const docs = useDocumentStore.getState()
      docs.setDraftComments(agentKeyOpen, [...comments, ...(docs.draftComments[agentKeyOpen] ?? [])])
    }
  }

  /**
   * Send what the owner wrote, and give it back to this composer only when
   * nothing else holds it (sendWithRecovery): a queued or not-started send
   * lives in the queue, a refused or thrown one comes back here.
   */
  const sendFromComposer = (
    delivery: ComposerDelivery, text: string, content: ContentBlock[], previews: string[], items: PendingAttachment[],
    // A send with selection comments gives back the typed text and the chips, not the composed message.
    typed: string = text, comments: SelectionComment[] = [],
  ) =>
    sendWithRecovery(filePath, loop, () => sendUserMessage(text, content, previews, delivery), () => restoreFailedSend(typed, items, comments))

  // A message typed into the home composer arrives here once the agent it
  // created is the open one and its config has loaded. It goes through
  // sendUserMessage like anything typed into this box: review gate, provider
  // sheet, the lot. Main loop only, taken exactly once per file.
  const pendingFirstMessage = useAppStore((s) => s.pendingFirstMessage)
  useEffect(() => {
    if (!isMainLoop || !filePath || !hasConfig || starting) return
    if (!pendingFirstMessage || pendingFirstMessage.filePath !== filePath) return
    const pending = useAppStore.getState().takePendingFirstMessage(filePath)
    if (!pending) return
    // Files attached on the home screen are uploaded into this agent now that
    // it exists, exactly as if they had been dropped on this composer, then
    // the message goes out with them.
    void (async () => {
      const files = pending.files ?? []
      const text = pending.text
      let items: PendingAttachment[] = []
      if (files.length > 0) {
        setUploadingFiles(true)
        try {
          items = (await Promise.all(files.map((f) => buildAttachment(f)))).filter((i): i is PendingAttachment => i != null)
        } finally {
          setUploadingFiles(false)
        }
      }
      // Unsent, it comes back as this composer would hold it: the text, and the files.
      await sendWithRecovery(filePath, loop, () => sendUserMessage(text, buildContentBlocks(text, items), []), () => restoreFailedSend(text, items))
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMainLoop, filePath, hasConfig, starting, pendingFirstMessage])

  /**
   * Run one palette row.
   *
   * Built-ins reuse the handlers Studio already has: `/clear` is the loop clear
   * behind the Clear Agent State control (`clearLog` + `clearChat`), `/skills`
   * is the right dock's own navigation action, `/idle` and `/hibernate` are the
   * fleet bar's own state setter aimed at this one agent, `/stop` is the
   * composer's Stop (the turn interrupt) and `/off` the title bar's Off
   * teardown. Nothing here invents a lifecycle state.
   *
   * A skill row does none of that. It reads the package's optional
   * `agents/openai.yaml`, composes a sentence, and sends it as an ordinary user
   * message — no execution, no tools, no config.
   */
  const runSlashCommand = async (command: SlashCommand, args: string, delivery: ComposerDelivery = 'send') => {
    setInput('')
    if (command.kind === 'agent') {
      const api = openApi()
      if (api) await submitOwnerCommand({ filePath: filePath ?? undefined, loop, name: command.agentCommand ?? command.key, args, run: api.runAgentCommand, say })
      return
    }
    if (command.kind === 'skill' && command.skill) {
      const name = command.skill
      let parsed = null
      try {
        const file = await openApi()?.readInternalFile(skillInterfacePath(name))
        parsed = file?.binary ? null : parseSkillInterface(file?.content)
      } catch { /* no interface file: the generic wording still works */ }
      const message = composeSkillMessage(name, parsed, args)
      const content = buildSubmitContent(message)
      const previews = imagePreviewUrls
      const items = attachments
      setAttachments([])
      await sendFromComposer(delivery, message, content, previews, items)
      return
    }

    switch (command.key) {
      case 'compact': {
        await runCompact()
        return
      }
      case 'clear': {
        const agentStore = useAgentStore.getState()
        agentStore.clearLog()
        // The wipe also drops the persisted context baseline (nothing measured
        // remains), so the gauge goes back to "no data" instead of keeping the
        // pre-clear percentage until the next call.
        agentStore.setTokenUsage({ input: 0, output: 0 })
        agentStore.setTokenEstimate(null)
        const result = await openApi()?.clearChat()
        if (!result?.success) say('/clear — the loop could not be cleared.')
        return
      }
      case 'skills': {
        useAppStore.getState().expandRightPanelToTab('agent', 'skills')
        return
      }
      case 'idle':
      case 'hibernate': {
        // MESH_SET_AGENT_STATE routes to the foreground executor when the path
        // is the open document's, so the fleet-shaped call is the single-agent
        // path too. It defers to a turn boundary rather than aborting.
        const target = useDocumentStore.getState().filePath
        if (!target) {
          say(`/${command.key} — no agent file is open.`)
          return
        }
        const result = await openApi()?.setFleetAgentState([target], command.key)
        const failure = result?.failed?.[0]
        say(failure
          ? `/${command.key} — ${failure.error}`
          : `Agent will go ${command.key === 'idle' ? 'idle' : 'into hibernation'} at the end of this turn.`)
        return
      }
      case 'stop': {
        // Exactly what the composer's Stop does: end this loop's turn.
        await handleInterrupt()
        return
      }
      case 'off': {
        // Exactly what the title bar's Off does (TitleBar handleOff): full
        // teardown, then the display state follows.
        await openApi()?.stopAgent()
        setState('off')
        say('Agent off')
        return
      }
    }
  }

  // A pending ask is answered in its card above. Both send actions wait.
  const canSubmit = !askPending && !starting && !uploadingFiles
    && (input.trim().length > 0 || attachments.length > 0 || selectionComments.length > 0)

  const handleSubmit = async (delivery: ComposerDelivery) => {
    if (!canSubmit) return
    const typed = input.trim()

    // A `/` line is a command first and a message second. One that matches
    // nothing is sent verbatim — the palette must never swallow typed text.
    // Matched on the raw input, exactly as the palette decides whether to
    // open, so a line the palette never offered can never run either.
    const command = matchSlashCommand(input, slashCommands)
    if (command) {
      await runSlashCommand(command.command, command.args, delivery)
      return
    }

    // Comments on file selections go first, as plain text; the owner's words follow.
    const comments = selectionComments
    setSelectionComments([])
    const message = withSelectionComments(comments, typed)
    const content = buildSubmitContent(message)
    const previews = imagePreviewUrls
    const sentAttachments = attachments
    setInput('')
    setAttachments([])
    setEditingComment(null)
    await sendFromComposer(delivery, message, content, previews, sentAttachments, typed, comments)
  }

  // An error row's action. Each is the owner's click, and each is visible:
  // the provider screen opens, /compact runs, or a retry goes out as a
  // message of theirs. Held in a ref so the memo'd rows get a stable handler.
  const errorActionRef = useRef<(action: LoopErrorAction, entry: AgentLogEntry) => void>(() => {})
  errorActionRef.current = (action, entry) => {
    if (action === 'provider') {
      // The sheet sets up this window's runtime; another runtime's agent gets its runtime's Providers page.
      if (isMissingProvider(entry.content) && providerSheetReaches(openRuntime)) void useAppStore.getState().requestProviderSetup('provider_missing', filePath)
      else useAppStore.getState().openSettingsAt('providers')
    } else if (action === 'download-model' || action === 'local-models') {
      // The page shows the download, or why it did not start.
      const missing = action === 'download-model' ? missingLocalModel(entry.content) : null
      const api = openApi()
      if (missing && api) void runLocalModels(api, missing, 'model.download', { model: missing })
      openLocalModels(openRuntime)
    } else if (action === 'compact') {
      void runCompact()
    } else {
      void sendUserMessage(RETRY_MESSAGE, buildContentBlocks(RETRY_MESSAGE, []), [])
    }
  }
  const handleErrorAction = useCallback((action: LoopErrorAction, entry: AgentLogEntry) => {
    errorActionRef.current(action, entry)
  }, [])
  // Only the latest error the agent has not moved past offers an action, and
  // not while a turn is running.
  const errorActionId = useMemo(
    () => (isActive || starting ? null : actionableErrorId(liveProjection.visible)),
    [liveProjection, log, structuralVersion, isActive, starting]
  )

  /** Put a row's command words in the composer and wait for its arguments. */
  const completeSlashCommand = (command: SlashCommand) => {
    setInput(completionText(command))
    textareaRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    // The palette owns Arrow/Tab/Escape, and Enter while a row is highlighted.
    const hasSelection = slashOpen && slashRows.length > 0
    const delivery = composerEnter(e, IS_MAC, compactComposer && !hasSelection)
    if (hasSelection) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashActive((i) => (Math.min(i, slashRows.length - 1) + 1) % slashRows.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashActive((i) => (Math.min(i, slashRows.length - 1) + slashRows.length - 1) % slashRows.length)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        completeSlashCommand(slashRows[slashIndex])
        return
      }
      if (delivery) {
        e.preventDefault()
        const picked = slashRows[slashIndex]
        // A skill row ends in a send, so it obeys the composer's own gates.
        if (picked.kind === 'skill' && (starting || uploadingFiles)) return
        const typed = matchSlashCommand(input, slashCommands)
        const args = typed?.command.key === picked.key ? typed.args : ''
        // A row that still wants an argument is completed, not run.
        if (needsArgument(picked, args)) completeSlashCommand(picked)
        else void runSlashCommand(picked, args, delivery)
        return
      }
    }
    if (delivery) {
      e.preventDefault()
      void handleSubmit(delivery)
    }
  }

  const handleInputDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDraggingOverInput(false)
    handleFilesSelected(Array.from(e.dataTransfer.files))
  }, [handleFilesSelected])

  const handleInputDragOver = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault()
      setDraggingOverInput(true)
    }
  }, [])

  const handleInputDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDraggingOverInput(false)
    }
  }, [])

  const handlePickFiles = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const [loadingOlder, setLoadingOlder] = useState(false)
  const handleLoadOlder = useCallback(async () => {
    if (loadingOlder) return
    // Oldest loaded loop row — display entries carry their source seq in
    // metadata, live-appended ones included (see hooks/live-seq.ts), so a
    // window made entirely of live entries still names a cursor.
    const s = selectLoopSlice(useAgentStore.getState(), loop)
    const oldestSeq = pickOldestSeq(s.log)
    if (oldestSeq === undefined) return
    setLoadingOlder(true)
    const view = captureAgentView()
    try {
      const result = await openApi().getChatOlder(oldestSeq, undefined, loop)
      if (!isCurrentAgentView(view)) return
      if (pickOldestSeq(selectLoopSlice(useAgentStore.getState(), loop).log) !== oldestSeq) return
      if (result.uiLog.length > 0) {
        captureScrollAnchor()
        prependLog(result.uiLog as AgentLogEntry[], result.earlierCount, loop)
      } else {
        // No rows before the cursor — the boundary count was stale
        setEarlierCount(0, loop)
      }
    } catch (error) {
      console.error('[AgentLoop] Failed to load older loop entries:', error)
    } finally {
      setLoadingOlder(false)
    }
  }, [loadingOlder, prependLog, setEarlierCount, captureScrollAnchor, loop])

  // Archived history: rows compactions and clears moved into adf_audit, read
  // a page per click once the whole live table is loaded and the user is at
  // the top. Kept in the slice's `archive`, apart from the live log; a reload
  // whose head moved drops it (agent.store archiveAfterReload).
  const archiveHasMore = archive.hasMore
  const archiveGenerationNow = archive.generation
  const [loadingArchived, setLoadingArchived] = useState(false)

  useEffect(() => {
    if (!atTop || earlierCount > 0 || archiveHasMore !== null) return
    const view = captureAgentView()
    const generation = archiveGenerationNow
    const liveHead = liveHeadOf(selectLoopSlice(useAgentStore.getState(), loop).log)
    Promise.resolve(openApi()?.getChatArchived(null, loop, true))
      .then((result) => {
        if (!isCurrentAgentView(view)) return
        if (result?.error) patchArchive(generation, { error: result.error }, loop)
        else patchArchive(generation, { hasMore: result?.hasMore ?? false, liveHead }, loop)
      })
      .catch((error) => console.error('[AgentLoop] Failed to check archived loop history:', error))
  }, [atTop, earlierCount, archiveHasMore, archiveGenerationNow, loop, patchArchive])

  const handleLoadArchived = useCallback(async () => {
    if (loadingArchived) return
    const view = captureAgentView()
    const current = selectLoopSlice(useAgentStore.getState(), loop).archive
    const generation = current.generation
    setLoadingArchived(true)
    try {
      const result = await openApi().getChatArchived(current.cursor, loop)
      // Dropped when the agent view changed or the archive was reset while
      // the read was in flight (prependArchive checks the generation).
      if (!isCurrentAgentView(view)) return
      if (result.error) {
        patchArchive(generation, { error: result.error }, loop)
        return
      }
      const entries = result.uiLog as AgentLogEntry[]
      // A retry after a failed check is the first read: anchor it to the window.
      if (current.hasMore === null) {
        patchArchive(generation, { liveHead: liveHeadOf(selectLoopSlice(useAgentStore.getState(), loop).log) }, loop)
      }
      if (selectLoopSlice(useAgentStore.getState(), loop).archive.generation !== generation) return
      if (entries.length > 0) captureScrollAnchor()
      prependArchive(generation, { entries, cursor: result.cursor, hasMore: result.hasMore, unreadable: result.unreadable }, loop)
    } catch (error) {
      console.error('[AgentLoop] Failed to load archived loop history:', error)
      patchArchive(generation, { error: error instanceof Error ? error.message : String(error) }, loop)
    } finally {
      setLoadingArchived(false)
    }
  }, [loadingArchived, loop, patchArchive, prependArchive, captureScrollAnchor])

  const findToolPair = useCallback((entry: AgentLogEntry) => {
    return findPair(entry.id) ?? { call: null, result: null }
  }, [findPair])

  // Stable — LogEntryRow is memo'd, and a fresh handler here would re-render
  // every visible row on every streaming delta.
  const handleToolClick = useCallback((entry: AgentLogEntry) => {
    setInspectedToolCall(entry)
  }, [])

  const toggleThinking = useCallback((id: string) => {
    setExpandedThinking((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }, [])

  const toggleContext = useCallback((id: string) => {
    setExpandedContexts((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleTrigger = useCallback((id: string) => {
    setExpandedTriggers((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleActivityGroup = useCallback((id: string, isExpanded: boolean) => {
    if (isExpanded) {
      setExpandedActivityGroups((previous) => {
        const next = new Set(previous)
        next.delete(id)
        return next
      })
      setCollapsedActivityGroups((previous) => new Set(previous).add(id))
    } else {
      setCollapsedActivityGroups((previous) => {
        const next = new Set(previous)
        next.delete(id)
        return next
      })
      setExpandedActivityGroups((previous) => new Set(previous).add(id))
    }
  }, [])

  const renderLogEntry = (grouped: AgentLogEntry, compact = false) => {
    const entry = liveEntry(grouped)
    const toolPair = entry.type === 'tool_call' ? findPair(entry.id) : undefined
    // Effective error: the executor's isError flag, OR — for adf_shell, which
    // always reports isError:false — a nonzero exit_code in the result payload.
    const pairedResult = toolPair?.result
    const toolResultIsError = entry.type === 'tool_call' && pairedResult
      ? isShellFailure((entry.metadata?.name as string | undefined) ?? '', pairedResult)
        || ((pairedResult.metadata?.isError as boolean | undefined) ?? false)
      : null
    const askAnswer = entry.metadata?.askAnswer as string | undefined
    // An ask's stored tool result; an error result (bad input) is no answer.
    const pairedAskAnswer = entry.type === 'tool_call' && entry.metadata?.name === 'ask' && toolResultIsError !== true
      ? (toolPair?.result?.content ?? (entry.metadata?.result as string | undefined)) || null
      : null

    return (
      <LogEntryRow
        entry={entry}
        expandedThinking={expandedThinking}
        onToggleThinking={toggleThinking}
        expandedTriggers={expandedTriggers}
        onToggleTrigger={toggleTrigger}
        expandedContexts={expandedContexts}
        onToggleContext={toggleContext}
        onToolClick={handleToolClick}
        pendingApprovalRequestId={pendingApprovals.get(entry.id)?.requestId}
        pendingApprovalMeta={pendingApprovals.get(entry.id)}
        onApprovalRespond={handleApprovalRespond}
        onAlwaysApprove={handleAlwaysApprove}
        approvalStatus={statusFor(pendingApprovals.get(entry.id)?.requestId)}
        pendingAsk={pendingAsks.get(entry.id)}
        onAskRespond={handleAskRespond}
        onAskDraftsChange={handleAskDraftsChange}
        isSuspendEntry={pendingSuspend === entry.id}
        onSuspendRespond={handleSuspendRespond}
        toolResultIsError={toolResultIsError}
        toolRanOn={ranOn((entry.metadata?.name as string | undefined) ?? '', entry.metadata?.input, pairedResult?.content)}
        toolResultImageUrl={entry.type === 'tool_call' ? (toolPair?.result?.metadata?.imageUrl as string | undefined) ?? null : null}
        toolResultAttachments={entry.type === 'tool_call' ? (toolPair?.result?.metadata?.attachments as DisplayAttachment[] | undefined) ?? null : null}
        askAnswer={askAnswer ?? pairedAskAnswer}
        compact={compact}
        continuing={activity.entryId === entry.id}
        streamingText={entry.type === 'text' && isActive && entry.id === tailEntry?.id && lacksSeq(entry)}
        errorAction={entry.type === 'error' && entry.id === errorActionId ? errorAction(entry.content) : null}
        onErrorAction={handleErrorAction}
      />
    )
  }

  const virtualItems = virtualizer.getVirtualItems()

  // Esc stops the running turn from the empty composer or from anywhere in
  // the loop view that is not another field or an open dialog or menu.
  const handleLoopKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || e.isDefaultPrevented()) return
    if (inspectedToolCall || review) return
    const composerEmpty = input.length === 0 && attachments.length === 0 && selectionComments.length === 0
    if (!escStopsTurn({ turnRunning, target: e.target, composer: textareaRef.current, composerEmpty, paletteOpen: slashOpen, root: e.currentTarget })) return
    e.preventDefault()
    void handleInterrupt()
  }

  return (
    <div className="flex flex-col h-full" data-mobile-loop={compactComposer || undefined} onKeyDown={handleLoopKeyDown}>
      {/* Log */}
      <div className="relative flex-1 min-h-0">
      {/* The boundaries overlay the log instead of sitting above it: one that
          took height from the scroller would shrink it when the user reached
          the top, and a loop pinned to its tail would then be pushed past the
          top threshold, hide the boundary, regrow, and show it again, every
          frame. The space it covers is reserved below whether or not it is
          showing, so its visibility never moves the content. */}
      {/* Earlier-entries boundary — the loop table holds more rows than the
          loaded window; without this the cutoff is indistinguishable from a
          cleared loop. Only shown once the user scrolls up to the top of the
          loaded window. */}
      {atTop && earlierCount > 0 && (
        <div className="absolute inset-x-0 top-0 z-10 flex min-h-7 items-center justify-center gap-2 bg-[var(--paper)] px-3 text-xs text-[var(--ink-faint)]">
          <span>{earlierCount} earlier {earlierCount === 1 ? 'entry' : 'entries'} not shown</span>
          <button
            onClick={handleLoadOlder}
            disabled={loadingOlder}
            className="underline transition-colors hover:text-[var(--ink)] disabled:opacity-50"
          >
            {loadingOlder ? 'Loading…' : 'Load older'}
          </button>
        </div>
      )}

      {/* Archived-history boundary — past the live table, compactions and
          clears left rows in adf_audit. Shown only at the top of a fully
          loaded window; each click reads one page. */}
      {atTop && earlierCount === 0 && archiveBoundary && (
        <div className="absolute inset-x-0 top-0 z-10 flex min-h-7 items-center justify-center gap-2 bg-[var(--paper)] px-3 text-xs text-[var(--ink-faint)]">
          {archive.error !== null
            ? <span>Archived messages unavailable: {archive.error}</span>
            : archive.unreadable > 0 && archive.hasMore !== true
              ? <span>{archive.unreadable} archived {archive.unreadable === 1 ? 'snapshot' : 'snapshots'} unreadable</span>
              : <span>Earlier messages archived in adf_audit{archive.unreadable > 0 ? ` · ${archive.unreadable} unreadable` : ''}</span>}
          {(archive.hasMore === true || archive.error !== null) && (
            <button
              onClick={handleLoadArchived}
              disabled={loadingArchived}
              className="underline transition-colors hover:text-[var(--ink)] disabled:opacity-50"
            >
              {loadingArchived ? 'Loading…' : archive.error !== null ? 'Retry' : 'Load archived'}
            </button>
          )}
        </div>
      )}

      {/* No ambient loop-colour wash (brand: no tinted page backgrounds). Loop
          identity stays on the tab underline and on `loop_send` card rails. */}
      <div
        ref={scrollRef}
        // Focusable (not tabbable) so a click in the loop puts Esc here.
        tabIndex={-1}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onKeyDown={handleScrollKey}
        onPointerDown={handleScrollbarPointerDown}
        onTouchStart={startUserDrag}
        data-transcript={compactComposer || undefined}
        className="absolute inset-0 overflow-y-auto"
      >
      <div className={columnClass}>
        {hasBoundary && <div style={{ height: BOUNDARY_HEIGHT }} aria-hidden />}
        {rows.count === 0 && !isActive && !starting && (
          <p className="mt-8 text-center text-sm text-[var(--ink-faint)]">
            No messages yet.
          </p>
        )}
        {rows.count > 0 && (
          <div
            ref={transcriptListRef}
            style={{
              height: `${virtualTotalSize}px`,
              width: '100%',
              position: 'relative',
            }}
          >
            {virtualItems.map((virtualItem) => {
              const row = rows.rowAt(virtualItem.index)
              if (!row) return null
              const { item: displayItem, child, windowed } = row
              const endsItem = displayItem.kind === 'entry' || (windowed ? false : child === undefined || child === displayItem.entries.length - 1)
              const worked = endsItem ? workedFor.get(displayItem.id) : undefined
              const group = displayItem.kind === 'activity' && child === undefined ? displayItem : undefined
              const facts = group && getGroupFacts(group)
              const activityExpanded = group !== undefined && isGroupExpanded(group)
              const hasPending = group !== undefined && pendingGroups.has(group)
              const isLiveTail = group !== undefined && group === activeGroup
              const currentStep = isLiveTail && !activityExpanded ? group?.entries.find(entry => entry.id === activity.entryId) : undefined
              const activitySummary = currentStep ? getActivitySummary([currentStep], callIsError, findPair) : facts?.summary
              const activityAccent = facts?.hasError ? ERROR_TOOL_STYLE
                : hasPending ? ATTENTION_TOOL_STYLE : TOOL_FAMILY_STYLES[activitySummary?.family ?? 'neutral']
              return (
                <div
                  key={row.key}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                  data-index={virtualItem.index}
                  data-transcript-step={child === undefined ? undefined : row.key}
                  onFocusCapture={child === undefined ? undefined : event => setFocusedStep({ key: row.key, element: event.currentTarget })}
                  onBlurCapture={child === undefined ? undefined : () => setFocusedStep(current => current?.key === row.key ? null : current)}
                  ref={virtualizer.measureElement}
                >
                  {displayItem.kind === 'entry' ? (
                    <div className="py-1">{renderLogEntry(displayItem.entry)}</div>
                  ) : child !== undefined ? (
                    <div className={child === displayItem.entries.length - 1 ? 'px-3 pb-1' : 'px-3'}>
                      <div className={child === displayItem.entries.length - 1
                        ? 'rounded-b-lg border-x border-b border-[var(--rule)] bg-[var(--paper-sunken)] pb-0.5'
                        : 'border-x border-[var(--rule)] bg-[var(--paper-sunken)]'}>
                        {renderLogEntry(displayItem.entries[child], true)}
                      </div>
                    </div>
                  ) : (
                    <div className={windowed ? 'px-3 pt-1' : 'px-3 py-1'}>
                     <div className={windowed ? 'overflow-hidden rounded-t-lg border border-[var(--rule)] bg-[var(--paper-sunken)]' : LOG_BOX}>
                      <button
                        type="button"
                        onClick={() => toggleActivityGroup(displayItem.id, activityExpanded)}
                        aria-expanded={activityExpanded}
                        className={`flex w-full items-center gap-1.5 px-1.5 py-1 text-left font-mono text-xs text-[var(--ink-muted)] ${LOG_ROW_HOVER}`}
                      >
                        <span className="shrink-0 text-[10px] leading-none text-[var(--ink-faint)]" aria-hidden>{activityExpanded ? '\u25BC' : '\u25B6'}</span>
                        {(facts?.hasError || hasPending) && (
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${activityAccent.dot}`} aria-hidden />
                        )}
                        <span className={`shrink-0 text-[var(--ink-faint)] ${activityExpanded ? 'flex-1 text-left' : ''}`}>
                          ({displayItem.entries.length} {displayItem.entries.length === 1 ? 'step' : 'steps'})
                        </span>
                        {!activityExpanded && <span
                          data-agent-continuing={isLiveTail || undefined}
                          className="min-w-0 flex-1 truncate text-left"
                          title={[activitySummary?.label, activitySummary?.reason].filter(Boolean).join(' · ')}
                        >
                          <span className={isLiveTail ? 'inline-block max-w-full truncate align-bottom' : undefined}>
                            {activitySummary?.label}
                            {activitySummary?.reason && <span className="ml-2 text-[var(--ink-faint)]">{activitySummary.reason}</span>}
                          </span>
                          {isLiveTail && <span className="sr-only"> — agent continuing</span>}
                        </span>}
                        {facts?.duration != null && !isLiveTail && (
                          <span className="shrink-0 tabular-nums text-[var(--ink-faint)]">
                            {formatActivityDuration(facts.duration)}
                          </span>
                        )}
                      </button>
                     </div>
                    </div>
                  )}
                  {worked !== undefined && (
                    <div data-turn-worked className="flex items-center gap-2 px-4 pb-1 pt-2 text-[10px] text-[var(--ink-faint)]">
                      <span className="h-px flex-1 bg-[var(--rule)]" />
                      <span className="tabular-nums">Worked for {formatWorked(worked)}</span>
                      <span className="h-px flex-1 bg-[var(--rule)]" />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {activity.step && (
          <StepLine step={activity.step} model={(activity.step.kind === 'compacting' ? compactionModel : null) ?? sideLoopConfig?.model ?? model} />
        )}
      </div>
      </div>

      {/* Approve all (gated tools only) — shown when a batch of ≥2 gated
          approvals is queued. Protection/lock overrides are never included. */}
      {gatedPendingCount >= 2 && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10">
          <button
            type="button"
            onClick={openReview}
            className="h-7 px-3 text-xs font-medium rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] text-[var(--adf-ui-text)] hover:bg-[var(--adf-ui-surface-hover)] shadow-float transition-colors"
            title="Review the pending gated calls before approving them. Protection overrides are not included."
          >
            Review {gatedPendingCount} calls
          </button>
        </div>
      )}
      <ApprovalReviewDialog
        open={review !== null}
        calls={review?.calls ?? []}
        overrideCount={review?.overrideCount ?? 0}
        leftOut={review?.leftOut ?? 0}
        busy={review?.busy ?? false}
        error={review?.error ?? null}
        onConfirm={() => void confirmReview()}
        onClose={() => setReview(null)}
      />

      {/* Post-batch note: how many protection overrides still need attention. */}
      {approveAllNote && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 px-3 py-1 text-xs rounded-[var(--adf-ui-control-radius)] border border-[var(--rule)] bg-[var(--status-draft-bg)] text-[var(--status-draft)] shadow-float">
          <span>{approveAllNote}</span>
          <button
            onClick={() => setApproveAllNote(null)}
            className="text-[var(--status-draft)] opacity-70 hover:opacity-100"
            title="Dismiss"
          >
            ✕
          </button>
        </div>
      )}

      {/* Bottom-right corner controls, stacked so the transient scroll button
          can never cover the persistent width toggle (and neither ever reaches
          the composer's own buttons, which live below this container). */}
      <div className="pointer-events-none absolute bottom-3 right-3 z-10 flex flex-col items-end gap-1.5">
        {showScrollBtn && (
          <button
            onClick={scrollToBottom}
            className="pointer-events-auto flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--rule-strong)] bg-[var(--paper)] text-[var(--ink-muted)] transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] hover:bg-[var(--paper-sunken)] hover:text-[var(--ink)]"
            title="Scroll to bottom"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M7 2.5v9m0 0l-3.5-3.5M7 11.5l3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
      </div>

      {/* Input — or, for a disabled loop, why there is none. */}
      {loopDisabled ? (
        <div className={`px-3 pb-3 pt-2 ${columnClass}`}>
          <div className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--rule)] bg-[var(--paper-sunken)] px-3 py-2.5 text-xs text-[var(--ink-muted)]">
            <span className="min-w-0 flex-1">This loop is disabled. Enable it to send.</span>
            <Button
              type="button"
              size="compact"
              variant="secondary"
              onClick={() => void changeLoops(`Loop "${loop}" not enabled`, (loops) => patchLoopByName(loops, loop, { enabled: true }))}
            >
              Enable
            </Button>
          </div>
        </div>
      ) : (
        <div className="pt-1">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void handleSubmit('send')
            }}
            onDrop={askPending ? undefined : handleInputDrop}
            onDragOver={askPending ? undefined : handleInputDragOver}
            onDragLeave={askPending ? undefined : handleInputDragLeave}
            className={`px-3 pb-3 ${messageQueue.length > 0 ? 'pt-1' : 'pt-2'} ${columnClass}`}
          >
            {messageQueue.length > 0 && (
              <div className="mb-1 px-1 space-y-0.5">
                <span className="text-xs font-medium text-[var(--ink-muted)]">
                  Queued ({messageQueue.length})
                </span>
                <div className="max-h-[6.5rem] overflow-y-auto space-y-0.5">
                  {messageQueue.map((msg, index) => (
                    <div key={msg.id} data-queued-message className="flex flex-wrap items-center gap-x-1 rounded-[var(--radius-sm)] border border-[var(--rule)] bg-[var(--paper-sunken)] px-1.5 py-0.5 text-xs">
                      <span className="min-w-0 flex-1 truncate text-[var(--ink)]">{msg.text}</span>
                      {!compacting && (
                        <button
                          type="button"
                          onClick={() => handleInterruptSend(msg.id)}
                          title="Delivered at the agent's next step without stopping its work. Use Stop to interrupt."
                          className="min-h-7 px-1 font-medium text-[var(--blue)] hover:underline"
                        >
                          Send now
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`Remove queued message ${index + 1}`}
                        onClick={() => handleCancelQueued(msg.id)}
                        className="size-7 text-base text-[var(--ink-faint)] hover:text-[var(--ink)]"
                      >
                        &times;
                      </button>
                      {msg.error && (
                        <div role="status" className="min-w-0 basis-full pb-1 text-[13px] leading-5 text-[var(--adf-ui-danger)] [overflow-wrap:anywhere]">
                          Not sent: {msg.error}{' '}
                          {(msg.failures ?? 0) >= MAX_AUTOMATIC_SENDS
                            ? `Automatic retries stopped after ${msg.failures} attempts. Use Send now to try again.`
                            : 'It stays queued for the next turn.'}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {/* The composer box clips its own overflow, so the palette anchors
                to this wrapper and floats above it. */}
            <div className="relative">
            {slashOpen && (
              <SlashCommandPalette
                authorize={parseAuthorizeToken(input).authorize}
                commands={slashRows}
                activeIndex={slashIndex}
                listId="loop-slash-palette"
                onHighlight={setSlashActive}
                onSelect={(command) => {
                  const typed = matchSlashCommand(input, slashCommands)
                  const args = typed?.command.key === command.key ? typed.args : ''
                  if (needsArgument(command, args) || (command.kind === 'skill' && (starting || uploadingFiles))) {
                    completeSlashCommand(command)
                  } else {
                    void runSlashCommand(command, args)
                  }
                }}
              />
            )}
            {/* Brand §10 input: paper, --rule-strong hairline. The
                textarea's own outline is suppressed (globals.css), so the box
                draws the one global focus outline (2px --focus, 2px offset). */}
            <div className={`loop-composer relative overflow-hidden rounded-[10px] border bg-[var(--paper)] focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--focus)] ${
              draggingOverInput
                ? 'border-[var(--blue)] outline outline-2 outline-offset-2 outline-[var(--focus)]'
                : 'border-[var(--rule-strong)]'
            }`}>
              {draggingOverInput && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[color-mix(in_srgb,var(--tint)_92%,transparent)] text-sm font-medium text-[var(--ink)]">
                  Drop to attach
                </div>
              )}
              {refusedFiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5 px-3 pt-2" role="alert">
                  {refusedFiles.map((item) => (
                    <span
                      key={item.id}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--adf-ui-danger)] bg-[var(--paper-sunken)] px-2 py-1 text-[11px] text-[var(--adf-ui-danger)]"
                      title={item.reason}
                    >
                      <span className="truncate max-w-[10rem]">{item.name}</span>
                      <span className="truncate max-w-[20rem]">{item.reason}</span>
                      <button
                        type="button"
                        onClick={() => setRefusedFiles((current) => current.filter((other) => other.id !== item.id))}
                        className="shrink-0 hover:text-[var(--ink)]"
                        title="Dismiss"
                      >
                        &times;
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {selectionComments.length > 0 && (
                <div className="flex flex-wrap gap-1.5 px-3 pt-2">
                  {selectionComments.map((item) => {
                    const lines = item.startLine == null ? '' : item.endLine != null && item.endLine !== item.startLine ? `:${item.startLine}-${item.endLine}` : `:${item.startLine}`
                    return (
                      <span
                        key={item.id}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--rule)] bg-[var(--paper-sunken)] px-2 py-1 text-[11px] text-[var(--ink)]"
                      >
                        <Tooltip tip={`${selectionCommentHeader(item)}\n“${item.quote}”${item.comment ? `\n${item.comment}` : ''}`} className="inline-flex min-w-0">
                          <button
                            type="button"
                            aria-label="Edit comment"
                            onClick={(e) => {
                              const r = e.currentTarget.getBoundingClientRect()
                              setEditingComment({ comment: item, anchor: { left: r.left, top: r.top, bottom: r.bottom } })
                            }}
                            className="inline-flex min-w-0 items-center gap-1.5 text-left"
                          >
                            <span className="shrink-0 font-mono text-[var(--ink-faint)]">{item.path.split('/').pop()}{lines}</span>
                            <span className="truncate max-w-[12rem]">“{item.quote}”</span>
                            {item.comment && <span className="truncate max-w-[12rem] text-[var(--ink-faint)]">{item.comment}</span>}
                          </button>
                        </Tooltip>
                        <button
                          type="button"
                          aria-label="Remove comment"
                          onClick={() => setSelectionComments(selectionComments.filter((c) => c.id !== item.id))}
                          className="shrink-0 text-[var(--ink-faint)] hover:text-[var(--ink)]"
                        >
                          &times;
                        </button>
                      </span>
                    )
                  })}
                  {editingComment && (
                    <CommentPopover
                      key={editingComment.comment.id}
                      anchor={editingComment.anchor}
                      header={selectionCommentHeader(editingComment.comment)}
                      quote={editingComment.comment.quote}
                      initial={editingComment.comment.comment}
                      submitLabel="Save"
                      onCancel={() => setEditingComment(null)}
                      onSubmit={(comment) => {
                        const id = editingComment.comment.id
                        setSelectionComments(selectionComments.map((c) => (c.id === id ? { ...c, comment: comment.trim() } : c)))
                        setEditingComment(null)
                      }}
                    />
                  )}
                </div>
              )}
              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5 px-3 pt-2">
                  {attachments.map((attachment) => (
                    <span
                      key={attachment.id}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--rule)] bg-[var(--paper-sunken)] px-2 py-1 text-[11px] text-[var(--ink)]"
                      title={attachment.path}
                    >
                      <span className="truncate max-w-[10rem]">{attachment.name}</span>
                      <span className="shrink-0 font-mono text-[var(--ink-faint)]">{attachment.kind}</span>
                      <button
                        type="button"
                        onClick={() => removeAttachment(attachment.id)}
                        className="shrink-0 text-[var(--ink-faint)] hover:text-[var(--ink)]"
                        title="Remove attachment"
                      >
                        &times;
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {/* Single-row composer: "+" | textarea | actions. items-end keeps the
                  buttons pinned to the bottom corners as the textarea grows. */}
              <div className="flex items-end gap-1.5 px-2.5 py-2.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    handleFilesSelected(Array.from(e.target.files ?? []))
                    e.currentTarget.value = ''
                  }}
                />
                <button
                  type="button"
                  onClick={handlePickFiles}
                  disabled={askPending || uploadingFiles}
                  className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--ink-muted)] transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] hover:bg-[var(--paper-sunken)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-40"
                  title="Attach files"
                >
                  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                    <path d="M9 3.25v11.5M3.25 9h11.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                  </svg>
                </button>
                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  role="combobox"
                  aria-expanded={slashOpen}
                  aria-controls={slashOpen ? 'loop-slash-palette' : undefined}
                  aria-activedescendant={slashOpen && slashRows.length > 0 ? `loop-slash-palette-${slashIndex}` : undefined}
                  disabled={askPending}
                  title={askPending ? 'Answer the questions above' : undefined}
                  aria-label={askPending ? 'Answer the questions above' : `Message ${agentName}`}
                  placeholder={askPending ? 'Answer the questions above' : `Message ${agentName}`}
                  rows={1}
                  className="loop-composer-input block min-h-[2.5rem] min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-1.5 py-2 text-[15px] leading-6 text-[var(--ink)] placeholder:truncate placeholder:text-[var(--ink-faint)] disabled:cursor-not-allowed"
                />
                {turnRunning && (
                  <Tooltip tip="Stop" shortcut="Esc" className="mb-1 flex shrink-0">
                    <Button
                      type="button"
                      onClick={() => void handleInterrupt()}
                      disabled={interrupting}
                      size="default"
                      variant="secondary"
                      className="w-[var(--adf-ui-control-height)] px-0 [&_svg]:shrink-0"
                      aria-label="Stop"
                    >
                      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                        <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" fill="currentColor" />
                      </svg>
                    </Button>
                  </Tooltip>
                )}
                {turnRunning && !compacting && (
                  <Tooltip tip="Queue for after this turn" shortcut={formatKey(QUEUE_MESSAGE, IS_MAC)} className="mb-1 flex shrink-0">
                    <Button
                      type="button"
                      onClick={() => void handleSubmit('queue')}
                      disabled={!canSubmit}
                      variant="secondary"
                      className="w-[var(--adf-ui-control-height)] px-0 [&_svg]:shrink-0"
                      aria-label="Queue message"
                    >
                      <QueueIcon />
                    </Button>
                  </Tooltip>
                )}
                <Tooltip
                  tip={compacting ? 'Queue' : isActive ? 'Send at the next safe step' : agentState === 'off' ? 'Start agent' : 'Send'}
                  shortcut={compactComposer ? undefined : 'Enter'}
                  className="mb-1 flex shrink-0"
                >
                  <Button
                    type="submit"
                    disabled={!canSubmit}
                    variant="primary"
                    className="w-[var(--adf-ui-control-height)] px-0 [&_svg]:shrink-0"
                    aria-label={compacting ? 'Queue message' : agentState === 'off' ? 'Start agent' : 'Send'}
                  >
                    {compacting ? <QueueIcon /> : (
                      <svg width="19" height="19" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                        <path d="M10 16V4m0 0L5.25 8.75M10 4l4.75 4.75" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </Button>
                </Tooltip>
              </div>
              {uploadingFiles && (
                <div className="px-3 pb-1.5 text-[11px] text-[var(--ink-faint)]">Uploading</div>
              )}
            </div>
            </div>
          </form>
        </div>
      )}

      <Suspense fallback={null}>
      {/* Error Inspector Modal — full provider/turn error, copyable */}
      {inspectedToolCall?.type === 'error' && (() => {
        const details = inspectedToolCall.metadata?.details as string | undefined
        const full = details ? `${inspectedToolCall.content}\n\n${details}` : inspectedToolCall.content
        return (
          <ToolCallModal
            toolName="error"
            input={undefined}
            result={{ content: full, isError: true }}
            startedAt={inspectedToolCall.timestamp > 0 ? inspectedToolCall.timestamp : undefined}
            seq={inspectedToolCall.metadata?.seq as number | undefined}
            rawPayload={{ error: inspectedToolCall.content, details }}
            headerActions={<CopyErrorButton text={full} />}
            onClose={() => setInspectedToolCall(null)}
          />
        )
      })()}

      {/* Tool Call Inspector Modal */}
      {inspectedToolCall && inspectedToolCall.type !== 'error' && (() => {
        const { call, result } = findToolPair(inspectedToolCall)
        const toolName = (call?.metadata?.name ?? result?.metadata?.name ?? 'tool') as string
        const modalApproval = call ? pendingApprovals.get(call.id) : undefined
        const modalApprovalRequestId = modalApproval?.requestId
        const callDurationMs = call && result && call.timestamp > 0 && result.timestamp >= call.timestamp
          ? result.timestamp - call.timestamp
          : null
        return (
          <ToolCallModal
            toolName={toolName}
            input={modalApproval ? modalApproval.input : call?.metadata?.input}
            result={result ? {
              content: result.content,
              isError: result.metadata?.isError === true,
              imageUrl: result.metadata?.imageUrl as string | undefined,
            } : null}
            awaitingApproval={!!modalApprovalRequestId}
            approval={modalApproval && approvalView({ tool: toolName, args: modalApproval.input, meta: modalApproval })}
            overrideOutcome={call?.metadata?.overrideOutcome as 'approved' | 'denied' | 'completed' | undefined}
            durationMs={callDurationMs}
            startedAt={call?.timestamp}
            toolId={call?.metadata?.tool_id as string | undefined}
            seq={call?.metadata?.seq as number | undefined}
            rawPayload={{ call, result }}
            approvalControls={modalApprovalRequestId ? (blocked) => (
              <>
                {modalApproval?.reason === 'protection' && <OverrideBadge />}
                {statusFor(modalApprovalRequestId)?.error && (
                  <span role="alert" className="min-w-0 truncate text-[11px] text-[var(--adf-ui-danger)]" title={statusFor(modalApprovalRequestId)?.error}>
                    {statusFor(modalApprovalRequestId)?.error}
                  </span>
                )}
                {/* dropUp + overlay: the modal card is overflow-hidden and its
                    footer sits near the viewport bottom — portal the popovers
                    to <body> and open them upward so nothing clips them. The
                    modal closes only once the decision landed. */}
                <ApprovalControls
                  dropUp
                  overlay
                  busy={statusFor(modalApprovalRequestId)?.busy}
                  approveBlocked={blocked}
                  toolName={toolName}
                  onApprove={() => { void handleApprovalRespond(modalApprovalRequestId, true).then((ok) => { if (ok) setInspectedToolCall(null) }) }}
                  onAlwaysApprove={() => { void handleAlwaysApprove(modalApprovalRequestId, toolName).then((ok) => { if (ok) setInspectedToolCall(null) }) }}
                  onReject={(feedback) => { void handleApprovalRespond(modalApprovalRequestId, false, feedback).then((ok) => { if (ok) setInspectedToolCall(null) }) }}
                  alwaysApproveDisabled={modalApproval?.canAlwaysApprove === false}
                  alwaysApproveDisabledReason={modalApproval?.alwaysApproveBlockedReason}
                />
              </>
            ) : undefined}
            onClose={() => setInspectedToolCall(null)}
          />
        )
      })()}
      </Suspense>
    </div>
  )
}

/**
 * The app's canonical state→dot palette (Sidebar's `StatusDot`, TitleBar's
 * `stateColors`). Duplicated rather than approximated: a second, private
 * colour scheme for the same six states is how "the agent is running" ends up
 * meaning two different things in two places on one screen.
 */
const LOOP_DOT_APPEARANCE: Record<string, { color: string; label: string; pulse?: boolean; ring?: boolean }> = {
  active: { color: 'bg-yellow-400', label: 'Active', pulse: true },
  idle: { color: 'bg-green-400', label: 'Idle' },
  hibernate: { color: 'bg-purple-500', label: 'Hibernate' },
  suspended: { color: 'border-red-400', label: 'Suspended', ring: true },
  off: { color: 'bg-neutral-400', label: 'Off' },
  error: { color: 'bg-red-400', label: 'Error' },
}

/**
 * One tab in the loop strip. Dot mirrors THAT loop's own live state; the
 * underline + label accent carry the loop's IDENTITY colour. The two are never
 * the same channel — see `loop-color.ts`.
 */
function LoopTab({ name, label, active, onSelect, onOpenConfig, onOpenMenu, disabled = false, scrollIntoViewOnActive = false }: {
  name: string
  label: string
  active: boolean
  onSelect: (name: string) => void
  /** Double-click: open this loop's card in the config panel. Inner loops only. */
  onOpenConfig?: (name: string) => void
  /** Right-click (or Shift+F10 / the Menu key): this loop's tab menu. Inner loops only. */
  onOpenMenu?: (name: string, at: { x: number; y: number }) => void
  /** A disabled inner loop: it keeps its tab, dimmed, so it can be enabled again from here. */
  disabled?: boolean
  /** Set for tabs inside the horizontal scroller, so selection can't leave one hidden. */
  scrollIntoViewOnActive?: boolean
}) {
  // Per-loop, never the agent-level state: `main` resolves to the store root
  // (which IS the agent state, §6.3) and a side loop to its own slice, which
  // `useAgent` fills the moment that loop's executor emits `state_changed`.
  const loopState = useAgentStore((s) => selectLoopSlice(s, name).state)
  // An inner loop's approvals and questions show only in its own tab, so the
  // tab says they are waiting. Main's are already shown wherever the agent is
  // listed (the sidebar's waiting ring counts both).
  const pendingApprovalCount = useAgentStore((s) => name === MAIN_LOOP ? 0 : selectLoopSlice(s, name).pendingApprovals.size)
  const pendingAskCount = useAgentStore((s) => name === MAIN_LOOP ? 0 : selectLoopSlice(s, name).pendingAsks.size)
  // A side loop that has never emitted reads the default slice ('idle'), and a
  // stopped agent holds no runtime for it — painting that green would claim a
  // mind is alive behind the tab when the pool has none. Read main's state for
  // this gate only; nothing here ever writes it (side-loop state must never
  // move the agent-level state).
  const agentState = useAgentStore((s) => s.state)
  // A disabled loop has no mind running whatever the agent does, and its
  // slice may still hold the state it had before it was disabled.
  const state = disabled ? 'off' : name === MAIN_LOOP || agentState !== 'off' ? loopState : 'off'
  const dot = LOOP_DOT_APPEARANCE[state] ?? LOOP_DOT_APPEARANCE.off
  const identity = loopColor(name)
  // Calm states (idle/off/hibernate/suspended) on an UNFOCUSED tab compete with
  // both the active-tab affordance and the muted identity underline, so dim
  // their dot. Attention states — running (yellow-ping) and error (red) — stay
  // full brightness even on an unfocused tab so they still pop; the active tab
  // is always full. Rule: full when (tab active) OR (running/error).
  const dotAttention = state === 'active' || state === 'error'
  const dotMuted = !active && !dotAttention
  const ref = useRef<HTMLButtonElement>(null)
  const menuHandlers = useKeyboardContextMenu(useCallback((e: React.MouseEvent) => {
    if (!onOpenMenu) return
    e.preventDefault()
    e.stopPropagation()
    onOpenMenu(name, { x: e.clientX, y: e.clientY })
  }, [onOpenMenu, name]))

  // Whichever way the tab became active — a click, or a programmatic switch —
  // bring it into the scroller. `nearest` is a no-op when it is already visible.
  useEffect(() => {
    if (!active || !scrollIntoViewOnActive) return
    ref.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [active, scrollIntoViewOnActive])

  return (
    <button
      ref={ref}
      type="button"
      role="tab"
      aria-selected={active}
      onClick={() => onSelect(name)}
      onDoubleClick={onOpenConfig ? () => onOpenConfig(name) : undefined}
      onContextMenu={onOpenMenu ? menuHandlers.onContextMenu : undefined}
      onKeyDown={onOpenMenu ? menuHandlers.onKeyDown : undefined}
      aria-haspopup={onOpenMenu ? 'menu' : undefined}
      title={`${name === MAIN_LOOP ? 'The host loop' : `Inner loop "${name}"`} — ${disabled ? 'Disabled' : dot.label}`}
      // Identity is ALWAYS on the underline for an inner loop — muted when
      // inactive, full when active — so the strip stays a legend the eye can
      // match a sender-coloured `loop_send` card against without clicking. The
      // label text stays neutral until selected, so selection still reads.
      // `main` is not in the legend and keeps its bare inactive strip.
      className={`flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 py-1.5 text-xs font-medium transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] ${
        disabled ? 'opacity-50 ' : ''
      }${
        active
          ? `${identity.underline} ${identity.accent}`
          : `${identity.underlineMuted} text-[var(--ink-faint)] hover:text-[var(--ink-muted)]`
      }`}
    >
      <span className={`relative h-2 w-2 shrink-0 transition-opacity ${dotMuted ? 'opacity-60' : ''}`} title={dot.label} aria-hidden>
        {dot.pulse && (
          <span className={`absolute inset-0 rounded-full ${dot.color} animate-ping opacity-75`} />
        )}
        {dot.ring ? (
          <span className={`absolute inset-0 rounded-full border-[1.5px] ${dot.color}`} />
        ) : (
          <span className={`absolute inset-0 rounded-full ${dot.color}`} />
        )}
      </span>
      <span className="max-w-[9rem] truncate">{label}</span>
      <LoopPendingBadge approvals={pendingApprovalCount} asks={pendingAskCount} />
    </button>
  )
}

/** A loop tab's count of pending approvals and questions, styled as the approvals bell's. Nothing at zero. */
export function LoopPendingBadge({ approvals, asks }: { approvals: number; asks: number }) {
  const count = approvals + asks
  if (count <= 0) return null
  const label = [
    approvals > 0 ? `${approvals} pending approval${approvals === 1 ? '' : 's'}` : null,
    asks > 0 ? `${asks} pending question${asks === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(', ')
  return (
    <span
      data-loop-pending-approvals=""
      role="img"
      aria-label={label}
      title={label}
      className="min-w-[14px] h-[14px] px-[3px] flex items-center justify-center rounded-full bg-[var(--status-draft-bg)] text-[var(--status-draft)] text-[9px] font-semibold leading-none tabular-nums"
    >
      {count}
    </span>
  )
}

/**
 * A change to the inner loops from the chat panel (the tab menu, the disabled
 * loop's Enable), through `changeAgentConfig` like the + button: applied to
 * the config it just read, so a loop changed elsewhere in between is not
 * reverted. The running agent's loop pool reconciles the save the same way it
 * does a config-card edit. True when it saved.
 */
async function changeLoops(what: string, change: (loops: LoopConfig[] | undefined) => LoopConfig[]): Promise<boolean> {
  try {
    const saved = await changeAgentConfig<AgentConfig>((config) => ({ ...config, loops: change(config.loops) }))
    if (!saved) console.warn(`[loops] ${what}: the config save was refused.`)
    return !!saved
  } catch (error) {
    console.warn(`[loops] ${what}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * One click adds a blank inner loop (next free `loop-N`, no goal, autostart
 * off — new-loop.ts, the same loop the config page's "+ Add loop" makes) and
 * opens its tab, so the first thing typed there is its first piece of work.
 *
 * The write goes through `changeAgentConfig`: read with revision, append,
 * save over that revision, the path every config change from outside the
 * config panel takes. The name and the cap are decided on the config it just
 * read, not on this render's copy, so two quick clicks make two loops.
 */
function useNewLoop(onCreated: (name: string) => void, inActions: boolean) {
  const hasConfig = useAgentStore((s) => !!s.config)
  const loops = useAgentStore((s) => s.config?.loops)
  const [busy, setBusy] = useState(false)
  const blocker = !hasConfig ? 'The agent config has not loaded yet.' : newLoopBlocker(loops)
  const unavailable = blocker !== null || busy

  const create = useCallback(async () => {
    if (unavailable) return
    setBusy(true)
    let created: string | null = null
    try {
      const saved = await changeAgentConfig<AgentConfig>((config) => {
        const refused = newLoopBlocker(config.loops)
        if (refused) throw new Error(refused)
        const loop = newLoop(config.loops, config.tools)
        created = loop.name
        return { ...config, loops: [...(config.loops ?? []), loop] }
      })
      if (!saved) {
        created = null
        console.warn('[loops] New inner loop not added: the config save was refused.')
      }
    } catch (error) {
      created = null
      console.warn('[loops] New inner loop not added:', error instanceof Error ? error.message : error)
    } finally {
      setBusy(false)
    }
    // The store already holds the saved config here, so the new tab exists
    // and the dead-tab fallback in AgentLoop leaves it selected.
    if (created) onCreated(created)
  }, [unavailable, onCreated])

  // The phone menu and + button share the same save and local tab selection.
  // Unregister before another view can show this chat's action.
  useLayoutEffect(() => {
    if (!inActions || unavailable) return
    useCompactNavigationStore.setState({ addInnerLoop: create })
    return () => useCompactNavigationStore.setState({ addInnerLoop: undefined })
  }, [inActions, unavailable, create])
  return { create, blocker, unavailable }
}

function NewLoopButton({ create, blocker, unavailable }: ReturnType<typeof useNewLoop>) {
  // aria-disabled, not disabled: a disabled button gets no pointer events, and
  // then the tooltip saying why could never show.
  return (
    <Tooltip tip={blocker ?? 'Add an inner loop'} className="flex shrink-0">
      <button
        type="button"
        aria-label="Add an inner loop"
        aria-disabled={unavailable || undefined}
        onClick={() => void create()}
        className={`flex h-6 w-6 items-center justify-center rounded-[var(--radius-sm)] text-[var(--ink-faint)] transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] ${
          unavailable ? 'cursor-not-allowed opacity-40' : 'hover:bg-[var(--paper-sunken)] hover:text-[var(--ink-muted)]'
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </svg>
      </button>
    </Tooltip>
  )
}

/**
 * Promotes the Loops panel from the right dock onto the center stage.
 *
 * One-way by design. The previous control was a panel-left/panel-right glyph
 * that read as "collapse this dock" — the dock's own collapse chevron is right
 * next to it — so the one thing it did (move the chat to the stage) was the one
 * thing it did not say. This is an unambiguous maximize: four corners opening
 * outward, an icon the app uses nowhere else, so it cannot be confused with
 * collapse or with the dock's expand.
 *
 * The return trip lives on the stage tab's X (and Ctrl+W), where "close this
 * tab" already means "put it back" — a second control in this header would be
 * a duplicate of a gesture the user can see.
 */
function PromoteChatToCenter() {
  const setChatPlacement = useAppStore((s: AppState) => s.setChatPlacement)
  const label = 'Open chat in center stage'

  return (
    <button
      type="button"
      onClick={() => setChatPlacement('center')}
      title={label}
      aria-label={label}
      className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--ink-faint)] transition-colors duration-[var(--dur-fast)] ease-[var(--ease)] hover:bg-[var(--paper-sunken)] hover:text-[var(--ink-muted)]"
    >
      {/* maximize / arrows-out-corners */}
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8 3H5a2 2 0 0 0-2 2v3" />
        <path d="M16 3h3a2 2 0 0 1 2 2v3" />
        <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
        <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
      </svg>
    </button>
  )
}

/**
 * The agent's loop panel. With no inner loops this renders exactly what it
 * always did — a single `main` stream, no tab strip, zero visual change.
 * Otherwise it adds a tab strip: `main` first, then one tab per
 * `AgentConfig.loops` entry, each showing that loop's own store slice and
 * sending through its own composer (§8). A disabled loop keeps its tab,
 * dimmed: its stream is still there to read, and its tab menu is where it is
 * enabled again.
 */
export function AgentLoop({ files }: { files?: React.ReactNode } = {}) {
  const [picker, setPicker] = useState<{ x: number; y: number } | null>(null)
  const configLoops = useAgentStore((s) => s.config?.loops)
  const sideLoops = useMemo(
    () => (configLoops ?? []).filter((l) => l.name && l.name !== MAIN_LOOP),
    [configLoops]
  )
  // With no agent running there is no loop pool to archive a deleted loop's
  // stream, so the delete confirmation says what actually happens.
  const agentRunning = useAgentStore((s) => s.state !== 'off')
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const openMenu = useCallback((name: string, at: { x: number; y: number }) => setMenu({ name, ...at }), [])
  const [confirmDialog, confirm] = useConfirm()

  const menuLoop = menu ? sideLoops.find((l) => l.name === menu.name) : undefined
  const menuItems = useMemo<ContextMenuItem[]>(() => {
    if (!menuLoop) return []
    const name = menuLoop.name
    const state = loopMenuState(menuLoop)
    return [
      { label: 'Open config', onSelect: () => openConfigLoop(name) },
      {
        label: state.toggleEnabled.label,
        separatorBefore: true,
        onSelect: () => void changeLoops(`Loop "${name}" not ${state.toggleEnabled.enabled ? 'enabled' : 'disabled'}`,
          (loops) => patchLoopByName(loops, name, { enabled: state.toggleEnabled.enabled })),
      },
      {
        label: state.toggleAutostart.label,
        disabled: state.toggleAutostart.disabledReason !== null,
        hint: state.toggleAutostart.disabledReason ?? undefined,
        onSelect: () => void changeLoops(`Autostart of loop "${name}" not changed`,
          (loops) => patchLoopByName(loops, name, { autostart: state.toggleAutostart.autostart || undefined })),
      },
      {
        label: 'Delete',
        danger: true,
        separatorBefore: true,
        onSelect: () => void (async () => {
          const confirmed = await confirm({
            title: `Delete ${name}?`,
            body: deleteLoopConsequence(name, agentRunning),
            confirmLabel: 'Delete loop',
            danger: true,
          })
          if (!confirmed) return
          const saved = await changeLoops(`Loop "${name}" not deleted`, (loops) => removeLoopByName(loops, name))
          // Studio's own saves are not echoed back as a config change, so the
          // stale-slice drop in useAgent does not run for this one. Drop it
          // here, or a loop later added under the same name (the + button
          // reuses freed names) would open on this loop's old stream.
          if (saved) useAgentStore.getState().dropLoop(name)
        })(),
      },
    ]
  }, [menuLoop, agentRunning, confirm])
  const [activeLoop, setActiveLoop] = useState<string>(MAIN_LOOP)
  // Only the dock offers the promotion; on the stage the tab's X is the way out.
  // Also suppressed while the fleet map holds the center stage (B2): promoting
  // there would send the chat to a stage the map is covering, and it would
  // vanish. selectCanPromoteChat = dock placement AND not on the map.
  const compactWeb = useCompactWebLayout()
  const showPhoneToolbar = sideLoops.length > 0 || !!files
  const addLoop = useNewLoop(setActiveLoop, compactWeb && !showPhoneToolbar)
  const desktopCanPromote = useAppStore(selectCanPromoteChat)
  const canPromote = desktopCanPromote && !compactWeb

  // A loop the user was viewing can be deleted (config edit, the tab menu or
  // `loop_manage`) — fall back to main rather than rendering a dead tab. A
  // disabled one keeps its tab, so it stays selected.
  useEffect(() => {
    if (activeLoop === MAIN_LOOP) return
    if (!sideLoops.some((l) => l.name === activeLoop)) setActiveLoop(MAIN_LOOP)
  }, [sideLoops, activeLoop])

  // Mirror the viewed tab into the store so the status-bar gauge (and anything
  // else outside this file) can follow it.
  const setViewedLoop = useAgentStore((s) => s.setViewedLoop)
  useEffect(() => {
    setViewedLoop(activeLoop)
    return () => setViewedLoop(MAIN_LOOP)
  }, [activeLoop, setViewedLoop])

  // Right-edge fade: shown only while there is strip left to scroll to, so it
  // never appears on the (common) two-or-three-loop case that already fits.
  const stripRef = useRef<HTMLDivElement>(null)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const syncStripOverflow = useCallback(() => {
    const el = stripRef.current
    if (!el) return
    setCanScrollRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 1)
  }, [])
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    syncStripOverflow()
    // The dock is user-resizable and loops come and go — re-measure on both.
    const observer = new ResizeObserver(syncStripOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [syncStripOverflow, sideLoops.length])

  const current = sideLoops.some((l) => l.name === activeLoop) ? activeLoop : MAIN_LOOP
  if (compactWeb) {
    const snapshot = useAgentStore.getState()
    return <div className="flex h-full flex-col">
      {showPhoneToolbar && <div className="phone-workspace">
        {sideLoops.length ? <button type="button" className="phone-picker" aria-label={`Select loop, ${current}`} aria-haspopup="menu" aria-expanded={!!picker}
          onClick={event => setPicker({ x: event.clientX, y: event.clientY })}>
          <span>{current}</span>⌄
        </button> : <span className="flex-1 px-2">Main loop</span>}
        {current !== MAIN_LOOP && <button type="button" aria-label="Loop actions" aria-haspopup="menu"
          onClick={event => openMenu(current, { x: event.clientX, y: event.clientY })}>•••</button>}
        <NewLoopButton {...addLoop} />
        {files}
      </div>}
      <div className="min-h-0 flex-1"><LoopStream key={current} loop={current} /></div>
      <ContextMenu position={picker} label="Agent loops" onClose={() => setPicker(null)}
        items={picker ? [{ name: MAIN_LOOP, enabled: true }, ...sideLoops].map(({ name, enabled }) => {
          const slice = selectLoopSlice(snapshot, name)
          const waiting = slice.pendingAsks.size + slice.pendingApprovals.size
          const status = !enabled ? 'Disabled' : !agentRunning ? 'Off' : slice.state
          return { label: name, hint: [current === name && 'Selected', waiting ? `${waiting} pending` : status].filter(Boolean).join(' · '), onSelect: () => setActiveLoop(name) }
        }) : []} />
      <ContextMenu position={menu} items={menuItems} onClose={closeMenu} label={menu ? `Loop ${menu.name}` : undefined} />
      {confirmDialog}
    </div>
  }

  // Single-loop agents get no strip, but the add and promote affordances still
  // have to be reachable — a bare right-aligned row, no divider, so the stream
  // keeps its full height and the panel doesn't grow a second border under
  // the dock's.
  if (sideLoops.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-center justify-end px-1 py-0.5">
          <NewLoopButton {...addLoop} />
          {canPromote && <PromoteChatToCenter />}
        </div>
        <div className="min-h-0 flex-1">
          <LoopStream loop={MAIN_LOOP} />
        </div>
      </div>
    )
  }

  // `main` has no menu: it is the agent itself, with nothing to enable,
  // autostart or delete, and its config is the whole Config tab.

  return (
    <div className="flex h-full flex-col">
      {/* Frozen-column strip: `main` is pinned OUTSIDE the scroller so the host
          loop is always one click away, then a hairline divider, then the inner
          loops in a horizontally scrollable row. The promote button sits
          outside the tablist — it is a panel control, not a loop. */}
      <div className="flex shrink-0 items-center border-b border-[var(--rule)] px-2">
        <div role="tablist" aria-label="Agent loops" className="flex min-w-0 flex-1 items-center">
          <LoopTab name={MAIN_LOOP} label="main" active={current === MAIN_LOOP} onSelect={setActiveLoop} />
          <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-[var(--rule)]" />
          <div role="presentation" className="relative min-w-0 flex-1">
            <div
              ref={stripRef}
              role="presentation"
              onScroll={syncStripOverflow}
              className="scrollbar-none flex items-center gap-0.5 overflow-x-auto"
            >
              {sideLoops.map((l) => (
                <LoopTab
                  key={l.name}
                  name={l.name}
                  label={l.name}
                  active={current === l.name}
                  onSelect={setActiveLoop}
                  onOpenConfig={openConfigLoop}
                  onOpenMenu={openMenu}
                  disabled={!l.enabled}
                  scrollIntoViewOnActive
                />
              ))}
            </div>
            {canScrollRight && (
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--paper)] to-transparent"
              />
            )}
          </div>
        </div>
        {/* Outside the scroller (and the tablist: it is not a loop), so it
            stays at the strip's right end however many loops there are. */}
        <NewLoopButton {...addLoop} />
        {canPromote && <PromoteChatToCenter />}
      </div>
      {/* Remount per tab so the virtualiser measures the stream it is showing. */}
      <div className="min-h-0 flex-1">
        <LoopStream key={current} loop={current} />
      </div>
      <ContextMenu position={menu} items={menuItems} onClose={closeMenu} label={menu ? `Loop ${menu.name}` : undefined} />
      {confirmDialog}
    </div>
  )
}
