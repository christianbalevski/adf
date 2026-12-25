import { useCallback, useRef, useState } from 'react'
import { useAppStore } from '../../stores/app.store'
import type { DesktopState, DesktopStream, OpenDesktop } from '../../../shared/desktop-frame'
import { useDesktopClipboard } from './DesktopClipboard'

interface Props extends DesktopStream {
  open: OpenDesktop
  /** Bump to reconnect (the tab's reload button). */
  reloadNonce?: number
  /** Asked when a connection does not come up: the stream may have moved. */
  onUnreachable: () => Promise<void>
}

/**
 * The Computer tab's display. A dropped stream reconnects after 2 s, later
 * every 10 s, so a restarted display stack reattaches by itself.
 *
 * One desktop client per target div: the div is keyed by attempt, reload and
 * stream, so each connection mounts a fresh div, and its ref callback owns
 * the client until the div unmounts.
 */
export default function DesktopView({ open, containerName, hostPort, streamPath, reloadNonce, onUnreachable }: Props) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<DesktopState>('connecting')
  const { connect: connectClipboard, panel } = useDesktopClipboard()
  const failures = useRef(0)
  /** The next connection takes the keyboard: the last one had it, or the user asked for this one. */
  const takeFocus = useRef(false)
  const reloads = useRef(reloadNonce)

  const attach = useCallback(
    (target: HTMLDivElement) => {
      setState('connecting')
      if (reloads.current !== reloadNonce) { reloads.current = reloadNonce; takeFocus.current = true }
      let reached = false
      let closed = false
      let retry: ReturnType<typeof setTimeout> | undefined
      let disconnectClipboard: (() => void) | undefined

      const again = async () => {
        if (!reached) await onUnreachable()
        if (!closed) setAttempt((n) => n + 1)
      }
      const client = open(target, { containerName, hostPort, streamPath }, useAppStore.getState().computerMatchTab, (next) => {
        setState(next)
        disconnectClipboard?.()
        disconnectClipboard = next === 'connected' ? connectClipboard(client) : undefined
        if (next === 'connected' && !reached) {
          reached = true
          failures.current = 0
          const focus = takeFocus.current
          takeFocus.current = false
          // Not from a field the user went on to type in.
          if (focus && !document.activeElement?.matches('input, textarea, [contenteditable="true"]')) client.focus()
        }
        if (next === 'disconnected') retry = setTimeout(() => void again(), 2000 * Math.min(++failures.current, 5))
      })
      // noVNC in the page itself (browser Studio) takes its canvas away when it disconnects, and the focus with it.
      target.addEventListener('focusin', () => { takeFocus.current = true })
      target.addEventListener('focusout', (e) => { if (e.relatedTarget) takeFocus.current = false })
      const unsubscribe = useAppStore.subscribe((s, prev) => {
        if (s.computerMatchTab !== prev.computerMatchTab) client.setMatchTab(s.computerMatchTab)
      })
      return () => {
        closed = true
        if (target.contains(document.activeElement)) takeFocus.current = true
        clearTimeout(retry)
        unsubscribe()
        disconnectClipboard?.()
        client.close()
      }
    },
    [open, containerName, hostPort, streamPath, reloadNonce, onUnreachable, connectClipboard],
  )

  return (
    <div data-agent-desktop className="relative h-full w-full bg-[var(--adf-ui-canvas)]">
      <div key={[attempt, reloadNonce, containerName, hostPort, streamPath].join()} ref={attach} className="h-full w-full" />
      {(state === 'connecting' || state === 'disconnected') && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[12px] text-[var(--adf-ui-text-muted)]">
          Connecting to the display…
        </div>
      )}
      {state === 'stalled' && (
        <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[var(--adf-ui-canvas)] text-[12px] text-[var(--adf-ui-text-muted)]">
          The display has stopped responding.
          <button
            className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] px-3 py-1.5 text-[11px] text-[var(--adf-ui-text)] hover:bg-[var(--adf-ui-surface-hover)]"
            onClick={() => { takeFocus.current = true; setAttempt((n) => n + 1) }}
          >
            Reload
          </button>
        </div>
      )}
      {panel}
    </div>
  )
}
