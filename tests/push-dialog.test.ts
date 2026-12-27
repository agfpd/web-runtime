// Direct Web only. All endpoints here are synthetic; the dispatcher never
// touches the network or the owner's settings.
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PushDialogs, pushDialogRoute } from '../src/pushDialog.ts'
import { PushDispatcher, SubscriptionStore } from '../src/pushService.ts'
import { b64urlEncode, generateVapidKeys } from '../src/push.ts'
import type { ConsoleMessage } from '../src/server.ts'

const endpoint = 'https://push.invalid/a', other = 'https://push.invalid/b'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const msg: ConsoleMessage = { peer: 'echo', id: 24, ts: new Date().toISOString(), dir: 'in', text: 'test' }

test('views expire from event time, do not resurrect after hide, and are scoped to the tab and device', () => {
  const views = new PushDialogs(), at = 100_000
  expect(views.view(endpoint, 'a', 1, at, 'echo', at + 9000)).toBe(true)
  expect(views.visible(endpoint, 'echo', at + 11999)).toBe(true)
  expect(views.visible(endpoint, 'echo', at + 12000)).toBe(false)
  expect(views.view(endpoint, 'a', 2, at, 'echo', at + 12000)).toBe(false)
  expect(views.view(endpoint, 'a', 3, at + 20_000, 'echo', at + 12_000)).toBe(false)
  const t = at + 20_000
  views.view(endpoint, 'a', 5, t, '', t)
  views.view(endpoint, 'a', 4, t, 'echo', t + 500)
  expect(views.visible(endpoint, 'echo', t + 500)).toBe(false)
  views.view(endpoint, 'b', 1, t, 'echo', t + 600)
  expect(views.visible(endpoint, 'echo', t + 600)).toBe(true)
  expect(views.visible(other, 'echo', t + 600)).toBe(false)
  expect(views.visible(endpoint, 'alpha', t + 600)).toBe(false)
})

test('only the current subscription can attest or toggle; resync persists preferences, not presence or routes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-devices-'))
  try {
    const path = join(root, 'subscriptions.jsonl'), keys = { auth: 'fixture', p256dh: 'fixture' }
    let store = new SubscriptionStore(path)
    store.upsert({ endpoint, keys })
    store.upsert({ endpoint: other, keys })
    const post = (action: string, body: unknown, owner = '1', row = msg) => {
      const url = new URL('/api/push/' + action, 'https://demo.invalid')
      const req = new Request(url, { method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'x-owner': owner } })
      return pushDialogRoute(req, url, store, id => row.id === id ? row : undefined)
    }
    const device = { endpointHash: hash(endpoint) }
    expect((await post('device', device, '')).status).toBe(403)
    expect((await post('device', { endpointHash: hash('missing') })).status).toBe(404)
    const key = await post('device', device)
    expect(key.headers.get('cache-control')).toContain('no-store')
    const { subscriptionId, viewEpoch, serverMs, muted } = await key.json() as Record<string, unknown>
    expect(muted).toEqual([])
    const view = { subscriptionId, viewEpoch, at: serverMs, seq: 1, tab: 'b'.repeat(32), peer: msg.peer }
    expect((await post('view', { ...view, seq: 0 })).status).toBe(400)
    expect((await post('view', { ...view, viewEpoch: 'f'.repeat(32) })).status).toBe(409)
    expect((await post('view', view)).status).toBe(204)
    expect(store.dialogs.visible(endpoint, msg.peer)).toBe(true)
    const mute = { subscriptionId, peer: msg.peer, muted: true }
    expect((await post('mute', { ...mute, muted: 1 })).status).toBe(400)
    expect((await post('mute', { ...mute, peer: 'iapeer-system' })).status).toBe(400)
    const target = () => ({ ...device, route: store.dialogs.locate(endpoint, msg.peer, msg.id) })
    const reply = target()
    expect((await post('mute', mute)).status).toBe(200)
    expect((await post('mute', { ...mute, muted: false })).status).toBe(409)
    expect((await post('view', { ...view, seq: 2 })).status).toBe(409)
    expect((await post('resolve', { ...reply, endpointHash: hash(other) })).status).toBe(404)
    expect(await (await post('resolve', reply)).json()).toEqual({ peer: msg.peer, id: msg.id })
    expect((await post('resolve', reply)).status).toBe(404)
    expect((await post('resolve', target(), '1', { ...msg, peer: 'alpha' })).status).toBe(404)
    expect((await post('resolve', target(), '1', { ...msg, dir: 'out' })).status).toBe(404)
    const stale = target()
    store.upsert({ endpoint, keys })
    store = new SubscriptionStore(path)
    expect(store.load()).toBe(2)
    expect(store.list().find(s => s.endpoint === endpoint)?.muted).toEqual([msg.peer])
    expect(store.list().find(s => s.endpoint === other)?.muted).toEqual([])
    expect(store.dialogs.epoch).not.toBe(viewEpoch)
    expect((await post('resolve', stale)).status).toBe(404)
    const revoked = target()
    store.remove(endpoint)
    store.upsert({ endpoint, keys })
    expect((await post('resolve', revoked)).status).toBe(404)
    expect(store.list().find(s => s.endpoint === endpoint)?.muted).toEqual([])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('dispatch filters replies per device at send time, never an approval or a notice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-push-'))
  try {
    const store = new SubscriptionStore(join(root, 'subscriptions.jsonl'))
    const keys = await generateVapidKeys('mailto:test@example.invalid')
    for (const url of [endpoint, other]) store.upsert({ endpoint: url,
      keys: { p256dh: keys.publicKey, auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) } })
    const sent: string[] = [], topics: string[] = []
    const fetchImpl = (async (url: string, opts: RequestInit) => {
      sent.push(url)
      topics.push(new Headers(opts.headers).get('topic')!)
      return new Response(null, { status: 201 })
    }) as unknown as typeof fetch
    const dispatcher = new PushDispatcher({ store, keys, fetchImpl, env: { IAPEER_ROOT: root } })
    const first = dispatcher.onInboundMessage(msg)
    store.dialogs.view(endpoint, 'tab', 1, Date.now(), msg.peer)
    await first
    expect(sent.splice(0)).toEqual([other])
    store.dialogs.view(endpoint, 'tab', 2, Date.now(), '')
    store.setMuted(store.list()[0]!, msg.peer, true)
    await dispatcher.onInboundMessage({ ...msg, id: 25 })
    expect(sent.splice(0)).toEqual([other])
    expect(topics[1]).not.toBe(topics[0])
    await dispatcher.onInboundMessage({ ...msg, peer: 'alpha' })
    expect(sent.splice(0)).toEqual([endpoint, other])
    await dispatcher.onApprovalRequest({ id: 'approval', personality: msg.peer })
    await dispatcher.onNotice({ id: 'alert', personality: msg.peer })
    expect(sent.splice(0)).toEqual([endpoint, other, endpoint, other])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('direct worker displays every banner; click uses only an opaque locator in an approved window or a cold hash', async () => {
  const handlers = new Map<string, (event: object) => void>(), opened: string[] = [], received: unknown[] = []
  const origin = 'https://chat.invalid', route = 'c'.repeat(32)
  let warm = true, shown = 0, data: unknown
  const client = {
    url: origin + '/', focus: async () => ({}),
    postMessage(message: unknown, [port]: MessagePort[]) { received.push(message); port.postMessage({ ok: true }); port.close() },
  }
  new Function('self', readFileSync(new URL('../src/sw.txt', import.meta.url), 'utf8'))({
    addEventListener: handlers.set.bind(handlers), location: { origin },
    registration: { showNotification: async (_title: string, opts: { data: unknown }) => { shown++; data = opts.data } },
    clients: { matchAll: async () => warm ? [client] : [], openWindow: async (url: string) => opened.push(url) },
  })
  const fire = (name: string, event: object) => new Promise<void>((resolve, reject) => {
    handlers.get(name)!({ ...event, waitUntil: (p: Promise<unknown>) => p.then(() => resolve(), reject) })
  })
  const push = (route: string) => fire('push', { data: { json: () => ({ body: 'test', url: 'https://other.invalid/', route }) } })
  const click = () => fire('notificationclick', { notification: { data, close() {} } })
  await push(route)
  await click()
  expect(received).toEqual([{ type: 'web-reply', route }])
  expect(opened).toEqual([])
  warm = false
  await click()
  await push('https://other.invalid/')
  await click()
  expect(opened).toEqual([origin + '/#reply=' + route, origin + '/'])
  expect(shown).toBe(2)
})
