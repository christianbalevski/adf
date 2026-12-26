import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { nanoid } from 'nanoid'
import { approvalsBridge, unreadFinished, useApprovalsStore } from '../../stores/approvals.store'
import { useAgentStore } from '../../stores/agent.store'
import { useAppStore } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { useJumpToAgent } from '../../hooks/useJumpToAgent'
import { runtimeDown, runtimeLabel, runtimeName, runtimeRemote, useRuntimeLabel, useRuntimesStore } from '../../stores/runtimes.store'
import { RemoteMark } from '../common/RemoteMark'
import { apiFor } from '../../utils/runtime-api'
import { noticeKey } from '../../../shared/runtime-tag'
import { approvalFits, approvalView } from '../../../shared/utils/approval-text'
import { writeOut } from '../../../shared/utils/review-text'
import { ApprovalText, useWholeOnScreen } from '../agent/ApprovalText'
import { approvalInputNotice, useApprovalInput } from '../../hooks/use-approval-input'
import { loopColor } from '../../utils/loop-color'
import { ApprovalControls, OverrideBadge } from '../agent/ApprovalControls'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { CompactOverlay } from './CompactOverlay'
import type { NotificationOutcome, PendingNotification, ResolvedNotification } from '../../../shared/types/ipc.types'

/**
 * The global notifications surface.
 *
 * An agent that needs a human blocks until it gets one, and until now the only
 * place to answer was the in-chat card of the agent you happened to have open
 * — so a backgrounded agent could sit blocked indefinitely with nothing on
 * screen saying so. This menu aggregates every pending request across every
 * agent and inner loop into one bell.
 *
 * Two kinds, two affordances:
 *  - approval → inline Approve/Reject, resolved through the same executor path
 *    the in-chat card uses, so a decision made in either place clears both;
 *    clicking the row opens the full request in the tool call modal;
 *  - ask → the answer is prose, so the row offers "Respond", which opens the
 *    agent and leaves the question pending for its chat composer.
 *
 * Under them sits the recently-RESOLVED tail, greyed and actionless. The bell
 * is a notification centre, not a work queue: HIL is only its first tenant, and
 * a surface that erases a row the instant you answer leaves you no way to check
 * what you just did — or to notice that an agent was torn down before you got
 * to it ('expired') rather than actually answered.
 */

// Opened from a row's click, so it (and its diff library) loads on first use.
const ToolCallModal = lazy(() => import('../agent/ToolCallModal').then((m) => ({ default: m.ToolCallModal })))

/** Compact "how long has this been blocking" label. */
function relativeAge(requestedAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - requestedAt) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

function ShieldIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  )
}

/**
 * The title-bar trigger. A bell, NOT the shield the rows use: the shield says
 * "tool gate", and this menu already carries questions and will carry whatever
 * else the runtime needs to tell you about. The per-row icon still distinguishes
 * approval from ask.
 */
function BellIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  )
}

/** A finished turn: a check mark. */
function FinishedIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}

/** Asks are a question, not a gate — a speech bubble, not a shield. */
function AskIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  )
}

/** What a row of the menu shows in full: its width in characters, and lines. */
const MENU_COLUMNS = 42
const MENU_LINES = 14

/** The call of a pending approval, with its arguments, which the snapshot leaves out. */
function usePendingCall(approval: PendingNotification) {
  const fetch = useApprovalInput(
    approval.kind === 'approval' ? noticeKey(approval.runtimeId, approval.id) : null,
    () => approvalsBridge(approval.runtimeId)?.getApprovalInput?.(approval.filePath, approval.id),
  )
  const notice = approvalInputNotice(fetch)
  const input = fetch.status === 'loaded' ? fetch.input : approval.input
  const view = useMemo(
    () => approvalView({ tool: approval.toolName ?? 'tool', args: input, meta: approval, missing: notice }),
    [approval, input, notice],
  )
  return { input, view }
}

export function ApprovalRow({
  approval,
  now,
  onJump,
  onInspect
}: {
  approval: PendingNotification
  now: number
  onJump: (filePath: string, runtimeId?: string) => void
  /** Open the full request (approvals only), by its key across runtimes. */
  onInspect: (key: string) => void
}) {
  // Its runtime's name while there is more than one runtime (multi-runtime.md §6.1).
  const runtimeLabel = useRuntimeLabel(approval.runtimeId)
  // Its runtime is down: the row stays, its answers wait (§3.6).
  const down = useRuntimesStore((s) => runtimeDown(approval.runtimeId, s.runtimes))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const colors = loopColor(approval.loop)
  const isAsk = approval.kind === 'ask'
  const isProtection = approval.reason === 'protection'
  const target = isProtection && approval.protection?.target ? writeOut(approval.protection.target) : undefined
  const { view } = usePendingCall(approval)
  const shown = useWholeOnScreen()
  // Too long to read in a menu: then it is approved in the full request.
  const fits = approvalFits(view, MENU_COLUMNS, MENU_LINES)
  const direct = fits && shown.whole
  // An ask is answered in the agent's chat; an approval opens in full here.
  const open = () => (isAsk ? onJump(approval.filePath, approval.runtimeId) : onInspect(noticeKey(approval.runtimeId, approval.id)))

  const respond = useCallback(async (approved: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const result = await approvalsBridge(approval.runtimeId)?.resolvePendingApproval?.(approval.filePath, approval.id, approved)
      // The row normally vanishes on the next snapshot; a refusal (already
      // resolved, timed out, agent stopped) must say so instead of hanging.
      if (result && result.success === false) {
        setError(result.error ?? 'Could not resolve this approval')
        setBusy(false)
      }
    } catch {
      setError('Could not reach the agent runtime')
      setBusy(false)
    }
  }, [approval.filePath, approval.id, approval.runtimeId])

  return (
    <div className="px-3 py-2 border-b border-hairline last:border-b-0 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
      <div
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() } }}
        className="cursor-pointer"
        title={isAsk ? 'Open this agent to answer' : 'Show the full request'}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`shrink-0 ${isAsk ? 'text-[var(--status-info)]' : 'text-[var(--adf-ui-warning)]'}`}
            title={isAsk ? 'Question' : 'Tool approval'}
          >
            {isAsk ? <AskIcon /> : <ShieldIcon />}
          </span>
          <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200 truncate">
            {runtimeLabel && runtimeRemote(approval.runtimeId) && <RemoteMark size={10} className="mr-1 align-[-1px]" />}{runtimeLabel ? `${runtimeLabel} · ` : ''}{approval.agentName}
          </span>
          {approval.loop !== 'main' && (
            <span className={`shrink-0 px-1 rounded text-[10px] leading-4 ${colors.badge}`}>
              {approval.loop}
            </span>
          )}
          {isProtection && <OverrideBadge />}
          <span className="ml-auto shrink-0 text-[10px] text-[var(--adf-ui-text-subtle)] tabular-nums">
            {relativeAge(approval.requestedAt, now)}
          </span>
        </div>
        {!isAsk && (
          <div
            className="mt-0.5 text-[11px] font-mono text-neutral-600 dark:text-neutral-300 truncate"
            title={target}
          >
            {approval.toolName}
            {/* An override names what it unlocks. */}
            {target ? ` · ${target}` : ''}
          </div>
        )}
        {isAsk ? <div
          className="mt-0.5 text-[11px] truncate text-neutral-600 dark:text-neutral-300"
          title={approval.question ?? approval.preview}
        >
          {approval.preview}
        </div> : <ApprovalText ref={shown.ref} view={view} clipped={!fits} />}
      </div>

      {error && (
        <div className="mt-1 text-[10px] text-[var(--adf-ui-danger)]">{error}</div>
      )}

      <div className="mt-1.5 flex items-center gap-1.5">
        {isAsk ? (
          // An ask is a form — there is no room for it in a 14px dropdown
          // row, so this hands off to the agent's chat, where the form shows.
          <button
            onClick={() => onJump(approval.filePath, approval.runtimeId)}
            className="h-6 px-2 rounded text-[11px] font-medium border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] text-[var(--adf-ui-text)] hover:bg-[var(--adf-ui-surface-hover)]"
          >
            Respond
          </button>
        ) : (
          <>
            <button
              onClick={() => { if (direct && shown.now()) void respond(true); else open() }}
              disabled={direct && (busy || down)}
              className="h-6 px-2 rounded text-[11px] font-medium border border-transparent bg-[var(--adf-ui-accent)] text-[var(--adf-ui-on-accent)] hover:bg-[var(--adf-ui-accent-hover)] disabled:opacity-50"
            >
              {direct ? 'Approve' : 'Read and approve…'}
            </button>
            <button
              onClick={() => void respond(false)}
              disabled={busy || down}
              className="h-6 px-2 rounded text-[11px] font-medium border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] text-[var(--adf-ui-danger)] hover:bg-[var(--adf-ui-danger-subtle)] disabled:opacity-50"
            >
              Reject
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** Outcome word + its (muted) colour. 'expired' is deliberately colourless. */
const OUTCOME_APPEARANCE: Record<NotificationOutcome, { label: string; tone: string }> = {
  approved: { label: 'approved', tone: 'text-[var(--status-stable)]' },
  rejected: { label: 'rejected', tone: 'text-[var(--status-deprecated)]' },
  answered: { label: 'answered', tone: 'text-[var(--status-info)]' },
  // No one decided — the agent stopped, the turn was interrupted, or the
  // auto-deny timer fired. Reading that as "rejected" would be a lie.
  expired: { label: 'expired', tone: 'text-[var(--adf-ui-text-subtle)]' },
  // The runtime ended it: the work the request waited on finished.
  completed: { label: 'completed', tone: 'text-[var(--status-info)]' },
}

/**
 * A resolved row: same identity cluster as a pending one so the eye tracks it
 * to the same place, but dimmed and stripped of every control. It states what
 * happened and when — nothing here is still actionable.
 */
function ResolvedRow({ entry, now, unread, onJump }: { entry: ResolvedNotification; now: number; unread?: boolean; onJump: (filePath: string, runtimeId?: string) => void }) {
  const colors = loopColor(entry.loop)
  const isAsk = entry.kind === 'ask'
  const isFinished = entry.kind === 'finished'
  const outcome = isFinished
    ? { label: 'finished', tone: 'text-[var(--status-stable)]' }
    : OUTCOME_APPEARANCE[entry.outcome] ?? OUTCOME_APPEARANCE.expired
  const runtimeLabel = useRuntimeLabel(entry.runtimeId)
  // A finished row opens its agent, where the reply is.
  const open = isFinished ? () => onJump(entry.filePath, entry.runtimeId) : undefined

  return (
    <div
      className={['px-3 py-1.5 border-b border-hairline last:border-b-0', unread ? null : 'opacity-55', open ? 'cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800/60' : null].filter(Boolean).join(' ')}
      {...(open ? {
        role: 'button',
        tabIndex: 0,
        title: 'Open this agent',
        onClick: open,
        onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() } },
      } : {})}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className={`shrink-0 ${unread ? 'text-[var(--status-stable)]' : 'text-[var(--adf-ui-text-subtle)]'}`}>
          {isFinished ? <FinishedIcon /> : isAsk ? <AskIcon /> : <ShieldIcon />}
        </span>
        <span className="text-xs font-medium text-neutral-600 dark:text-neutral-300 truncate">
          {runtimeLabel && runtimeRemote(entry.runtimeId) && <RemoteMark size={10} className="mr-1 align-[-1px]" />}{runtimeLabel ? `${runtimeLabel} · ` : ''}{entry.agentName}
        </span>
        {entry.loop !== 'main' && (
          <span className={`shrink-0 px-1 rounded text-[10px] leading-4 ${colors.badge}`}>
            {entry.loop}
          </span>
        )}
        <span className={`shrink-0 text-[10px] font-medium ${outcome.tone}`}>{outcome.label}</span>
        <span title={new Date(entry.resolvedAt).toISOString()} className="ml-auto shrink-0 text-[10px] text-[var(--adf-ui-text-subtle)] tabular-nums">
          {relativeAge(entry.resolvedAt, now)} ago
        </span>
      </div>
      <div
        className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate"
        title={entry.question ?? entry.preview}
      >
        {entry.toolName ? <span className="font-mono">{entry.toolName}</span> : null}
        {entry.toolName ? ' · ' : ''}
        {entry.preview}
      </div>
    </div>
  )
}

export function ApprovalsMenu({ align = 'right', mobile = false }: { align?: 'left' | 'right'; mobile?: boolean } = {}) {
  const approvals = useApprovalsStore((s) => s.approvals)
  const history = useApprovalsStore((s) => s.history)
  const page = useApprovalsStore((s) => s.historyPage)
  const historyLoading = useApprovalsStore((s) => s.historyLoading)
  const historyError = useApprovalsStore((s) => s.historyError)
  const browseHistory = useApprovalsStore((s) => s.browseHistory)
  const recentHistory = useApprovalsStore((s) => s.showRecentHistory)
  const panelOpen = useApprovalsStore((s) => s.panelOpen)
  const seenAt = useApprovalsStore((s) => s.seenAt)
  const openedSeenAt = useApprovalsStore((s) => s.openedSeenAt)
  const showFinished = useAppStore((s) => s.finishedNotificationsEnabled)
  const togglePanel = useApprovalsStore((s) => s.togglePanel)
  const setPanelOpen = useApprovalsStore((s) => s.setPanelOpen)
  const jumpToAgent = useJumpToAgent()
  const containerRef = useRef<HTMLDivElement>(null)
  const [now, setNow] = useState(() => Date.now())
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState<string | null>(null)
  const historyTargets = [...new Set(history.map((entry) => entry.runtimeId ?? 'local'))]
  // Agent finished off: its rows leave the bell (the runtime still records them).
  const entries: ResolvedNotification[] = page ? page.history.map((entry) => ({ ...entry, runtimeId: page.runtimeId === 'local' ? undefined : page.runtimeId })) : history
  const rows = showFinished ? entries : entries.filter((entry) => entry.kind !== 'finished')
  const unread = showFinished ? unreadFinished(history, seenAt) : 0

  const clearHistory = async () => {
    setClearing(true)
    setClearError(null)
    recentHistory()
    // The bell merges several runtimes. Each one owns its own durable history
    // and broadcasts its successful clear to every connected client.
    const results = await Promise.allSettled(historyTargets.map(async (runtimeId) => {
      const clear = approvalsBridge(runtimeId)?.clearNotificationHistory
      if (!clear) throw new Error('This runtime does not support clearing notification history.')
      const result = await clear()
      if (!result.success) throw new Error(result.error ?? 'Could not clear notification history.')
    }))
    const failure = results.find((result) => result.status === 'rejected')
    if (failure?.status === 'rejected') {
      const detail = failure.reason instanceof Error ? failure.reason.message : 'Check your runtime connections and try again.'
      setClearError(`Could not clear all history. ${detail}`)
    }
    setClearing(false)
  }
  // The approval whose full request is open in the modal, by its key across runtimes (noticeKey).
  const [inspectingId, setInspectingId] = useState<string | null>(null)
  const inspecting = inspectingId ? approvals.find((a) => noticeKey(a.runtimeId, a.id) === inspectingId) ?? null : null
  const inspectingRef = useRef(false)
  inspectingRef.current = inspecting !== null

  // Answered anywhere: the modal closes and the row shows under History.
  useEffect(() => {
    if (inspectingId && !inspecting) setInspectingId(null)
  }, [inspectingId, inspecting])

  // Ages are only interesting to the second while the panel is open.
  useEffect(() => {
    if (!panelOpen) return
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [panelOpen])

  useEffect(() => {
    if (!panelOpen || mobile) return
    const onPointerDown = (e: MouseEvent) => {
      // The modal (and its menus) sit outside the panel; using them keeps it open.
      if (inspectingRef.current) return
      if (!containerRef.current?.contains(e.target as Node)) setPanelOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setPanelOpen(false) }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [panelOpen, setPanelOpen, mobile])

  const count = approvals.length
  const askCount = approvals.reduce((total, a) => total + (a.kind === 'ask' ? 1 : 0), 0)

  const handleJump = (filePath: string, runtimeId?: string) => {
    setInspectingId(null)
    setPanelOpen(false)
    jumpToAgent(filePath, runtimeId)
  }

  // The bell is permanent — it is the app's notification centre, not a HIL
  // popup, so it must occupy the same pixels whether or not anything is
  // waiting. The BADGE carries the urgency; the icon carries the affordance.
  const label = count === 0
    ? unread > 0 ? `${unread} ${unread === 1 ? 'finished turn' : 'finished turns'}` : 'Notifications'
    : askCount === 0
      ? `${count} waiting for approval`
      : askCount === count
        ? `${count} waiting for an answer`
        : `${count - askCount} approvals, ${askCount} questions waiting`

  return (
    <div ref={containerRef} className="relative" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <button
        onClick={() => {
          if (mobile) useCompactNavigationStore.getState().setPanel(null)
          togglePanel()
        }}
        aria-expanded={mobile ? panelOpen : undefined}
        title={label}
        aria-label={label}
        className={`relative w-7 h-7 flex items-center justify-center rounded-md transition-colors ${
          panelOpen
            ? 'bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-text)]'
            : count > 0
              ? 'text-[var(--adf-ui-warning)] hover:bg-neutral-200 dark:hover:bg-neutral-700'
              : 'text-neutral-500 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-700'
        }`}
      >
        <BellIcon />
        {mobile && 'Alerts'}
        {/* Pending only. A badge that counted history would never reach zero. */}
        {count > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[14px] h-[14px] px-[3px] flex items-center justify-center rounded-full bg-[var(--status-draft-bg)] text-[var(--status-draft)] text-[9px] font-semibold leading-none tabular-nums">
            {count > 99 ? '99+' : count}
          </span>
        )}
        {/* Unread finished rows: a dot, cleared by opening the panel. */}
        {count === 0 && unread > 0 && !panelOpen && (
          <span data-testid="bell-unread-dot" className="absolute top-1 right-1 w-[7px] h-[7px] rounded-full bg-[var(--adf-ui-accent)]" />
        )}
      </button>

      {panelOpen && !(mobile && inspecting) && (
        <NotificationPanel mobile={mobile} align={align} close={() => setPanelOpen(false)}>
          {(clearError || historyError) && <div role="alert" className="px-3 py-2 text-xs text-[var(--adf-ui-danger)]">{clearError || historyError}</div>}
          {count === 0 && history.length === 0 ? (
            mobile ? <div className="flex min-h-full flex-col items-center justify-center gap-3 px-8 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-accent)]"><BellIcon /></div>
              <h3 className="text-lg font-semibold">No notifications</h3>
              <p className="max-w-xs text-sm text-[var(--adf-ui-text-muted)]">Questions, approvals and finished turns from your agents will appear here.</p>
            </div> : <div className="px-3 py-4 text-xs text-neutral-500 dark:text-neutral-400">
              No notifications
            </div>
          ) : (
            <>
              {count > 0 && (
                <>
                  <div className="px-3 py-1.5 border-b border-hairline text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                    Pending
                  </div>
                  {approvals.map((approval) => (
                    <ApprovalRow key={noticeKey(approval.runtimeId, approval.id)} approval={approval} now={now} onJump={handleJump} onInspect={setInspectingId} />
                  ))}
                </>
              )}
              {/* Keyed on all history: with Finished turns off, Clear history and Browse history stay reachable. */}
              {history.length > 0 && (
                <>
                  <div className="flex items-center justify-between px-3 py-1.5 border-y border-hairline text-[11px] font-medium text-[var(--adf-ui-text-subtle)]">
                    <span>{page ? `History${historyTargets.length > 1 ? ` · ${runtimeName(page.runtimeId)}` : ''}` : 'Recent'}</span>
                    <button type="button" onClick={() => void clearHistory()} disabled={clearing} className="text-[var(--adf-ui-accent)] hover:underline disabled:opacity-50">
                      {clearing ? 'Clearing…' : 'Clear history'}
                    </button>
                  </div>
                  {entries.length > 0 && rows.length === 0 && <p className="px-3 py-2 text-xs text-[var(--adf-ui-text-muted)]">Finished turns are hidden. Show them in Notification settings.</p>}
                  {rows.map((entry, index) => (
                    // Resolved ids repeat across a session (a re-registered
                    // request, an agent restarted at ask_1), so the row needs a
                    // key that includes WHEN it ended.
                    <ResolvedRow key={`${noticeKey(entry.runtimeId, entry.id)}@${entry.resolvedAt}:${index}`} entry={entry} now={now} unread={entry.kind === 'finished' && entry.resolvedAt > openedSeenAt} onJump={handleJump} />
                  ))}
                  {page ? (
                    <div className="flex items-center justify-between px-3 py-2 text-xs text-[var(--adf-ui-accent)]">
                      <button type="button" onClick={recentHistory} className="hover:underline">Back to recent</button>
                      {page.nextBefore !== null && (
                        <button type="button" disabled={historyLoading} onClick={() => void browseHistory(page.runtimeId, page.nextBefore!)} className="hover:underline disabled:opacity-50">
                          {historyLoading ? 'Loading…' : 'Older notifications'}
                        </button>
                      )}
                    </div>
                  ) : historyTargets.map((runtimeId) => (
                    <button key={runtimeId} type="button" disabled={historyLoading || clearing} onClick={() => void browseHistory(runtimeId)} className="block w-full px-3 py-2 text-xs text-[var(--adf-ui-accent)] hover:underline disabled:opacity-50">
                      {historyLoading ? 'Loading…' : `Browse history${historyTargets.length > 1 ? ` · ${runtimeName(runtimeId)}` : ''}`}
                    </button>
                  ))}
                </>
              )}
            </>
          )}
        </NotificationPanel>
      )}

      {inspecting && createPortal(
        // Above the title bar and the toasts.
        <div className="relative z-[70]">
          <Suspense fallback={null}>
            <ApprovalDetailModal approval={inspecting} onJump={handleJump} onClose={() => setInspectingId(null)} />
          </Suspense>
        </div>,
        document.body
      )}
    </div>
  )
}

function NotificationPanel({ mobile, align, close, children }: {
  mobile: boolean; align: 'left' | 'right'; close: () => void; children: React.ReactNode
}) {
  if (!mobile) return <div className={`absolute ${align === 'left' ? 'left-0' : 'right-0'} top-8 z-50 w-80 max-h-[60vh] overflow-y-auto rounded-[var(--adf-ui-container-radius)] border border-[var(--adf-ui-border)] bg-surface-raised shadow-float`}>{children}</div>
  return <CompactOverlay open title="Notifications" onClose={close}>
    <div className="phone-notices">{children}</div>
    <button className="compact-web-navigation-button border-t border-hairline text-[var(--adf-ui-accent)]"
      onClick={() => { close(); useAppStore.getState().openSettingsAt('notifications') }}>Notification settings</button>
  </CompactOverlay>
}

/**
 * The full request behind a bell row: the tool call modal with the raw input
 * (fetched on demand, the snapshot carries none) and the same decisions as the
 * in-chat card. A refused decision keeps the modal open and says why.
 */
function ApprovalDetailModal({
  approval,
  onJump,
  onClose
}: {
  approval: PendingNotification
  onJump: (filePath: string, runtimeId?: string) => void
  onClose: () => void
}) {
  const runtimeLabel = useRuntimeLabel(approval.runtimeId)
  const { input, view } = usePendingCall(approval)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const foregroundFilePath = useDocumentStore((s) => s.filePath)
  const foregroundRuntime = useDocumentStore((s) => s.runtimeId)
  const toolName = approval.toolName ?? 'tool'
  const colors = loopColor(approval.loop)

  const respond = async (approved: boolean, feedback?: string) => {
    setBusy(true)
    setError(null)
    try {
      const result = await approvalsBridge(approval.runtimeId)?.resolvePendingApproval?.(approval.filePath, approval.id, approved, feedback)
      if (result && result.success === false) {
        setError(result.error ?? 'Could not resolve this approval')
        setBusy(false)
        return
      }
    } catch {
      setError('Could not reach the agent runtime')
      setBusy(false)
      return
    }
    onClose()
  }

  // Same server-side path as the in-chat card and the fleet map: refused when
  // the declaration is locked or the request is a protection override.
  const alwaysApprove = async () => {
    setBusy(true)
    setError(null)
    // The open agent is this request's agent only on its own runtime (§1.3).
    const foreground = foregroundFilePath === approval.filePath && foregroundRuntime === (approval.runtimeId ?? 'local')
    const api = apiFor(approval.runtimeId)
    try {
      const result = foreground
        ? await api?.alwaysApproveTool(approval.requestId, toolName)
        : await api?.alwaysApproveBackgroundAgentTool(approval.filePath, approval.requestId, toolName)
      if (result && !result.success) {
        setError(`Always approve refused: ${result.error ?? 'unknown reason'}`)
        setBusy(false)
        return
      }
    } catch {
      setError('Could not reach the agent runtime')
      setBusy(false)
      return
    }
    if (foreground) {
      useAgentStore.getState().addLogEntry({
        id: nanoid(),
        type: 'system',
        content: `Approval no longer required for ${toolName}`,
        timestamp: Date.now()
      }, approval.loop)
    }
    onClose()
  }

  return (
    <ToolCallModal
      toolName={toolName}
      input={input}
      awaitingApproval
      approval={view}
      subtitle={approval.filePath}
      startedAt={approval.requestedAt}
      headerLead={
        <span className="flex items-center gap-1.5 min-w-0 shrink-0">
          <span className="text-[13px] font-semibold text-neutral-800 dark:text-neutral-100 truncate max-w-40">
            {runtimeLabel && runtimeRemote(approval.runtimeId) && <RemoteMark size={10} className="mr-1 align-[-1px]" />}{runtimeLabel ? `${runtimeLabel} · ` : ''}{approval.agentName}
          </span>
          {approval.loop !== 'main' && (
            <span className={`shrink-0 px-1 rounded text-[10px] leading-4 ${colors.badge}`}>{approval.loop}</span>
          )}
          {approval.reason === 'protection' && <OverrideBadge />}
        </span>
      }
      headerActions={
        <button
          type="button"
          onClick={() => onJump(approval.filePath, approval.runtimeId)}
          className="h-7 px-2.5 text-[11px] font-medium rounded-full border border-neutral-200 dark:border-neutral-700 text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 shrink-0 whitespace-nowrap"
          title="Open this agent; the request stays pending"
        >
          Open agent
        </button>
      }
      approvalControls={(blocked) => (
        <>
          {error && (
            <span role="alert" className="min-w-0 truncate text-[11px] text-[var(--adf-ui-danger)]" title={error}>
              {error}
            </span>
          )}
          <ApprovalControls
            dropUp
            overlay
            busy={busy}
            approveBlocked={blocked}
            toolName={toolName}
            onApprove={() => void respond(true)}
            onAlwaysApprove={() => void alwaysApprove()}
            onReject={(feedback) => void respond(false, feedback)}
            alwaysApproveDisabled={approval.canAlwaysApprove === false}
            alwaysApproveDisabledReason={approval.alwaysApproveBlockedReason}
          />
        </>
      )}
      onClose={onClose}
    />
  )
}

/**
 * Corner notices for approvals and questions raised by an agent that is not on
 * screen. The in-chat card covers the open agent; this covers everyone else,
 * which in practice means every backgrounded agent.
 */
export function ApprovalToasts() {
  const toasts = useApprovalsStore((s) => s.toasts)
  const panelOpen = useApprovalsStore((s) => s.panelOpen)
  const dismissToast = useApprovalsStore((s) => s.dismissToast)
  const setPanelOpen = useApprovalsStore((s) => s.setPanelOpen)
  const jumpToAgent = useJumpToAgent()
  const runtimes = useRuntimesStore((s) => s.runtimes)

  // Both the toasts and the bell panel anchor top-left; an open panel already
  // lists every pending request, and a toast on top of it would cover its
  // Approve buttons (B13). Defer to the panel while it is open — the toasts
  // (and their TTL timers, owned by useApprovalEvents) are untouched and
  // reappear if it closes with anything still pending.
  if (toasts.length === 0 || panelOpen) return null

  // Anchored under the title-bar nav cluster so toasts read as emerging from
  // the bell they belong to — their history lives one click above.
  return (
    <div className="fixed top-[calc(2.25rem_+_env(safe-area-inset-top))] left-[calc(0.5rem_+_env(safe-area-inset-left))] z-[60] flex flex-col gap-1.5 pointer-events-none">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`animate-bell-notice pointer-events-auto w-64 rounded-[var(--adf-ui-container-radius)] border border-[var(--adf-ui-border)] bg-surface-raised shadow-float px-3 py-2${toast.kind === 'finished' ? ' relative' : ''}`}
        >
          <div className="flex items-start gap-2">
            <span className={`mt-0.5 shrink-0 ${toast.kind === 'finished' ? 'text-[var(--status-stable)]' : toast.kind === 'ask' ? 'text-[var(--status-info)]' : 'text-[var(--adf-ui-warning)]'}`}>
              {toast.kind === 'finished' ? <FinishedIcon /> : toast.kind === 'ask' ? <AskIcon /> : <ShieldIcon />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-neutral-700 dark:text-neutral-200 truncate">
                {runtimeLabel(toast.runtimeId, runtimes) && runtimeRemote(toast.runtimeId, runtimes) && <RemoteMark size={10} className="mr-1 align-[-1px]" />}{runtimeLabel(toast.runtimeId, runtimes) ? `${runtimeLabel(toast.runtimeId, runtimes)} · ` : ''}{toast.agentName} {toast.kind === 'finished' ? 'finished' : toast.kind === 'ask' ? 'has a question' : 'needs approval'}
              </div>
              <div className={`text-[11px] text-neutral-500 dark:text-neutral-400 truncate ${toast.kind === 'approval' ? 'font-mono' : ''}`}>
                {toast.detail}{toast.loop !== 'main' ? ` · ${toast.loop}` : ''}
              </div>
              <div className="mt-1 flex items-center gap-2">
                {toast.kind !== 'finished' && (
                  <button
                    onClick={() => { dismissToast(toast.id); setPanelOpen(true) }}
                    className="text-[11px] text-[var(--adf-ui-accent)] hover:underline"
                  >
                    Review
                  </button>
                )}
                <button
                  onClick={() => { dismissToast(toast.id); jumpToAgent(toast.filePath, toast.runtimeId) }}
                  className={`text-[11px] text-neutral-500 dark:text-neutral-400 hover:underline${toast.kind === 'finished' ? ' after:absolute after:inset-0' : ''}`}
                >
                  Open agent
                </button>
              </div>
            </div>
            <button
              onClick={() => dismissToast(toast.id)}
              aria-label="Dismiss"
              className={`shrink-0 text-[var(--adf-ui-text-subtle)] hover:text-neutral-600 dark:hover:text-neutral-200 text-xs leading-none${toast.kind === 'finished' ? ' relative -m-2 p-2' : ''}`}
            >
              ×
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
