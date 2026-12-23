import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import type { WebTransport } from '../../src/web/transport'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

function phone(standalone: boolean) {
  const permission = vi.fn().mockResolvedValue('granted')
  const unsubscribe = vi.fn()
  const subscription = { toJSON: () => ({ endpoint: 'https://web.push.apple.com/test' }),
    unsubscribe, options: { applicationServerKey: Uint8Array.of(4).buffer } }
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(subscription),
    subscribe: vi.fn().mockResolvedValue(subscription),
  }
  const Notification = { requestPermission: permission, permission: 'granted' }
  vi.stubGlobal('location', { protocol: 'https:' })
  vi.stubGlobal('Notification', Notification)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('window', { isSecureContext: true, Notification, PushManager: {} })
  vi.stubGlobal('navigator', {
    userAgent: 'iPhone', standalone,
    serviceWorker: { register: vi.fn().mockResolvedValue({ active: {}, pushManager }) },
  })
  return { permission, pushManager, unsubscribe }
}

it('offers one touch icon matching Safari at install unless the link selects a style', async () => {
  phone(false)
  const { watchTouchIcon } = await import('../../src/web/pwa')
  const link = { href: '' }
  const scheme = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal('document', { querySelector: () => link })
  vi.stubGlobal('matchMedia', () => scheme)
  const stop = watchTouchIcon(null)
  expect(link.href).toBe('/studio/apple-touch-dark.png')
  scheme.matches = false
  scheme.dispatchEvent(new Event('change'))
  expect(link.href).toBe('/studio/apple-touch-light.png')
  stop()
  const fixed = watchTouchIcon('dark')
  expect(link.href).toBe('/studio/apple-touch-dark.png')
  fixed()
  scheme.matches = true
  watchTouchIcon('light')()
  expect(link.href).toBe('/studio/apple-touch-light.png')
  watchTouchIcon('other')()
  expect(link.href).toBe('/studio/apple-touch-dark.png')
})

it('leaves agent banners to the OS in installed Studio only', async () => {
  const { supportsAgentToasts } = await import('../../src/renderer/utils/browser-session')
  phone(false)
  Object.assign(window, { adfApi: { platform: 'web' } })
  expect(supportsAgentToasts()).toBe(true)
  Object.assign(navigator, { standalone: true })
  expect(supportsAgentToasts()).toBe(false)
  Object.assign(navigator, { standalone: false })
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(display-mode: standalone)' }))
  expect(supportsAgentToasts()).toBe(false)
  Object.assign(window, { adfApi: { platform: 'win32' } })
  expect(supportsAgentToasts()).toBe(true)
})

it('explains installation in an iPhone browser without prompting for permission', async () => {
  const { permission } = phone(false)
  const { pushAvailability } = await import('../../src/web/pwa')
  expect(pushAvailability()).toContain('Add to Home Screen')
  expect(permission).not.toHaveBeenCalled()
})

it('asks for permission on the tap, subscribes with the daemon key and removes both registrations', async () => {
  const { permission, pushManager, unsubscribe } = phone(true)
  const { configurePush, pushAvailability } = await import('../../src/web/pwa')
  const invoke = vi.fn(async (_, action) => ({ publicKey: 'BA', enabled: action !== 'disable', previews: false }))
  const transport = { invoke } as unknown as WebTransport
  expect(pushAvailability()).toBeUndefined()
  const enabling = configurePush(transport, 'enable')
  expect(permission).toHaveBeenCalledOnce()
  expect(invoke).not.toHaveBeenCalled()
  expect((await enabling).enabled).toBe(true)
  expect(pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: Uint8Array.of(4) })
  expect(invoke).toHaveBeenLastCalledWith('web:push', 'enable', { endpoint: 'https://web.push.apple.com/test' })
  expect((await configurePush(transport, 'status')).enabled).toBe(true)
  expect((await configurePush(transport, 'disable')).enabled).toBe(false)
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(permission).toHaveBeenCalledOnce()
})

it('waits for the first service worker install and stops waiting when it fails', async () => {
  for (const outcome of ['activating', 'redundant']) {
    const { pushManager } = phone(true)
    const installing = Object.assign(new EventTarget(), { state: 'installing' })
    const registration = { installing, active: null as object | null, pushManager }
    Object.assign(navigator.serviceWorker, { register: vi.fn().mockResolvedValue(registration) })
    const { configurePush } = await import('../../src/web/pwa')
    const invoke = vi.fn().mockResolvedValue({ publicKey: 'BA', enabled: false, previews: false })
    const settled = vi.fn()
    const status = configurePush({ invoke } as unknown as WebTransport, 'status').finally(settled)
    status.catch(() => {})
    await new Promise(resolve => setTimeout(resolve))
    expect(settled).not.toHaveBeenCalled()
    installing.state = outcome
    if (outcome === 'activating') registration.active = installing
    installing.dispatchEvent(new Event('statechange'))
    if (outcome === 'activating') expect((await status).enabled).toBe(false)
    else await expect(status).rejects.toThrow('could not start notifications')
    vi.resetModules()
  }
})

function serviceWorker() {
  const listeners = new Map<string, (event: object) => void>()
  const origin = 'https://studio.example'
  const client = { url: origin + '/studio/', focus: vi.fn(), postMessage: vi.fn() }
  const self = {
    location: { origin },
    addEventListener: (name: string, fn: (event: object) => void) => listeners.set(name, fn),
    navigator: { setAppBadge: vi.fn().mockResolvedValue(undefined) },
    registration: { showNotification: vi.fn() },
    clients: { matchAll: vi.fn().mockResolvedValue([client]), openWindow: vi.fn() },
  }
  const fetch = vi.fn().mockRejectedValue(new Error('offline'))
  const match = vi.fn().mockResolvedValue('recovery')
  runInNewContext(readFileSync('src/web/public/sw.js', 'utf8'), {
    self, URL, fetch, caches: { open: async () => ({ match }) },
  })
  return { listeners, self, client, origin, fetch, match }
}

it('limits offline recovery to Studio navigations and leaves agent traffic untouched', async () => {
  const { listeners, origin, fetch, match } = serviceWorker()
  const respondWith = vi.fn()
  const visit = (path: string, destination = 'document') => listeners.get('fetch')!({
    request: { mode: 'navigate', method: 'GET', url: origin + path, destination }, respondWith,
  })
  for (const path of ['/web/file', '/web/invoke', '/web/snapshot', '/studio/assets/app.js']) visit(path)
  visit('/studio/', 'iframe')
  expect(respondWith).not.toHaveBeenCalled()
  visit('/studio/')
  expect(await respondWith.mock.calls[0][0]).toBe('recovery')
  expect(fetch).toHaveBeenCalledOnce()
  expect(match).toHaveBeenCalledWith('/studio/offline.html')
})

it('shows a push once, updates the badge and opens the trusted alerts view', async () => {
  const { listeners, client, self } = serviceWorker()
  const waitUntil = vi.fn()
  const notification = { title: 'ADF Studio', body: 'Approval', app_badge: '3', navigate: 'https://elsewhere.example/' }
  const data = { json: () => ({ notification }) }
  listeners.get('push')!({ notification, data, waitUntil })
  expect(waitUntil).not.toHaveBeenCalled()
  listeners.get('push')!({ data, waitUntil })
  await waitUntil.mock.calls[0][0]
  expect(self.registration.showNotification).toHaveBeenCalledOnce()
  expect(self.navigator.setAppBadge).toHaveBeenCalledWith(3)
  const click = () => listeners.get('notificationclick')!({ notification: { close: vi.fn() }, waitUntil })
  click()
  await waitUntil.mock.calls[1][0]
  expect(client.focus).toHaveBeenCalledOnce()
  expect(client.postMessage).toHaveBeenCalledWith('adf:notifications')
  self.clients.matchAll.mockResolvedValue([])
  click()
  await waitUntil.mock.calls[2][0]
  expect(self.clients.openWindow).toHaveBeenCalledWith('/studio/#notifications')
})

const target = 'finished_' + 'A'.repeat(22)

it('preserves a completed agent destination on both warm and cold notification taps', async () => {
  const { listeners, client, self } = serviceWorker()
  const waitUntil = vi.fn()
  const notification = { data: { target }, close: vi.fn() }
  listeners.get('push')!({ data: { json: () => ({ notification }) }, waitUntil })
  await waitUntil.mock.calls[0][0]
  const displayed = self.registration.showNotification.mock.calls[0][1]
  expect(displayed.data).toEqual({ target })
  listeners.get('notificationclick')!({ notification: { ...displayed, close: vi.fn() }, waitUntil })
  await waitUntil.mock.calls[1][0]
  expect(client.postMessage).toHaveBeenCalledWith('adf:' + target)
  self.clients.matchAll.mockResolvedValue([])
  listeners.get('notificationclick')!({ notification, waitUntil })
  await waitUntil.mock.calls[2][0]
  expect(self.clients.openWindow).toHaveBeenCalledWith('/studio/#' + target)
  notification.data.target = 'https://elsewhere.example/'
  listeners.get('notificationclick')!({ notification, waitUntil })
  await waitUntil.mock.calls[3][0]
  expect(self.clients.openWindow).toHaveBeenLastCalledWith('/studio/#notifications')
})

it('opens the completed agent on launch and reveals it in a running app, with an alerts fallback for cleared history', async () => {
  phone(true)
  const messages = new EventTarget()
  Object.assign(navigator.serviceWorker, { addEventListener: messages.addEventListener.bind(messages) })
  vi.stubGlobal('window', new EventTarget())
  const address = new URL('https://studio.example/studio/#' + target)
  vi.stubGlobal('location', address)
  vi.stubGlobal('history', { replaceState: (_: unknown, __: unknown, path: string) => {
    address.href = new URL(path, address).href
  } })
  const { connectNotificationLinks } = await import('../../src/web/pwa')
  const { useApprovalsStore } = await import('../../src/renderer/stores/approvals.store')
  const { IPC } = await import('../../src/shared/constants/ipc-channels')
  const agent = { filePath: 'test.adf' }
  const transport = { invoke: vi.fn().mockResolvedValue(agent), emit: vi.fn() }
  expect(await connectNotificationLinks(transport as unknown as WebTransport)).toEqual(agent)
  expect(transport.invoke).toHaveBeenCalledWith('web:push', 'resolve', target)
  expect(address.hash).toBe('')
  const click = () => messages.dispatchEvent(new MessageEvent('message', { data: 'adf:' + target }))
  useApprovalsStore.getState().setPanelOpen(true)
  click()
  await vi.waitFor(() => expect(transport.emit).toHaveBeenCalledWith(IPC.APPROVALS_REVEAL, agent))
  expect(useApprovalsStore.getState().panelOpen).toBe(false)
  transport.invoke.mockResolvedValue(null)
  click()
  await vi.waitFor(() => expect(useApprovalsStore.getState().panelOpen).toBe(true))
  expect(transport.emit).toHaveBeenCalledOnce()
})
