// Web Push — своя реализация RFC 8291 (шифрование) + RFC 8292 (VAPID) на WebCrypto.
//
// ПОЧЕМУ НЕ ПАКЕТ web-push: он застыл на 3.6.7 (январь 2024) и тянет 5 зависимостей,
// а у консоли инвариант «self-contained, ноль внешних зависимостей». Всё нужное
// (ECDH P-256, HKDF-SHA256, AES-128-GCM, ES256) есть в WebCrypto самого Bun, а
// криптография тут детерминированная — покрывается тестами по векторам RFC.
//
// Что важно знать про Apple (сверено по свежим докам, не по памяти):
//   • аккаунт разработчика НЕ нужен — это чистый RFC-web-push через web.push.apple.com;
//   • VAPID обязателен: ES256, aud = ORIGIN пуш-сервиса, exp ≤ 24ч, sub обязателен;
//     JWT не перевыпускать чаще раза в час (требование Apple) — отсюда кэш токена;
//   • payload ≤ 4КБ (шифрованный); в баннере iOS видны ТОЛЬКО title и body;
//   • 410 (и 404 у Apple) = подписка мертва → удалять, а не долбиться.

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { RUNTIME } from './constants.ts'
import { resolveIapeerRoot } from './manifest.ts'
import { writeJsonAtomic } from './fsAtomic.ts'

export interface PushSubscriptionJson {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** Subject по умолчанию (RFC 8292: кому писать по поводу этих пушей).
 *
 *  ПОЧЕМУ URL ПРОЕКТА, А НЕ ПОЧТА ВЛАДЕЛЬЦА: адреса владельца пакет не знает и
 *  выдумывать его не имеет права. Прежний дефолт `mailto:<owner>@localhost` был
 *  ровно таким выдуманным правдоподобием — и Apple честно отверг его целиком:
 *  403 BadJwtToken, пуши молча не доходили. Валидный https-URI пакета — правда,
 *  которую можно проверить (Apple принял: 201). Оператор с настоящим контактом
 *  ставит WEB_RUNTIME_PUSH_SUBJECT. */
export const DEFAULT_PUSH_SUBJECT = 'https://github.com/agfpd/web-runtime'

export interface VapidKeys {
  /** base64url, uncompressed P-256 point (65 байт) — уходит клиенту в applicationServerKey. */
  publicKey: string
  /** base64url, pkcs8 приватный ключ. СЕКРЕТ: только файл 0600, никаких логов и argv. */
  privateKey: string
  /** RFC 8292: sub обязателен у Apple — mailto:/https: URI. */
  subject: string
}

// ── base64url ─────────────────────────────────────────────────────────────────

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function b64urlDecode(value: string): Uint8Array {
  const pad = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = pad + '='.repeat((4 - (pad.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

// ── VAPID ─────────────────────────────────────────────────────────────────────

export function vapidFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveIapeerRoot(env), 'runtimes', RUNTIME, 'vapid.json')
}

/** Пара ключей VAPID: ECDSA P-256 (ES256 — единственный допустимый алгоритм). */
export async function generateVapidKeys(subject: string): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) // 65 байт, 0x04|X|Y
  const priv = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return { publicKey: b64urlEncode(pub), privateKey: b64urlEncode(priv), subject }
}

/** Ключи с диска или новые. Файл 0600: приватный ключ — секрет уровня двери во флот. */
export async function loadOrCreateVapid(
  subject: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VapidKeys> {
  const path = vapidFilePath(env)
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<VapidKeys>
      if (raw.publicKey && raw.privateKey) {
        return { publicKey: raw.publicKey, privateKey: raw.privateKey, subject: raw.subject || subject }
      }
    } catch {
      // битый файл не должен ронять консоль: перевыпустим (старые подписки умрут
      // с 403/VapidPkHashMismatch и будут вычищены по ответу пуш-сервиса)
    }
  }
  const keys = await generateVapidKeys(subject)
  writeJsonAtomic(path, keys, 0o600)
  return keys
}

/** Origin пуш-сервиса — именно он идёт в aud (Apple: BadJwtToken, если это не origin). */
export function pushOrigin(endpoint: string): string {
  return new URL(endpoint).origin
}

const JWT_TTL_SEC = 12 * 3600 // ≤24ч по RFC; берём с запасом

/** JWT ES256 для VAPID. Подпись WebCrypto отдаёт как raw r‖s (64 байта) — ровно то,
 *  что нужно JWS, без DER-перекодировки. */
export async function signVapidJwt(keys: VapidKeys, audience: string, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const header = b64urlEncode(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const payload = b64urlEncode(
    utf8(JSON.stringify({ aud: audience, exp: nowSec + JWT_TTL_SEC, sub: keys.subject })),
  )
  const key = await crypto.subtle.importKey(
    'pkcs8',
    b64urlDecode(keys.privateKey) as unknown as ArrayBuffer,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${header}.${payload}`) as unknown as ArrayBuffer),
  )
  return `${header}.${payload}.${b64urlEncode(sig)}`
}

// Кэш JWT по origin: Apple прямо требует не перевыпускать чаще раза в час.
const jwtCache = new Map<string, { token: string; until: number }>()

export async function vapidAuthHeader(keys: VapidKeys, endpoint: string): Promise<string> {
  const origin = pushOrigin(endpoint)
  const cached = jwtCache.get(origin)
  const now = Date.now()
  if (cached && cached.until > now) return `vapid t=${cached.token}, k=${keys.publicKey}`
  const token = await signVapidJwt(keys, origin)
  jwtCache.set(origin, { token, until: now + 6 * 3600_000 })
  return `vapid t=${token}, k=${keys.publicKey}`
}

/** Только для тестов: сбросить кэш JWT. */
export function resetVapidJwtCache(): void {
  jwtCache.clear()
}

// ── RFC 8291: шифрование payload (aes128gcm) ──────────────────────────────────

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm as unknown as ArrayBuffer, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as unknown as ArrayBuffer, info: info as unknown as ArrayBuffer },
    key,
    length * 8,
  )
  return new Uint8Array(bits)
}

/** Полезная нагрузка ≈ 4096 − 86 (заголовок aes128gcm) − 16 (GCM tag) − 1 (разделитель). */
export const PUSH_PLAINTEXT_MAX = 3993

export interface EncryptedPush {
  body: Uint8Array
  salt: Uint8Array
  serverPublic: Uint8Array
}

/** Зашифровать тело для подписки (RFC 8291 §3.1). Ровно ОДНА запись — так требует
 *  спека для application server'ов. salt/ключ инъектируются в тестах ради векторов. */
export async function encryptPushPayload(
  plaintext: Uint8Array,
  sub: PushSubscriptionJson,
  inject?: { salt?: Uint8Array; serverKeys?: CryptoKeyPair },
): Promise<EncryptedPush> {
  if (plaintext.length > PUSH_PLAINTEXT_MAX) {
    throw new Error(`push payload too large: ${plaintext.length} > ${PUSH_PLAINTEXT_MAX}`)
  }
  const uaPublicRaw = b64urlDecode(sub.keys.p256dh)
  const authSecret = b64urlDecode(sub.keys.auth)
  const salt = inject?.salt ?? crypto.getRandomValues(new Uint8Array(16))

  const serverKeys =
    inject?.serverKeys ??
    (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']))
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey('raw', serverKeys.publicKey))

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicRaw as unknown as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, serverKeys.privateKey, 256),
  )

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info\0" || ua_public || as_public, 32)
  const ikm = await hkdf(authSecret, shared, concat(utf8('WebPush: info\0'), uaPublicRaw, serverPublic), 32)
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12)

  const aesKey = await crypto.subtle.importKey('raw', cek as unknown as ArrayBuffer, 'AES-GCM', false, ['encrypt'])
  // Разделитель 0x02 = последняя (и единственная) запись.
  const padded = concat(plaintext, new Uint8Array([0x02]))
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as unknown as ArrayBuffer, tagLength: 128 },
      aesKey,
      padded as unknown as ArrayBuffer,
    ),
  )

  // Заголовок RFC 8188: salt(16) ‖ rs(4, BE) ‖ idlen(1) ‖ as_public(65)
  const rs = new Uint8Array(4)
  new DataView(rs.buffer).setUint32(0, 4096, false)
  const header = concat(salt, rs, new Uint8Array([serverPublic.length]), serverPublic)
  return { body: concat(header, cipher), salt, serverPublic }
}

// ── отправка ──────────────────────────────────────────────────────────────────

/** Длина base64-строки, которую Apple ПРИНИМАЕТ. 24 — не «на глаз»: ровно такой
 *  топик (`notice-iapeer-memory-<err>`) живьём доставлялся 15.07, то есть длина
 *  доказана продом; 32 — предел RFC 8030, к границе не жмёмся. 24 символа base64 =
 *  18 байт хеша = 144 бита против коллизий, чего с запасом хватает. */
const TOPIC_LEN = 24

/** Topic для RFC 8030 из нашего тега коалесцирования.
 *
 *  Apple ДЕКОДИРУЕТ Topic как base64url и отвергает недекодируемое — `400
 *  BadWebPushTopic`. Длина ≡1 (mod 4) — ЕДИНСТВЕННАЯ невозможная для base64, и она
 *  била нас молча: `msg-boris` = 9 символов ⇒ пуш владельцу о сообщении от boris
 *  не доходил НИ РАЗУ (проверено живьём: 6/6 тегов длины ≡1 mod 4 с разным
 *  содержимым → BadWebPushTopic; топики длины ≡0 mod 4 в тот же endpoint
 *  доставлялись). Прежний код «санитайзил» алфавит и резал до 32 — обе проверки
 *  проходили, а длина оставалась невалидной: тихий отказ на четверти всех тегов.
 *
 *  Поэтому топик не САНИТАЙЗИМ, а СТРОИМ валидным по построению: base64url от
 *  SHA-256 тега. Алфавит и длина корректны всегда, каким бы тег ни был (кириллица,
 *  эмодзи, пусто после чистки — прежде это давало пустой заголовок). Детерминирован:
 *  один тег → один топик, коалесцирование очереди живо. */
export async function topicFor(tag: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8(tag) as unknown as ArrayBuffer)
  return b64urlEncode(new Uint8Array(digest)).slice(0, TOPIC_LEN)
}

export type PushSendResult =
  | { ok: true; status: number }
  | { ok: false; skipped: true }
  /** Подписка мертва (410, у Apple также 404) — вычистить из стора. */
  | { ok: false; gone: true; status: number; detail: string }
  | { ok: false; gone: false; status: number; detail: string; retryAfterSec?: number }

export interface PushMessage {
  title: string
  body: string
  /** Куда вести по тапу (у нас всегда сама консоль). */
  url?: string
  /** Коалесцирование: новый пуш с тем же tag вытесняет старый баннер. */
  tag?: string
  /** Opaque single-use locator for a direct Web reply. */
  route?: string
}

export async function sendPush(
  sub: PushSubscriptionJson,
  message: PushMessage,
  keys: VapidKeys,
  fetchImpl: typeof fetch = fetch,
  allowed?: () => boolean,
): Promise<PushSendResult> {
  let encrypted: EncryptedPush
  try {
    encrypted = await encryptPushPayload(utf8(JSON.stringify(message)), sub)
  } catch (err) {
    return { ok: false, gone: false, status: 0, detail: err instanceof Error ? err.message : String(err) }
  }
  const headers: Record<string, string> = {
    TTL: '600',
    // Оба наших повода срочные: ответ пира ждут, у аппрува дедлайн 300с.
    Urgency: 'high',
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    Authorization: await vapidAuthHeader(keys, sub.endpoint),
  }
  if (message.tag) headers.Topic = await topicFor(message.tag)
  // Visibility or consent may change while encrypting and signing.
  if (allowed && !allowed()) return { ok: false, skipped: true }
  try {
    const res = await fetchImpl(sub.endpoint, {
      method: 'POST',
      headers,
      body: encrypted.body as unknown as BodyInit,
    })
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status }
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    // 410 = токен истёк; у Apple 404 = кривой путь (наш баг) — в обоих случаях
    // долбиться в этот endpoint бессмысленно.
    if (res.status === 410 || res.status === 404) return { ok: false, gone: true, status: res.status, detail }
    const retry = Number(res.headers.get('retry-after') ?? '')
    return {
      ok: false,
      gone: false,
      status: res.status,
      detail,
      ...(Number.isFinite(retry) && retry > 0 ? { retryAfterSec: retry } : {}),
    }
  } catch (err) {
    return { ok: false, gone: false, status: 0, detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Превью для баннера: в пуш идёт имя пира + короткий текст, не больше. Полное
 *  содержимое смотрится в консоли за Access (секьюрити-инвариант контура). */
export function previewText(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Для логов: факт наличия файла ключей, но НИКОГДА не сам ключ. */
export function vapidFileNote(env: NodeJS.ProcessEnv = process.env): string {
  return existsSync(vapidFilePath(env)) ? 'present (0600)' : 'created'
}
