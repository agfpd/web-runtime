// Push-служба консоли: durable-подписки + отправка по поводам.
//
// Поводы ровно два (боль владельца дословно: «ты мне ответил, и я пока не зайду —
// не знаю, ответил ты или нет»):
//   • входящее сообщение пира владельцу;
//   • заявка на подтверждение действия (у неё дедлайн 300с — без пуша она почти
//     бесполезна вне открытой вкладки).
//
// Подписки живут на диске: пуш обязан переживать рестарт консоли. Их МНОЖЕСТВО на
// владельца (новый телефон = новая подписка), и они смертны: 410/404 от пуш-сервиса
// = вычистить. Плюс ресёрч предупреждает о спонтанных отписках на iOS (известная
// неофициальная беда без фикса Apple) — поэтому клиент ресинкает подписку при
// каждом запуске, а не полагается на вечность записи.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { writeJsonAtomic } from './fsAtomic.ts'
import { GAP, MONITOR, DELIVERY, isNotifierKind, incident } from './notifierNotice.ts'
import { RUNTIME } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import { previewText, sendPush, type PushMessage, type PushSubscriptionJson, type VapidKeys } from './push.ts'
import type { ConsoleMessage } from './server.ts'
import { PushDialogs, pushId } from './pushDialog.ts'

export function subscriptionsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'push-subscriptions.jsonl')
}

export interface StoredSubscription extends PushSubscriptionJson {
  subscriptionId?: string
  muted?: string[]
  /** Когда клиент последний раз подтвердил, что подписка жива (ресинк при запуске). */
  seenAt: number
  /** Отметка об удалении — журнал append-only, «удаление» это запись-надгробие. */
  removed?: boolean
}

const ROTATE_BYTES = 4 * 1024 * 1024

/** Append-only журнал подписок: endpoint — ключ, последняя запись побеждает. */
export class SubscriptionStore {
  private byEndpoint = new Map<string, StoredSubscription>()
  readonly dialogs = new PushDialogs()

  constructor(private file: string) {}

  load(): number {
    for (const endpoint of this.byEndpoint.keys()) this.dialogs.forget(endpoint, true)
    this.byEndpoint.clear()
    for (const path of [`${this.file}.1`, this.file]) {
      if (!existsSync(path)) continue
      try {
        for (const line of readFileSync(path, 'utf8').split('\n')) {
          const t = line.trim()
          if (!t) continue
          try {
            const s = JSON.parse(t) as StoredSubscription
            if (!s?.endpoint) continue
            if (s.removed) this.byEndpoint.delete(s.endpoint)
            else {
              s.subscriptionId ??= pushId()
              this.byEndpoint.set(s.endpoint, s)
            }
          } catch {
            // порванный хвост после падения — пропускаем строку, не весь журнал
          }
        }
      } catch {}
    }
    return this.byEndpoint.size
  }

  private append(record: StoredSubscription): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      if (existsSync(this.file) && statSync(this.file).size >= ROTATE_BYTES) {
        rmSync(`${this.file}.1`, { force: true })
        renameSync(this.file, `${this.file}.1`)
      }
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      return true
    } catch {
      // запись best-effort: диск не должен ломать живую консоль
      return false
    }
  }

  upsert(sub: PushSubscriptionJson): void {
    const prior = this.byEndpoint.get(sub.endpoint)
    const same = prior && prior.keys.auth === sub.keys.auth && prior.keys.p256dh === sub.keys.p256dh
    // A regular startup resync must not erase another tab's preference.
    if (!same && prior) this.dialogs.forget(sub.endpoint, true)
    const record: StoredSubscription = { endpoint: sub.endpoint, keys: sub.keys, seenAt: Date.now(),
      subscriptionId: same ? prior.subscriptionId : pushId(), muted: same ? prior.muted : [] }
    this.byEndpoint.set(sub.endpoint, record)
    this.append(record)
  }

  remove(endpoint: string): void {
    if (!this.byEndpoint.delete(endpoint)) return
    this.dialogs.forget(endpoint, true)
    this.append({ endpoint, keys: { p256dh: '', auth: '' }, seenAt: Date.now(), removed: true })
  }

  setMuted(sub: StoredSubscription, peer: string, muted: boolean): boolean {
    if (this.byEndpoint.get(sub.endpoint) !== sub) return false
    const peers = new Set(sub.muted)
    if (muted) peers.add(peer)
    else peers.delete(peer)
    const next = { ...sub, subscriptionId: pushId(), muted: [...peers] }
    if (!this.append(next)) return false
    this.byEndpoint.set(sub.endpoint, next)
    this.dialogs.forget(sub.endpoint)
    return true
  }

  canNotify(sub: StoredSubscription, peer: string) {
    const current = this.byEndpoint.get(sub.endpoint)
    return !!current && current.subscriptionId === sub.subscriptionId && !current.muted?.includes(peer) &&
      !this.dialogs.visible(sub.endpoint, peer)
  }

  list(): StoredSubscription[] {
    return [...this.byEndpoint.values()]
  }

  size(): number {
    return this.byEndpoint.size
  }
}

// ── настройки пушей (мьют) ────────────────────────────────────────────────────

export interface PushSettings {
  /** Глобальный тумблер: выключено — молчим совсем. */
  enabled?: boolean
  /** Пиры, чьи сообщения не будят телефон (аппрувы приходят всегда). */
  mutedPeers?: string[]
}

export function pushSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'settings.json')
}

export function readPushSettings(env: NodeJS.ProcessEnv = process.env): PushSettings {
  const path = pushSettingsPath(env)
  if (!existsSync(path)) return {}
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { push?: PushSettings }
    return raw.push ?? {}
  } catch {
    return {}
  }
}

// ── диспетчер ─────────────────────────────────────────────────────────────────

export interface PushDispatcherOptions {
  store: SubscriptionStore
  keys: VapidKeys
  env?: NodeJS.ProcessEnv
  log?: (evt: string, fields: Record<string, unknown>) => void
  fetchImpl?: typeof fetch
}

const ACCEPTANCE = 'delivery-acceptance'

// Only called on the reserved core route or a typed board notice. No field from
// the envelope (including the original message, reason or attachment path) is
// suitable for a lock screen. Keep the hub and its durable history untouched.
function acceptancePush(raw: unknown): PushMessage | null {
  let body = 'Delivery not confirmed'
  if (typeof raw === 'string') {
    try {
      const event = JSON.parse(raw)
      if (event?.event === ACCEPTANCE && typeof event.deliveryId === 'string' && event.deliveryId) {
        if (event.outcome === 'delivered') return null
        if (event.outcome === 'failed') body = 'Delivery failed'
        if (event.outcome === 'dismissed') body = 'Delivery case closed'
      }
    } catch { /* Malformed service traffic still must not fall through to previewText. */ }
  }
  return { title: 'iapeer', body, url: '/', tag: 'delivery-status' }
}

export class PushDispatcher {
  private env: NodeJS.ProcessEnv
  private log: (evt: string, fields: Record<string, unknown>) => void
  private fetchImpl: typeof fetch
  /** Бэкофф по endpoint: 429 от пуш-сервиса — про конкретное устройство. */
  private backoffUntil = new Map<string, number>()

  constructor(private opts: PushDispatcherOptions) {
    this.env = opts.env ?? process.env
    this.log = opts.log ?? (() => {})
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  /** Разослать на все живые подписки владельца; мёртвые — вычистить. */
  async broadcast(message: PushMessage, reply?: Pick<ConsoleMessage, 'peer' | 'id'>): Promise<{ sent: number; gone: number; failed: number }> {
    const subs = this.opts.store.list()
    let sent = 0
    let gone = 0
    let failed = 0
    const now = Date.now()
    for (const sub of subs) {
      const until = this.backoffUntil.get(sub.endpoint) ?? 0
      if (until > now) continue // ждём окончания бэкоффа по этому устройству
      const allowed = reply ? () => this.opts.store.canNotify(sub, reply.peer) : undefined
      if (allowed && !allowed()) continue
      const payload = reply ? { ...message, route: this.opts.store.dialogs.locate(sub.endpoint, reply.peer, reply.id) } : message
      const r = await sendPush(sub, payload, this.opts.keys, this.fetchImpl, allowed)
      if ('skipped' in r) continue
      if (r.ok) {
        sent++
        continue
      }
      if (r.gone) {
        this.opts.store.remove(sub.endpoint)
        gone++
        this.log('push.subscription.gone', { status: r.status })
        continue
      }
      failed++
      const wait = (r.retryAfterSec ?? 60) * 1000
      this.backoffUntil.set(sub.endpoint, now + wait)
      this.log('push.failed', { status: r.status, detail: r.detail, backoffSec: wait / 1000 })
    }
    if (sent || gone || failed) this.log('push.sent', { sent, gone, failed, title: message.title })
    return { sent, gone, failed }
  }

  /** Входящее сообщение пира → пуш. Тело — имя пира + короткое превью, не больше:
   *  содержимое смотрится в консоли за Access (секьюрити-инвариант контура). */
  async onInboundMessage(m: ConsoleMessage): Promise<void> {
    if (m.dir !== 'in' || m.kind === 'system') return
    const settings = readPushSettings(this.env)
    if (settings.enabled === false) return
    if ((settings.mutedPeers ?? []).includes(m.peer)) return
    if (!this.opts.store.size()) return
    if (m.peer === 'iapeer-system' && m.runtime === 'core' && m.topic === ACCEPTANCE) {
      const status = acceptancePush(m.text)
      if (status) await this.broadcast(status)
      return
    }
    const body = m.text?.trim()&&!m.text.includes(':codex-file-citation{')
      ? previewText(m.text)
      : m.attachments?.length
        ? `attachment (${m.attachments.length})`
        : 'message'
    await this.broadcast({
      title: m.peer,
      body,
      url: '/',
      // Coalesce redelivery of one event, never two distinct public replies.
      tag: `msg-${m.peer}-${m.id}`,
    }, m)
  }

  // Claim before network I/O. Only opaque IDs and retention deadlines go
  // to disk. Cover the terminal TTL and renew long-running incidents daily.
  private seenIncidents?: Map<string, number>
  private claimIncident(id: string): boolean {
    const now = Date.now()
    const day = 86_400_000
    const file = join(resolveIapeerRoot(this.env), 'runtimes', RUNTIME, 'notice-push.json')
    try {
      if (!this.seenIncidents) {
        const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
        this.seenIncidents = new Map<string, number>(rows)
      }
      const until = this.seenIncidents.get(id)
      if (until && until > now + day) return false
      for (const [key, expiry] of this.seenIncidents) if (expiry <= now) this.seenIncidents.delete(key)
      this.seenIncidents.set(id, now + 2 * day)
      writeJsonAtomic(file, [...this.seenIncidents])
      return until === undefined
    } catch {
      this.log('push.notice.claim.failed', {})
      return false
    }
  }

  /** Пир онемел (док 19) → пуш. Обязанность №2 контракта: НЕТ resetsAtMs ⇒ честно
   *  «время сброса неизвестно». Подставлять 5h/7d из статуслайна НЕЛЬЗЯ — это
   *  другой лимит (замер ядра при мёртвом fable: 5h 11%, wk 66%). Правдоподобное
   *  умолчание сегодня укусило трижды, включая мой выдуманный mailto — хватит.
   *  В баннер идут кто/рантайм/тип ошибки/модель; сырое тело — за Access. */
  async onNotice(n: {
    id: string
    personality?: string
    runtime?: string
    kind?: string
    errorType?: string
    model?: string
    resetsAtMs?: number
    count?: number
    audience?: string
    counts?: unknown
    recovered?: boolean
    revision?: number
    content?: unknown
  }, seed = false): Promise<void> {
    // Fleet normally excludes operator events. Never turn them into mute alerts,
    // including on older boards where acceptance notices had no audience.
    if (n.audience === 'operator') return
    if (n.kind === ACCEPTANCE) {
      if (seed || !this.opts.store.size()) return
      const settings = readPushSettings(this.env)
      if (settings.enabled === false || settings.mutedPeers?.includes('iapeer-system')) return
      const status = acceptancePush(n.content)
      if (status) await this.broadcast(status)
      return
    }
    if (isNotifierKind(n.kind)) {
      const item = incident(n)
      if (!item || !this.claimIncident(item.id) || seed) return
      if (item.kind === MONITOR && item.recovered) return
      if (item.kind === DELIVERY && !(item.counts.waiting || item.counts.unknown)) return
      if (readPushSettings(this.env).enabled === false || !this.opts.store.size()) return
      await this.broadcast({
        title: item.kind === MONITOR ? 'iapeer-monitor' : item.kind === GAP ? 'Delivery audit gap'
          : item.counts.waiting ? 'Notifier delivery delayed' : 'Notifier delivery unconfirmed',
        body: item.kind === MONITOR ? 'The iapeer-monitor log has not updated for over 10 minutes or is unavailable'
          : item.kind === GAP ? 'Delivery records are incomplete.' : 'Open the console for delivery status.',
        url: '/',
        tag: 'notice-' + item.id,
      })
      return
    }
    const settings = readPushSettings(this.env)
    if (settings.enabled === false) return
    if (!this.opts.store.size()) return
    const who = n.personality ?? 'peer'
    const rt = n.runtime ? ` · ${n.runtime}` : ''
    const times = (n.count ?? 1) > 1 ? ` ×${n.count}` : ''
    const model = n.model ? ` (${n.model})` : ''
    const reset =
      typeof n.resetsAtMs === 'number'
        ? `resets at ${new Date(n.resetsAtMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
        : 'reset time unknown'
    await this.broadcast({
      title: `${who}${rt} went silent${times}`,
      body: `${n.errorType ?? 'API error'}${model} — ${reset}`,
      url: '/',
      // Ключ по сути события, а не по id: id не переживает рестарт демона (док 19
      // §4, обязанность 5), а повторный баннер должен вытеснять прежний.
      tag: `notice-${who}-${n.errorType ?? 'err'}`,
    })
  }

  /** Заявка на подтверждение → пуш. БЕЗ тела действия: в баннере только кто и что
   *  просит; команда/диф остаются за Access, как требует инвариант контура. */
  async onApprovalRequest(a: { id: string; personality?: string; kind?: string; tool?: string }): Promise<void> {
    const settings = readPushSettings(this.env)
    if (settings.enabled === false) return // аппрувы игнорируют пер-пир мьют, но не глобальный
    if (!this.opts.store.size()) return
    const who = a.personality ?? 'peer'
    const what = a.tool ? `${a.kind ?? 'action'}: ${a.tool}` : (a.kind ?? 'action')
    await this.broadcast({
      title: `${who} needs approval`,
      body: `${what} — open the console to decide`,
      url: '/',
      // Тот же tag на заявку: повторный пуш вытеснит старый баннер, а не удвоит.
      tag: `apv-${a.id}`,
    })
  }
}
