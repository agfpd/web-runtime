// Web Push: криптоядро. Здесь ошибка молча превращается в «пуши не доходят», и
// наблюдением её не поймать — поэтому шифрование проверяется ВЕКТОРОМ из RFC 8291
// §5 (единственный способ доказать, что мы шифруем ровно так, как ждёт браузер),
// а VAPID — разбором и верификацией подписи, а не «строка похожа на JWT».

import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PushDispatcher, SubscriptionStore } from '../src/pushService.ts'
import { MessageHub } from '../src/server.ts'
import { extractIapEnvelopes, parseIapEnvelope } from '../src/envelope.ts'
import { describe, expect, test } from 'bun:test'
import {
  PUSH_PLAINTEXT_MAX,
  b64urlDecode,
  b64urlEncode,
  encryptPushPayload,
  generateVapidKeys,
  previewText,
  pushOrigin,
  resetVapidJwtCache,
  sendPush,
  signVapidJwt,
  topicFor,
  vapidAuthHeader,
  type PushSubscriptionJson,
  type VapidKeys,
} from '../src/push.ts'

describe('base64url', () => {
  test('круговой обход, без паддинга, url-safe алфавит', () => {
    const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255, 62, 63])
    const enc = b64urlEncode(bytes)
    expect(enc).not.toContain('=')
    expect(enc).not.toContain('+')
    expect(enc).not.toContain('/')
    expect([...b64urlDecode(enc)]).toEqual([...bytes])
  })
  test('декодирует вход без паддинга (так приходят ключи подписки)', () => {
    expect([...b64urlDecode('AQID')]).toEqual([1, 2, 3])
    expect(b64urlDecode('BP4').length).toBe(2)
  })
})

// ── ВЕКТОР RFC 8291 §5 ────────────────────────────────────────────────────────
// Единственный честный способ проверить шифрование: подставить те же ключи и salt,
// что в примере спеки, и сверить байты результата с эталоном. Если сойдётся —
// браузер расшифрует; если нет — пуши будут молча «не доходить».
describe('encryptPushPayload — вектор RFC 8291 §5', () => {
  const RFC = {
    plaintext: 'When I grow up, I want to be a watermelon',
    uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
    authSecret: 'BTBZMqHH6r4Tts7J_aSIgg',
    asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
    // эталонное тело из спеки (заголовок + шифртекст)
    expected:
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
      'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
      'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  }

  /** Ключи сервера из спеки: приватный d + публичный raw → CryptoKeyPair (jwk). */
  async function importAsKeys(): Promise<CryptoKeyPair> {
    const pub = b64urlDecode(RFC.asPublic)
    const x = b64urlEncode(pub.slice(1, 33))
    const y = b64urlEncode(pub.slice(33, 65))
    const privateKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x, y, d: RFC.asPrivate, ext: true },
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    )
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x, y, ext: true },
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      [],
    )
    return { privateKey, publicKey }
  }

  test('шифртекст байт-в-байт совпадает с эталоном спеки', async () => {
    const sub: PushSubscriptionJson = {
      endpoint: 'https://push.example/x',
      keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret },
    }
    const out = await encryptPushPayload(new TextEncoder().encode(RFC.plaintext), sub, {
      salt: b64urlDecode(RFC.salt),
      serverKeys: await importAsKeys(),
    })
    expect(b64urlEncode(out.body)).toBe(RFC.expected)
  })

  test('шифртекст расшифровывается ключом получателя (полный круг)', async () => {
    // Проверяем с ДРУГОЙ стороны: берём приватный ключ «браузера» из спеки и
    // разбираем наш вывод так же, как это делает WebKit.
    const sub: PushSubscriptionJson = {
      endpoint: 'https://push.example/x',
      keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret },
    }
    const out = await encryptPushPayload(new TextEncoder().encode(RFC.plaintext), sub, {
      salt: b64urlDecode(RFC.salt),
      serverKeys: await importAsKeys(),
    })
    expect(await decrypt(out)).toBe(RFC.plaintext)
  })

  async function decrypt(out: {body: Uint8Array}) {
    const uaPub = b64urlDecode(RFC.uaPublic)
    const uaPriv = await crypto.subtle.importKey(
      'jwk',
      {
        kty: 'EC', crv: 'P-256',
        x: b64urlEncode(uaPub.slice(1, 33)), y: b64urlEncode(uaPub.slice(33, 65)),
        d: RFC.uaPrivate, ext: true,
      },
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    )
    // разбор заголовка aes128gcm: salt(16) rs(4) idlen(1) as_public(65)
    const salt = out.body.slice(0, 16)
    const idlen = out.body[20]
    const asPub = out.body.slice(21, 21 + idlen)
    const cipher = out.body.slice(21 + idlen)
    const asKey = await crypto.subtle.importKey('raw', asPub as unknown as ArrayBuffer, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, uaPriv, 256))
    const enc = new TextEncoder()
    const hk = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) => {
      const k = await crypto.subtle.importKey('raw', ikm as unknown as ArrayBuffer, 'HKDF', false, ['deriveBits'])
      return new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: s as unknown as ArrayBuffer, info: info as unknown as ArrayBuffer }, k, len * 8))
    }
    const cat = (...p: Uint8Array[]) => {
      const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0))
      let a = 0
      for (const x of p) { o.set(x, a); a += x.length }
      return o
    }
    const ikm = await hk(b64urlDecode(RFC.authSecret), shared, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32)
    const cek = await hk(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
    const nonce = await hk(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)
    const aes = await crypto.subtle.importKey('raw', cek as unknown as ArrayBuffer, 'AES-GCM', false, ['decrypt'])
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as unknown as ArrayBuffer, tagLength: 128 }, aes, cipher as unknown as ArrayBuffer))
    expect(plain[plain.length - 1]).toBe(0x02) // разделитель последней записи
    return new TextDecoder().decode(plain.slice(0, -1))
  }

  test('acceptance: wire → hub → encrypted loopback push; history retains raw diagnostics', async () => {
    const root = mkdtempSync(join(tmpdir(), 'push-acceptance-'))
    const received: Uint8Array[] = []
    const receiver = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      if (req.method !== 'POST' || req.headers.get('content-encoding') !== 'aes128gcm'
        || !req.headers.get('authorization')?.startsWith('vapid ')) return new Response(null, { status: 400 })
      received.push(new Uint8Array(await req.arrayBuffer()))
      return new Response(null, { status: 201 })
    } })
    try {
      const store = new SubscriptionStore(join(root, 'subscriptions'))
      store.upsert({ endpoint: 'http://127.0.0.1:' + receiver.port, keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret } })
      const logs: string[] = []
      const push = new PushDispatcher({ env: { IAPEER_ROOT: root, HOME: root }, store,
        keys: await generateVapidKeys('mailto:test@example.invalid'), log: (e, f) => logs.push(JSON.stringify([e,f])) })
      const hub = new MessageHub()
      let done: Promise<void> | undefined
      hub.subscribe(m => { done = push.onInboundMessage(m) })
      const topic = 'delivery-acceptance'
      const event = { event: topic, outcome: 'delivered', deliveryId: crypto.randomUUID(), recipient: 'codex-secret',
        originalEnvelope: '<iap>secret</iap>', reason: 'secret' }
      async function wire(data: unknown, peer = 'iapeer-system', runtime = 'core', label = topic) {
        const text = typeof data === 'string' ? data : JSON.stringify(data)
        const xml = `<iap from-personality="${peer}" from-runtime="${runtime}" from-intelligence="absent" topic="${label}">
<message><![CDATA[${text}]]></message></iap>`
        const { envelopes } = extractIapEnvelopes(xml)
        hub.recordInbound(parseIapEnvelope(envelopes[0]))
        await done
        expect(hub.list().at(-1)?.text).toBe(text)
      }
      const notice = { id: 'n1', kind: topic, errorType: 'secret', personality: 'secret', model: 'secret',
        content: JSON.stringify(event) }
      await wire(event)
      await wire({ ...event, originalEnvelope: undefined, originalEnvelopeFile: '/secret' })
      await push.onNotice(notice)
      await push.onNotice({ ...notice, audience: 'operator', content: 'secret' })
      expect(received.length).toBe(0)
      await wire({ ...event, outcome: 'failed', operatorResolved: true })
      await wire({ ...event, outcome: 'unresolved' })
      await wire({ ...event, outcome: 'dismissed' })
      await wire('secret malformed')
      await wire({ ...event, outcome: 'future' })
      await push.onNotice({ ...notice, content: JSON.stringify({ ...event, outcome: 'failed' }) })
      await push.onNotice({ ...notice, content: 'secret' })
      expect(received.length).toBe(7)
      const rows = await Promise.all(received.map(async body => JSON.parse(await decrypt({ body }))))
      expect(rows.map(x => x.body)).toEqual(['Delivery failed', 'Delivery not confirmed', 'Delivery case closed',
        'Delivery not confirmed', 'Delivery not confirmed', 'Delivery failed', 'Delivery not confirmed'])
      expect(JSON.stringify([rows,logs])).not.toMatch(/secret|originalEnvelope|retry|resend|went silent/i)
      await wire(event, 'echo')
      await wire(event, 'iapeer-system', 'codex')
      await wire('regular answer', 'iapeer-system', 'core', 'other')
      await push.onApprovalRequest({ id: 'a', personality: 'echo' })
      await push.onNotice({ id: 'n2', kind: 'peer-mute', personality: 'echo' })
      expect(received.length).toBe(12)
      const regular = await Promise.all(received.slice(7).map(async body => JSON.parse(await decrypt({ body }))))
      expect(regular[0].body).toContain(topic)
      expect(regular[1].body).toContain(topic)
      expect(regular[2].body).toBe('regular answer')
      expect(regular[3].title).toContain('approval')
      expect(regular[4].title).toContain('went silent')
      expect(store.size()).toBe(1)
    } finally {
      receiver.stop(true)
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('каждый вызов даёт новые salt и эфемерный ключ (без инъекции)', async () => {
    const sub: PushSubscriptionJson = {
      endpoint: 'https://push.example/x',
      keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret },
    }
    const a = await encryptPushPayload(new TextEncoder().encode('x'), sub)
    const b = await encryptPushPayload(new TextEncoder().encode('x'), sub)
    expect(b64urlEncode(a.salt)).not.toBe(b64urlEncode(b.salt))
    expect(b64urlEncode(a.serverPublic)).not.toBe(b64urlEncode(b.serverPublic))
  })

  test('слишком большой payload отвергается ДО отправки (Apple: PayloadTooLarge)', async () => {
    const sub: PushSubscriptionJson = {
      endpoint: 'https://push.example/x',
      keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret },
    }
    await expect(encryptPushPayload(new Uint8Array(PUSH_PLAINTEXT_MAX + 1), sub)).rejects.toThrow(/too large/)
  })
})

// ── VAPID (RFC 8292) ──────────────────────────────────────────────────────────

describe('VAPID', () => {
  test('ключи: P-256, публичный — 65 байт uncompressed (0x04)', async () => {
    const keys = await generateVapidKeys('mailto:owner@example.com')
    const pub = b64urlDecode(keys.publicKey)
    expect(pub.length).toBe(65)
    expect(pub[0]).toBe(0x04)
  })

  test('JWT: claims по требованиям Apple и ПОДПИСЬ реально верифицируется', async () => {
    const keys = await generateVapidKeys('mailto:owner@example.com')
    const now = 1784131200
    const jwt = await signVapidJwt(keys, 'https://web.push.apple.com', now)
    const [h, p, s] = jwt.split('.')
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)))
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)))
    expect(header.alg).toBe('ES256') // единственный допустимый
    expect(payload.aud).toBe('https://web.push.apple.com') // ORIGIN, не полный путь
    expect(payload.sub).toBe('mailto:owner@example.com') // Apple требует
    expect(payload.exp - now).toBeLessThanOrEqual(24 * 3600) // RFC: не дальше суток
    expect(payload.exp).toBeGreaterThan(now)
    // подпись — raw r‖s, 64 байта; проверяем криптографически, а не «похоже на JWT»
    const sig = b64urlDecode(s)
    expect(sig.length).toBe(64)
    const pub = b64urlDecode(keys.publicKey)
    const verifyKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33, 65)), ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      sig as unknown as ArrayBuffer,
      new TextEncoder().encode(`${h}.${p}`) as unknown as ArrayBuffer,
    )
    expect(ok).toBe(true)
  })

  test('aud берётся из ORIGIN эндпоинта подписки', () => {
    expect(pushOrigin('https://web.push.apple.com/QA/very/long/path?x=1')).toBe('https://web.push.apple.com')
    expect(pushOrigin('https://fcm.googleapis.com/fcm/send/abc')).toBe('https://fcm.googleapis.com')
  })

  test('заголовок Authorization и КЭШ JWT (Apple: не чаще раза в час)', async () => {
    resetVapidJwtCache()
    const keys = await generateVapidKeys('mailto:owner@example.com')
    const first = await vapidAuthHeader(keys, 'https://web.push.apple.com/QA/abc')
    const second = await vapidAuthHeader(keys, 'https://web.push.apple.com/QA/другой-путь')
    expect(first).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/)
    expect(first).toContain(`k=${keys.publicKey}`) // Apple: k должен совпасть с applicationServerKey
    expect(second).toBe(first) // тот же origin → тот же токен, перевыпуска нет
  })
})

// ── отправка ──────────────────────────────────────────────────────────────────

describe('sendPush — контракт с пуш-сервисом', () => {
  const sub: PushSubscriptionJson = {
    endpoint: 'https://web.push.apple.com/QA/abc',
    keys: {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
  }
  let keys: VapidKeys

  test('заголовки: TTL, Urgency high, aes128gcm, VAPID; тело зашифровано', async () => {
    keys = await generateVapidKeys('mailto:owner@example.com')
    let seen: { url: string; init: RequestInit } | null = null
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, init }
      return new Response('', { status: 201 })
    }) as unknown as typeof fetch
    const r = await sendPush(sub, { title: 'boris', body: 'ответил', tag: 'msg-boris' }, keys, fake)
    expect(r.ok).toBe(true)
    const h = seen!.init.headers as Record<string, string>
    expect(seen!.url).toBe(sub.endpoint)
    expect(h.TTL).toBe('600')
    expect(h.Urgency).toBe('high') // ответ ждут; у аппрува дедлайн 300с
    expect(h['Content-Encoding']).toBe('aes128gcm')
    expect(h.Authorization).toContain('vapid t=')
    // ЖИЛ БАГ: здесь стояло `toBe('msg-boris')` — тест закреплял НАШЕ допущение
    // (Topic = очищенный тег), а не контракт Apple. Он был зелёным, пока пуши
    // владельцу молча не доходили: Apple декодирует Topic как base64url, а длина
    // 9 (≡1 mod 4) для base64 невозможна → 400 BadWebPushTopic.
    expect(h.Topic).toBe(await topicFor('msg-boris'))
    // тело — не открытый текст
    const body = new Uint8Array(seen!.init.body as ArrayBuffer)
    expect(new TextDecoder().decode(body)).not.toContain('ответил')
    expect(body.length).toBeGreaterThan(86)
  })

  test('Topic валиден для Apple при ЛЮБОМ теге: ≤32, url-safe, НЕ пуст, декодируем', async () => {
    let seen: Record<string, string> = {}
    const fake = (async (_u: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>
      return new Response('', { status: 201 })
    }) as unknown as typeof fetch
    // Тег-людоед: кириллица, спецсимволы, длина за пределом. Прежняя чистка на
    // «чисто кириллическом» теге давала ПУСТОЙ Topic — и `*` в старом regexp это
    // пропускал. Теперь топик строится хешом и валиден по построению.
    for (const tag of ['аппрув/пира:боря!!' + 'x'.repeat(40), 'онемел', 'msg-boris']) {
      await sendPush(sub, { title: 't', body: 'b', tag }, keys, fake)
      expect(seen.Topic.length).toBeLessThanOrEqual(32) // предел RFC 8030
      expect(seen.Topic.length).toBeGreaterThan(0) // пустой Topic = BadWebPushTopic
      expect(seen.Topic).toMatch(/^[A-Za-z0-9_-]+$/) // + а не *: пустое недопустимо
      expect(seen.Topic.length % 4).not.toBe(1) // невозможная для base64 длина
      expect(() => b64urlDecode(seen.Topic)).not.toThrow()
    }
  })

  test('410 и 404 → подписка мертва (gone), а не «повторить»', async () => {
    for (const status of [410, 404]) {
      const fake = (async () => new Response('{"reason":"ExpiredToken"}', { status })) as unknown as typeof fetch
      const r = await sendPush(sub, { title: 't', body: 'b' }, keys, fake)
      expect(r.ok).toBe(false)
      expect((r as { gone: boolean }).gone).toBe(true)
    }
  })

  test('429 → не gone, отдаёт retry-after для бэкоффа', async () => {
    const fake = (async () => new Response('{"reason":"TooManyRequests"}', { status: 429, headers: { 'retry-after': '30' } })) as unknown as typeof fetch
    const r = await sendPush(sub, { title: 't', body: 'b' }, keys, fake)
    expect(r.ok).toBe(false)
    expect((r as { gone: boolean }).gone).toBe(false)
    expect((r as { retryAfterSec?: number }).retryAfterSec).toBe(30)
  })

  test('сеть упала → честный неуспех, без исключения наружу', async () => {
    const fake = (async () => { throw new Error('network down') }) as unknown as typeof fetch
    const r = await sendPush(sub, { title: 't', body: 'b' }, keys, fake)
    expect(r.ok).toBe(false)
    expect((r as { detail: string }).detail).toContain('network down')
  })
})

describe('previewText — секьюрити-инвариант тела пуша', () => {
  test('режет длинное и схлопывает переводы строк', () => {
    expect(previewText('строка\nвторая   третья')).toBe('строка вторая третья')
    const long = previewText('я'.repeat(500))
    expect(long.length).toBe(120)
    expect(long.endsWith('…')).toBe(true)
  })
})

// Регресс живого бага (20:03, телефон Артура): пуши молча не доходили, Apple
// отвечал 403 BadJwtToken. Корень — выдуманный дефолт `mailto:<owner>@localhost`:
// адреса владельца пакет не знает, а правдоподобная подделка была отвергнута
// целиком. Тест не даёт фейку вернуться.
describe('VAPID subject — регресс BadJwtToken', () => {
  test('дефолт — валидный URI, а не выдуманная почта', async () => {
    const { DEFAULT_PUSH_SUBJECT } = await import('../src/push.ts')
    expect(DEFAULT_PUSH_SUBJECT).toMatch(/^https:\/\//)
    expect(DEFAULT_PUSH_SUBJECT).not.toContain('localhost')
    expect(() => new URL(DEFAULT_PUSH_SUBJECT)).not.toThrow()
  })

  test('sub попадает в JWT как есть и остаётся валидным URI', async () => {
    const keys = await generateVapidKeys('https://github.com/agfpd/web-runtime')
    const jwt = await signVapidJwt(keys, 'https://web.push.apple.com')
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(jwt.split('.')[1])))
    // Apple: BadJwtToken, если sub не URL и не mailto: — проверяем разбором
    expect(payload.sub).toBe('https://github.com/agfpd/web-runtime')
    expect(/^(https?:|mailto:)/.test(payload.sub)).toBe(true)
    expect(() => new URL(payload.sub)).not.toThrow()
  })
})

// ── Topic (RFC 8030) — регресс «пуши владельцу молчали» ────────────────────────
// Apple декодирует Topic как base64url: длина ≡1 (mod 4) невозможна для base64 и
// даёт 400 BadWebPushTopic. Живой замер 16.07: 6/6 тегов длины ≡1 mod 4 с разным
// содержимым отвергнуты, длины ≡0 mod 4 в тот же endpoint доставлялись.
// `msg-boris` (9 символов) ⇒ владелец не видел баннеров о сообщениях НИ РАЗУ.
describe('topicFor — Topic валиден ПО ПОСТРОЕНИЮ, а не после чистки', () => {
  const B64URL = /^[A-Za-z0-9_-]+$/

  test('боевые теги, включая молча падавшие, дают валидный Topic', async () => {
    const tags = [
      'msg-boris',          // 9 ≡1 mod 4 — ровно тот, что убивал пуши владельцу
      'notice-iapeer-429',  // 17 ≡1 mod 4 — отказ 16.07 10:21
      'msg-doc',
      'apv-og-5a52fced',
      'notice-mergemind-429',
    ]
    for (const tag of tags) {
      const topic = await topicFor(tag)
      expect(topic.length).toBe(24)
      expect(topic.length % 4).not.toBe(1) // невозможная для base64 длина
      expect(topic.length).toBeLessThanOrEqual(32) // предел RFC 8030
      expect(B64URL.test(topic)).toBe(true)
      expect(() => b64urlDecode(topic)).not.toThrow() // Apple ДЕКОДИРУЕТ — обязано
    }
  })

  test('теги, на которых прежняя чистка давала пустой/битый Topic', async () => {
    // Кириллица/эмодзи прежде вычищались в '' → пустой заголовок → BadWebPushTopic.
    for (const tag of ['онемел', '📎', '', 'a', '—·—']) {
      const topic = await topicFor(tag)
      expect(topic.length).toBe(24)
      expect(B64URL.test(topic)).toBe(true)
    }
  })

  test('детерминирован (коалесцирование живо) и различает теги', async () => {
    expect(await topicFor('msg-boris')).toBe(await topicFor('msg-boris'))
    expect(await topicFor('msg-boris')).not.toBe(await topicFor('msg-doc'))
  })

  test('sendPush ставит валидный Topic в заголовок; без тега заголовка нет', async () => {
    const keys = await generateVapidKeys('https://example.com')
    // ключи получателя — из вектора RFC 8291 §5 (заведомо валидные)
    const sub: PushSubscriptionJson = {
      endpoint: 'https://web.push.apple.com/abc',
      keys: {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
    }
    let seen: Record<string, string> = {}
    const fakeFetch = (async (_u: unknown, init: { headers: Record<string, string> }) => {
      seen = init.headers
      return new Response('', { status: 201 })
    }) as unknown as typeof fetch
    const r = await sendPush(sub, { title: 't', body: 'b', url: '/', tag: 'msg-boris' }, keys, fakeFetch)
    expect(r.ok).toBe(true)
    expect(seen.Topic).toBe(await topicFor('msg-boris'))
    expect(seen.Topic.length % 4).not.toBe(1)

    await sendPush(sub, { title: 't', body: 'b', url: '/' }, keys, fakeFetch)
    expect(seen.Topic).toBeUndefined() // нет тега — нет заголовка (а не пустой)
  })
})
