import RFB from '@novnc/novnc'
import { limitClipboard, type DesktopClient, type DesktopState } from '../shared/desktop-frame'

/**
 * noVNC's client, drawing a container's VNC stream into `target`: in the
 * desktop app's frame (viewer.ts), in the page itself in browser Studio
 * (src/web/main.tsx).
 *
 * The screen size belongs to the agent: by default the picture is scaled, so
 * dragging the panel only zooms it and the agent's coordinates stay put (it
 * sets the size itself with `xrandr --fb WxH`). "Match tab size" has
 * Xtigervnc resize the desktop to fill the tab, for when the user takes the
 * desktop over.
 *
 * `bestQuality`: noVNC's default JPEG quality smears text, and saves nothing
 * on a loopback stream.
 */
export function connectDesktop(target: HTMLElement, url: string, { matchTab, bestQuality = false }: { matchTab: boolean; bestQuality?: boolean }, onState: (state: DesktopState) => void): DesktopClient {
  const rfb = new RFB(target, url, { wsProtocols: ['binary'] })
  rfb.background = 'transparent'
  if (bestQuality) { rfb.qualityLevel = 9; rfb.compressionLevel = 0 }
  const setMatchTab = (on: boolean) => {
    rfb.scaleViewport = !on
    rfb.resizeSession = on
  }
  setMatchTab(matchTab)

  let copied = limitClipboard('')
  // noVNC logs an error when a disconnected client is told to disconnect.
  let dead = false
  const onConnect = () => onState('connected')
  const onDisconnect = () => { dead = true; onState('disconnected') }
  rfb.addEventListener('clipboard', (e) => { copied = limitClipboard((e as CustomEvent<{ text: string }>).detail.text) })
  rfb.addEventListener('connect', onConnect)
  rfb.addEventListener('disconnect', onDisconnect)
  return {
    setMatchTab,
    paste: (text) => rfb.clipboardPasteFrom(limitClipboard(text).text),
    copied: async () => copied,
    focus: () => rfb.focus(),
    close: () => {
      rfb.removeEventListener('connect', onConnect)
      rfb.removeEventListener('disconnect', onDisconnect)
      if (!dead) rfb.disconnect()
    },
  }
}
