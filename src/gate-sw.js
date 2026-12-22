// OwnerGate only. No fetch interception, cache, chat identifiers or persisted consent.
// A queued encrypted preview is NOT proof of current permission to display it.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('message', event => {
  if (event.data?.type === 'gate-worker-version') event.ports[0]?.postMessage({ version: 3 })
})

const locator = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
function valid(data, route) {
  return (route ? Object.keys(data).length === 5 : data?.v === 2 && Object.keys(data).length === 4) &&
    typeof data.grant === 'string' && /^[a-f0-9]{32}$/.test(data.grant) &&
    typeof data.peer === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(data.peer) && data.peer !== 'iapeer-system' &&
    typeof data.preview === 'string' && data.preview.trim() && data.preview.length <= 320 &&
    Array.from(data.preview).length <= 160 && data.preview.split('\n').length <= 2 &&
    !/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(data.preview)
}

async function post(action, data) {
  const abort = new AbortController()
  let timer
  try {
    const request = async () => {
      const result = await fetch('/api/gate-push/' + action, {
        method: 'POST', credentials: 'same-origin', mode: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Owner': '1' },
        body: JSON.stringify(data), redirect: 'error', cache: 'no-store',
        referrerPolicy: 'origin', signal: abort.signal,
      })
      if (result.status === 403) return 'denied'
      if (result.status !== 200 || action !== 'check') return 'http'
      return (await result.json())?.ok === true ? 'shown' : 'denied'
    }
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 3000) })
    return await Promise.race([request(), deadline])
  } catch { return 'network' }
  finally { clearTimeout(timer); abort.abort() }
}

async function notify(event) {
  let data, route, reason = 'invalid'
  try {
    data = event.data?.json()
    if (data?.v === 3 && locator(data.route)) route = data.route
    if (valid(data, route)) reason = await post('check', { grant: data.grant })
    else if (route && Object.keys(data).length === 2) reason = 'generic'
  } catch { /* unreadable payload */ }
  const options = route ? { tag: 'reply-' + route, data: { route } } : { tag: 'reply' }
  const shown = reason === 'shown'
  try {
    await self.registration.showNotification(shown ? data.peer : 'iapeer',
      { body: shown ? data.preview : 'New reply', ...options })
  } catch (error) {
    reason = 'registration'
    throw error
  } finally {
    if (route) await post('result', { route, reason })
  }
}

async function openReply(route) {
  const target = new URL('/', self.location.origin)
  if (locator(route)) {
    target.hash = 'reply=' + route
    try {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const client = windows.find(c => {
        const url = new URL(c.url)
        return url.origin === target.origin && ['/', '/auth/'].includes(url.pathname) && c.frameType !== 'nested'
      })
      if (client) {
        const channel = new MessageChannel()
        let timer
        try {
          const ack = new Promise(resolve => {
            channel.port1.onmessage = e => resolve(e.data?.ok === true)
            timer = setTimeout(() => resolve(false), 900)
          })
          const focused = client.focus()
          client.postMessage({ type: 'gate-reply', route }, [channel.port2])
          if (await focused && await ack) return
        } finally { clearTimeout(timer); channel.port1.close() }
      }
    } catch { /* cold start for an unavailable or old client */ }
  }
  await self.clients.openWindow(target.href)
}

self.addEventListener('push', event => event.waitUntil(notify(event)))
self.addEventListener('notificationclick', event => {
  const route = event.notification.data?.route
  event.notification.close()
  event.waitUntil(openReply(route))
})
