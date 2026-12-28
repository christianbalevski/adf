import { isStandaloneBrowser, type BrowserPushAction } from '../renderer/utils/browser-session'
import { IPC } from '../shared/constants/ipc-channels'
import type { BrowserPushStatus, PushChoices } from '../shared/push-alerts'
import { WebSessionError, type WebTransport } from './transport'

export const installed = isStandaloneBrowser()
export const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

// Safari snapshots one touch icon at install. Home Screen style can differ
// from Safari appearance, so an explicit install link may override it.
export function watchTouchIcon(preference: string | null): () => void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')
  if (!link) return () => {}
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  const update = () => {
    const dark = preference === 'dark' || (preference !== 'light' && scheme.matches)
    link.href = dark ? '/studio/apple-touch-dark.png' : '/studio/apple-touch-light.png'
  }
  update()
  scheme.addEventListener('change', update)
  return () => scheme.removeEventListener('change', update)
}

async function registerWorker() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return null
  const registration = await navigator.serviceWorker.register('/studio/sw.js', { scope: '/studio/' })
  // An install can fail after register resolves, for example if storage is
  // unavailable. `serviceWorker.ready` then stays pending forever, so follow the
  // installing worker, which reports the failure as "redundant".
  const next = registration.installing ?? registration.waiting
  return new Promise<ServiceWorkerRegistration | null>(resolve => {
    const settle = () => {
      if (registration.active) resolve(registration)
      else if (!next || next.state === 'redundant') resolve(null)
    }
    next?.addEventListener('statechange', settle)
    settle()
  })
}
const worker = registerWorker().catch(() => null)

export function pushAvailability(): string | undefined {
  if (location.protocol !== 'https:' || !window.isSecureContext) return 'Open Studio over HTTPS on a paired device to receive push notifications.'
  if (appleMobile && !installed) return 'In Safari, tap Share, then Add to Home Screen. Open ADF Studio from its icon and pair it before enabling alerts.'
  if (!('Notification' in window && 'PushManager' in window && 'serviceWorker' in navigator)) return 'This browser does not support push notifications.'
  if (Notification.permission === 'denied') return 'Notifications are blocked. Allow them for ADF Studio in your device settings, then reopen the app.'
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
}

export async function configurePush(transport: WebTransport, action: BrowserPushAction, choices?: Partial<PushChoices>): Promise<BrowserPushStatus> {
  // Safari requires this call directly in the tap handler, before network I/O.
  if (action === 'enable' && await Notification.requestPermission() !== 'granted') {
    throw new Error(pushAvailability() ?? 'Permission was not granted. Tap Enable to try again.')
  }
  const registration = await worker
  if (!registration?.pushManager) throw new Error('Studio could not start notifications. Reload and try again.')
  const manager = registration.pushManager
  const invoke = (op: string, data?: unknown): Promise<BrowserPushStatus> => transport.invoke('web:push', op, data)
  if (action === 'choose') return invoke(action, choices)
  let subscription = await manager.getSubscription()
  if (action === 'disable') {
    const status = await invoke(action)
    await subscription?.unsubscribe()
    return status
  }
  const status = await invoke('status')
  const key = keyBytes(status.publicKey)
  const bytes = subscription?.options.applicationServerKey
  const current = bytes && new Uint8Array(bytes)
  const matches = current && key.length === current.length && key.every((byte, i) => byte === current[i])
  if (action === 'status') return { ...status, enabled: status.enabled && !!matches && Notification.permission === 'granted' }
  if (subscription && !matches) { await subscription.unsubscribe(); subscription = null }
  subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  return invoke('enable', subscription.toJSON())
}

export async function clearPush(): Promise<void> {
  await navigator.clearAppBadge?.().catch(() => {})
  const registration = await worker
  const subscription = await registration?.pushManager?.getSubscription()
  await subscription?.unsubscribe()
  for (const notice of await registration?.getNotifications?.() ?? []) notice.close()
}

// Restore an alert opened as the suspended tab renews its session.
let notificationsOpen = () => false
export function reloadStudio(): void {
  if (!location.hash && notificationsOpen()) history.replaceState(history.state, '', '#notifications')
  location.reload()
}

// A focused client may still be signing in or loading the renderer. Keep its
// pending destination in the fragment, just like a declarative push launch.
const targetPattern = /^(notifications|finished_[\w-]{22})$/
navigator.serviceWorker?.addEventListener?.('message', event => {
  if (typeof event.data !== 'string' || !event.data.startsWith('adf:')) return
  const target = event.data.slice(4)
  if (!targetPattern.test(target)) return
  history.replaceState(history.state, '', '#' + target)
  window.dispatchEvent(new Event('hashchange'))
})

// The first open takes precedence over restoring the previous document.
// Subsequent taps use the same reveal event as native Studio.
export async function connectNotificationLinks(transport: WebTransport): Promise<{ filePath: string } | null> {
  const { useApprovalsStore } = await import('../renderer/stores/approvals.store')
  const { useCompactNavigationStore } = await import('../renderer/stores/compact-navigation.store')
  notificationsOpen = () => useApprovalsStore.getState().panelOpen
  const consume = async () => {
    const target = location.hash.slice(1)
    if (!targetPattern.test(target)) return null
    let agent: { filePath: string } | null = null
    if (target !== 'notifications') {
      try {
        agent = await transport.invoke('web:push', 'resolve', target)
      } catch (error) {
        if (error instanceof WebSessionError) return null // retry after renewal
      }
      if (location.hash !== '#' + target) return null // a newer tap won
    }
    history.replaceState(history.state, '', location.pathname + location.search)
    useCompactNavigationStore.getState().setPanel(null)
    useApprovalsStore.getState().setPanelOpen(!agent)
    return agent
  }
  window.addEventListener('hashchange', async () => {
    const agent = await consume()
    if (agent) transport.emit(IPC.APPROVALS_REVEAL, agent)
  })
  return consume()
}

// Load stores only after the web API facade has been installed.
export async function connectPwa(): Promise<void> {
  const { useApprovalsStore } = await import('../renderer/stores/approvals.store')
  if (navigator.setAppBadge) {
    const badge = () => {
      const count = useApprovalsStore.getState().approvals.length
      void (count ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {})
    }
    useApprovalsStore.subscribe((next, prev) => {
      if (next.approvals.length !== prev.approvals.length) badge()
    })
    document.addEventListener('visibilitychange', () => { if (!document.hidden) badge() })
    badge()
  }
  const updateTheme = () => {
    const color = document.documentElement.classList.contains('dark') ? '#0c0e13' : '#ffffff'
    document.querySelectorAll('meta[name="theme-color"]').forEach(tag => tag.setAttribute('content', color))
  }
  new MutationObserver(updateTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  updateTheme()
}
