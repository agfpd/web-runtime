// Notices (доки 19): пир онемел из-за ошибки API. Консоль — ЛИЦО доски ядра:
// рендерит, но не резолвит. Тесты держат обязанности клиента из §4 — прежде всего
// №2: нет resetsAtMs ⇒ «неизвестно», НИКОГДА не подставлять 5h/7d из статуслайна
// (это другой лимит; при мёртвом fable ядро намерило 5h 11%, wk 66%).

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer } from '../src/server.ts'
import { PushDispatcher, SubscriptionStore } from '../src/pushService.ts'
import { generateVapidKeys } from '../src/push.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-notices-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

// Живой notice с боевого демона 15.07 (claude, fable исчерпан): resetsAtMs ОТСУТСТВУЕТ.
const REAL_CLAUDE_NOTICE = {
  id: 'n1',
  personality: 'iapeer',
  runtime: 'claude',
  kind: 'peer-mute',
  errorType: 'rate_limit',
  model: 'Fable 5',
  content: "You've reached your Fable 5 limit. Run /usage-credits to continue or switch models with /model.",
  summary: 'iapeer · claude — rate_limit (Fable 5)',
  createdMs: 1784139401263,
  expiresMs: 1784143001263,
  count: 3,
}

const daemon = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: req => {
    const url = new URL(req.url)
    if (url.pathname === '/fleet/v1/notices') return Response.json({ api: 1, notices: [REAL_CLAUDE_NOTICE] })
    if (url.pathname === '/fleet/v1/notices/n1') return Response.json({ api: 1, notice: REAL_CLAUDE_NOTICE })
    return Response.json({ error: 'not found' }, { status: 404 })
  },
})
const root = join(tmp, '.iapeer')
await Bun.write(join(root, 'state', 'iapeer', 'router.json'), JSON.stringify({
  tcp: `http://127.0.0.1:${daemon.port}/mcp`, version: '0.4.94', fleet: 1,
}))
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv
const server = startConsoleServer({ port: 0, owner: 'arthur', hub: new MessageHub(), env, send: async () => ({ ok: true }) })
const base = `http://127.0.0.1:${server.port}`
afterAll(() => { server.stop(true); daemon.stop(true) })

describe('notices — прокси доски ядра', () => {
  test('очередь отдаётся с полным телом и count', async () => {
    const res = await fetch(`${base}/api/notices`)
    const body = (await res.json()) as { notices: Array<Record<string, unknown>> }
    expect(res.status).toBe(200)
    const n = body.notices[0]
    expect(n.personality).toBe('iapeer')
    expect(n.errorType).toBe('rate_limit')
    expect(n.model).toBe('Fable 5')
    expect(n.count).toBe(3)
    expect(n.content).toContain('Fable 5 limit')
    expect(n.resetsAtMs).toBeUndefined() // claude не сообщает — поле отсутствует
  })

  test('одна заявка по id', async () => {
    const res = await fetch(`${base}/api/notices/n1`)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { notice: { id: string } }).notice.id).toBe('n1')
  })

  test('§1: РЕЗОЛВИТЬ НЕЧЕГО — POST на notice не существует', async () => {
    // Notice односторонний: ни approve/deny, ни ack. Консоль не должна выдумывать
    // действие там, где его нет в контракте.
    for (const p of ['/api/notices', '/api/notices/n1']) {
      expect((await fetch(`${base}${p}`, { method: 'POST' })).status).toBe(405)
    }
  })
})

const keys = await generateVapidKeys('https://github.com/agfpd/web-runtime')

describe('пуш о немом пире — обязанность §4.2 (не врать про сброс)', () => {
  const store = new SubscriptionStore(join(tmp, 'subs.jsonl'))
  store.upsert({
    endpoint: 'https://web.push.apple.com/QA/x',
    keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
  })
  let last: { title: string; body: string; tag?: string } | null = null
  const dispatcher = new PushDispatcher({
    store, keys, env,
    fetchImpl: (async () => new Response('', { status: 201 })) as unknown as typeof fetch,
  })
  // перехватываем содержимое пуша до шифрования
  const origBroadcast = dispatcher.broadcast.bind(dispatcher)
  dispatcher.broadcast = async m => { last = m as any; return origBroadcast(m) }

  test('НЕТ resetsAtMs → «reset time unknown», а не выдуманный срок', async () => {
    await dispatcher.onNotice(REAL_CLAUDE_NOTICE)
    expect(last!.title).toBe('iapeer · claude went silent ×3')
    expect(last!.body).toContain('rate_limit')
    expect(last!.body).toContain('Fable 5')
    expect(last!.body).toContain('reset time unknown')
    // ни одного часа/процента из статуслайна — это ДРУГОЙ лимит
    expect(last!.body).not.toMatch(/\d+\s*[чh]/)
    expect(last!.body).not.toContain('%')
  })

  test('ЕСТЬ resetsAtMs (codex) → показываем настоящее время', async () => {
    const at = Date.UTC(2026, 6, 15, 22, 30)
    await dispatcher.onNotice({ ...REAL_CLAUDE_NOTICE, personality: 'linus', runtime: 'codex', model: undefined, resetsAtMs: at, count: 1 })
    expect(last!.title).toBe('linus · codex went silent') // count=1 → без ×N
    expect(last!.body).toContain('resets at')
    expect(last!.body).not.toContain('unknown')
  })

  test('тело пуша НЕ несёт сырой отказ рантайма (инвариант контура)', async () => {
    await dispatcher.onNotice(REAL_CLAUDE_NOTICE)
    expect(last!.body).not.toContain('usage-credits') // содержимое — только за Access
    expect(last!.title + last!.body).not.toContain(REAL_CLAUDE_NOTICE.content)
  })

  test('tag ключуется на СУТЬ, а не на id (id не переживает рестарт демона, §4.5)', async () => {
    await dispatcher.onNotice(REAL_CLAUDE_NOTICE)
    const first = last!.tag
    await dispatcher.onNotice({ ...REAL_CLAUDE_NOTICE, id: 'n99' }) // тот же пир+ошибка, новый id
    expect(last!.tag).toBe(first!) // баннер вытеснит прежний, а не удвоит
  })

  test('§4.4: неизвестный kind/errorType всё равно уведомляет', async () => {
    await dispatcher.onNotice({ id: 'n5', personality: 'doc', runtime: 'codex', kind: 'какой-то-новый-вид', errorType: 'never_seen_error' })
    expect(last!.title).toContain('doc')
    expect(last!.body).toContain('never_seen_error')
  })
})

// Регресс живого дефекта (22:06, iPhone Артура): шесть карточек съели весь экран —
// «ничего не вижу и никак не убрать». Логика «скрыл» тонкая: скрывать надо
// КОНКРЕТНОЕ состояние, а не пира навсегда, иначе dismiss превратится в глушилку.
// Функции чистые — вытаскиваем из клиента и гоняем как обычный JS.
describe('доска notices — «скрыл» не должен глушить сигнал', () => {
  const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
  function extract(name: string): string {
    const start = script.indexOf(`function ${name}(`)
    let depth = 0
    for (let i = script.indexOf('{', start); i < script.length; i++) {
      if (script[i] === '{') depth++
      else if (script[i] === '}' && --depth === 0) return script.slice(start, i + 1)
    }
    throw new Error(name)
  }
  const mk = new Function(
    `const state = { ntcDismissed: {} };
     ${extract('isNotifierNotice')}; ${extract('noticeKey')}; ${extract('isDismissed')};
     return { state, noticeKey, isDismissed };`,
  ) as () => { state: any; noticeKey: (n: any) => string; isDismissed: (n: any) => boolean }

  const notice = { personality: 'boris', runtime: 'claude', kind: 'peer-mute', errorType: 'rate_limit', model: 'Fable 5', count: 1, lastMs: 1000, createdMs: 1000 }

  test('ключ строится по документированным полям, а НЕ по id (§4.5)', () => {
    const { noticeKey } = mk()
    const key = noticeKey(notice)
    expect(key).toBe('boris|claude|peer-mute|rate_limit|Fable 5')
    // id не участвует: он не переживает рестарт демона, а «скрыл» обязан пережить
    expect(noticeKey({ ...notice, id: 'n7' })).toBe(key)
  })

  test('скрытое не всплывает заново (то же состояние)', () => {
    const { state, noticeKey, isDismissed } = mk()
    expect(isDismissed(notice)).toBe(false)
    state.ntcDismissed[noticeKey(notice)] = { count: 1, lastMs: 1000 }
    expect(isDismissed(notice)).toBe(true)
    // рестарт демона выдал новый id — карточка та же, остаётся скрытой
    expect(isDismissed({ ...notice, id: 'n99' })).toBe(true)
  })

  test('НОВАЯ немота того же пира всплывает снова — сигнал не заглушен', () => {
    const { state, noticeKey, isDismissed } = mk()
    state.ntcDismissed[noticeKey(notice)] = { count: 1, lastMs: 1000 }
    expect(isDismissed({ ...notice, count: 2 })).toBe(false) // ещё раз ударился в стену
    expect(isDismissed({ ...notice, lastMs: 5000 })).toBe(false) // свежее событие
  })

  test('другой пир / другая ошибка скрытием не задеты', () => {
    const { state, noticeKey, isDismissed } = mk()
    state.ntcDismissed[noticeKey(notice)] = { count: 1, lastMs: 1000 }
    expect(isDismissed({ ...notice, personality: 'linus' })).toBe(false)
    expect(isDismissed({ ...notice, errorType: 'overloaded' })).toBe(false)
  })
})

describe('notifier delivery incidents', () => {
  const delivery = {
    kind: 'notifier-undelivered', audience: 'owner', id: 'nu-11111111-1111-4111-8111-111111111111',
    revision: 1, recovered: false, counts: { waiting: 1, unknown: 0, expired: 0, accepted: 0 },
    content: 'PRIVATE', summary: 'PRIVATE', errorType: 'PRIVATE', filename: 'PRIVATE', model: 'PRIVATE',
  }
  const second = 'nu-22222222-2222-4222-8222-222222222222'
  const terminal = { ...delivery, revision: 8, recovered: true, counts: { waiting: 0, unknown: 0, expired: 0, accepted: 5 } }
  const old = REAL_CLAUDE_NOTICE

  test('max revision per ID; extra fields never leave the board; old notices unchanged', async () => {
    const { webNotices, incident } = await import('../src/notifierNotice.ts')
    const list = webNotices([delivery, old, terminal, { ...delivery, id: second }, delivery, terminal])
    expect(list).toHaveLength(3)
    expect(list[0]).toMatchObject({ revision: 8, recovered: true })
    expect(list[1]).toBe(old)
    expect(list[2].id).toBe(second)
    expect(JSON.stringify(list)).not.toContain('PRIVATE')
    expect(incident({ ...terminal, counts: { ...terminal.counts, expired: 1 } })).toMatchObject({ recovered: false })
    expect(incident({ ...delivery, unclassified: 1 })).toMatchObject({ counts: delivery.counts, unclassified: 1 })
    expect(incident({ ...delivery, unclassified: 2 })).not.toHaveProperty('unclassified')
    for (const patch of [{ audience: 'operator' }, { id: 'PRIVATE' }, { revision: 0 }, { revision: 1.5 },
      { counts: { ...delivery.counts, waiting: -1 } }, { counts: { ...delivery.counts, accepted: 'PRIVATE' } }])
      expect(incident({ ...delivery, ...patch })).toBeNull()
  })

  test('one neutral banner per new open ID, silence on seed, terminal, duplicate and late revision', async () => {
    const store = new SubscriptionStore(join(tmp, 'only-in-test.jsonl'))
    store.upsert({ endpoint: 'https://fixture.invalid', keys: { auth: 'never', p256dh: 'used' } })
    const out: any[] = []
    const dispatcher = new PushDispatcher({ store, keys, env, fetchImpl: (() => { throw Error('no network') }) as any })
    dispatcher.broadcast = async m => { out.push(m); return { sent: 0, gone: 0, failed: 0 } }
    const seed = { ...delivery, id: 'nu-33333333-3333-4333-8333-333333333333' }
    await dispatcher.onNotice(seed, true)
    await dispatcher.onNotice({ ...seed, revision: 2 })
    const ended = { ...terminal, id: 'nu-44444444-4444-4444-8444-444444444444' }
    await dispatcher.onNotice(ended)
    await dispatcher.onNotice({ ...delivery, id: ended.id })
    expect(out).toEqual([])
    await Promise.all(Array.from({ length: 100 }, (_, i) => dispatcher.onNotice({ ...delivery, revision: i + 1 })))
    await dispatcher.onNotice(terminal)
    await dispatcher.onNotice({ ...delivery, id: second })
    expect(out.map(m => m.tag)).toEqual(['notice-' + delivery.id, 'notice-' + second])
    const gap = { ...delivery, kind: 'delivery-audit-gap', id: delivery.id.replace('nu-', 'gap-') }
    const { webNotices } = await import('../src/notifierNotice.ts')
    const safe = webNotices([gap, gap])
    expect(safe).toEqual([{ kind: gap.kind, id: gap.id, audience: 'owner', revision: 1 }])
    await dispatcher.onNotice(gap)
    await dispatcher.onNotice(gap)
    expect(out[2].title).toBe('Delivery audit gap')
    const restarted = new PushDispatcher({ store, keys, env })
    restarted.broadcast = dispatcher.broadcast
    await restarted.onNotice(gap)
    await restarted.onNotice(delivery)
    expect(out).toHaveLength(3)
    const silent = { ...delivery, kind: 'monitor-silent', id: delivery.id.replace('nu-', 'ms-') }
    const restored = { ...silent, revision: 2, recovered: true }
    expect(webNotices([silent, restored, silent])).toEqual([
      { kind: silent.kind, id: silent.id, audience: 'owner', revision: 2, recovered: true },
    ])
    expect(webNotices([{ ...silent, recovered: true }, { ...restored, revision: 3 }])).toEqual([])
    await dispatcher.onNotice(silent)
    const afterRestart = new PushDispatcher({ store, keys, env })
    afterRestart.broadcast = dispatcher.broadcast
    await afterRestart.onNotice(silent)
    await afterRestart.onNotice(restored)
    await afterRestart.onNotice({ ...restored, id: second.replace('nu-', 'ms-') })
    expect(out).toHaveLength(4)
    expect(out[3].body).toContain('The iapeer-monitor log')
    expect(JSON.stringify(out)).not.toMatch(/PRIVATE|went silent|reset|API error/)
  })
})
