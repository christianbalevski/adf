// The page of the Computer tab's frame (shared/desktop-frame.ts): one desktop,
// told what to do by the Studio page around it.
import { logError } from './quiet'
import { connectDesktop } from './client'
import type { DesktopClient, FromDesktopFrame, ToDesktopFrame } from '../shared/desktop-frame'

// Only Studio's page can hold this one (frame-ancestors, main/desktop-frame.ts).
const say = (message: FromDesktopFrame) => window.parent.postMessage(message, '*')
// A page from a file sends as 'null'.
const studio = location.ancestorOrigins[0] === 'file://' ? 'null' : location.ancestorOrigins[0]
let desktop: DesktopClient | null = null
/** Answers no ping then: the tab says that the display stopped responding, and offers Reload. */
let failed = false

window.addEventListener('message', (e: MessageEvent<ToDesktopFrame>) => {
  if (e.source !== window.parent || e.origin !== studio) return
  const m = e.data
  switch (m.type) {
    case 'open':
      try {
        desktop ??= connectDesktop(document.getElementById('screen')!, `ws://127.0.0.1:${m.port}${m.path}`, { matchTab: m.matchTab, bestQuality: true },
          (state) => { if (state === 'connected' || state === 'disconnected') say({ type: 'state', state }) })
      } catch (err) {
        failed = true
        logError(`The desktop did not open: ${String(err)}`)
      }
      break
    case 'matchTab': desktop?.setMatchTab(m.on); break
    case 'paste': desktop?.paste(m.text); break
    case 'copy': void desktop?.copied().then((copied) => { if (copied) say({ type: 'copied', ...copied }) }); break
    case 'ping': if (!failed) say({ type: 'pong' }); break
  }
})
// The tab focuses the frame; the keys belong to the desktop.
window.addEventListener('focus', () => desktop?.focus())
say({ type: 'ready' })
