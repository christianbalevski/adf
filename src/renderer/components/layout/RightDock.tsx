import { useAppStore, selectChatInCenter, selectActiveDockPanel } from '../../stores/app.store'
import type { RightPanel } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { useInboxStore } from '../../stores/inbox.store'
import { lazy, Suspense, useLayoutEffect, useRef } from 'react'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { dockStateKey, elementAtPath, elementPath, readDockState, writeDockState, type DockScroll } from '../../stores/dock-panel-state'
import { Tooltip } from '../common/Tooltip'
import { IS_MAC } from '../../utils/platform'
import { useOpenAgentKey } from '../../utils/runtime-api'
import { ACCELERATORS, formatKey } from '../../../shared/constants/keyboard-shortcuts'

// The home screen needs the dock controls, but no panel content. The editor
// also imports AgentLoop, so warming it on idle covers both chat placements.
const AgentLoop = lazy(() => import('../agent/AgentLoop').then((m) => ({ default: m.AgentLoop })))
const AgentOverview = lazy(() => import('../agent/overview/AgentOverview').then((m) => ({ default: m.AgentOverview })))
const InboxPanel = lazy(() => import('../inbox/InboxPanel').then((m) => ({ default: m.InboxPanel })))
const AgentFiles = lazy(() => import('../agent/AgentFiles').then((m) => ({ default: m.AgentFiles })))
const AgentConfig = lazy(() => import('../agent/AgentConfig').then((m) => ({ default: m.AgentConfig })))
const AgentTimers = lazy(() => import('../agent/AgentTimers').then((m) => ({ default: m.AgentTimers })))
const IdentityPanel = lazy(() => import('../agent/IdentityPanel').then((m) => ({ default: m.IdentityPanel })))
const SkillsPanel = lazy(() => import('../agent/SkillsPanel').then((m) => ({ default: m.SkillsPanel })))

const DOCK_TABS: readonly RightPanel[] = ['overview', 'loop', 'inbox', 'files', 'agent']
/** Center placement takes Loops off the dock; every other tab stays put. */
const DOCK_TABS_CHAT_IN_CENTER: readonly RightPanel[] = ['overview', 'inbox', 'files', 'agent']

/**
 * The right-hand agent dock — tab switcher (Overview / Loops / Inbox / Files / Agent),
 * agent sub-tabs, and the active panel. All state lives in the app store so
 * the SAME dock instance semantics apply wherever it's mounted: AppShell's
 * sidebar slot in normal layout, or docked inside the fleet map's immersive
 * (full-screen) container. Panels read the open document themselves, so
 * switching agents swaps the context while the chosen tab stays put.
 *
 * With `chatPlacement: 'center'` the Loops tab moves to the center stage and
 * the dock renders without it — every other tab, and manual collapse, unchanged.
 */
export function RightDock({ reserveWindowControls = false, compact = false, previewOverview = false }: { reserveWindowControls?: boolean; compact?: boolean; previewOverview?: boolean }) {
  const storedChatInCenter = useAppStore(selectChatInCenter)
  const showMeshGraph = useAppStore(s => s.showMeshGraph)
  const chatInCenter = compact ? !showMeshGraph : storedChatInCenter
  const storedPanel = useAppStore(selectActiveDockPanel)
  const storedSetPanel = useAppStore((s) => s.setRightPanel)
  const storedSubTab = useAppStore((s) => s.agentSubTab)
  const storedSetSubTab = useAppStore((s) => s.setAgentSubTab)
  // Mobile navigation never rewrites desktop dock placement, tabs or widths.
  const compactPanel = useCompactNavigationStore(s => s.rightPanel)
  const compactSubTab = useCompactNavigationStore(s => s.agentSubTab)
  const drawerOpen = useCompactNavigationStore(s => s.panel === 'details')
  const selectedPanel = compact ? compactPanel : storedPanel
  const rightPanel = chatInCenter && selectedPanel === 'loop' ? 'overview' : selectedPanel
  const showPreview = previewOverview && rightPanel !== 'overview'
  const setRightPanel = storedSetPanel
  const agentSubTab = compact ? compactSubTab : storedSubTab
  const setAgentSubTab = storedSetSubTab
  const toggleRightPanel = useAppStore((s) => s.toggleRightPanel)
  const filePath = useDocumentStore((s) => s.filePath)
  // A panel belongs to one opened document: what is typed or shown in it never carries over to another agent.
  const openDocument = useDocumentStore((s) => s.viewGeneration)
  const agentKey = useOpenAgentKey()
  const unreadInboxCount = useInboxStore((s) => s.counts.unread)
  const contentRef = useRef<HTMLDivElement>(null)
  // Loops keeps its own scroll (it follows the tail); every other panel gets
  // its scroll position back when its tab comes back (per agent, this session).
  const panelKey = rightPanel === 'agent' ? `agent:${agentSubTab}` : rightPanel
  const scrollKey = rightPanel === 'loop' ? null : dockStateKey(filePath, panelKey, 'scroll')
  useRestoredDockScroll(contentRef, scrollKey)

  return (
    <>
      {/* Fleet map hides the real titlebar, so the native window controls
          overlay this dock's top-right corner. Squeezing the tabs left of the
          controls would overflow the narrow dock, so instead drop the whole
          tab row below a titlebar-height band (the controls sit in it) that
          lines up with the map's FleetTopBar. The band also doubles as the
          window-drag surface so the whole top row stays a continuous,
          grabbable titlebar (the OS controls stay interactive). The env var
          only exists under the overlay; the 0px fallback collapses this to
          nothing everywhere else (editor view, macOS). */}
      {reserveWindowControls && (
        <div
          aria-hidden
          className="shrink-0 border-b border-hairline"
          style={{ height: 'env(titlebar-area-height, 0px)', WebkitAppRegion: 'drag' } as React.CSSProperties}
        />
      )}
      {/* Top-level tab switcher */}
      {/* Collapse sits on the INNER edge, like the sidebar's: the chevron
          points the way the panel slides away, at the seam it slides from. */}
      <div data-dock-tabs className="flex h-9 items-center border-b border-hairline pl-1">
        {!compact && <Tooltip tip="Collapse panel" shortcut={formatKey(ACCELERATORS.togglePanel, IS_MAC)} className="flex shrink-0">
          <button
            onClick={toggleRightPanel}
            aria-label="Collapse panel"
            className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--adf-ui-text-subtle)] hover:bg-neutral-200 dark:hover:bg-neutral-700 hover:text-neutral-600 dark:hover:text-neutral-300 transition-colors shrink-0"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
        </Tooltip>}
        <div className="flex-1 flex justify-center gap-1 self-stretch">
          {(chatInCenter ? DOCK_TABS_CHAT_IN_CENTER : DOCK_TABS).map((tab) => (
            <button
              key={tab}
              onClick={() => setRightPanel(tab)}
              className={`px-2.5 text-xs font-medium whitespace-nowrap ${
                (previewOverview ? 'overview' : rightPanel) === tab
                  ? 'text-[var(--adf-ui-text)] border-b-2 border-[var(--adf-ui-text)]'
                  : 'text-[var(--adf-ui-text-muted)] border-b-2 border-transparent hover:text-[var(--adf-ui-text)]'
              }`}
            >
              {/* Always plural: main is itself a loop, and the panel shows the
                  whole set (main + any inner loops), not one stream. */}
              {tab === 'overview' ? 'Overview' : tab === 'loop' ? 'Loops' : tab === 'inbox' ? (
                <span className="flex items-center gap-1.5">
                  Inbox
                  {unreadInboxCount > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 text-[10px] font-semibold leading-none tabular-nums text-[var(--status-deprecated)] bg-[var(--status-deprecated-bg)] rounded-full">
                      {unreadInboxCount}
                    </span>
                  )}
                </span>
              ) : tab === 'files' ? 'Files' : 'Agent'}
            </button>
          ))}
        </div>
      </div>
      {/* Agent sub-tabs */}
      {!showPreview && rightPanel === 'agent' && (
        <div data-dock-subtabs className="flex border-b border-hairline bg-surface-0">
          {(['timers', 'identity', 'skills', 'config'] as const).map((sub) => (
            <button
              key={sub}
              onClick={() => setAgentSubTab(sub)}
              className={`flex-1 px-2 py-1.5 text-[11px] font-medium ${
                agentSubTab === sub
                  ? 'text-[var(--adf-ui-text)] bg-[var(--adf-ui-accent-subtle)]'
                  : 'text-[var(--adf-ui-text-subtle)] hover:text-neutral-600 dark:hover:text-neutral-300'
              }`}
            >
              {sub === 'identity' ? 'Identity' : sub === 'timers' ? 'Timers' : sub === 'skills' ? 'Skills' : 'Config'}
            </button>
          ))}
        </div>
      )}
      {/* Panel content */}
      <div
        ref={contentRef}
        className={showPreview ? 'hidden' : 'flex-1 overflow-auto min-w-0 relative'}
        onScrollCapture={(e) => {
          const root = contentRef.current
          if (!scrollKey || !root || !(e.target instanceof Element)) return
          const path = elementPath(root, e.target)
          if (path) writeDockState(scrollKey, { path, top: e.target.scrollTop } satisfies DockScroll)
        }}
      >
        <Suspense key={rightPanel} fallback={null}>
          {/* Keyed by placement as well as agent: moving the chat remounts it so
              the virtualised stream re-measures at the new panel width. */}
          {rightPanel === 'overview' && <AgentOverview key={agentKey} compact={compact} preview={previewOverview} />}
          {rightPanel === 'loop' && <AgentLoop key={`side:${openDocument}`} />}
          {rightPanel === 'inbox' && <InboxPanel key={openDocument} visible={!compact || drawerOpen} />}
          {rightPanel === 'files' && <AgentFiles key={openDocument} />}
          {rightPanel === 'agent' && agentSubTab === 'config' && <AgentConfig />}
          {rightPanel === 'agent' && agentSubTab === 'timers' && <AgentTimers key={openDocument} />}
          {rightPanel === 'agent' && agentSubTab === 'identity' && <IdentityPanel key={openDocument} />}
          {rightPanel === 'agent' && agentSubTab === 'skills' && <SkillsPanel key={openDocument} />}
        </Suspense>
      </div>
      {/* A cancelled pull must not unmount an existing form or reset its scroll. */}
      {showPreview && <div className="flex-1 overflow-hidden min-w-0 relative">
        <Suspense fallback={null}><AgentOverview key={agentKey} compact preview /></Suspense>
      </div>}
    </>
  )
}

/**
 * Put a dock panel's scroll back where it was left. The panel's content can
 * arrive a little after mount (a fetch), so this retries for a short while
 * until the remembered offset fits, and stops as soon as the user scrolls,
 * clicks or types themselves, or a section is asked for (openConfigSection).
 */
function useRestoredDockScroll(rootRef: React.RefObject<HTMLDivElement | null>, key: string | null): void {
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root || !key) return
    const saved = readDockState<DockScroll | null>(key, null)
    if (!saved || saved.top <= 0) return
    let frame = 0
    let tries = 0
    const stop = () => {
      cancelAnimationFrame(frame)
      root.removeEventListener('wheel', stop, true)
      root.removeEventListener('pointerdown', stop, true)
      root.removeEventListener('keydown', stop, true)
    }
    const apply = () => {
      if (useAppStore.getState().pendingConfigSection) { stop(); return }
      const el = elementAtPath(root, saved.path)
      const last = ++tries >= 60
      // Only once it fits (or on the last try): a clamped write would be
      // recorded as the new position.
      if (el && (last || el.scrollHeight - el.clientHeight >= saved.top - 1)) {
        el.scrollTop = saved.top
        stop()
        return
      }
      if (last) stop()
      else frame = requestAnimationFrame(apply)
    }
    root.addEventListener('wheel', stop, true)
    root.addEventListener('pointerdown', stop, true)
    root.addEventListener('keydown', stop, true)
    apply()
    return stop
  }, [rootRef, key])
}

function RightDockIconButton({
  title,
  active,
  onClick,
  children
}: {
  title: string
  active?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  // A native title never renders in this window: the label is a tooltip.
  return (
    <Tooltip tip={title} className="flex" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <button
        onClick={onClick}
        aria-label={title}
        aria-pressed={active ?? false}
        className={`w-8 h-8 flex items-center justify-center rounded-md ${
          active
            ? 'bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-text)]'
            : 'text-neutral-500 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-700'
        }`}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {children}
      </button>
    </Tooltip>
  )
}

/** Collapsed dock — one icon per tab; clicking expands straight to it. */
export function RightDockIconBar({ reserveWindowControls = false }: { reserveWindowControls?: boolean }) {
  const chatInCenter = useAppStore(selectChatInCenter)
  const rightPanel = useAppStore(selectActiveDockPanel)
  const agentSubTab = useAppStore((s) => s.agentSubTab)
  const expandRightPanelToTab = useAppStore((s) => s.expandRightPanelToTab)
  const unreadInboxCount = useInboxStore((s) => s.counts.unread)

  const isActive = (panel: string, subTab?: string) => {
    if (panel === 'agent' && subTab) return rightPanel === 'agent' && agentSubTab === subTab
    return rightPanel === panel && (panel !== 'agent' || !subTab)
  }

  return (
    <div
      className="w-10 shrink-0 bg-[var(--adf-ui-surface)] border-l border-hairline flex flex-col items-center py-2 gap-1"
      // The whole bar lives under the window-controls overlay's horizontal span
      // when it's the top-right element (fleet map open), so drop the icons
      // below the controls' height. That top padding also doubles as the
      // window-drag surface (the icon buttons opt out via no-drag), so the
      // top-right strip stays grabbable. Collapses to the normal py-2 elsewhere.
      style={reserveWindowControls ? { paddingTop: 'calc(0.5rem + env(titlebar-area-height, 0px))', WebkitAppRegion: 'drag' } as React.CSSProperties : undefined}
    >
      {/* Overview */}
      <RightDockIconButton title="Overview" active={isActive('overview')} onClick={() => expandRightPanelToTab('overview')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1" />
        </svg>
      </RightDockIconButton>

      {/* Loops — absent while the chat lives on the center stage. */}
      {!chatInCenter && (
        <RightDockIconButton title="Loops" active={isActive('loop')} onClick={() => expandRightPanelToTab('loop')}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </RightDockIconButton>
      )}

      {/* Inbox */}
      <RightDockIconButton title="Inbox" active={isActive('inbox')} onClick={() => expandRightPanelToTab('inbox')}>
        <span className="relative">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
            <path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
          </svg>
          {unreadInboxCount > 0 && (
            <span className="absolute -top-1.5 -right-1.5 inline-flex items-center justify-center min-w-[14px] h-3.5 px-0.5 text-[9px] font-semibold leading-none tabular-nums text-[var(--status-deprecated)] bg-[var(--status-deprecated-bg)] rounded-full">
              {unreadInboxCount}
            </span>
          )}
        </span>
      </RightDockIconButton>

      {/* Files */}
      <RightDockIconButton title="Files" active={isActive('files')} onClick={() => expandRightPanelToTab('files')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </svg>
      </RightDockIconButton>

      {/* Divider */}
      <div className="w-5 border-t border-hairline my-1" />

      {/* Timers */}
      <RightDockIconButton title="Timers" active={isActive('agent', 'timers')} onClick={() => expandRightPanelToTab('agent', 'timers')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      </RightDockIconButton>

      {/* Identity */}
      <RightDockIconButton title="Identity" active={isActive('agent', 'identity')} onClick={() => expandRightPanelToTab('agent', 'identity')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
      </RightDockIconButton>

      {/* Skills */}
      <RightDockIconButton title="Skills" active={isActive('agent', 'skills')} onClick={() => expandRightPanelToTab('agent', 'skills')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      </RightDockIconButton>

      {/* Config */}
      <RightDockIconButton title="Config" active={isActive('agent', 'config')} onClick={() => expandRightPanelToTab('agent', 'config')}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="4" y1="21" x2="4" y2="14" />
          <line x1="4" y1="10" x2="4" y2="3" />
          <line x1="12" y1="21" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12" y2="3" />
          <line x1="20" y1="21" x2="20" y2="16" />
          <line x1="20" y1="12" x2="20" y2="3" />
          <line x1="1" y1="14" x2="7" y2="14" />
          <line x1="9" y1="8" x2="15" y2="8" />
          <line x1="17" y1="16" x2="23" y2="16" />
        </svg>
      </RightDockIconButton>

    </div>
  )
}
