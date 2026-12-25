/**
 * The Computer tab's display in the desktop app: a page of Studio's own
 * (src/desktop-frame), shown in a frame on its own scheme. What an agent's
 * container sends is decoded there, in a process without Studio's page or its
 * API, so a display that hangs or crashes takes only its frame with it.
 *
 * Each frame gets its own random host, which gives it its own process: one
 * agent's display cannot hang another's.
 *
 *   renderer/utils/desktop-frame.ts   the tab's side
 *   desktop-frame/viewer.ts           the frame's side
 *   main/desktop-frame.ts             serves the page
 */

export const DESKTOP_FRAME_SCHEME = 'adf-desktop'

/** Where a container's VNC stream is (BrowserSessionInfo). */
export interface DesktopStream { containerName: string; hostPort: number; streamPath?: string }

/** `stalled`: the frame does not answer. It goes back to the state before if it answers again. */
export type DesktopState = 'connecting' | 'connected' | 'disconnected' | 'stalled'

/** One connection to a desktop: after `disconnected` the tab opens another. */
export interface DesktopClient {
  /** On: the desktop takes the tab's size. Off: the picture is scaled to it. */
  setMatchTab(on: boolean): void
  /** To the desktop's clipboard. */
  paste(text: string): void
  /** What was last copied in the desktop; null when it does not answer in time. */
  copied(): Promise<ClipboardText | null>
  focus(): void
  close(): void
}
export type OpenDesktop = (target: HTMLElement, stream: DesktopStream, matchTab: boolean, onState: (state: DesktopState) => void) => DesktopClient

export type ToDesktopFrame =
  | { type: 'open'; port: number; path: string; matchTab: boolean }
  | { type: 'matchTab'; on: boolean }
  | { type: 'paste'; text: string }
  | { type: 'copy' }
  | { type: 'ping' }

export type FromDesktopFrame =
  | { type: 'ready' }
  | { type: 'state'; state: 'connected' | 'disconnected' }
  | ({ type: 'copied' } & ClipboardText)
  | { type: 'pong' }

/** Below the 256 KB the desktop's VNC server takes, at 3 bytes a character. */
export const CLIPBOARD_LIMIT = 64_000

export interface ClipboardText { text: string; /** The rest of a longer text was left out. */ cut: boolean }

/** The start of a longer text, well formed: noVNC cannot encode half a surrogate pair. */
export function limitClipboard(text: string): ClipboardText {
  return { text: new TextDecoder().decode(new TextEncoder().encode(text.slice(0, CLIPBOARD_LIMIT))), cut: text.length > CLIPBOARD_LIMIT }
}

/** A message from the frame, or null for anything else. */
export function fromDesktopFrame(data: unknown): FromDesktopFrame | null {
  if (typeof data !== 'object' || data === null) return null
  const m = data as Record<string, unknown>
  switch (m.type) {
    case 'ready': case 'pong': return { type: m.type }
    case 'state': return m.state === 'connected' || m.state === 'disconnected' ? { type: 'state', state: m.state } : null
    case 'copied': {
      if (typeof m.text !== 'string') return null
      const { text, cut } = limitClipboard(m.text)
      return { type: 'copied', text, cut: cut || m.cut === true }
    }
    default: return null
  }
}
