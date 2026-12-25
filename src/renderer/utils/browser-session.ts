import { useSyncExternalStore } from 'react'
import type { ShareContents } from '../../shared/types/ipc.types'

export function isStandaloneBrowser(): boolean {
  return !!globalThis.matchMedia?.('(display-mode: standalone)').matches ||
    (globalThis.navigator as Navigator & { standalone?: boolean })?.standalone === true
}

/** Installed Studio leaves agent banners to the OS. Keep the shared preference intact. */
export function supportsAgentToasts(): boolean {
  return typeof window === 'undefined' || window.adfApi?.platform !== 'web' || !isStandaloneBrowser()
}

export interface BrowserPushStatus {
  publicKey: string
  enabled: boolean
  previews: boolean
}

export interface BrowserSessionControls {
  busy: boolean
  signOut: () => Promise<void>
  /** Load the page again, with unsaved text saved or kept for recovery. */
  reload?: () => Promise<void>
  pushUnavailable?: string
  push?: (action: 'status' | 'enable' | 'disable' | 'previews', value?: boolean) => Promise<BrowserPushStatus>
  shareFile?: (filePath: string, contents: ShareContents, lineage: boolean, omit: string[]) => Promise<{ file: File; lineage: boolean }>
}

// The browser bootstrap and Studio have separate React roots. Share only the
// session action; credentials and recovery remain owned by the bootstrap.
let controls: BrowserSessionControls | null = null
const listeners = new Set<() => void>()
const snapshot = () => controls
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function installBrowserSessionControls(next: BrowserSessionControls): () => void {
  controls = next
  for (const listener of listeners) listener()
  return () => {
    if (controls !== next) return
    controls = null
    for (const listener of listeners) listener()
  }
}

export function useBrowserSessionControls(): BrowserSessionControls | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
