import { useCallback, useEffect, useRef, useState } from 'react'
import { useDocumentStore } from '../../stores/document.store'
import { useAgentStore } from '../../stores/agent.store'
import { useAppStore, SIDEBAR_MAX_VW } from '../../stores/app.store'
import { SIDEBAR_WIDTH_VAR } from './SidebarFrame'
import { startForegroundAgent } from '../../utils/start-agent'
import { ApprovalsMenu } from './ApprovalsMenu'
import { Button } from '../ui'
import { Wordmark } from '../common/Wordmark'
import { OrbitalAvatar } from '../orbital/OrbitalAvatar'
import { useOpenAgentOrbitalSeed } from '../orbital/useOrbitalSeed'
import { getLiveStep } from '../../utils/loop-activity'
import { agentWindowsAvailable, isAgentWindow, openAgentWindow } from '../../utils/window-kind'
import { Tooltip } from '../common/Tooltip'
import { reportFailure, agentNameOf } from '../../stores/failure-notices.store'
import { ACCELERATORS, formatKey } from '../../../shared/constants/keyboard-shortcuts'
import { IS_MAC } from '../../utils/platform'
import { openApi } from '../../utils/runtime-api'
import { useRuntime } from '../../stores/runtimes.store'
import { RemoteIcon } from '../common/RemoteMark'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import { AgentsButton, AlertsButton } from './CompactNavigation'
import { ContextMenu } from '../common/ContextMenu'

/** An icon-only nav control: its label shows as a tooltip (a native title never renders here). */
function NavButton({
  title,
  shortcut,
  active,
  onClick,
  children
}: {
  title: string
  shortcut?: string
  active?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <Tooltip tip={title} shortcut={shortcut} className="flex">
      <button
        onClick={onClick}
        aria-label={title}
        aria-current={active ? 'page' : undefined}
        className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors ${
          active
            ? 'bg-[var(--adf-ui-accent-subtle)] text-[var(--adf-ui-text)]'
            : 'text-[var(--adf-ui-text-muted)] hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--adf-ui-text)]'
        }`}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {children}
      </button>
    </Tooltip>
  )
}

/**
 * The open agent as a nav item: its avatar, lit while its views are on
 * screen. From Home, Settings or the fleet map it returns to the agent.
 * Renders null while no agent is open.
 */
export function OpenAgentNavButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const filePath = useDocumentStore((s) => s.filePath)
  const config = useAgentStore((s) => s.config)
  const agentState = useAgentStore((s) => s.state)
  const orbitalSeed = useOpenAgentOrbitalSeed()
  if (!filePath || !config) return null
  const name = agentNameOf(filePath)
  return (
    <NavButton title={name} active={active} onClick={onClick}>
      <OrbitalAvatar seed={orbitalSeed} icon={config.icon} iconSeed={config.id} size={16} emojiSize={14} animated={agentState === 'active'} />
    </NavButton>
  )
}

/** Fast calls would flicker the line; each reason stays up at least this long. */
const LIVE_STEP_HOLD_MS = 1500

/**
 * `value`, but a shown value stays up for at least `ms` before the next one
 * replaces it. Clearing to null is immediate, so going idle never lags.
 */
function useMinHold(value: string | null, ms: number): string | null {
  const [shown, setShown] = useState(value)
  const shownAt = useRef(0)
  useEffect(() => {
    if (value === shown) return
    const show = () => { setShown(value); shownAt.current = Date.now() }
    const wait = value === null || shown === null ? 0 : shownAt.current + ms - Date.now()
    if (wait <= 0) { show(); return }
    const t = setTimeout(show, wait)
    return () => clearTimeout(t)
  }, [value, shown, ms])
  return shown
}

/**
 * The open agent's identity cluster — icon, name, dirty dot, state dot, and
 * what the main loop is doing: the latest call's `_reason` while active, the
 * agent's own status text once it settles. Shared between the app titlebar
 * and the fleet map's top bar so "which agent is open?" reads identically
 * everywhere.
 * Renders null while no file/config is open. `onActivate` makes the whole
 * cluster a click target (the map uses it to fly to the agent's tile).
 * `avatar={false}` drops the avatar where an OpenAgentNavButton already
 * shows it beside the name (the map's top bar).
 */
export function AgentTitleCluster({ onActivate, avatar = true }: { onActivate?: () => void; avatar?: boolean }) {
  const filePath = useDocumentStore((s) => s.filePath)
  const isDirty = useDocumentStore((s) => s.isDirty)
  const config = useAgentStore((s) => s.config)
  const agentState = useAgentStore((s) => s.state)
  const statusText = useAgentStore((s) => s.statusText)
  const orbitalSeed = useOpenAgentOrbitalSeed()
  // The open agent's server: another computer's gets the remote icon after the name (an agent window's too).
  const runtime = useRuntime(useDocumentStore((s) => s.runtimeId))
  const remoteTip = runtime?.kind === 'remote' ? `On ${runtime.name}` : null
  // In-flight start for this file — the store still says 'off' until it returns.
  const starting = useAppStore((s) => (filePath ? s.startingFilePaths.has(filePath) : false))

  // Main loop only: inner loops run their own errands and never speak here.
  const liveText = useAgentStore((s) => getLiveStep(s.log)?.text ?? null)
  const liveRunning = useAgentStore((s) => getLiveStep(s.log)?.running ?? false)
  const active = agentState === 'active'
  const heldText = useMinHold(active ? liveText : null, LIVE_STEP_HOLD_MS)

  const stateColors: Record<string, { color: string; ring?: boolean; pulse?: boolean }> = {
    active: { color: 'bg-yellow-400', pulse: true },
    idle: { color: 'bg-green-400' },
    hibernate: { color: 'bg-purple-500' },
    suspended: { color: 'border-red-400', ring: true },
    error: { color: 'bg-red-400' },
    off: { color: 'bg-neutral-400' }
  }
  const dotConfig = stateColors[agentState] ?? stateColors.off

  if (!filePath || !config) return null

  return (
    <div
      className={`pointer-events-auto flex items-center justify-center gap-1.5 min-w-0 max-w-full text-xs ${onActivate ? 'cursor-pointer' : ''}`}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      onClick={onActivate}
    >
      {avatar && <OrbitalAvatar seed={orbitalSeed} icon={config.icon} iconSeed={config.id} size={16} emojiSize={14} animated={agentState === 'active'} title={config.description || undefined} />}
      <span
        className="shrink-0 max-w-56 font-medium text-neutral-700 dark:text-neutral-200 truncate"
        title={config.description || agentNameOf(filePath)}
      >
        {agentNameOf(filePath)}{isDirty ? ' •' : ''}
      </span>
      {remoteTip && (
        <Tooltip tip={remoteTip} className="flex shrink-0 text-[var(--adf-ui-text-subtle)]">
          <span role="img" aria-label={remoteTip} tabIndex={0} data-title-remote="" className="flex rounded outline-none focus-visible:ring-1 focus-visible:ring-[var(--adf-ui-focus)]">
            <RemoteIcon size={11} />
          </span>
        </Tooltip>
      )}
      <span className="shrink-0 flex items-center">
        {starting ? (
          <span className="relative w-2 h-2" title="Starting…">
            <span className="absolute inset-[-1px] rounded-full border border-yellow-400 border-t-transparent animate-spin" />
          </span>
        ) : dotConfig.ring ? (
          <span className={`w-2 h-2 rounded-full border-[1.5px] ${dotConfig.color}`} title={agentState} />
        ) : dotConfig.pulse ? (
          <span className="relative w-2 h-2" title={agentState}>
            <span className={`absolute inset-0 rounded-full ${dotConfig.color} animate-ping opacity-75`} />
            <span className={`relative block w-2 h-2 rounded-full ${dotConfig.color}`} />
          </span>
        ) : (
          <span className={`w-2 h-2 rounded-full ${dotConfig.color}`} title={agentState} />
        )}
      </span>
      {starting ? (
        <span
          className="min-w-0 flex-1 text-neutral-500 dark:text-neutral-400 truncate"
          title="Attaching the running agent — rebuilding its runtime if the previous one errored"
        >
          <span className="inline-block max-w-full truncate align-bottom adf-shimmer-text adf-shimmer-text--activity">
            Starting&hellip;
          </span>
        </span>
      ) : active ? (
        <span
          className="min-w-0 flex-1 text-neutral-500 dark:text-neutral-400 truncate"
          title={heldText ?? undefined}
        >
          {/* While a call runs, its reason shimmers; between calls the last one stays, dimmed. */}
          <span className={heldText === liveText && !liveRunning
            ? 'inline-block max-w-full truncate align-bottom text-[var(--adf-ui-text-subtle)]'
            : 'inline-block max-w-full truncate align-bottom adf-shimmer-text adf-shimmer-text--activity'}>
            {heldText ?? 'Thinking\u2026'}
          </span>
        </span>
      ) : statusText ? (
        <span
          className="min-w-0 flex-1 text-neutral-500 dark:text-neutral-400 truncate"
          title={statusText}
        >
          {statusText}
        </span>
      ) : null}
    </div>
  )
}

export function TitleBar() {
  const compact = useCompactWebLayout()
  const [actions, setActions] = useState<{ x: number; y: number } | null>(null)
  const dirty = useDocumentStore(s => compact && s.isDirty)
  const detailsOpen = useCompactNavigationStore(s => s.panel === 'details')
  const filePath = useDocumentStore((s) => s.filePath)
  const showSettings = useAppStore((s) => s.showSettings)
  const setShowSettings = useAppStore((s) => s.setShowSettings)
  const showMeshGraph = useAppStore((s) => s.showMeshGraph)
  const setShowMeshGraph = useAppStore((s) => s.setShowMeshGraph)
  const showHome = useAppStore((s) => s.showHome)
  const setShowHome = useAppStore((s) => s.setShowHome)
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed)
  const agentState = useAgentStore((s) => s.state)
  const config = useAgentStore((s) => s.config)
  const setState = useAgentStore((s) => s.setState)
  const addLogEntry = useAgentStore((s) => s.addLogEntry)
  const [localStarting, setStarting] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  // Starts driven from elsewhere (openFile's foreground re-attach, the sidebar
  // toggle) also belong on this button — otherwise a multi-second executor
  // rebuild shows a plain "Start", i.e. the agent looks like it turned off.
  const startingElsewhere = useAppStore((s) => (filePath ? s.startingFilePaths.has(filePath) : false))
  const starting = localStarting || startingElsewhere

  const isMac = window.adfApi?.platform === 'darwin'
  // Continues the pane below it: Settings' nav is a fixed w-60, the agent
  // sidebar is whatever the user dragged it to. The variable is SidebarFrame's,
  // so this pane tracks a drag without subscribing to anything.
  // An agent window (agent-windows.md) has no sidebar and no app navigation.
  const leftPaneWidth = compact || isAgentWindow ? null : showSettings ? 240 : sidebarCollapsed ? null : `var(${SIDEBAR_WIDTH_VAR}, 240px)`

  useEffect(() => {
    let mounted = true
    let receivedEvent = false
    const unsubscribe = window.adfApi?.onFullscreenChanged?.((fullscreen) => {
      receivedEvent = true
      setIsFullscreen(fullscreen)
    })
    window.adfApi?.getFullscreenState?.().then((fullscreen) => {
      if (mounted && !receivedEvent) setIsFullscreen(fullscreen)
    })
    return () => {
      mounted = false
      unsubscribe?.()
    }
  }, [])

  // Home only navigates: the open agent stays open (Close Agent closes it).
  const handleHome = useCallback(() => setShowHome(true), [setShowHome])
  const handleStart = useCallback(async () => {
    setStarting(true)
    try {
      await startForegroundAgent()
    } finally {
      setStarting(false)
    }
  }, [])

  // Off: end the turn at once (no new tool starts), kill the agent's host
  // shells and unload it. The composer's Stop only ends the turn.
  const [stopping, setStopping] = useState(false)
  const handleOff = useCallback(async () => {
    const stoppingPath = filePath
    setStopping(true)
    try {
      await openApi()?.stopAgent()
    } catch (err) {
      // The agent still runs: say so, and leave the state as it is.
      reportFailure(`${stoppingPath ? agentNameOf(stoppingPath) : 'The agent'} did not turn off`, err)
      return
    } finally {
      setStopping(false)
    }
    setState('off')
    addLogEntry({
      id: `system-${Date.now()}`,
      type: 'system',
      content: 'Agent off',
      timestamp: Date.now()
    })
  }, [addLogEntry, setState, filePath, config])

  if (compact) {
    const hasAgent = filePath && config && !showHome
    const details = () => useCompactNavigationStore.setState({ panel: 'details', rightPanel: 'overview' })
    return <header data-phone-header>
      <AgentsButton />
      {hasAgent ? <button className="phone-identity" type="button" aria-haspopup="dialog" aria-controls="compact-agent-details"
        aria-expanded={detailsOpen} onClick={details} aria-label={`Agent details, ${agentNameOf(filePath)}`}>
        <span><strong>{agentNameOf(filePath)}{dirty ? ' •' : ''}</strong><span aria-hidden>⌄</span></span>
        <small data-state={agentState}>{starting ? 'Starting…' : stopping ? 'Stopping…' : agentState === 'active' ? 'Working' : agentState}</small>
      </button> : <div className="phone-wordmark"><Wordmark height={21} /> Studio</div>}
      <AlertsButton />
      {hasAgent && <>
        <button type="button" className="phone-icon" aria-label="Agent actions" aria-haspopup="menu" aria-expanded={!!actions}
          onClick={event => setActions({ x: event.clientX, y: event.clientY })}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" />
          </svg>
        </button>
        <ContextMenu label={agentNameOf(filePath)} position={actions} onClose={() => setActions(null)}
          items={[
            { label: 'Agent details', onSelect: details },
            agentState === 'off' ? { label: 'Start agent', disabled: starting, onSelect: handleStart }
              : { label: 'Turn off agent', disabled: stopping, danger: true, onSelect: handleOff },
          ]} />
      </>}
    </header>
  }

  return (
    <div
      className="relative h-10 shrink-0 flex items-center select-none"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <div
        className={`h-full flex items-center shrink-0 ${
          leftPaneWidth
            ? 'bg-surface-2 border-r border-hairline'
            : 'bg-[var(--adf-ui-canvas)] border-b border-hairline'
        }`}
        style={leftPaneWidth ? { width: leftPaneWidth, maxWidth: showSettings ? undefined : `${SIDEBAR_MAX_VW}vw` } : undefined}
      >
        <div
          className={!isFullscreen && isMac ? 'w-20 shrink-0' : 'shrink-0'}
          style={
            isFullscreen
              ? { width: 12 }
              : isMac
                ? undefined
                : { width: 'calc(12px + env(titlebar-area-x, 0px))' }
          }
        />

        {!compact && !isAgentWindow && <nav
          className="flex items-center gap-0.5 shrink-0"
          aria-label="Application navigation"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <NavButton
            title="Home"
            shortcut={formatKey(ACCELERATORS.home, IS_MAC)}
            active={!showSettings && !showMeshGraph && (showHome || !filePath)}
            onClick={handleHome}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              <polyline points="9 22 9 12 15 12 15 22" />
            </svg>
          </NavButton>
          <NavButton
            title="Mesh"
            shortcut={formatKey(ACCELERATORS.fleetMap, IS_MAC)}
            active={showMeshGraph}
            onClick={() => { setShowSettings(false); setShowMeshGraph(true) }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l8.66 5v10L12 22l-8.66-5V7z" />
            </svg>
          </NavButton>
          <NavButton
            title="Settings"
            shortcut={formatKey(ACCELERATORS.settings, IS_MAC)}
            active={showSettings}
            onClick={() => { setShowMeshGraph(false); setShowSettings(true) }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </NavButton>
          {/* Global notifications — app-level surface, so it lives with the
              app-global nav cluster, not the per-agent controls. */}
          <ApprovalsMenu align="left" />
          {sidebarCollapsed && filePath && config && !showHome && (
            <span aria-hidden className="ml-1 h-3.5 border-l border-hairline" />
          )}
        </nav>}
        {/* An agent window has no app nav, but other agents can still be waiting on you. */}
        {isAgentWindow && <ApprovalsMenu align="left" />}
      </div>

      <div className="h-full flex-1 min-w-0 bg-[var(--adf-ui-canvas)] border-b border-hairline text-[var(--adf-ui-text-muted)] flex items-center">

      {/* An open agent's line changes every call, so it starts at the left
          edge (a centred cluster would shift the name each time); the static
          wordmark stays centred. */}
      <div className={`flex-1 min-w-0 px-3 flex items-center ${filePath && config && !showHome ? 'justify-start' : 'justify-center'} pointer-events-none`}>
        {filePath && config && !showHome ? (
          <AgentTitleCluster />
        ) : (
          <span className="flex items-center gap-2">
            <Wordmark height={22} />
            <span aria-hidden className="h-3.5 border-l border-hairline" />
            <span aria-hidden className="text-xs text-neutral-500 dark:text-neutral-400">Studio</span>
          </span>
        )}
      </div>

      <div
        className="flex items-center justify-end gap-1 shrink-0"
        style={{
          WebkitAppRegion: 'no-drag',
          paddingRight: isFullscreen || isMac
            ? 8
            : 'calc(8px + max(0px, 100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw)))'
        } as React.CSSProperties}
      >
        {!compact && filePath && config && !showHome && agentWindowsAvailable && (
          <Tooltip tip="Open in new window" className="flex">
            <button
              onClick={() => openAgentWindow({ filePath, agentId: config.id ?? null, name: agentNameOf(filePath), runtimeId: useDocumentStore.getState().runtimeId })}
              aria-label="Open in new window"
              className="w-7 h-7 flex items-center justify-center rounded-md transition-colors text-[var(--adf-ui-text-muted)] hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--adf-ui-text)]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 3h6v6" />
                <path d="M10 14 21 3" />
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              </svg>
            </button>
          </Tooltip>
        )}
        {filePath && config && !showHome && (
          agentState === 'off' ? (
            <Button
              onClick={handleStart}
              loading={starting}
              size="compact"
              variant="primary"
              className="text-[11px]"
            >
              {starting ? (
                <>
                  <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                  Starting
                </>
              ) : (
                <>
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                    <polygon points="6,4 20,12 6,20" />
                  </svg>
                  Start
                </>
              )}
            </Button>
          ) : (
            <Tooltip tip="Turn the agent off" className="flex">
              <Button
                onClick={handleOff}
                loading={stopping}
                size="compact"
                variant="danger"
                className="text-[11px]"
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 3v9" />
                  <path d="M6.3 6.3a8 8 0 1 0 11.4 0" />
                </svg>
                Off
              </Button>
            </Tooltip>
          )
        )}

      </div>
      </div>
    </div>
  )
}
