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

// A locator can be spent by exactly one window. Finish choosing that
// window *before* posting, even if focus rejects. A lost ACK is not
// permission to launch a competing document or reload someone's draft.
let clickEpoch = 0
async function openReply(route) {
  const epoch = ++clickEpoch
  const target = new URL('/', self.location.origin)
  if (!locator(route)) return self.clients.openWindow(target.href)
  target.hash = 'reply=' + route
  const eligible = c => {
    if (!c?.url || c.frameType === 'nested') return false
    const url = new URL(c.url)
    return url.origin === target.origin && ['/', '/auth/'].includes(url.pathname)
  }
  const windows = async () => {
    try {
      return (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter(eligible)
    } catch { return [] }
  }
  const foreground = list => list.find(c => c.focused) || list.find(c => c.visibilityState === 'visible')
  const list = await windows()
  if (epoch !== clickEpoch) return
  let client = foreground(list) || list[0]
  if (client) {
    try { await client.focus() }
    catch { client = foreground(await windows()) }
  }
  if (epoch !== clickEpoch) return
  if (!client) {
    try { client = await self.clients.openWindow(target.href) }
    catch { client = null } // the OS may already have started the app
    if (client?.url === 'about:blank') client = null
    if (client && !eligible(client)) return
  }

  // A standalone app may start at its root without the fragment or
  // expose its WindowClient before the message listener is installed.
  // Retry only the local handoff, never the authenticated resolve.
  for (const delay of [250, 750, 2000, 500]) {
    if (!client) {
      const visible = (await windows()).filter(c => c.visibilityState === 'visible')
      if (visible.length === 1) client = visible[0]
    }
    if (epoch !== clickEpoch) return
    const channel = new MessageChannel()
    let timer
    try {
      const ack = new Promise(resolve => {
        channel.port1.onmessage = e => resolve(e.data?.ok === true)
        timer = setTimeout(() => resolve(false), delay)
      })
      try { client?.postMessage({ type: 'gate-reply', route }, [channel.port2]) }
      catch { /* wait for the window to be ready */ }
      if (await ack) return
    } finally { clearTimeout(timer); channel.port1.close() }
  }
}

self.addEventListener('push', event => event.waitUntil(notify(event)))
self.addEventListener('notificationclick', event => {
  const { data, tag } = event.notification
  // The tag is a second copy of this notification's random locator.
  const route = data?.route ?? (typeof tag === 'string' && tag.startsWith('reply-') ? tag.slice(6) : null)
  event.notification.close()
  event.waitUntil(openReply(route))
})
