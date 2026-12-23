/* global self, caches, URL, fetch, Response */
// Only the public recovery screen is stored. Never intercept the daemon API,
// agent files, launch tickets or hashed assets from a different build.
const cacheName = 'adf-studio-offline-v1'
const fallback = '/studio/offline.html'
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.add(fallback)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', event => {
  event.waitUntil(Promise.all([
    self.clients.claim(),
    caches.keys().then(keys => Promise.all(keys
      .filter(key => key.startsWith('adf-studio-offline-') && key !== cacheName)
      .map(key => caches.delete(key)))),
  ]))
})
self.addEventListener('fetch', event => {
  const request = event.request
  if (request.mode !== 'navigate' || request.destination !== 'document' || request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || url.pathname !== '/studio/') return
  event.respondWith(fetch(request).catch(async () =>
    (await caches.open(cacheName)).match(fallback).then(page => page || Response.error())))
})

function notificationTarget(notice) {
  const target = notice?.data?.target
  return typeof target === 'string' && /^finished_[\w-]{22}$/.test(target) ? target : 'notifications'
}

self.addEventListener('push', event => {
  // Declarative Web Push can present the supplied notification itself.
  if (event.notification) return
  let notice
  try { notice = event.data?.json()?.notification } catch { /* still display an alert */ }
  const count = Number(notice?.app_badge)
  event.waitUntil(Promise.all([
    self.registration.showNotification(notice?.title || 'ADF Studio', {
      body: notice?.body || 'Open Studio to review your notifications.',
      icon: '/studio/icon-192.png',
      data: { target: notificationTarget(notice) },
    }),
    Number.isSafeInteger(count) && count >= 0 && self.navigator.setAppBadge?.(count).catch(() => {}),
  ]))
})

self.addEventListener('notificationclick', event => {
  const target = notificationTarget(event.notification)
  event.notification.close()
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) {
      const url = new URL(client.url)
      if (url.pathname !== '/studio/' || url.searchParams.has('window')) continue
      try {
        await client.focus()
        client.postMessage('adf:' + target)
        return
      } catch { /* window closed */ }
    }
    await self.clients.openWindow('/studio/#' + target)
  })())
})
