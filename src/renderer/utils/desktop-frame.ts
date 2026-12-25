import { DESKTOP_FRAME_SCHEME, fromDesktopFrame, type ClipboardText, type DesktopState, type OpenDesktop, type ToDesktopFrame } from '../../shared/desktop-frame'

/** A frame that has not answered by the next ping, this much later, is stalled. */
export const PING_MS = 3_000
/** A later answer to Copy is dropped: it may hold a text that came after the click. */
export const COPY_MS = 2_000

/** The desktop app's OpenDesktop: Studio's display page in a frame of its own (shared/desktop-frame.ts). */
export const openDesktopFrame: OpenDesktop = (target, stream, matchTab, onState) => {
  const origin = `${DESKTOP_FRAME_SCHEME}://d-${crypto.randomUUID()}`
  const frame = document.createElement('iframe')
  frame.src = `${origin}/`
  frame.title = 'Computer'
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  // The page's own colour scheme: with another one the browser paints an opaque background.
  frame.style.cssText = 'width:100%;height:100%;border:0;color-scheme:light'

  const post = (message: ToDesktopFrame) => frame.contentWindow?.postMessage(message, origin)
  let state: DesktopState = 'connecting'
  let answered = true
  let stalled = false
  let copy: { until: number; resolve: (copied: ClipboardText | null) => void } | null = null
  const settleCopy = (copied: ClipboardText | null) => {
    copy?.resolve(copy.until > Date.now() ? copied : null)
    copy = null
  }

  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow || e.origin !== origin) return
    const message = fromDesktopFrame(e.data)
    if (!message) return
    answered = true
    if (message.type === 'state') state = message.state
    if (message.type === 'state' || stalled) { stalled = false; onState(state) }
    if (message.type === 'ready') post({ type: 'open', port: stream.hostPort, path: stream.streamPath ?? '/websockify', matchTab })
    if (message.type === 'copied') settleCopy(message)
  }
  window.addEventListener('message', onMessage)
  const pings = setInterval(() => {
    if (!answered && !stalled) { stalled = true; onState('stalled') }
    if (stalled || (copy && copy.until <= Date.now())) settleCopy(null)
    answered = false
    post({ type: 'ping' })
  }, PING_MS)
  target.append(frame)

  return {
    setMatchTab: (on) => post({ type: 'matchTab', on }),
    paste: (text) => post({ type: 'paste', text }),
    copied: () => new Promise((resolve) => {
      settleCopy(null)
      copy = { until: Date.now() + COPY_MS, resolve }
      post({ type: 'copy' })
    }),
    focus: () => frame.focus(),
    close: () => {
      clearInterval(pings)
      settleCopy(null)
      window.removeEventListener('message', onMessage)
      frame.remove()
    },
  }
}

/**
 * How the Computer tab opens a desktop. Browser Studio sets its own
 * (src/web/main.tsx) and loads it with the first Computer tab.
 */
let load: () => Promise<OpenDesktop> = async () => openDesktopFrame
export function setDesktopOpener(next: () => Promise<OpenDesktop>): void { load = next }
export function desktopOpener(): Promise<OpenDesktop> { return load() }
