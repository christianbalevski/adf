import { lazy, Suspense, useCallback, useEffect, useState, type ComponentProps } from 'react'
import { useAppStore } from '../../stores/app.store'
import type { BrowserTabMeta } from '../../stores/editor-tabs.store'
import type { BrowserSessionInfo, ContainerPhaseEvent } from '../../../shared/types/compute.types'
import { openApi, useOpenRuntime } from '../../utils/runtime-api'
import { desktopOpener } from '../../utils/desktop-opener'
import DesktopView from './DesktopView'

const Desktop = lazy(async () => {
  const open = await desktopOpener()
  return { default: (props: Omit<ComponentProps<typeof DesktopView>, 'open'>) => <DesktopView open={open} {...props} /> }
})

interface Props {
  meta: BrowserTabMeta
  /** Bump to reload the viewer (wired to the tab-strip reload button). */
  reloadNonce?: number
}

/** What the tab knows of its container when it opens; a restored tab has no container name yet (useAdfFile). */
function sessionOf({ containerName, hostPort, streamPath, phase, detail }: BrowserTabMeta): BrowserSessionInfo {
  return { containerName, hostPort, streamPath, phase: phase ?? (hostPort != null ? 'ready' : 'absent'), detail }
}

/**
 * Live view of an agent's container desktop (the Computer tab, drawn by
 * DesktopView). The user watches and interacts with the same X display (:99)
 * the agent's automation drives — Openbox/tint2 desktop, managed Chromium,
 * and whatever else the agent launches.
 *
 * The display mounts only once the container is ready and its port is known.
 * Until then the tab explains the container's phase (provisioning, stopped,
 * failed) and follows live phase events, so a rebuild started in Settings or
 * an agent start turns into the desktop without reopening the tab.
 */
export function BrowserViewer({ meta, reloadNonce }: Props) {
  const [state, setState] = useState(() => sessionOf(meta))

  // Re-query the port when the container becomes ready: the phase event does
  // not carry it, and the browser stack bring-up is awaited by the query.
  const query = useCallback(() => openApi()?.getBrowserSessionInfo({ agentName: meta.agentName, agentId: meta.agentId }).catch(() => null), [meta.agentName, meta.agentId])
  const fetchPort = useCallback(async () => {
    // A failed query leaves the placeholder up, with Check again.
    const info = await query()
    if (info) setState(info)
  }, [query])
  // The display does not answer: its port may be another by now (a relay to a
  // remote runtime closes when idle). No port leaves the display retrying.
  const findPort = useCallback(async () => {
    const info = await query()
    if (info?.hostPort != null) setState(info)
  }, [query])

  useEffect(() => {
    setState(sessionOf(meta))
    if (meta.phase === 'ready' && meta.hostPort == null) void fetchPort()
  }, [meta.phase, meta.detail, meta.hostPort, meta.streamPath, meta.containerName, fetchPort])

  const runtime = useOpenRuntime()
  useEffect(() => {
    if (!openApi()?.onContainerPhase) return
    return openApi().onContainerPhase((event: ContainerPhaseEvent) => {
      if (event.containerName !== state.containerName) return
      if (event.phase === 'ready') {
        setState((s) => ({ ...s, phase: 'ready', detail: undefined }))
        void fetchPort()
      } else {
        setState((s) => ({ ...s, phase: event.phase, detail: event.detail, hostPort: null }))
      }
    })
  }, [state.containerName, fetchPort, runtime])

  if (state.phase === 'ready' && state.hostPort != null) {
    const { containerName, hostPort, streamPath } = state
    return (
      <Suspense fallback={null}>
        <Desktop {...{ containerName, hostPort, streamPath, reloadNonce }} onUnreachable={findPort} />
      </Suspense>
    )
  }
  return <PhasePlaceholder agentName={meta.agentName} state={state} onRetry={fetchPort} />
}

function PhasePlaceholder({ agentName, state, onRetry }: { agentName: string; state: BrowserSessionInfo; onRetry: () => void }) {
  const openSettingsAt = useAppStore((s) => s.openSettingsAt)
  const { phase, detail } = state
  const busy = phase === 'provisioning' || phase === 'starting'
  const failed = phase === 'failed'

  const title = failed
    ? `${agentName}'s computer could not be set up`
    : phase === 'provisioning'
      ? `Setting up ${agentName}'s computer`
      : phase === 'starting'
        ? `Starting ${agentName}'s computer`
        : phase === 'stopped'
          ? `${agentName}'s computer is stopped`
          : phase === 'ready'
            ? `${agentName}'s display is not up yet`
            : `${agentName} has no computer yet`

  const body = failed
    ? 'Nothing is left of the container. Rebuild it from Settings › Compute; the error is shown there too.'
    : phase === 'provisioning'
      ? `${detail ?? 'Installing packages'}. This takes a minute or two on first setup; the desktop appears here when it is ready.`
      : phase === 'starting'
        ? 'The container is starting; the desktop appears here in a few seconds.'
        : phase === 'stopped'
          ? detail ?? 'Check again to start the computer while the agent is running.'
          : phase === 'ready'
            ? detail ?? 'The container is running but its display did not answer yet.'
            : 'Start the agent and check again to create its computer.'

  return (
    <div className="flex h-full w-full items-center justify-center bg-[var(--adf-ui-canvas)] p-6">
      <div className="max-w-md text-center">
        <div className={`mx-auto mb-4 flex size-10 items-center justify-center rounded-full ${failed ? 'bg-[var(--adf-ui-danger-subtle)] text-[var(--adf-ui-danger)]' : 'bg-[var(--adf-ui-surface)] text-[var(--adf-ui-text-muted)]'} ${busy ? 'animate-pulse' : ''}`}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4.5 7.7 7.5 4.2 7.5-4.2M12 12v9"/></svg>
        </div>
        <h3 className="text-sm font-semibold text-[var(--adf-ui-text)]">{title}</h3>
        <p className="mt-2 text-[12px] text-[var(--adf-ui-text-muted)]">{body}</p>
        {failed && detail && (
          <p className="mt-3 rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-danger-subtle)] p-3 text-left font-mono text-[10px] text-[var(--adf-ui-text)] break-words">{detail}</p>
        )}
        <div className="mt-4 flex justify-center gap-2">
          {(failed || phase === 'stopped') && (
            <button
              className="rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-accent)] px-3 py-1.5 text-[11px] font-medium text-[var(--adf-ui-on-accent)] hover:bg-[var(--adf-ui-accent-hover)]"
              onClick={() => openSettingsAt('compute')}
            >
              Open Settings › Compute
            </button>
          )}
          {!busy && (
            <button
              className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] px-3 py-1.5 text-[11px] text-[var(--adf-ui-text)] hover:bg-[var(--adf-ui-surface-hover)]"
              onClick={onRetry}
            >
              Check again
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
