import { useState, useEffect, useRef } from 'react'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { openConfigLoop, openConfigSection } from '../../utils/open-config-section'
import { CompactActivity } from './CompactActivity'
import { create } from 'zustand'
import { MAIN_LOOP, selectLoopSlice, useAgentStore, type TokenUsage } from '../../stores/agent.store'
import { useDocumentStore } from '../../stores/document.store'
import { useMeshStore } from '../../stores/mesh.store'
import { useBackgroundAgentsStore } from '../../stores/background-agents.store'
import { useAppStore } from '../../stores/app.store'
import { useHomeRuntime } from '../home/home-runtime'
import { Tooltip } from '../common/Tooltip'
import { ContextMenu } from '../common/ContextMenu'
import { MiddleTruncate } from '../common/MiddleTruncate'
import { IconButton } from '../ui/IconButton'
import { Button } from '../ui'
import { ReleaseNotesDialog } from '../common/ReleaseNotesDialog'
import { bundledReleaseNotes, markReleaseNotesSeen, needsAction, seenReleaseNotesVersion } from '../../utils/release-notes'
import { RemoteMark } from '../common/RemoteMark'
import { LOCAL_LABEL } from '../../../shared/runtime-name'
import { loopColor } from '../../utils/loop-color'
import { useCompactThreshold } from '../local-models/useCompactThreshold'
import { MemoryPill } from '../local-models/MemoryPill'
import { LOCAL_PROVIDER_ID } from '../../../shared/types/local-models.types'
import { ContextBreakdownModal, formatTokens, resolveLoopThreshold } from './ContextBreakdownModal'
import { SubscriptionPill } from './SubscriptionPill'
import { onlyToolCallsLeft, type AppUpdateState, type EmergencyStopResult, type GenerationTiming } from '../../../shared/types/ipc.types'
import { CONNECTION_STATE_LABELS, type ConnectionCurrent, type RuntimeView } from '../../../shared/types/connection.types'
import { runtimeIndicator, useCurrentConnection } from '../../stores/connection.store'
import { runtimeHeader, useRuntimes } from '../../stores/runtimes.store'
import { selectMeshSlice } from '../../stores/mesh.store'
import { selectBackgroundAgents } from '../../stores/background-agents.store'
import { requestSettingsRuntime } from '../../stores/settings-runtime.store'
import { apiFor, openApi } from '../../utils/runtime-api'
import { isAgentWindow, windowRuntime } from '../../utils/window-kind'
import { LOCAL_RUNTIME, type RuntimeId } from '../../../shared/runtime-tag'
import { modelInUse } from '../../../shared/utils/model-not-in-effect'

function contextGaugeTooltip(u: TokenUsage, estimate: number | null, threshold: number, loweredFrom?: number): string {
  // The full breakdown lives in the click-through modal — keep the hover terse.
  const current = estimate ?? u.input + u.output
  const lowered = loweredFrom === undefined ? '' : `\nCompacts at ${formatTokens(threshold)}, not ${formatTokens(loweredFrom)}: the model's context is smaller.`
  return `${formatTokens(current)} / ${formatTokens(threshold)} tokens${lowered}\nclick for details`
}

/** What Kill reports once it has stopped everything, so the action is never silent. */
export function killResultLabel(result: EmergencyStopResult | null | undefined): string {
  if (result && onlyToolCallsLeft(result)) return stopIncompleteLabel(result.stillRunning!.length)
  if (result && result.success === false) return 'Partial stop'
  const n = result?.stoppedAgents
  const agents = n === undefined ? 'Stopped all agents' : `Stopped ${n} agent${n === 1 ? '' : 's'}`
  return `${agents} · Mesh off`
}

function stopIncompleteLabel(toolCalls: number): string {
  return `Stop incomplete · ${toolCalls} tool call${toolCalls === 1 ? '' : 's'} still running`
}

/** The agents stopped: the whole stop held, or only tool calls are still running. */
function agentsStopped(result: EmergencyStopResult | null | undefined): boolean {
  return !result || result.success !== false || onlyToolCallsLeft(result)
}

type StatusApi = Pick<ReturnType<typeof stopApi>, 'emergencyStopStatus'>

/** What an incomplete stop's line waits for: the runtimes with tool calls still running, and the line once they have returned. */
interface KillPending { apis: StatusApi[]; done: string }

/** The pending part of one runtime's Kill result, when only tool calls are left. */
function pendingOf(api: StatusApi, result: EmergencyStopResult | null | undefined): KillPending | undefined {
  return result && onlyToolCallsLeft(result)
    ? { apis: [api], done: killResultLabel({ success: true, stoppedAgents: result.stoppedAgents }) }
    : undefined
}

/**
 * Asks each runtime once a second until the tool calls its last Kill left
 * running have returned: then `done`; "Runtime not reachable" when one stops
 * answering; null as soon as `current()` says a newer Kill took the line.
 */
async function whenToolCallsReturn({ apis, done }: KillPending, current: () => boolean): Promise<string | null> {
  let waiting = apis
  while (waiting.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (!current()) return null
    const returned = await Promise.all(waiting.map((api) =>
      api.emergencyStopStatus().then((status) => status.stillRunning.length === 0, () => null)))
    if (returned.includes(null)) return 'Stop incomplete · Runtime not reachable'
    waiting = waiting.filter((_, i) => !returned[i])
  }
  return done
}

/** Kill's tooltip; it names the runtime it acts on only while runtime names show (more than one runtime). */
export function killTooltip(current: Pick<ConnectionCurrent, 'name'> | null, named: boolean): string {
  return named ? `Stops all agents and mesh on ${current?.name ?? LOCAL_LABEL}` : 'Stops all agents and mesh'
}

/** Kill all's tooltip (multi-runtime.md §6.2). */
export const KILL_ALL_TIP = 'Stops all agents and the mesh on every server'

/**
 * Kill results by runtime id ('all': Kill all), each shown for a few
 * seconds wherever that Kill is: the status bar group and the Runtimes
 * popover row show the same result, so a Kill is never silent.
 */
interface KillResultsState { results: Record<string, string> }
export const useKillResultsStore = create<KillResultsState>(() => ({ results: {} }))
const killTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** Each key's latest Kill: only it may change the key's line. */
const killRuns = new Map<string, number>()

/** Set `key`'s line; `expires`: it goes after a few seconds. */
function setKillLine(key: string, text: string, expires: boolean): void {
  useKillResultsStore.setState((s) => ({ results: { ...s.results, [key]: text } }))
  clearTimeout(killTimers.get(key))
  killTimers.delete(key)
  if (!expires) return
  killTimers.set(key, setTimeout(() => {
    killTimers.delete(key)
    useKillResultsStore.setState((s) => { const { [key]: _gone, ...rest } = s.results; return { results: rest } })
  }, 6000))
}

/**
 * Show a Kill's line under `key` for a few seconds. With `pending` (tool calls
 * still running) "Stop incomplete" stays until they have returned, then shows
 * the completed stop, unless a newer Kill on `key` took the line first.
 */
function showKill(key: string, text: string, pending?: KillPending): void {
  const run = (killRuns.get(key) ?? 0) + 1
  killRuns.set(key, run)
  const current = () => killRuns.get(key) === run
  setKillLine(key, text, !pending)
  if (pending) void whenToolCallsReturn(pending, current).then((line) => { if (line !== null && current()) setKillLine(key, line, true) })
}
const useKillResult = (key: string): string | null => useKillResultsStore((s) => s.results[key] ?? null)
/** The key of the window's own Kill (the status bar's button). */
const WINDOW_KILL = 'window'

/** A runtime's slice key in this window's stores; undefined: the window's own (This computer, or an agent window's runtime). */
function sliceOf(runtime: Pick<RuntimeView, 'id'>): RuntimeId | undefined {
  return runtime.id === LOCAL_RUNTIME || isAgentWindow ? undefined : runtime.id
}

/** The surface a runtime's Kill calls: the window's own, else the runtime's (tagged). */
function stopApi(runtime: Pick<RuntimeView, 'id'>) {
  return sliceOf(runtime) === undefined ? window.adfApi : apiFor(runtime.id)
}

/** After a stop that held: the runtime's slices show nothing running; their own events say otherwise. */
function clearStopped(runtime: Pick<RuntimeView, 'id'>): void {
  const slice = sliceOf(runtime)
  const open = useDocumentStore.getState()
  if (open.filePath && (isAgentWindow || (open.runtimeId || LOCAL_RUNTIME) === runtime.id)) useAgentStore.getState().setState('off')
  useMeshStore.getState().reset(slice)
  useBackgroundAgentsStore.getState().setAgents([], slice)
}

/**
 * Kill all (§6.2): emergencyStop on every connected runtime at once. The
 * result says what happened: what was stopped; "Partial stop" when a
 * runtime stopped only part; the runtimes not reached (down, or the call
 * failed) by name; "Stop incomplete" while tool calls a runtime stopped are
 * still running (`pending`: shown until they have all returned).
 */
export async function killAll(runtimes: readonly RuntimeView[]): Promise<{ text: string; pending?: KillPending }> {
  const reachable = runtimes.filter((r) => r.state === 'connected')
  const missed = runtimes.filter((r) => r.state !== 'connected').map((r) => r.name)
  const settled = await Promise.allSettled(reachable.map((r) => stopApi(r).emergencyStop()))
  let stopped = 0
  let counted = true
  let partial = false
  let reached = 0
  let firstError: string | null = null
  let toolCalls = 0
  const waiting: StatusApi[] = []
  settled.forEach((outcome, i) => {
    const runtime = reachable[i]
    if (outcome.status === 'rejected') {
      console.error(`[StatusBar] Emergency stop on ${runtime.name} failed:`, outcome.reason)
      firstError ??= outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
      missed.push(runtime.name)
      return
    }
    reached++
    const result = outcome.value
    if (!agentsStopped(result)) { partial = true; return }
    if (result && onlyToolCallsLeft(result)) {
      toolCalls += result.stillRunning!.length
      waiting.push(stopApi(runtime))
    }
    if (result?.stoppedAgents === undefined) counted = false
    else stopped += result.stoppedAgents
    clearStopped(runtime)
  })
  if (reached === 0 && firstError) return { text: `Not stopped: ${firstError}` }
  if (missed.length > 0) return { text: `Partial stop · Not reached: ${missed.join(', ')}` }
  if (partial) return { text: killResultLabel({ success: false }) }
  const done = killResultLabel({ success: true, stoppedAgents: counted ? stopped : undefined })
  return toolCalls === 0 ? { text: done } : { text: stopIncompleteLabel(toolCalls), pending: { apis: waiting, done } }
}

/*
 * The bar is a size container. As it narrows, labels give way to their icons
 * in two steps, so the agent's state and Kill stay on screen at any width:
 * below NARROW, Saved, Logs and Tasks show only their icons and the version
 * goes; below TIGHT, the model name, the gauge's bar and the words of Mesh and
 * the server name go too (the gauge's tooltip names the model).
 */
const NARROW_HIDE = '@max-[900px]:hidden'
const NARROW_ONLY = 'hidden @max-[900px]:block'
const TIGHT_HIDE = '@max-[640px]:hidden'

/** Mesh's label: "Mesh (n)" / "Mesh off", the count alone (or nothing) when tight. */
function MeshLabel({ enabled, participating }: { enabled: boolean; participating: number }) {
  return enabled
    ? <><span className={TIGHT_HIDE}>Mesh (</span>{participating}<span className={TIGHT_HIDE}>)</span></>
    : <span className={TIGHT_HIDE}>Mesh off</span>
}

function MeshIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
      <path d="M8.5 15.5a5 5 0 0 1 0-7" strokeLinecap="round" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" strokeLinecap="round" />
      <path d="M6 18a9 9 0 0 1 0-12" strokeLinecap="round" />
      <path d="M18 6a9 9 0 0 1 0 12" strokeLinecap="round" />
    </svg>
  )
}

export function StatusBar({ studioOnly = false, onNavigate }: { studioOnly?: boolean; onNavigate?: () => void } = {}) {
  const compact = useCompactWebLayout()
  const awake = useCompactNavigationStore(s => s.awake)
  const moreRef = useRef<HTMLButtonElement>(null)
  const [moreAt, setMoreAt] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => { if (!compact) setMoreAt(null) }, [compact])
  // The gauge is about ONE context window, and each loop has its own — so it
  // follows the loop tab the user is looking at. `viewedLoop` is `main` until
  // the loops panel says otherwise, which is exactly the old behaviour.
  const viewedLoop = useAgentStore((s) => s.viewedLoop)
  const tokenUsage = useAgentStore((s) => selectLoopSlice(s, s.viewedLoop).tokenUsage)
  const tokenEstimate = useAgentStore((s) => selectLoopSlice(s, s.viewedLoop).tokenEstimate)
  const generationTiming = useAgentStore((s) => selectLoopSlice(s, s.viewedLoop).generationTiming)
  const filePath = useDocumentStore((s) => s.filePath)
  // The open agent's runtime: its subscriptions are the ones its calls draw on.
  const openRuntimeId = useDocumentStore((s) => (isAgentWindow ? windowRuntime : s.runtimeId || LOCAL_RUNTIME))
  const [breakdownOpen, setBreakdownOpen] = useState(false)
  // Kill's result line, shown beside it for a few seconds (an incomplete stop: until it completes).
  const killResult = useKillResult(WINDOW_KILL)
  const [appVersion, setAppVersion] = useState('')
  useEffect(() => {
    window.adfApi?.getAppVersion().then(setAppVersion).catch(() => {})
  }, [])
  const isDirty = useDocumentStore((s) => s.isDirty)
  // Home keeps the open agent open, but it is not on screen there.
  const onHome = useAppStore((s) => s.showHome) && !isAgentWindow
  const agentState = useAgentStore((s) => s.state)
  const meshEnabled = useMeshStore((s) => s.enabled)
  const meshAgents = useMeshStore((s) => s.agents)
  const backgroundAgentCount = useBackgroundAgentsStore((s) => s.agents.length)
  // This window's connection (settings-scopes.md §4.1); main answers per window (#149).
  const connection = useCurrentConnection()
  // One runtime: one unnamed group. More: one group per runtime (§6.2).
  const runtimes = useRuntimes()
  const multi = runtimes.length > 1
  const showLogsPanel = useAppStore((s) => s.showLogsPanel)
  const toggleLogsPanel = useAppStore((s) => s.toggleLogsPanel)
  const bottomPanelTab = useAppStore((s) => s.bottomPanelTab)
  const setBottomPanelTab = useAppStore((s) => s.setBottomPanelTab)
  const activeAgentCount = meshAgents.filter((a) => a.participating).length
  const isAnythingRunning = agentState !== 'off' || backgroundAgentCount > 0 || meshEnabled

  // Same resolution order as the executor's pre-flight guard. The host figure
  // is passed to the modal as its baseline; the gauge itself scales against
  // whichever loop is on screen (an inner loop may compact at its own point).
  // Each is a primitive selected from the config, not the config itself:
  // AgentConfig replaces that on every keystroke.
  const compactThreshold = useAgentStore((s) => resolveLoopThreshold(s.config, MAIN_LOOP))
  const viewedThreshold = useCompactThreshold(viewedLoop)
  const viewedModelId = useAgentStore((s) => modelInUse(s.modelNotInEffect, s.config, s.viewedLoop)?.model_id)
  const viewedProvider = useAgentStore((s) => modelInUse(s.modelNotInEffect, s.config, s.viewedLoop)?.provider)

  const handleSave = async () => {
    // The open agent's runtime: in the main window, the agent it has open.
    const result = await openApi()?.saveFile()
    if (result?.success) {
      useDocumentStore.getState().setDirty(false)
    }
  }

  const handleEmergencyStop = async () => {
    try {
      const result = await window.adfApi.emergencyStop()
      showKill(WINDOW_KILL, killResultLabel(result), pendingOf(window.adfApi, result))
      // A partial stop (daemon mode) may leave agents running: their own state events say which.
      if (!agentsStopped(result)) return
    } catch (err) {
      // The stop did not happen (the daemon was not reached); main shows why. Keep what the window shows.
      console.error('[StatusBar] Emergency stop failed:', err)
      return
    }
    useAgentStore.getState().setState('off')
    useMeshStore.getState().reset()
    useBackgroundAgentsStore.getState().reset()
  }

  const openSettings = (tab: 'connection' | 'networking') => {
    onNavigate?.()
    useAppStore.getState().openSettingsAt(tab)
  }

  const togglePanel = (tab: 'logs' | 'tasks') => {
    if (showLogsPanel && bottomPanelTab === tab) toggleLogsPanel()
    else {
      setBottomPanelTab(tab)
      if (!showLogsPanel) toggleLogsPanel()
    }
  }

  return (
    <div data-compact-status={compact || undefined} className={compact ? 'relative flex flex-wrap items-center shrink-0 min-w-0 text-sm text-[var(--adf-ui-text-subtle)]' : '@container h-7 bg-surface-0 border-t border-hairline flex items-center px-3 gap-4 text-xs text-[var(--adf-ui-text-subtle)]'}>
      {/* Everything left of the version describes the open agent's session; its
          name and state live in the titlebar. Home has no agent, so the group
          is absent there rather than a row of blank labels. */}
      {!studioOnly && filePath && !onHome ? (
        // On desktop the session readouts yield space to the runtime controls.
        <div className={compact ? 'phone-agent-status' : 'flex min-w-0 items-center gap-4 overflow-hidden'}>
      {compact ? <div className="phone-status-heading">
        <h3>Status</h3>
        {viewedLoop !== MAIN_LOOP && <span>{viewedLoop}</span>}
        {isDirty ? <button type="button" aria-label="Save unsaved changes" onClick={handleSave}>Save changes</button> : <span>Saved</span>}
      </div> : <button
        onClick={handleSave}
        className="shrink-0 whitespace-nowrap hover:text-[var(--adf-ui-text)]"
        aria-label={isDirty ? 'Unsaved changes' : 'Saved'}
        title="Save"
      >
        <SaveStateIcon dirty={isDirty} />
        <span className={NARROW_HIDE}>{isDirty ? 'Unsaved changes' : 'Saved'}</span>
      </button>}
      {!compact && <div className={`w-px h-3.5 shrink-0 bg-[var(--adf-ui-border)] ${TIGHT_HIDE}`} />}
      {/* The model sits beside the gauge: the percentage is of its window. */}
      {compact
        ? <button type="button" className="phone-status-row" onClick={() => viewedLoop === MAIN_LOOP ? openConfigSection('Model') : openConfigLoop(viewedLoop)}>
            Model <span className="phone-model">{viewedModelId ?? 'Choose model'}</span>
          </button>
        : generationTiming
          ? <ModelWithSpeed model={viewedModelId ?? 'No model'} timing={generationTiming} />
          : <MiddleTruncate text={viewedModelId ?? 'No model'} className={`max-w-[240px] ${TIGHT_HIDE}`} />}
      <ContextGauge
        compact={compact}
        model={viewedModelId}
        tokenUsage={tokenUsage}
        tokenEstimate={tokenEstimate}
        threshold={viewedThreshold.value}
        loweredFrom={viewedThreshold.loweredFrom}
        loop={viewedLoop}
        onOpenBreakdown={() => setBreakdownOpen(true)}
      />
      {/* The subscription the model draws on, when it is one: its tightest quota window. */}
      {/* A local model has no subscription: the memory of the loaded models is in its place. */}
      {!compact && (viewedProvider === LOCAL_PROVIDER_ID
        ? <MemoryPill runtimeId={openRuntimeId} api={isAgentWindow ? window.adfApi : apiFor(openRuntimeId)} />
        : <SubscriptionPill providerId={viewedProvider} runtimeId={openRuntimeId} api={isAgentWindow ? window.adfApi : apiFor(openRuntimeId)} />)}
      <ContextBreakdownModal
        open={breakdownOpen}
        onClose={() => setBreakdownOpen(false)}
        filePath={filePath}
        threshold={compactThreshold}
        initialLoop={viewedLoop}
      />
      {compact ? <CompactActivity /> : <>
      <div className="w-px h-3.5 shrink-0 bg-[var(--adf-ui-border)]" />
      <button
        onClick={() => togglePanel('logs')}
        className={`flex shrink-0 items-center gap-1 whitespace-nowrap hover:text-[var(--adf-ui-text)] ${showLogsPanel && bottomPanelTab === 'logs' ? 'text-[var(--adf-ui-text)]' : ''}`}
        title="Toggle Logs Panel"
        aria-label="Logs"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
        <span className={NARROW_HIDE}>Logs</span>
      </button>
      <button
        onClick={() => togglePanel('tasks')}
        className={`flex shrink-0 items-center gap-1 whitespace-nowrap hover:text-[var(--adf-ui-text)] ${showLogsPanel && bottomPanelTab === 'tasks' ? 'text-[var(--adf-ui-text)]' : ''}`}
        title="Toggle Tasks Panel"
        aria-label="Tasks"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 11l3 3L22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
        <span className={NARROW_HIDE}>Tasks</span>
      </button>
      </>}
        </div>
      ) : null}
      {compact && <strong>Studio</strong>}
      <span className="ml-auto" />
      {!compact && <>
      <UpdateBadge />
      <VersionButton version={appVersion} />
      </>}
      {/* The runtime this window uses, its mesh and its Kill: one group, as all three act on that runtime. */}
      {multi ? <FocusedRuntime runtimes={runtimes} compact={compact} /> : (
      <div className={compact ? 'flex shrink-0 items-center' : 'flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-[var(--adf-ui-separator)] py-px pl-2.5 pr-px'} data-runtime-group>
      {!compact && <>
      <RuntimeIndicator current={connection} showName={false} onOpen={() => useAppStore.getState().openSettingsAt('connection')} />
      {/* A readout, not a switch: the one Mesh switch is in Settings → Networking, which a click opens. */}
      <Tooltip tip={meshEnabled ? `Mesh on, ${activeAgentCount} participating agents` : 'Mesh off'} className="flex">
      <button
        role="status"
        onClick={() => useAppStore.getState().openSettingsAt('networking')}
        aria-label={meshEnabled ? `Mesh on, ${activeAgentCount} participating agents` : 'Mesh off'}
        className={`flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            meshEnabled
              ? 'bg-[var(--status-stable-bg)] text-[var(--status-stable)]'
              : 'text-[var(--adf-ui-text-subtle)] hover:text-[var(--adf-ui-text)]'
        }`}
      >
        <MeshIcon />
        <MeshLabel enabled={meshEnabled} participating={activeAgentCount} />
      </button>
      </Tooltip>
      </>}
      {killResult && (
        <span role="status" className={compact ? COMPACT_STOP_RESULT : 'whitespace-nowrap text-[11px] text-[var(--adf-ui-text)]'}>
          {killResult}
        </span>
      )}
      <Tooltip tip={isAnythingRunning ? killTooltip(connection, false) : 'Nothing running'} className="flex">
      <button
        onClick={isAnythingRunning ? () => {
          if (!compact || window.confirm('Stop all agents and the mesh on this server?')) return handleEmergencyStop()
        } : undefined}
        disabled={!isAnythingRunning}
        aria-label={isAnythingRunning ? killTooltip(connection, false) : 'Kill: nothing running'}
        className={`${compact ? 'min-h-11 min-w-11 justify-center ' : ''}flex items-center gap-1.5 rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider transition-colors ${
          isAnythingRunning
            ? 'text-[var(--adf-ui-danger)] hover:bg-[var(--adf-ui-danger-subtle)]'
            : 'cursor-default text-[var(--adf-ui-text-disabled)]'
        }`}
      >
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <rect x="1" y="1" width="8" height="8" rx="1" fill="currentColor" />
        </svg>
        {compact ? 'Stop all' : 'Kill'}
      </button>
      </Tooltip>
      </div>
      )}
      {compact && <>
        <button
          ref={moreRef}
          type="button"
          aria-label="More status actions"
          aria-haspopup="menu"
          aria-expanded={moreAt !== null}
          className="min-h-11 min-w-11 shrink-0 rounded px-1 hover:text-[var(--adf-ui-text)]"
          onClick={() => {
            const rect = moreRef.current?.getBoundingClientRect()
            setMoreAt(moreAt ? null : { x: rect?.right ?? 0, y: rect?.top ?? 0 })
          }}
        >More</button>
        <ContextMenu
          position={moreAt}
          onClose={() => setMoreAt(null)}
          label="Status actions"
          placement={{ x: 'end', y: 'above' }}
          anchor={moreRef}
          items={[
            ...(navigator.wakeLock ? [{
              label: awake ? 'Allow screen to sleep' : 'Keep screen awake',
              onSelect: () => useCompactNavigationStore.getState().setAwake(!awake),
            }] : []),
            { label: 'Connections', hint: connection ? `${connection.name}: ${CONNECTION_STATE_LABELS[connection.state]}` : undefined, onSelect: () => openSettings('connection') },
            ...(!multi ? [{ label: 'Networking', hint: meshEnabled ? `Mesh on, ${activeAgentCount} participating agents` : 'Mesh off', onSelect: () => openSettings('networking') }] : []),
            { label: `ADF Studio${appVersion ? ` v${appVersion}` : ''}${import.meta.env.DEV ? ' (dev)' : ''}`, disabled: true, onSelect: () => {} }
          ]}
        />
      </>}
    </div>
  )
}

const COMPACT_STOP_RESULT = 'absolute bottom-full left-0 right-0 z-10 border border-hairline bg-surface-raised px-2 py-1 text-[11px] text-[var(--adf-ui-text)] break-words'

/**
 * More than one runtime (multi-runtime.md §6.2): ONE group, the runtime of
 * the agent this window shows (the main window's open agent, else This
 * computer; on home, the runtime picked for the next agent; an agent
 * window's own): `( [name] [Mesh] [Kill] )`. In the main
 * window an up arrow beside it (tooltip "Servers") opens a popover of every
 * runtime in the set's order, each with its state, Mesh and Kill, and Kill
 * all above them. An agent window reaches its own runtime only: its group,
 * no arrow.
 */
export function FocusedRuntime({ runtimes, compact = false }: { runtimes: RuntimeView[]; compact?: boolean }) {
  // On home: the runtime the next agent is created on (home's runtime select).
  // Home is on screen: picked, or no agent open (AppShell), and not under Settings.
  const showHome = useAppStore((s) => s.showHome)
  const showSettings = useAppStore((s) => s.showSettings)
  const hasFile = useDocumentStore((s) => !!s.filePath)
  const onHome = !isAgentWindow && !showSettings && (showHome || !hasFile)
  const homeRuntime = useHomeRuntime()
  const openId = useDocumentStore((s) => (isAgentWindow ? windowRuntime : s.filePath ? s.runtimeId || LOCAL_RUNTIME : LOCAL_RUNTIME))
  const focusedId = onHome ? homeRuntime : openId
  const focused = runtimes.find((r) => r.id === focusedId) ?? (isAgentWindow ? null : runtimes[0] ?? null)
  const arrowRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState<{ x: number; y: number } | null>(null)
  const allResult = useKillResult('all')
  // The arrow turns red while a runtime not shown is down, as the group's name does for its own.
  const othersDown = runtimes.some((r) => r.id !== focused?.id && r.state !== 'connected')
  const toggle = () => {
    if (open) { setOpen(null); return }
    const rect = arrowRef.current?.getBoundingClientRect()
    setOpen(rect ? { x: rect.right, y: rect.top - 6 } : { x: 0, y: 0 })
  }
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {focused && <RuntimeGroup runtime={focused} compact={compact} />}
      {!isAgentWindow && (
        <>
          {allResult && !open && (
            <span role="status" className={compact ? COMPACT_STOP_RESULT : 'whitespace-nowrap text-[11px] text-[var(--adf-ui-text)]'}>{allResult}</span>
          )}
          <Tooltip tip="Servers" className="flex">
            <IconButton
              ref={arrowRef}
              onClick={toggle}
              aria-label="Servers"
              aria-haspopup="menu"
              aria-expanded={open !== null}
              variant={open ? 'selected' : 'neutral'}
              className={`${compact ? '!size-11' : '!size-5'} ${open ? '' : '!border-transparent !bg-transparent'} ${othersDown ? '!text-[var(--adf-ui-danger)]' : ''}`}
              data-runtimes-arrow=""
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2 6.5 5 3.5l3 3" />
              </svg>
            </IconButton>
          </Tooltip>
          <RuntimesPopover runtimes={runtimes} position={open} onClose={() => setOpen(null)} anchor={arrowRef} />
        </>
      )}
    </div>
  )
}

/**
 * The Servers popover (ContextMenu): Kill all, then one row per runtime in
 * the set's order (This computer first, then the remotes in the order
 * added): name (remote icon), state, Mesh, Kill. The arrow keys move between
 * the Kills; Escape closes it and gives the focus back to the arrow.
 */
export function RuntimesPopover({ runtimes, position, onClose, anchor }: {
  runtimes: RuntimeView[]
  position: { x: number; y: number } | null
  onClose: () => void
  anchor?: React.RefObject<HTMLElement | null>
}) {
  return (
    <ContextMenu position={position} onClose={onClose} placement={{ x: 'end', y: 'above' }} label="Servers" anchor={anchor}>
      <KillAllRow runtimes={runtimes} />
      <div className="my-1 border-t border-hairline" />
      {runtimes.map((r) => <RuntimeRow key={r.id} runtime={r} />)}
    </ContextMenu>
  )
}

/** A Kill of the popover: a menu item the arrow keys reach. */
function PopoverKill({ armed, tip, label, onClick, children }: { armed: boolean; tip: string; label: string; onClick: () => void; children: React.ReactNode }) {
  const compact = useCompactWebLayout()
  return (
    <Tooltip tip={tip} className="flex">
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        onClick={armed ? onClick : undefined}
        disabled={!armed}
        aria-label={label}
        className={`${compact ? 'min-h-11 min-w-11 justify-center ' : ''}flex items-center gap-1.5 whitespace-nowrap rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--adf-ui-focus)] ${
          armed
            ? 'text-[var(--adf-ui-danger)] hover:bg-[var(--adf-ui-danger-subtle)]'
            : 'cursor-default text-[var(--adf-ui-text-disabled)]'
        }`}
      >
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <rect x="1" y="1" width="8" height="8" rx="1" fill="currentColor" />
        </svg>
        {children}
      </button>
    </Tooltip>
  )
}

/** Kill all: armed while anything runs on a connected runtime (an agent, a background agent, a mesh). */
function KillAllRow({ runtimes }: { runtimes: RuntimeView[] }) {
  const compact = useCompactWebLayout()
  const result = useKillResult('all')
  const live = runtimes.filter((r) => r.state === 'connected')
  const meshOn = useMeshStore((s) => live.some((r) => selectMeshSlice(s, sliceOf(r)).enabled))
  const background = useBackgroundAgentsStore((s) => live.some((r) => selectBackgroundAgents(s, sliceOf(r)).length > 0))
  const openLive = useDocumentStore((s) => !!s.filePath && live.some((r) => r.id === (s.runtimeId || LOCAL_RUNTIME)))
  const agentState = useAgentStore((s) => s.state)
  const armed = meshOn || background || (openLive && agentState !== 'off')
  return (
    <div role="none" className={compact ? 'flex flex-wrap items-center justify-between gap-1 px-2 py-1' : 'flex items-center justify-between gap-3 px-3 py-1'} data-kill-all="">
      <span role="status" className={compact ? 'min-w-0 break-words text-[11px]' : 'whitespace-nowrap text-[11px]'}>{result ?? ''}</span>
      <PopoverKill
        armed={armed}
        tip={armed ? KILL_ALL_TIP : 'Nothing running'}
        label={armed ? KILL_ALL_TIP : 'Kill all: nothing running'}
        onClick={() => { void killAll(runtimes).then(({ text, pending }) => showKill('all', text, pending)) }}
      >
        Kill all
      </PopoverKill>
    </div>
  )
}

/** One runtime in the popover: name (remote icon), state, Mesh, Kill. */
function RuntimeRow({ runtime }: { runtime: RuntimeView }) {
  const compact = useCompactWebLayout()
  const k = useRuntimeKill(runtime)
  return (
    <div role="none" className={compact ? 'flex w-[min(320px,calc(100vw-24px))] max-w-full flex-wrap items-center gap-2 px-2 py-1' : 'flex items-center gap-3 px-3 py-1'} data-runtime-row={runtime.id}>
      <span className={compact ? 'flex min-w-0 basis-full items-center gap-1' : 'flex min-w-0 flex-1 items-center gap-1'} title={runtime.url ?? undefined}>
        {runtime.kind === 'remote' && <RemoteMark />}
        <span className="max-w-[180px] truncate">{runtime.name}</span>
      </span>
      <span className={`whitespace-nowrap text-[11px] ${k.down ? 'text-[var(--adf-ui-danger)]' : 'text-[var(--adf-ui-text-muted)]'}`}>
        {CONNECTION_STATE_LABELS[runtime.state]}
      </span>
      <span
        role="status"
        aria-label={k.meshLabel}
        className={`flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
          k.mesh.enabled ? 'bg-[var(--status-stable-bg)] text-[var(--status-stable)]' : 'text-[var(--adf-ui-text-subtle)]'
        }`}
      >
        <MeshIcon />
        {k.mesh.enabled ? `Mesh (${k.participating})` : 'Mesh off'}
      </span>
      {k.result && <span role="status" className={compact ? 'basis-full break-words text-[11px]' : 'whitespace-nowrap text-[11px]'}>{k.result}</span>}
      <PopoverKill armed={k.armed} tip={k.killTip} label={k.killLabel} onClick={() => void k.kill()}>Kill</PopoverKill>
    </div>
  )
}

/**
 * A runtime's Kill, wherever it shows: armed while something runs there
 * (the open agent, a background agent, its mesh) and the runtime is
 * connected. It stops that runtime only (§12 item 4); its result shows.
 */
function useRuntimeKill(runtime: RuntimeView) {
  const slice = sliceOf(runtime)
  const mesh = useMeshStore((s) => selectMeshSlice(s, slice))
  const backgroundCount = useBackgroundAgentsStore((s) => selectBackgroundAgents(s, slice).length)
  const openHere = useDocumentStore((s) => !!s.filePath && (isAgentWindow || (s.runtimeId || LOCAL_RUNTIME) === runtime.id))
  const agentState = useAgentStore((s) => s.state)
  const result = useKillResult(runtime.id)
  const down = runtime.state !== 'connected'
  const running = (openHere && agentState !== 'off') || backgroundCount > 0 || mesh.enabled
  const participating = mesh.agents.filter((a) => a.participating).length
  const armed = running && !down
  const kill = async () => {
    try {
      const api = stopApi(runtime)
      const outcome = await api.emergencyStop()
      showKill(runtime.id, killResultLabel(outcome), pendingOf(api, outcome))
      // A partial stop may leave agents running: their own state events say which.
      if (!agentsStopped(outcome)) return
    } catch (err) {
      // The stop did not happen (the runtime was not reached); keep what the window shows.
      console.error(`[StatusBar] Emergency stop on ${runtime.name} failed:`, err)
      showKill(runtime.id, `Not stopped: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    clearStopped(runtime)
  }
  return {
    mesh, participating, down, armed, result, kill,
    meshLabel: mesh.enabled ? `Mesh on, ${participating} participating agents` : 'Mesh off',
    killTip: down ? CONNECTION_STATE_LABELS[runtime.state] : running ? killTooltip(runtime, true) : 'Nothing running',
    killLabel: armed ? killTooltip(runtime, true) : `Kill on ${runtime.name}: ${down ? CONNECTION_STATE_LABELS[runtime.state] : 'nothing running'}`,
  }
}

/**
 * One runtime's group: its name (remote icon for a remote; its state while
 * down; the address as tooltip; a click opens Settings → Connections), its
 * mesh and its Kill, which act on that runtime only (§12 item 4). This
 * computer's group, and an agent window's, read the window's own slices.
 */
function RuntimeGroup({ runtime, compact = false }: { runtime: RuntimeView; compact?: boolean }) {
  const { mesh, participating, down, armed, result: killResult, kill, meshLabel, killTip, killLabel } = useRuntimeKill(runtime)
  const header = runtimeHeader(runtime)

  return (
    <div className={compact ? 'flex shrink-0 items-center' : 'flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-[var(--adf-ui-separator)] py-px pl-2.5 pr-px'} data-runtime-group={runtime.id}>
      {!compact && <>
      <button
        onClick={() => useAppStore.getState().openSettingsAt('connection')}
        title={runtime.url ?? undefined}
        aria-label={`Server: ${header}`}
        className={`flex items-center gap-1 hover:text-[var(--adf-ui-text)] ${down ? 'text-[var(--adf-ui-danger)]' : ''}`}
      >
        {runtime.kind === 'remote' && <RemoteMark />}
        <span className="max-w-[180px] truncate @max-[640px]:max-w-[72px]">{header}</span>
      </button>
      <Tooltip tip={meshLabel} className="flex">
      <button
        role="status"
        onClick={() => { requestSettingsRuntime(runtime.id); useAppStore.getState().openSettingsAt('networking') }}
        aria-label={meshLabel}
        className={`flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            mesh.enabled
              ? 'bg-[var(--status-stable-bg)] text-[var(--status-stable)]'
              : 'text-[var(--adf-ui-text-subtle)] hover:text-[var(--adf-ui-text)]'
        }`}
      >
        <MeshIcon />
        <MeshLabel enabled={mesh.enabled} participating={participating} />
      </button>
      </Tooltip>
      </>}
      {killResult && (
        <span role="status" className={compact ? COMPACT_STOP_RESULT : 'whitespace-nowrap text-[11px] text-[var(--adf-ui-text)]'}>
          {killResult}
        </span>
      )}
      <Tooltip tip={killTip} className="flex">
      <button
        onClick={armed ? () => void kill() : undefined}
        disabled={!armed}
        aria-label={killLabel}
        className={`${compact ? 'min-h-11 min-w-11 justify-center ' : ''}flex items-center gap-1.5 rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider transition-colors ${
          armed
            ? 'text-[var(--adf-ui-danger)] hover:bg-[var(--adf-ui-danger-subtle)]'
            : 'cursor-default text-[var(--adf-ui-text-disabled)]'
        }`}
      >
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <rect x="1" y="1" width="8" height="8" rx="1" fill="currentColor" />
        </svg>
        Kill
      </button>
      </Tooltip>
    </div>
  )
}

/**
 * The runtime this window uses (settings-scopes.md §4.1), first in the
 * runtime group right of the version, before its mesh and Kill. Nothing for
 * the local runtime while it is connected; a remote's name with the remote icon;
 * the state while not connected. The tooltip is the address. A click opens
 * Settings → Connections.
 */
export function RuntimeIndicator({ current, showName = true, onOpen }: { current: ConnectionCurrent | null; showName?: boolean; onOpen: () => void }) {
  const shown = runtimeIndicator(current, showName)
  if (!shown) return null
  return (
    <button
      onClick={onOpen}
      title={shown.tooltip ?? undefined}
      aria-label={showName ? `Server: ${shown.text}` : shown.text}
      className={`flex items-center gap-1 hover:text-[var(--adf-ui-text)] ${shown.problem ? 'text-[var(--adf-ui-danger)]' : ''}`}
    >
      {shown.remote && <RemoteMark />}
      <span className="max-w-[220px] truncate @max-[640px]:max-w-[72px]">{shown.text}</span>
    </button>
  )
}

/** A floppy disk; unsaved changes add a filled dot at its corner, as editors mark a dirty tab. Shown in place of the words when narrow. */
function SaveStateIcon({ dirty }: { dirty: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={NARROW_ONLY}>
      <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
      <path d="M7 3v4a1 1 0 0 0 1 1h7" />
      {dirty && <circle cx="19" cy="5" r="4.5" fill="currentColor" stroke="var(--color-surface-0)" strokeWidth="2" />}
    </svg>
  )
}

function UpdateIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v12" />
      <path d="M6 10l6 6 6-6" />
      <path d="M4 20h16" />
    </svg>
  )
}

/**
 * The running version. A dot marks release notes not opened yet; a click
 * opens them ("What's new in vX"). Notes with an "Action needed" section
 * open by themselves once, on the first launch of that version, in the main
 * window only.
 */
function VersionButton({ version }: { version: string }) {
  const notes = version ? bundledReleaseNotes(version) : null
  const [seen, setSeen] = useState(() => seenReleaseNotesVersion())
  const [open, setOpen] = useState(false)
  const unseen = !!notes && seen !== version
  useEffect(() => {
    if (unseen && !isAgentWindow && needsAction(notes!)) setOpen(true)
    // Once per version: the first render that knows the version decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version])
  const openNotes = () => { setOpen(true); markReleaseNotesSeen(version); setSeen(version) }
  const close = () => { setOpen(false); markReleaseNotesSeen(version); setSeen(version) }
  const label = import.meta.env.DEV ? 'ADF Studio version (running from npm run dev)' : 'ADF Studio version'
  const content = <>
    {version ? `v${version}` : ''}
    {unseen && <span aria-label="Release notes not read" className="h-1.5 w-1.5 rounded-full bg-[var(--status-info)]" />}
    {/* Dev builds look identical to the installed app; this tells them apart. */}
    {import.meta.env.DEV && (
      <span className="rounded px-1 text-[10px] font-semibold uppercase tracking-wider bg-[var(--status-draft-bg)] text-[var(--status-draft)]">
        dev
      </span>
    )}
  </>
  // Nothing to open: the plain version, as before notes existed.
  // Hidden when narrow; the dialog is outside what hides, so notes that open by themselves still show.
  if (!notes) return <span className={`flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums ${NARROW_HIDE}`} title={label}>{content}</span>
  return (
    <>
      <button
        type="button"
        onClick={openNotes}
        className={`flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums hover:text-[var(--adf-ui-text)] ${NARROW_HIDE}`}
        title={`${label}: release notes`}
      >
        {content}
      </button>
      <ReleaseNotesDialog open={open} onClose={close} title={`What's new in v${version}`} notes={notes} />
    </>
  )
}

/**
 * Sits just left of the version number (so the version never shifts).
 * Invisible until main reports an update. A click on an available update
 * shows its release notes with Download and restart; the download shows a
 * percent readout and the app restarts on its own once it lands.
 */
function UpdateBadge() {
  const [update, setUpdate] = useState<AppUpdateState>({ status: 'idle' })
  const [notesOpen, setNotesOpen] = useState(false)
  useEffect(() => {
    window.adfApi?.getUpdateState().then(setUpdate).catch(() => {})
    return window.adfApi?.onUpdateState(setUpdate)
  }, [])

  if (update.status === 'idle') return null

  const clickable = update.status === 'available' || update.status === 'error'
  const tip =
    update.status === 'available' ? `v${update.version} is available — click for its release notes`
    : update.status === 'downloading' ? `Downloading v${update.version}…`
    : update.status === 'ready' || update.status === 'installing' ? `Restarting into v${update.version}…`
    : `Update failed: ${update.message}${update.version ? ' — click to retry' : ''}`
  const label =
    update.status === 'downloading' ? `${update.percent}%`
    : update.status === 'ready' || update.status === 'installing' ? 'Restarting…'
    : update.status === 'error' ? 'Update failed'
    : 'Update'
  const tone =
    update.status === 'error' ? 'text-[var(--status-deprecated)] hover:bg-[var(--status-deprecated-bg)]'
    : 'text-[var(--status-info)] hover:bg-[var(--status-info-bg)]'

  const download = () => { setNotesOpen(false); void window.adfApi.downloadUpdate() }
  return (
    <>
      <Tooltip tip={tip}>
        <button
          onClick={update.status === 'available' ? () => setNotesOpen(true) : clickable ? download : undefined}
          disabled={!clickable}
          className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors ${tone} ${clickable ? '' : 'cursor-default'}`}
        >
          <UpdateIcon />
          {label}
        </button>
      </Tooltip>
      {update.status === 'available' && (
        <ReleaseNotesDialog open={notesOpen} onClose={() => setNotesOpen(false)} title={`v${update.version} is available`} notes={update.notes ?? null}>
          <Button variant="ghost" onClick={() => setNotesOpen(false)}>Later</Button>
          <Button onClick={download}>Download and restart</Button>
        </ReleaseNotesDialog>
      )}
    </>
  )
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
}

/** The model name followed by its last call's output speed; the timings are in the tooltip. */
function ModelWithSpeed({ model, timing }: { model: string; timing: GenerationTiming }) {
  const tps = timing.output_tps !== undefined ? `${Math.round(timing.output_tps)} tok/s` : null
  const tip = [
    model,
    `Time to first token: ${timing.ttft_ms !== undefined ? formatSeconds(timing.ttft_ms) : 'not streamed'}`,
    `Total time: ${formatSeconds(timing.total_ms)}`,
    `Output speed: ${tps ?? 'unavailable'}`,
  ].join('\n')
  return (
    <span className={`flex min-w-0 max-w-[320px] items-center gap-1.5 whitespace-nowrap ${TIGHT_HIDE}`} title={tip}>
      <MiddleTruncate text={model} title={tip} />
      <span className="shrink-0 tabular-nums">· {tps ?? formatSeconds(timing.total_ms)}</span>
    </span>
  )
}

function ContextGauge({
  compact = false,
  model,
  tokenUsage,
  tokenEstimate,
  threshold,
  loweredFrom,
  loop,
  onOpenBreakdown
}: {
  compact?: boolean
  /** The model whose window this is; the tooltip names it, as the bar may not have room to. */
  model?: string
  tokenUsage: TokenUsage
  tokenEstimate: number | null
  threshold: number
  /** The threshold set for the loop, when the model's context is too small for it. */
  loweredFrom?: number
  /** Which loop's window this is. Labelled only when it is NOT the host loop —
   *  an unprefixed gauge always means main, as it always has. */
  loop: string
  onOpenBreakdown: () => void
}) {
  // A pre-flight estimate already includes overhead + messages for the whole
  // outgoing request, so it stands alone — never add the last call's output
  // on top of it.
  const used = tokenEstimate ?? tokenUsage.input + tokenUsage.output
  const hasData = used > 0
  const pct = hasData ? (used / threshold) * 100 : 0
  const fillColor = pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-green-500'
  const isMain = !loop || loop === MAIN_LOOP
  const label = `${isMain ? '' : `${loop}: `}Context ${hasData ? `${tokenEstimate != null ? 'approximately ' : ''}${Math.round(pct)} percent` : 'usage unavailable'}. Open context details`
  if (compact) return (
    <button type="button" className="phone-status-row" aria-label={label} aria-haspopup="dialog" onClick={onOpenBreakdown}>
      Context
      <span className="phone-context-track">
        <span className={fillColor} style={{ width: `${Math.min(pct, 100)}%` }} />
      </span>
      <span className="tabular-nums">{hasData ? `${tokenEstimate != null ? '~' : ''}${Math.round(pct)}%` : 'Details'}</span>
    </button>
  )

  return (
    <Tooltip
      tip={`${model ? `${model}\n` : ''}${isMain ? '' : `${loop}: `}${contextGaugeTooltip(tokenUsage, tokenEstimate, threshold, loweredFrom)}`}
      className="flex"
    >
      <span
        role="button"
        tabIndex={0}
        onClick={onOpenBreakdown}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onOpenBreakdown()
          }
        }}
        aria-label={label}
        className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap"
      >
        {!isMain && (
          <span className={`max-w-20 truncate text-[10px] font-medium ${loopColor(loop).label}`}>{loop}</span>
        )}
        <span className="relative w-16 h-1.5 rounded-full @max-[640px]:hidden bg-neutral-300 dark:bg-neutral-600 overflow-hidden">
          <span
            className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ${fillColor}`}
            style={{ width: `${Math.min(pct, 100)}%` }}
          />
        </span>
        <span className="tabular-nums @max-[640px]:hidden">
          {hasData ? `${tokenEstimate != null ? '~' : ''}${Math.round(pct)}%` : '–%'}
        </span>
        {/* Tight: a pill whose fill is the window used, the percent inside it. */}
        <span className="hidden items-center @max-[640px]:flex" aria-hidden="true">
          <span className="relative flex h-3.5 w-8 items-center justify-center overflow-hidden rounded-full bg-neutral-300 dark:bg-neutral-500">
            <span
              className={`absolute inset-y-0 left-0 transition-[width] duration-300 ${fillColor}`}
              style={{ width: `${Math.min(pct, 100)}%` }}
            />
            <span className="relative text-[9px] font-semibold leading-none tabular-nums text-neutral-900">
              {hasData ? Math.min(Math.round(pct), 999) : '–'}
            </span>
          </span>
        </span>
      </span>
    </Tooltip>
  )
}
