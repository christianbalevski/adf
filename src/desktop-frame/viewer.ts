// The page of the Computer tab's frame (shared/desktop-frame.ts): one desktop,
// told what to do by the Studio page around it.
import { connectDesktop } from './client'
import type { DesktopClient } from '../shared/desktop-frame'
import type { FromDesktopFrame, ToDesktopFrame } from '../shared/desktop-frame'

// Only Studio's page can hold this one (frame-ancestors, main/desktop-frame.ts).
const say = (message: FromDesktopFrame) => window.parent.postMessage(message, '*')
// A page from a file sends as 'null'.
const studio = location.ancestorOrigins[0] === 'file://' ? 'null' : location.ancestorOrigins[0]
let desktop: DesktopClient | null = null

window.addEventListener('message', (e: MessageEvent<ToDesktopFrame>) => {
  if (e.source !== window.parent || e.origin !== studio) return
  const m = e.data
  switch (m.type) {
    case 'open':
      desktop ??= connectDesktop(document.getElementById('screen')!, `ws://127.0.0.1:${m.port}${m.path}`, { matchTab: m.matchTab, bestQuality: true },
        (state) => { if (state === 'connected' || state === 'disconnected') say({ type: 'state', state }) })
      break
    case 'matchTab': desktop?.setMatchTab(m.on); break
    case 'paste': desktop?.paste(m.text); break
    case 'copy': void desktop?.copied().then((copied) => say({ type: 'copied', ...copied })); break
    case 'ping': say({ type: 'pong' }); break
  }
})
// The tab focuses the frame; the keys belong to the desktop.
window.addEventListener('focus', () => desktop?.focus())
say({ type: 'ready' })
