// Served by OwnerGate only. No fetch handler, cache, payload, peer or deep link.
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('iapeer', {
    body: 'New reply', tag: 'reply',
  }))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow(new URL('/', self.location.origin).href))
})
