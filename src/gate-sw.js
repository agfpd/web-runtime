// OwnerGate only. No fetch interception, cache, deep links or persisted consent.
// A queued encrypted preview is NOT proof of current permission to display it.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('message', event => {
  if (event.data?.type === 'gate-worker-version') event.ports[0]?.postMessage({ version: 2 })
})

function valid(data) {
  return data?.v === 2 && Object.keys(data).length === 4 &&
    typeof data.grant === 'string' && /^[a-f0-9]{32}$/.test(data.grant) &&
    typeof data.peer === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(data.peer) && data.peer !== 'iapeer-system' &&
    typeof data.preview === 'string' && data.preview.trim() && data.preview.length <= 320 &&
    Array.from(data.preview).length <= 160 && data.preview.split('\n').length <= 2 &&
    !/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(data.preview)
}

async function permitted(grant, signal) {
  const result = await fetch('/api/gate-push/check', {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Owner': '1' },
    body: JSON.stringify({ grant }), redirect: 'error', cache: 'no-store',
    referrerPolicy: 'origin', signal,
  })
  return result.status === 200 && (await result.json())?.ok === true
}

async function notify(event) {
  let title = 'iapeer', body = 'New reply'
  try {
    const data = event.data?.json()
    if (valid(data)) {
      // One deadline for the entire check, including a stalled response body.
      // Race independently of fetch abort support and leave headroom for display.
      const abort = new AbortController()
      let timer
      try {
        const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(false), 1600) })
        if (await Promise.race([permitted(data.grant, abort.signal), deadline])) {
          title = data.peer
          body = data.preview
        }
      } finally {
        clearTimeout(timer)
        abort.abort()
      }
    }
  } catch { /* Offline, revoked or unrecognized: still show a generic notification. */ }
  await self.registration.showNotification(title, { body, tag: 'reply' })
}

self.addEventListener('push', event => event.waitUntil(notify(event)))
self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow(new URL('/', self.location.origin).href))
})
