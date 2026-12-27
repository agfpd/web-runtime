// Direct Web only. Gate maintains its own subscriptions and ephemeral
// visibility proofs. Neither service treats a live stream as a read receipt.
import { createHash, randomBytes } from 'node:crypto'
import { NAME_RE } from './constants.ts'
import type { SubscriptionStore } from './pushService.ts'
import type { ConsoleMessage } from './server.ts'

export const pushId = () => randomBytes(16).toString('hex')
const endpointHash = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex')
const hex = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s)
const name = (s: unknown): s is string => typeof s === 'string' && NAME_RE.test(s) && s !== 'iapeer-system'
const ttl = 12_000
type View = { peer: string; seq: number; expires: number; forgetAt: number }
type Target = { device: string; peer: string; id: number; expires: number }

export class PushDialogs {
  readonly epoch = pushId()
  private views = new Map<string, Map<string, View>>()
  private targets = new Map<string, Target>()

  view(endpoint: string, tab: string, seq: number, at: number, peer: string, now = Date.now()): boolean {
    if (at <= now - ttl || at > now + 1000) return false
    const tabs = this.views.get(endpoint) ?? new Map<string, View>()
    // Keep a tombstone even for a hidden tab. Older requests can still
    // arrive late, but not after the signed-in page's 12s timestamp window.
    for (const [key, view] of tabs) if (view.forgetAt <= now) tabs.delete(key)
    const prior = tabs.get(tab)
    if (prior && prior.seq >= seq) return true
    if (!prior && tabs.size >= 128) return false
    tabs.set(tab, { peer, seq, expires: Math.min(now, at) + ttl, forgetAt: now + ttl + 1000 })
    this.views.set(endpoint, tabs)
    return true
  }

  visible(endpoint: string, peer: string, now = Date.now()) {
    for (const v of this.views.get(endpoint)?.values() ?? []) if (v.peer === peer && v.expires > now) return true
    return false
  }

  forget(endpoint: string, removed = false) {
    this.views.delete(endpoint)
    if (!removed) return
    const device = endpointHash(endpoint)
    for (const [key, target] of this.targets) if (target.device === device) this.targets.delete(key)
  }

  // One non-authorizing locator per banner and device, never a URL with
  // a peer name or a message id. Cold/expired locators fall back to home.
  locate(endpoint: string, peer: string, id: number) {
    const route = pushId()
    if (this.targets.size >= 4096) this.targets.delete(this.targets.keys().next().value!)
    this.targets.set(route, { device: endpointHash(endpoint), peer, id, expires: Date.now() + 86_400_000 })
    return route
  }

  resolve(route: string, device: string) {
    const target = this.targets.get(route)
    if (!target || target.device !== device) return
    this.targets.delete(route)
    return target.expires > Date.now() ? target : undefined
  }
}

export async function pushDialogRoute(req: Request, url: URL, store: SubscriptionStore | undefined,
  find: (id: number) => ConsoleMessage | undefined): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store' }
  const fail = (status: number) => new Response(null, { status, headers })
  if (!store) return fail(404)
  if (req.method !== 'POST') return fail(405)
  if (req.headers.get('x-owner') !== '1') return fail(403)
  if (url.search || req.headers.get('content-type') !== 'application/json' || Number(req.headers.get('content-length')) > 2048) return fail(400)
  const b = await req.json().catch(() => null)
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(400)
  const fields = Object.keys(b).length
  const { dialogs } = store
  if (url.pathname === '/api/push/device' || url.pathname === '/api/push/resolve') {
    if (typeof b.endpointHash !== 'string' || !/^[0-9a-f]{64}$/.test(b.endpointHash)) return fail(400)
    const sub = store.list().find(s => endpointHash(s.endpoint) === b.endpointHash)
    if (!sub) return fail(404)
    if (url.pathname === '/api/push/device') {
      if (fields !== 1) return fail(400)
      return Response.json({ enabled: true, subscriptionId: sub.subscriptionId, endpointHash: b.endpointHash,
        muted: sub.muted ?? [], serverMs: Date.now(), viewEpoch: dialogs.epoch }, { headers })
    }
    if (fields !== 2 || !hex(b.route)) return fail(400)
    const target = dialogs.resolve(b.route, b.endpointHash)
    if (!target) return fail(404)
    const m = find(target.id)
    if (!m || m.id !== target.id || m.peer !== target.peer || m.dir !== 'in' || m.kind) return fail(404)
    return Response.json({ peer: m.peer, id: m.id }, { headers })
  }
  if (!hex(b.subscriptionId)) return fail(400)
  const sub = store.list().find(s => s.subscriptionId === b.subscriptionId)
  if (url.pathname === '/api/push/mute') {
    if (fields !== 3 || !name(b.peer) || typeof b.muted !== 'boolean') return fail(400)
    if (!sub) return fail(409)
    if (!store.setMuted(sub, b.peer, b.muted)) return fail(503)
    return Response.json({ ok: true }, { headers })
  }
  if (url.pathname !== '/api/push/view') return fail(404)
  if (fields !== 6 || !hex(b.viewEpoch) || !hex(b.tab) || (!name(b.peer) && b.peer !== '') ||
      !Number.isSafeInteger(b.seq) || b.seq <= 0 || !Number.isSafeInteger(b.at) || b.at <= 0) return fail(400)
  if (!sub || b.viewEpoch !== dialogs.epoch || !dialogs.view(sub.endpoint, b.tab, b.seq, b.at, b.peer)) return fail(409)
  return new Response(null, { status: 204, headers })
}
