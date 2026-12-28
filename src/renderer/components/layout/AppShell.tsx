import { TitleBar } from './TitleBar'
import { CompactNavigation } from './CompactNavigation'
import { Sidebar } from './Sidebar'
import { SidebarFrame } from './SidebarFrame'
import { StatusBar } from './StatusBar'
import { MeshTrafficBar } from './MeshTrafficBar'
import { RightDock, RightDockIconBar } from './RightDock'
import { overviewFolds } from './overview-fold'
import { HomeScreen } from '../home/HomeScreen'
import { PasswordDialog } from '../common/PasswordDialog'
import { OnDemandDialogs } from '../common/OnDemandDialogs'
import { ComputeSetupDialog } from '../common/ComputeSetupDialog'
import { AgentReviewBanner } from '../common/AgentReviewBanner'
import { RecoveredEditsNotice } from '../common/RecoveredEditsNotice'
import { IdentityRestoreBanner } from '../common/IdentityRestoreBanner'
import { NetworkNoticeBanner } from '../common/NetworkNoticeBanner'
import { ShutdownOverlay } from '../common/ShutdownOverlay'
import { ApprovalToasts } from './ApprovalsMenu'
import { FailureNotices } from '../common/FailureNotices'
import { selectChatInCenter, selectDockCollapsed, useAppStore } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { useInboxStore } from '../../stores/inbox.store'
import { openApi, useOpenRuntime } from '../../utils/runtime-api'
import { useMeshStore } from '../../stores/mesh.store'
import { useDragResize } from '../../hooks/useDragResize'
import { RIGHT_PANEL_WIDTH_KEY, loadStoredSize, saveStoredSize } from '../../utils/stored-size'
import { useEffect, useLayoutEffect, useState, useCallback, useRef, lazy, Suspense } from 'react'
import { isAgentWindow } from '../../utils/window-kind'
import { AgentWindowStatus } from './AgentWindowStatus'
import { isCompactWebLayout, useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { CompactOverlay } from './CompactOverlay'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'

const RIGHT_PANEL_MIN = 260
/** Share of the window the dock may take: wide windows get a wide dock, and a width saved on one can't crowd out a small one. */
const RIGHT_PANEL_MAX_VW = 50
/** Ceiling for a stored width; the live limit is RIGHT_PANEL_MAX_VW of the window. */
const RIGHT_PANEL_STORED_MAX = 2400
const RIGHT_PANEL_DEFAULT = 320
const rightPanelMax = (): number => Math.max(RIGHT_PANEL_MIN, Math.round(window.innerWidth * RIGHT_PANEL_MAX_VW / 100))

// Home renders first on a cold start. Load the other views on demand.
const SettingsPage = lazy(() =>
  import('../settings/SettingsPage').then((m) => ({ default: m.SettingsPage }))
)
const MeshGraphView = lazy(() =>
  import('../mesh/MeshGraphView').then((m) => ({ default: m.MeshGraphView }))
)
const EditorPanel = lazy(() =>
  import('../editor/EditorPanel').then((m) => ({ default: m.EditorPanel }))
)

const BottomPanel = lazy(() => import('./BottomPanel').then((m) => ({ default: m.BottomPanel })))

/** The app's spinner, centred in whatever area the pending view will fill. */
function ViewFallback() {
  return (
    <div role="status" className="h-full w-full flex items-center justify-center">
      <span className="sr-only motion-reduce:not-sr-only">Loading…</span>
      <svg
        className="h-8 w-8 animate-spin motion-reduce:hidden text-[var(--adf-ui-text-subtle)]"
        xmlns="http://www.w3.org/2000/svg"
        fill="none"
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
        <path
          className="opacity-75"
          fill="currentColor"
          d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
        />
      </svg>
    </div>
  )
}

export function AppShell() {
  const compact = useCompactWebLayout()
  const compactPanel = useCompactNavigationStore(s => s.panel)
  const setCompactPanel = useCompactNavigationStore(s => s.setPanel)
  const openAgentList = useCallback(() => setCompactPanel('agents'), [setCompactPanel])
  const openAgentOverview = useCallback(() => useCompactNavigationStore.setState({ panel: 'details', rightPanel: 'overview' }), [])
  const closeCompactPanel = useCallback(() => setCompactPanel(null), [setCompactPanel])
  const rightPanelCollapsed = useAppStore(selectDockCollapsed)
  const readingChat = useAppStore(s => selectChatInCenter(s) && s.centerChatTabActive)
  // An agent window (agent-windows.md) shows its agent only: no Settings, no fleet map, no sidebar.
  const showSettings = useAppStore((s) => s.showSettings) && !isAgentWindow
  const showMeshGraph = useAppStore((s) => s.showMeshGraph) && !isAgentWindow
  // Home with an agent still open: the agent's views step aside, nothing closes.
  const showHome = useAppStore((s) => s.showHome) && !isAgentWindow
  const filePath = useDocumentStore((s) => s.filePath)
  const agentOnStage = !!filePath && !showHome
  useEffect(() => { setCompactPanel(null) }, [compact, setCompactPanel])
  useEffect(() => { if (!filePath) setCompactPanel(null) }, [filePath, setCompactPanel])
  const [rightPanelWidth, setRightPanelWidth] = useState(() =>
    loadStoredSize(RIGHT_PANEL_WIDTH_KEY, RIGHT_PANEL_DEFAULT, RIGHT_PANEL_MIN, RIGHT_PANEL_STORED_MAX)
  )
  // Observe the space to the right of the tree, independent of dock visibility.
  // Only react to crossing a threshold so an explicit open sticks while narrow.
  const workspaceRef = useRef<HTMLDivElement>(null)
  // Dragging the open dock is an explicit choice. Recheck its new width
  // on the next workspace resize, without folding it on mouseup.
  const dockWidth = useRef(rightPanelWidth)
  useLayoutEffect(() => { dockWidth.current = rightPanelWidth }, [rightPanelWidth])
  const protectChat = !compact && agentOnStage && !showSettings && readingChat
  useLayoutEffect(() => {
    const workspace = workspaceRef.current
    if (!protectChat || !workspace || typeof ResizeObserver === 'undefined') return
    let narrow = false
    const measure = () => {
      if (!workspace.clientWidth) return
      const next = overviewFolds(workspace.clientWidth, Math.min(dockWidth.current, rightPanelMax()), narrow)
      if (next === narrow) return
      narrow = next
      useAppStore.setState({ overviewCollapsedForWidth: narrow })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(workspace)
    return () => {
      observer.disconnect()
      if (narrow) useAppStore.setState({ overviewCollapsedForWidth: false })
    }
  }, [protectChat])

  // The drag writes the width straight to the panel element and only commits
  // to state on mouseup — a setState per mousemove re-renders the whole shell
  // at pointer rate.
  const rightPanelRef = useRef<HTMLDivElement>(null)

  const handleMouseDown = useDragResize({
    axis: 'x',
    grow: -1,
    min: RIGHT_PANEL_MIN,
    max: rightPanelMax,
    // What is on screen: a stored width wider than this window allows shows clamped.
    getStart: () => rightPanelRef.current?.getBoundingClientRect().width || rightPanelWidth,
    onDrag: (w) => { if (rightPanelRef.current) rightPanelRef.current.style.width = `${w}px` },
    onCommit: (w) => {
      setRightPanelWidth(w)
      saveStoredSize(RIGHT_PANEL_WIDTH_KEY, w)
    }
  })

  const resetRightPanelWidth = useCallback(() => {
    setRightPanelWidth(RIGHT_PANEL_DEFAULT)
    saveStoredSize(RIGHT_PANEL_WIDTH_KEY, RIGHT_PANEL_DEFAULT)
  }, [])

  // Only the unread badge needs data with the inbox panel closed.
  const openRuntime = useOpenRuntime()
  useEffect(() => {
    if (!filePath) return
    const api = openApi()
    const { refreshCounts, clear } = useInboxStore.getState()
    refreshCounts(api)
    // Workspace data-change push: any inbox mutation of the open file
    // (agent tools, mesh delivery, adapters, lambdas).
    const unsubscribe = api?.onWorkspaceDataChanged?.(({ scope }) => {
      if (scope === 'inbox') refreshCounts(api)
    })
    return () => {
      unsubscribe?.()
      clear()
    }
  }, [filePath, openRuntime])

  const meshEnabled = useMeshStore((s) => s.enabled)
  const showLogsPanel = useAppStore((s) => s.showLogsPanel)

  // Reserve idle time for the first agent. Fetching every settings and dock
  // panel here competes with the editor and chat in each new window.
  useEffect(() => {
    const warm = () => {
      void import('../editor/EditorPanel')
      // A phone opens on the chat; the rich-text editor loads with its first document.
      if (!isCompactWebLayout()) void import('../editor/MarkdownEditor')
      void import('../agent/overview/AgentOverview')
    }
    const ric = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    }).requestIdleCallback
    if (ric) {
      const id = ric(warm, { timeout: 3000 })
      return () => (window as unknown as { cancelIdleCallback?: (h: number) => void })
        .cancelIdleCallback?.(id)
    }
    const t = setTimeout(warm, 1000)
    return () => clearTimeout(t)
  }, [])

  // Only Windows floats the native controls over the dock's top-right corner
  // (titleBarOverlay). macOS puts its traffic lights on the map's left edge.
  const dockUnderWindowControls =
    showMeshGraph && window.adfApi?.platform === 'win32'

  return (
    <div className="h-full flex flex-col">
      {/* The fleet map brings its own top bar (nav + drag region), so the
          app titlebar would just double up. */}
      {!showMeshGraph && !(compact && showSettings) && <TitleBar />}

      {/* Unreviewed-agent banner — main content area, right below the title
          bar. Hidden in Settings and on the fleet map (both replace the main
          content area). */}
      {!showMeshGraph && !showSettings && !showHome && <AgentReviewBanner />}
      {!showMeshGraph && !showSettings && <IdentityRestoreBanner />}
      {/* W3-F: unsaved versions a quit left under a "changed elsewhere" notice. */}
      {!showMeshGraph && !isAgentWindow && <RecoveredEditsNotice />}
      {/* Remote access paused on a network not allowed: non-modal, everywhere but the fleet map (it has its own bar). */}
      {!showMeshGraph && !isAgentWindow && <NetworkNoticeBanner />}

      <div className="flex-1 flex overflow-hidden">
        {/* Settings has its own navigation; the workspace tree stays out of
            the way. The fleet map hides it too — opening a file from the tree
            leaves the map anyway, so the tree is dead weight there. */}
        {!compact && !showSettings && !showMeshGraph && !isAgentWindow && <SidebarFrame><Sidebar /></SidebarFrame>}

        {/* Everything right of the tree, status bar included: the sidebar runs
            the full window height, and the status bar starts at the same left
            edge as the titlebar's agent name. With no tree (collapsed, fleet
            map) the column is the whole width and so is the bar. */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <div ref={workspaceRef} className="flex-1 flex overflow-hidden">
            {showMeshGraph ? (
              <div className="flex-1 flex flex-col overflow-hidden bg-surface-1">
                <div className="flex-1 overflow-hidden">
                  <Suspense fallback={<ViewFallback />}>
                    <MeshGraphView />
                  </Suspense>
                </div>
                {/* Same Logs/Tasks drawer the editor gets — the status-bar
                    toggles otherwise point at a panel the map paints over */}
                {showLogsPanel && filePath && <Suspense fallback={null}><BottomPanel /></Suspense>}
              </div>
            ) : (
              <div className="flex-1 flex flex-col overflow-hidden bg-surface-1">
                <div className="flex-1 flex flex-col overflow-hidden">
                  <Suspense fallback={<ViewFallback />}>
                    {showSettings ? (
                      <SettingsPage />
                    ) : agentOnStage ? (
                      <EditorPanel />
                    ) : isAgentWindow ? (
                      <AgentWindowStatus />
                    ) : (
                      <HomeScreen />
                    )}
                  </Suspense>
                </div>
                {showLogsPanel && agentOnStage && !showSettings && <Suspense fallback={null}><BottomPanel /></Suspense>}
              </div>
            )}

            {/* Right panel — visible in both mesh and editor views. In mesh view
                the real titlebar is hidden, so the dock is the window's top-right
                element and must clear the native window-controls overlay itself. */}
            {!compact && agentOnStage && !showSettings && rightPanelCollapsed && (
              <RightDockIconBar reserveWindowControls={dockUnderWindowControls} />
            )}
            {!compact && agentOnStage && !showSettings && !rightPanelCollapsed && (
              <>
                {/* Resize handle */}
                <div
                  onMouseDown={handleMouseDown}
                  onDoubleClick={resetRightPanelWidth}
                  className="shrink-0 w-1 cursor-col-resize hover:bg-blue-300 active:bg-blue-400 transition-colors bg-transparent"
                />
                <div
                  ref={rightPanelRef}
                  style={{ width: rightPanelWidth, maxWidth: `max(${RIGHT_PANEL_MIN}px, ${RIGHT_PANEL_MAX_VW}vw)` }}
                  className="shrink-0 flex flex-col bg-[var(--adf-ui-surface)] border-l border-hairline"
                >
                  <RightDock reserveWindowControls={dockUnderWindowControls} />
                </div>
              </>
            )}
          </div>

          {meshEnabled && !compact && !showSettings && !isAgentWindow && <MeshTrafficBar />}
          {!showSettings && !compact && <StatusBar />}
        </div>
      </div>

      {compact && <CompactOverlay
        id="compact-agent-list"
        title="Agents"
        open={compactPanel === 'agents' && !showSettings && !isAgentWindow}
        onSwipeOpen={!compactPanel && !showSettings && !isAgentWindow ? openAgentList : undefined}
        swipeDismiss
        onClose={closeCompactPanel}
        keepMounted={false}
        footer={<CompactNavigation />}
      >
        {preview => <Sidebar overlay preview={preview} onNavigate={closeCompactPanel} />}
      </CompactOverlay>}
      {compact && <CompactOverlay
        id="compact-agent-details"
        title="Agent details"
        open={compactPanel === 'details' && agentOnStage && !showSettings}
        onSwipeOpen={!compactPanel && agentOnStage && !showSettings && !showMeshGraph ? openAgentOverview : undefined}
        swipeFrom="right"
        swipeDismiss
        onClose={closeCompactPanel}
      >
        {preview => <RightDock compact previewOverview={preview} />}
      </CompactOverlay>}

      {/* Outside the view switch: an off-screen agent's approval must announce
          itself on the fleet map and in Settings too, not only in the editor. */}
      {/* An agent window shows its agent's requests in its chat; the main window has the toasts. */}
      {!isAgentWindow && <ApprovalToasts />}
      <FailureNotices />
      <PasswordDialog />
      <OnDemandDialogs />
      <ComputeSetupDialog />
      <ShutdownOverlay />
    </div>
  )
}

