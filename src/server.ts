import {identifier} from './mcp.ts'
import {previewService} from './previews.ts'
import {avatar} from './panel.ts'
import { runtimeLimits } from './runtimeLimits.ts'
// The console server — ONE loopback HTTP surface serving both console faces:
//
//   • CHAT: POST /api/send (browser → fleet: text, uploaded attachments, slash
//     commands) + GET /api/stream (fleet → browser: every message the MessageHub
//     records is pushed as an SSE event) + GET /api/messages (durable history) +
//     GET /api/file/<id>/<idx> (attachment download — allowlist below).
//   • PANEL: GET /api/fleet/snapshot + GET /api/fleet/events — loopback pass-through
//     proxies of the daemon's Fleet API (docs 15). The browser NEVER talks to the
//     daemon; the daemon stays loopback-only. Peer control commands go through
//     POST /api/peer/<p>/command → POST /fleet/v1/peers/<p>/<verb>.
//
// BINDING IS LOOPBACK-ONLY (constants.BIND_HOST) — a hard invariant, not a knob. The
// only intended external path is an operator-managed tunnel (with its own auth gate)
// terminating on this host and forwarding to 127.0.0.1:<port>. Every request is
// treated as the OWNER: the trust class equals the daemon's own tokenless loopback
// surface (same-host, same-uid) — the perimeter auth lives at the tunnel edge.
//
// ATTACHMENT ALLOWLIST INVARIANT: GET /api/file serves ONLY paths recorded inside
// console messages (message id + attachment index — no free-form ?path=). Behind
// Access or not, the console must never become an arbitrary file-read oracle.
//
// History: bounded in-memory ring (MessageHub) for SSE + page bootstrap, backed by
// the durable JSONL HistoryStore (history.ts) when wired (cli run does).

import { ownerFiles } from './ownerFiles.ts'
import { historicalNames } from './primary.ts'
import { ToolDetails } from './toolDetails.ts'
import { PhotoStage } from './photoStage.ts'
import { pushDialogRoute } from './pushDialog.ts'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { CHAT_ID, SendReceipts } from './sendReceipts.ts'
import { noteFleetSnapshot } from './opencode.ts'
import { existsSync, statSync } from 'fs'
import { basename } from 'path'
import {
  ATTACHMENT_LIMIT,
  BIND_HOST,
  MESSAGE_LIMIT,
  NAME_RE,
  RUNTIME,
  TOPIC_LIMIT,
  VERSION,
  uploadMaxBytes,
} from './constants.ts'
import { fleetGetJson, fleetOpenEvents, fleetPostJson, readRouterInfo, resolveFleetEndpoint } from './fleet.ts'
import {
  CONTROL_COMMANDS,
  MENU_COMMANDS,
  activityEnabled,
  expandAlias,
  parseSlashCommand,
  readPeerAliases,
  setActivityEnabled,
} from './commands.ts'
import { saveUpload as saveUploadDefault, type SavedUpload } from './uploads.ts'
import { TTS_TEXT_LIMIT, resolveVoiceProvider, voiceStt, voiceTts } from './voice.ts'
import { isNotifierKind, incident, webNotices, ownerNotices, type IncidentIndex } from './notifierNotice.ts'
import { WebIngress, assessmentRoot } from './assessment.ts'
import { recentSessionStarts } from './activity.ts'
import { ICON_APPLE180, ICON_I192, ICON_I512, ICON_MASKABLE512, iconBytes } from './icons.ts'
import type { ActivityEngine } from './activity.ts'
import { isOwnConsoleEnvelope } from './history.ts'
import type { HistoryStore, TurnStore } from './history.ts'
import type { SubscriptionStore } from './pushService.ts'
import type { IapEnvelope } from './envelope.ts'
// Bundled at build time (Bun text import) — the compiled bin serves the UI with no
// source tree on disk. bun-types declares *.html as HTMLBundle (the fullstack dev
// loader); the explicit `type: 'text'` attribute makes it a plain string at runtime,
// hence the unknown-cast.
import clientHtmlRaw from './client.html' with { type: 'text' }
// SW тоже вшивается в бинарь: в проде исходного дерева на диске нет. Расширение
// .txt, а не .js — иначе tsc пытается типизировать его как модуль проекта, хотя
// это ресурс, который мы отдаём браузеру строкой.
import swJsRaw from './sw.txt' with { type: 'text' }
// Ship exact source bytes in the compiled server, never run the PDF scripts in Bun.
import pdfDisplay from '../vendor/pdfjs/pdf-display.js' with { type: 'text' }
import pdfWorker from '../vendor/pdfjs/pdf-worker.mjs' with { type: 'text' }

const clientHtml = clientHtmlRaw as unknown as string
const swJs = swJsRaw as unknown as string

export interface ConsoleMessage {
  chatId?: string
  mode?: 'native' | 'iap'
  id: number
  /** ISO instant the console recorded the message (server clock). */
  ts: string
  dir: 'in' | 'out'
  /** The counterparty peer (sender for 'in', target for 'out'). */
  peer: string
  /** 'system' = console-generated note (slash command verdicts) — rendered centered,
   *  never delivered to the peer. Absent = a real chat message. */
  kind?: 'system'
  /** Sender's runtime/intelligence for 'in' (off the envelope). */
  runtime?: string
  intelligence?: string
  /** Sender's own dispatch instant off the envelope (`ts` attr), when present. */
  sentAt?: string
  topic?: string
  text: string
  /** Absolute host paths (the IAP attachment currency). Download via /api/file. */
  attachments?: string[]
  /** Human names for `attachments` (uploads keep the original basename). */
  attachmentNames?: string[]
  attachmentHashes?: string[]
}

const RING_CAP = 500

/** Synchronous persistence before fan-out. Replayed history is visible over
 *  SSE but is never an instruction to send another notification. */
export class MessageHub {
  private ring: ConsoleMessage[] = []
  private nextId = 1
  private subscribers = new Set<(m: ConsoleMessage, notify:boolean) => void>()

  constructor(private cap = RING_CAP, private store?:HistoryStore) {}

  /** Adopt persisted history: continue ids after `lastId`, pre-fill the ring with the
   *  tail of `messages` (newest last). Call once at boot, before any record(). */
  adopt(lastId: number, messages: ConsoleMessage[]): void {
    this.nextId = Math.max(this.nextId, lastId + 1)
    this.ring = messages.slice(-this.cap)
  }

  record(m: Omit<ConsoleMessage, 'id'>, projection?:{prepare:(m:ConsoleMessage)=>void;notify:boolean}): ConsoleMessage {
    const message: ConsoleMessage = { ...m, id: this.nextId++ }
    projection?.prepare(message)
    this.store?.append(message,!!projection)
    this.ring.push(message)
    if (this.ring.length > this.cap) this.ring.splice(0, this.ring.length - this.cap)
    for (const fn of this.subscribers) {
      try {
        fn(message,projection?.notify??true)
      } catch {
        // A broken subscriber must never break the others / the recorder.
      }
    }
    return message
  }

  recordInbound(envelope: IapEnvelope): ConsoleMessage {
    return this.record({
      ts: new Date().toISOString(),
      dir: 'in',
      peer: envelope.fromPersonality,
      runtime: envelope.fromRuntime,
      ...(envelope.fromIntelligence ? { intelligence: envelope.fromIntelligence } : {}),
      ...(envelope.sentAt ? { sentAt: envelope.sentAt } : {}),
      ...(envelope.topic ? { topic: envelope.topic } : {}),
      ...(envelope.attachments.length ? { attachments: envelope.attachments } : {}),
      text: envelope.message,
    })
  }

  list(): ConsoleMessage[] {
    return [...this.ring]
  }

  find(id: number): ConsoleMessage | undefined {
    return this.ring.find(m => m.id === id)
  }

  subscribe(fn: (m: ConsoleMessage, notify:boolean) => void): () => void {
    this.subscribers.add(fn)
    return () => this.subscribers.delete(fn)
  }
}

export interface SendVerdict {
  /** Only positive evidence the submission never took place. */
  rejected?: boolean
  ok: boolean
  detail?: string
}

export interface ConsoleServerOptions {
  port: number
  owner: string
  /** Deliver one message to a fleet peer from the owner's web identity. */
  send: (target: string, message: string, topic?: string, attachments?: string[]) => Promise<SendVerdict>
  dialog?: import('./dialogBridge.ts').DialogBridge
  hub: MessageHub
  /** Durable history (queries + the /api/file allowlist). Absent in some tests —
   *  the hub ring then backs both. */
  store?: HistoryStore
  /** Durable история завершённых ходов — лента переживает перезагрузку страницы. */
  turns?: TurnStore
  env?: NodeJS.ProcessEnv
  /** Structured logger (stderr in prod; capture in tests). */
  log?: (evt: string, fields: Record<string, unknown>) => void
  /** Injectables (defaults are the real implementations; tests stub them). */
  control?: (peer: string, fleetVerb: string, runtime?: string) => Promise<{ status: number; body: string }>
  peerAliases?: (peer: string) => Record<string, string>
  saveUpload?: (file: File) => Promise<SavedUpload>
  /** The live activity engine (веха 2). Absent → activity endpoints degrade 503. */
  activity?: ActivityEngine
  /** Voice bridge injectables (веха 3; tests stub them). */
  tts?: typeof voiceTts
  stt?: typeof voiceStt
  /** Session boundaries for the default chat scope (tests stub them). */
  sessionStarts?: (peer: string, count: number, env: NodeJS.ProcessEnv) => number[]
  /** Push: публичный VAPID-ключ + стор подписок. Отсутствует → пуши отключены. */
  push?: { publicKey: string; store: SubscriptionStore }
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const

const JSON_HEADERS = { 'content-type': 'application/json' } as const

function json(status: number, value: unknown): Response {
  return new Response(`${JSON.stringify(value)}\n`, { status, headers: JSON_HEADERS })
}

const SSE_HEARTBEAT_MS = 25_000

/** An SSE response fed by a subscribe/unsubscribe pair. The heartbeat is a VISIBLE
 *  `event: hb` (not an SSE comment): comments never reach browser JS, so a client
 *  cannot distinguish "quiet stream" from a half-open wedge through the tunnel — the
 *  watchdog in client.html keys on hb arrival to force a reconnect. `send` takes an
 *  optional SSE id (the browser echoes the last one back as Last-Event-ID on its own
 *  reconnects, which drives the replay below). `setup` returns the teardown. */
function sseResponse(
  setup: (send: (event: string | undefined, data: string, id?: string) => void) => () => void,
  pulse?: () => string,
): Response {
  let teardown: (() => void) | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      let open = true
      const raw = (chunk: string) => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          open = false
        }
      }
      raw(`retry: 3000\n\n`)
      const send = (event: string | undefined, data: string, id?: string) =>
        raw(`${id !== undefined ? `id: ${id}\n` : ''}${event ? `event: ${event}\n` : ''}data: ${data}\n\n`)
      heartbeat = setInterval(() => pulse ? send('detail-pulse',pulse()) : send('hb', '1'), SSE_HEARTBEAT_MS)
      teardown = setup(send)
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat)
      teardown?.()
    },
  })
  return new Response(stream, { headers: SSE_HEADERS })
}

/** How many missed messages a stream (re)connect replays at most. A gap larger than
 *  this means the page slept a long time — the client's merge-by-id refetch covers it. */
const STREAM_REPLAY_CAP = 500

// ── attachment serving ─────────────────────────────────────────────────────────

/** Extension → MIME for INLINE-SAFE types only: media the browser renders without a
 *  script context. Everything else (html, svg, unknown) is served as octet-stream
 *  with an attachment disposition — an uploaded file must never execute in the
 *  console's origin. */
const INLINE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
}

export function fileExtension(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** Media class for the CLIENT's renderer choice (thumbnail / audio player / card). */
export function mediaKind(path: string): 'image' | 'audio' | 'video' | 'other' {
  const mime = INLINE_MIME[fileExtension(path)] ?? ''
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  return 'other'
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'")
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function serveAttachment(path: string, name: string, forceDownload: boolean): Response {
  if (!existsSync(path)) return json(404, { error: 'attachment no longer exists on disk' })
  let size: number
  try {
    const st = statSync(path)
    if (!st.isFile()) return json(404, { error: 'attachment is not a regular file' })
    size = st.size
  } catch (err) {
    return json(404, { error: `attachment unreadable: ${err instanceof Error ? err.message : String(err)}` })
  }
  const mime = INLINE_MIME[fileExtension(path)]
  const inline = !forceDownload && mime !== undefined
  return new Response(Bun.file(path), {
    headers: {
      'content-type': inline ? mime : 'application/octet-stream',
      'content-length': String(size),
      'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
    },
  })
}

// ── slash command verdict rendering ────────────────────────────────────────────

/** Which endpoint a control verb addresses. /stop and /interrupt go runtime-less:
 *  the core (0.4.130+) then interrupts EVERY live endpoint of the peer in parallel.
 *  Other verbs (/new, /compact…) stay pinned to the dialogue's runtime. */
export function controlTargetRuntime(fleetVerb: string, dialogueRuntime: string | undefined): string | undefined {
  return fleetVerb === 'interrupt' ? undefined : dialogueRuntime
}

function controlVerdictText(typedVerb: string, fleetVerb: string, status: number, body: string, runtime?: string): string {
  let detail = ''
  try {
    const obj = JSON.parse(body) as Record<string, unknown>
    const all = Array.isArray(obj.controlledAll) ? obj.controlledAll : undefined
    const failed = Array.isArray(obj.failed) ? obj.failed : []
    if (typeof obj.error === 'string') detail = obj.error
    else if (all) {
      // Fleet-wide interrupt (core 0.4.130): list every endpoint stopped, and any that refused.
      const done = all.map((c) => (c && typeof c === 'object' ? String((c as Record<string, unknown>).runtime ?? '?') : '?'))
      const bad = failed.map((f) => {
        const o = (f ?? {}) as Record<string, unknown>
        return `${String(o.runtime ?? '?')}${typeof o.error === 'string' ? ` (${o.error})` : ''}`
      })
      detail = done.join(', ') + (bad.length ? `; not stopped: ${bad.join(', ')}` : '')
    } else if (typeof obj.note === 'string') detail = obj.note
    else if (typeof obj.status === 'string') detail = obj.status
  } catch {
    detail = body.slice(0, 200)
  }
  const label = (typedVerb === fleetVerb ? `/${typedVerb}` : `/${typedVerb} (${fleetVerb})`) + (runtime ? ` · ${runtime}` : '')
  if (status >= 200 && status < 300) return `${label} — ok${detail ? `: ${detail}` : ''}`
  return `${label} — failed${detail ? `: ${detail}` : ` (HTTP ${status})`}`
}

/** Start the console HTTP server on 127.0.0.1:<port>. Returns the Bun server (its
 *  `.port` is authoritative — tests pass port 0 for an ephemeral bind). */
export function startConsoleServer(opts: ConsoleServerOptions) {
  const env = opts.env ?? process.env
  const log = opts.log ?? (() => {})
  const control =
    opts.control ??
    (async (peer: string, fleetVerb: string, runtime?: string) => {
      // Console controls are explicit owner actions, including emergency recovery
      // of a stuck turn. Override the core's agent/script busy guard (0.4.162).
      const body = {
        ...(runtime ? { runtime } : {}),
        ...(['new', 'stop'].includes(fleetVerb) ? { force: true } : {}),
      }
      const r = await fleetPostJson(`/fleet/v1/peers/${peer}/${fleetVerb}`, body, env)
      return { status: r.status, body: r.body }
    })
  const peerAliases = opts.peerAliases ?? ((peer: string) => readPeerAliases(peer, env))
  const saveUpload = opts.saveUpload ?? ((file: File) => saveUploadDefault(file, env))
  const maxUploadBytes = uploadMaxBytes(env)

  const findMessage = (id: number): ConsoleMessage | undefined => opts.store?.get(id) ?? opts.hub.find(id)

  const iap=opts.dialog?.iap
  const bound = ownerFiles(opts.owner,env,findMessage,opts.dialog,id=>iap?.links.lookup(id))
  const recordSystem = (peer: string, text: string): ConsoleMessage =>
    opts.hub.record({ ts: new Date().toISOString(), dir: 'out', peer, kind: 'system', text })

  // Opaque, per-process menu binding. Restart invalidates open menus safely;
  // unlike an unkeyed digest it does not expose guesses of a short template.
  const aliasKey = randomBytes(32)
  const revision = (peer: string, name: string, template: string) =>
    createHmac('sha256', aliasKey).update(JSON.stringify([peer, name, template])).digest('hex')
  const previews=previewService(env,opts.store,opts.sessionStarts)
  const details = new ToolDetails(env,(peer,turn,index,s)=>{
    const proof=iap?.links.get(peer,turn,index,s)
    if(proof)return {at:proof.at,...bound.deliveryFiles(proof.source)}
  })
  const photos = new PhotoStage()
  if(opts.activity)details.listen(mode=>{opts.activity!.primaryEnabled=mode.enabled})
  const receipts = opts.dialog?.receipts ?? new SendReceipts(env)
  const projected: IncidentIndex = new Map()
  const incidents: IncidentIndex = new Map()
  const ingress = new WebIngress(assessmentRoot(env))
  const server = Bun.serve({
    hostname: BIND_HOST,
    port: opts.port,
    // The console proxies a long-lived SSE stream; never idle-kill it server-side.
    idleTimeout: 0,
    // Multipart uploads: cap the request body at the attachment budget + slack.
    maxRequestBodySize: maxUploadBytes * ATTACHMENT_LIMIT + 1024 * 1024,
    fetch: async (req: Request): Promise<Response> => {
      const url = new URL(req.url)
      const path = url.pathname
      const method = req.method.toUpperCase()
      if(path==='/api/photo-part'||path==='/api/photo-cancel'||path==='/api/photo-check')
        return photos.part(req,path!=='/api/photo-part')
      // The owner gate is upstream of this loopback-only listener. Count even
      // if upload/body parsing, STT, validation or downstream delivery fails.
      if (method === 'POST' && (path === '/api/send' || path === '/api/voice/stt')) {
        ingress.input(req.headers.get('x-iapeer-peer') ?? undefined)
      }

      if (path.startsWith('/api/owner-file/')) return bound.download(req,url)
      if(path.startsWith('/api/avatar/')||path==='/api/codex-limits'||path==='/api/runtime-limits'){
        const photo=path.startsWith('/api/avatar/')
        const peer=photo?path.slice('/api/avatar/'.length):url.searchParams.get('peer')
        if(method!=='GET'||!peer||!NAME_RE.test(peer)||peer==='iapeer-system')return json(404,{})
        const headers={'cache-control':'private, no-store','x-content-type-options':'nosniff'}
        if(!photo){
          const legacy=path==='/api/codex-limits'
          const limits=await runtimeLimits(peer,env,legacy)
          return Response.json(legacy?{peer,windows:limits.codex}:{peer,...limits},{headers})
        }
        const bytes=avatar(peer,env)
        return bytes?new Response(new Uint8Array(bytes),{headers:{...headers,'content-type':'image/jpeg'}}):new Response(null,{status:404,headers})
      }
      if (path === '/api/detail-mode' || path === '/api/tool-detail'||path==='/api/current-tool') {
        return details.handle(req,opts,path === '/api/detail-mode')
      }

      // ── client ─────────────────────────────────────────────────────────────
      if (path === '/' || path === '/index.html') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        return new Response(clientHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }

      if (path === '/pdf-display.js' || path === '/pdf-worker.mjs') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        if (req.url !== url.origin + path || req.headers.has('range')) return json(404, {})
        return new Response(path === '/pdf-display.js' ? pdfDisplay : pdfWorker, {
          headers: {
            'content-type': 'text/javascript',
            'content-security-policy': "default-src 'none'; connect-src 'none'",
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        })
      }

      // ── PWA: установка консоли как приложения («На экран Домой» на iOS) ─────
      //
      // ВАЖНО про гейт: манифест по умолчанию тянется БЕЗ cookie (anonymous CORS),
      // а консоль живёт за Cloudflare Access — анонимный запрос улетел бы на
      // страницу логина, и установка подхватила бы дефолты вместо имени/иконок.
      // Поэтому в клиенте у <link rel="manifest"> стоит crossorigin="use-credentials".
      if (path === '/manifest.webmanifest') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        return new Response(
          JSON.stringify({
            name: `iapeer console — ${opts.owner}`,
            short_name: 'iapeer',
            description: "The owner's browser console for the iapeer fleet",
            start_url: '/',
            scope: '/',
            display: 'standalone',
            orientation: 'any',
            // Фон сплэша тёмный: у консоли обе темы, но тёмный старт не слепит
            // ночью и совпадает с самым частым сценарием владельца.
            background_color: '#000000',
            theme_color: '#0088ff',
            icons: [
              { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
              { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
              { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
            ],
          }),
          { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' } },
        )
      }

      const iconMatch = path.match(/^\/icons\/(apple-touch-icon|icon-192|icon-512|icon-maskable-512)\.png$/)
      if (iconMatch) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const b64 =
          iconMatch[1] === 'apple-touch-icon' ? ICON_APPLE180
          : iconMatch[1] === 'icon-192' ? ICON_I192
          : iconMatch[1] === 'icon-512' ? ICON_I512
          : ICON_MASKABLE512
        return new Response(iconBytes(b64) as unknown as BodyInit, {
          headers: {
            'content-type': 'image/png',
            'cache-control': 'public, max-age=86400',
            'x-content-type-options': 'nosniff',
          },
        })
      }

      // ── push: service worker + подписки ─────────────────────────────────────
      //
      // /sw.js обязан отдаваться БЕЗ редиректа: спека service worker'а ставит
      // redirect mode = "error", а Access неаутентифицированному шлёт 302 →
      // регистрация упала бы. Оператор держит на этот путь bypass-политику
      // (сделано boris 15.07); сам скрипт секретов не содержит.
      if (path === '/sw.js') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        return new Response(swJs, {
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            // SW обновляется, только если браузер видит свежий байт-код.
            'cache-control': 'no-cache',
            'service-worker-allowed': '/',
          },
        })
      }

      if (['/api/push/device','/api/push/mute','/api/push/view','/api/push/resolve'].includes(path))
        return pushDialogRoute(req, url, opts.push?.store, findMessage)
      if (path === '/api/push/key') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        // Публичный VAPID-ключ → applicationServerKey у клиента. Приватный не
        // покидает файл 0600 никогда.
        return json(200, { key: opts.push ? opts.push.publicKey : null })
      }

      if (path === '/api/push/subscribe') {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST' })
        if (!opts.push) return json(200, { ok: false, error: 'push is not configured on this console' })
        let body: Record<string, any>
        try {
          body = (await req.json()) as Record<string, any>
        } catch (err) {
          return json(400, { error: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` })
        }
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint : ''
        const p256dh = body.keys?.p256dh
        const auth = body.keys?.auth
        if (!/^https:\/\//.test(endpoint) || typeof p256dh !== 'string' || typeof auth !== 'string') {
          return json(400, { error: 'invalid subscription' })
        }
        opts.push.store.upsert({ endpoint, keys: { p256dh, auth } })
        log('push.subscribed', { origin: new URL(endpoint).origin, total: opts.push.store.size() })
        return json(200, { ok: true })
      }

      if (path === '/api/push/unsubscribe') {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST' })
        if (!opts.push) return json(200, { ok: true })
        let body: Record<string, unknown>
        try {
          body = (await req.json()) as Record<string, unknown>
        } catch {
          body = {}
        }
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint : ''
        if (endpoint) opts.push.store.remove(endpoint)
        log('push.unsubscribed', { total: opts.push.store.size() })
        return json(200, { ok: true })
      }

      // ── meta ───────────────────────────────────────────────────────────────
      if (path === '/api/meta') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const router = readRouterInfo(env)
        return json(200, {
          owner: opts.owner,
          runtime: RUNTIME,
          version: VERSION,
          chatPreviews: 1, toolDetails: 1, ...(details.owner.enabled?{ownerActions:1}:{}), boundTts: 1, boundFiles: 1, photoStage: 1, videoStage: 1,
          mediaThumb: 1,
          recoverPage: 40,
          messagePage: 40,
          turnPage: 12,
          olderMessagePage: 250,
          olderTurnPage: 50,
          chatReceipts: 1,
          literalInput: 1, ...(opts.push ? { pushDialog: 1 } : {}),
          strictAlias: 1,
          accessProfile: 'console-v1',
          daemon: router ? { version: router.version ?? null, fleet: (router.fleet ?? 0) >= 1 } : null,
        })
      }

      // ── chat: history ──────────────────────────────────────────────────────
      if(path==='/api/chat-previews'){
        if(method!=='GET'||url.search)return json(400,{})
        return Response.json({previews:await previews.list()},{headers:{'Cache-Control':'private, no-store'}})
      }
      if (path === '/api/messages') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const peerParam = url.searchParams.get('peer')?.trim().toLowerCase() || undefined
        if (peerParam && !NAME_RE.test(peerParam)) return json(400, { error: `invalid peer "${peerParam}"` })
        const limit = Number(url.searchParams.get('limit') ?? '') || 300
        const beforeRaw = Number(url.searchParams.get('before') ?? '')
        const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined
        if (url.searchParams.has('after')) {
          const raw = url.searchParams.get('after')!
          if (!peerParam || !/^(0|[1-9][0-9]{0,15})$/.test(raw) || !Number.isSafeInteger(Number(raw)) ||
              url.searchParams.get('limit') !== '40' || url.searchParams.has('before') || url.searchParams.has('scope')) {
            return json(400, { error: 'invalid recovery cursor' })
          }
          const rows = opts.store ? opts.store.after(peerParam, Number(raw), 41)
            : opts.hub.list().filter(m => m.peer === peerParam && m.id > Number(raw))
          return json(200, { messages: rows.slice(0, 40).map(bound.project), hasMore: rows.length > 40 })
        }
        // scope=sessions — дефолтный вид чата (правка владельца): последняя +
        // предпоследняя сессия пира, старше — не показываем. Границы берутся из
        // транскриптов агента (см. activity.recentSessionStarts). Durable-стор НЕ
        // трогается: это представление, старое доступно через ?before= ("load older").
        const scope = url.searchParams.get('scope')
        if (opts.store && scope === 'sessions' && peerParam && before === undefined) {
          const starts = (opts.sessionStarts ?? recentSessionStarts)(peerParam, 2, env)
          const cutoff = starts.length ? starts[starts.length - 1] : null
          // Opt-in initial page. The session boundary and older cursor are
          // unchanged; callers without the explicit page keep the legacy view.
          const all = opts.store.query({ peer: peerParam, limit: url.searchParams.get('limit') === '40' ? 40 : 1000 })
          const messages = cutoff === null ? all : all.filter(m => Date.parse(m.ts) >= cutoff)
          return json(200, {
            messages: messages.map(bound.project),
            sessionStarts: starts,
            cutoff,
            hasOlder: opts.store.query({ peer: peerParam, limit: 1,
              ...(messages.length ? { before: messages[0]!.id } : {}) }).length > 0,
          })
        }
        if (opts.store) {
          const messages = opts.store.query({ ...(peerParam ? { peer: peerParam } : {}), limit, ...(before !== undefined ? { before } : {}) })
          const olderBefore = messages[0]?.id ?? before
          const hasOlder = messages.length > 0 && opts.store.query({ peer: peerParam, limit: 1, before: olderBefore }).length > 0
          return json(200, { messages: messages.map(bound.project), hasOlder })
        }
        let messages = opts.hub.list()
        if (peerParam) messages = messages.filter(m => m.peer === peerParam)
        if (before !== undefined) messages = messages.filter(m => m.id < before)
        const page = messages.slice(-Math.max(1, Math.min(1000, limit)))
        return json(200, { messages: page.map(bound.project), hasOlder: messages.length > page.length })
      }

      if (path === '/api/stream') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        // Replay-on-connect: everything recorded after the client's last seen id is
        // re-delivered before going live — an SSE drop (tunnel flake, console
        // restart) no longer loses messages until a manual refresh. The id comes
        // from ?after= (manual watchdog reconnects) or Last-Event-ID (the browser's
        // own EventSource reconnect echoes the id: field back).
        const lastEventId = Number(req.headers.get('last-event-id') ?? '')
        const afterParam = Number(url.searchParams.get('after') ?? '')
        const after = Math.max(
          Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : 0,
          Number.isFinite(afterParam) && afterParam > 0 ? afterParam : 0,
        )
        return sseResponse(send => {
          if (after > 0) {
            const source = opts.store ? opts.store.query({ limit: STREAM_REPLAY_CAP }) : opts.hub.list()
            for (const m of source) {
              if (m.id > after) send('message', JSON.stringify(bound.project(m)), String(m.id))
            }
          }
          return opts.hub.subscribe(m => send('message', JSON.stringify({...bound.project(m),...previews.live(m)}), String(m.id)))
        })
      }

      // ── история ХОДОВ: завершённые блоки работы переживают перезагрузку ──────
      if (path === '/api/turns') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const peer = url.searchParams.get('peer')?.trim().toLowerCase() ?? ''
        if (!NAME_RE.test(peer)) return json(400, { error: `invalid peer "${peer}"` })
        if (!opts.turns) return json(200, { turns: [], hasOlder: false })
        // Ходы живут по тем же правилам, что и сообщения: сессионный вид отдаёт
        // только последние две сессии — иначе лента и её блоки разъезжались бы.
        const scope = url.searchParams.get('scope')
        const beforeRaw = Number(url.searchParams.get('before') ?? '')
        const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined
        const beforeId = url.searchParams.get('beforeId') ?? undefined
        const limit = Number(url.searchParams.get('limit') ?? '') || 200
        let head:string|undefined
        let since: number | undefined
        if (scope === 'sessions' && before === undefined) {
          const starts = (opts.sessionStarts ?? recentSessionStarts)(peer, 2, env)
          if(limit===12)head=details.turnHead(peer,starts,opts.turns.version(peer))
          if (starts.length) since = starts[starts.length - 1]
        }
        // Ходы, записанные ДО подавления своего конверта (0.15.0–0.15.2), несут на
        // диске конверт с текстом самого владельца. Движок их больше не пишет, но
        // лежащие никуда не делись и попадают в сессионный вид — чистим на чтении,
        // чтобы владелец не видел своё сообщение дважды и в истории.
        const turns = opts.turns
          .query({ peer, limit, ...(since !== undefined ? { since } : {}), ...(before !== undefined ? { before, beforeId } : {}) })
          .map(t => (isOwnConsoleEnvelope(t.inbound, opts.owner) ? { ...t, inbound: undefined } : t))
        const olderBefore = turns[0]?.startedAt ?? before
        const hasOlder = (turns.length > 0 || since !== undefined) && opts.turns.query({ peer, limit: 1,
          ...(olderBefore !== undefined ? { before: olderBefore, beforeId: turns[0]?.id ?? beforeId } : {}) }).length > 0
        await iap?.beforeHistory(peer,turns)
        const names=await historicalNames(env,peer,turns,req.signal)
        return json(200, { turns: turns.map(t=>details.history(t,names)), head, hasOlder })
      }

      // ── activity: per-peer live stream + panel summary (веха 2) ─────────────
      if (path === '/api/activity') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        if (!opts.activity) return json(503, { error: 'activity engine is not running' })
        const peer = url.searchParams.get('peer')?.trim().toLowerCase() ?? ''
        if (!NAME_RE.test(peer)) return json(400, { error: `invalid peer "${peer}"` })
        const engine = opts.activity
        return sseResponse(send=>{
          // A native input can arrive just before its host receipt. Hold
          // only this subscription's suffix; don't overtake or replay it.
          let closed=false
          let tail:Promise<void>|undefined
          const stop=engine.subscribe(peer,e=>{
            const pending=(e.kind==='inbound'||e.kind==='inbound-step')?iap?.waiting(e.inputKey):undefined
            const deliver=()=>{if(!closed)send('activity',JSON.stringify(details.event(e)))}
            if(!tail&&!pending)return deliver()
            const next=Promise.all([tail,pending]).then(deliver).finally(()=>{if(tail===next)tail=undefined})
            tail=next
          })
          if(opts.turns){
            const starts=(opts.sessionStarts??recentSessionStarts)(peer,2,env)
            send('turn-head',JSON.stringify({head:details.turnHead(peer,starts,opts.turns.version(peer))}))
          }
          return ()=>{closed=true;stop()}
        })
      }

      if (path === '/api/activity/summary') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        if (!opts.activity) return json(503, { error: 'activity engine is not running' })
        const engine = opts.activity
        return sseResponse(send => {
          // Use the existing authenticated stream, not a client keepalive.
          const stopMode=details.listen(mode=>{
            send('detail-mode',JSON.stringify(mode))
            send('detail-pulse',JSON.stringify({...mode,at:Date.now()}))
          })
          const push = () => send('summary', JSON.stringify({ peers: engine.summarySnapshot().map(({peer,busy,runtime,since,tokens,tool})=>({peer,busy,runtime,since,tokens,tool:tool==='Computer Use'||identifier(tool)?tool:undefined})) }))
          push()
          // Coalesce notification bursts to at most ~2 frames/s.
          let pending: ReturnType<typeof setTimeout> | null = null
          const unsub = engine.subscribeSummary(() => {
            if (pending) return
            pending = setTimeout(() => {
              pending = null
              push()
            }, 500)
          })
          return () => {
            stopMode()
            if (pending) clearTimeout(pending)
            unsub()
          }
        },()=>JSON.stringify(details.pulse()))
      }

      // ── chat: attachments download (allowlist: recorded messages only) ──────
      const fileMatch = path.match(/^\/api\/file\/(\d+)\/(\d+)$/)
      if (fileMatch) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const message = findMessage(Number(fileMatch[1]))
        if (!message) return json(404, { error: 'no such message' })
        const idx = Number(fileMatch[2])
        const attachment = message.attachments?.[idx]
        if (!attachment) return json(404, { error: 'no such attachment' })
        const name = message.attachmentNames?.[idx] ?? basename(attachment)
        return serveAttachment(attachment, name, url.searchParams.get('download') === '1')
      }

      // ── chat: send (JSON text / multipart with files / slash commands) ──────
      if (path === '/api/send-status') {
        if (method !== 'GET') return json(405, { error: 'GET required' })
        const peer = url.searchParams.get('peer') ?? ''
        const chatId = url.searchParams.get('id') ?? ''
        if (!CHAT_ID.test(chatId) || !NAME_RE.test(peer)) return json(400, { error: 'invalid receipt' })
        let row
        try { row = receipts.lookup(chatId, peer) } catch { return json(503, { error: 'receipt unavailable' }) }
        // Recovery if the process stopped after history append but before finalization.
        if (row?.status === 'unknown') {
          const m = (opts.store?.query({ peer, limit: 1000 }) ?? opts.hub.list())
            .find(x => x.dir === 'out' && x.peer === peer && x.chatId === chatId)
          if (m) row = { status: m.kind ? 'recorded' : 'delivered', messageId: m.id }
          else if(opts.dialog){
            try{
              await opts.dialog.check(peer,chatId)
              row=receipts.lookup(chatId,peer)
            }catch{return json(503,{error:'receipt unavailable'})}
          }
        }
        return Response.json({ peer, chatId, status: row?.status ?? 'unknown',
          ...(row?.messageId ? { messageId: row.messageId } : {}) }, { headers: { 'cache-control': 'no-store' } })
      }

      if (path === '/api/send') {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST /api/send' })
        let peer = ''
        let message = ''
        let topic: string | undefined
        let files: File[] = []
        let stagedPhotos=false
        const contentType = req.headers.get('content-type') ?? ''
        if (contentType.startsWith('multipart/form-data')) {
          let form: FormData
          try {
            form = await req.formData()
          } catch (err) {
            return json(400, { error: `invalid multipart body: ${err instanceof Error ? err.message : String(err)}` })
          }
          peer = String(form.get('peer') ?? '').trim().toLowerCase()
          // FormData serializes textarea line breaks as CRLF on the wire.
          message = String(form.get('message') ?? '').replace(/\r\n/g, '\n')
          const topicRaw = String(form.get('topic') ?? '').trim()
          topic = topicRaw || undefined
          for (const entry of form.getAll('files')) {
            if (!(entry instanceof File) || !entry.size || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(entry.name)) return json(400,{error:'invalid attachment'})
            files.push(entry)
          }
          if(!files.length)return json(400,{error:'missing attachment'})
          if(form.has('stagePeer')){
            if(form.has('peer'))return json(400,{})
            peer=String(form.get('stagePeer'))
            stagedPhotos=true
          }
        } else {
          let body: Record<string, unknown>
          try {
            body = (await req.json()) as Record<string, unknown>
          } catch (err) {
            return json(400, { error: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` })
          }
          if(!body||typeof body!=='object'||Array.isArray(body)||
            (req.headers.has('x-web-literal')&&Object.keys(body).some(k=>k!=='message'&&k!=='peer')))
            return json(400,{error:'invalid body'})
          peer = typeof body.peer === 'string' ? body.peer.trim().toLowerCase() : ''
          message = typeof body.message === 'string' ? body.message : ''
          topic = typeof body.topic === 'string' && body.topic.trim() ? body.topic.trim() : undefined
        }

        if (peer) ingress.input(peer)
        if (!NAME_RE.test(peer)) return json(400, { error: `invalid peer "${peer}"` })
        const chatId = req.headers.get('x-chat-id') ?? (opts.dialog?crypto.randomUUID():null)
        const literal=req.headers.get('x-web-literal')
        if(literal!==null&&(literal!=='1'||!req.headers.has('x-chat-id')||!/^application\/json(?:\s*;|$)/i.test(contentType)||
          !message.trimStart().startsWith('/')||files.length||topic||
          ['x-confirm-control','x-require-alias','x-alias-revision','x-no-alias'].some(k=>req.headers.has(k))))
          return json(400,{error:'invalid literal input'})
        if (chatId !== null) {
          if (!CHAT_ID.test(chatId)) return json(400, { error: 'invalid chat id' })
          try {
            if (!receipts.claim(chatId, peer)) return json(409, { error: 'check original receipt' })
          } catch { return json(503, { error: 'receipt unavailable' }) }
        }
        const finish = (status: 'delivered' | 'recorded' | 'rejected', id?: number) => {
          if (!chatId) return
          try { receipts.finish(chatId, peer, status, id) }
          catch { log('receipt.write-failed', { peer }) } // durable reservation still prevents retries
        }
        const reject = (error: string, legacy = 400) => {
          finish('rejected')
          return chatId ? json(200, { ok: false, status: 'rejected', peer, chatId, error })
            : json(legacy, legacy === 200 ? { ok: false, error } : { error })
        }
        const system = (text: string) => {
          const m = opts.hub.record({ ts: new Date().toISOString(), dir: 'out', peer, kind: 'system', text,
            ...(chatId ? { chatId } : {}) })
          finish('recorded', m.id)
          return m
        }
        if (!message.trim() && files.length === 0) return reject('empty message')
        if (message.length > MESSAGE_LIMIT) {
          return reject(`message too long (${message.length} > ${MESSAGE_LIMIT})`)
        }
        if (topic && topic.length > TOPIC_LIMIT) {
          return reject(`topic too long (${topic.length} > ${TOPIC_LIMIT})`)
        }
        if (files.length > ATTACHMENT_LIMIT) {
          return reject(`too many attachments (${files.length} > ${ATTACHMENT_LIMIT})`)
        }
        // Old direct tabs must not forward an image as a document. Gate
        // submits its own processed multipart without browser headers.
        if(req.headers.has('origin')||req.headers.has('sec-fetch-site')){
          for(const file of files){
            if(stagedPhotos&&file.name.startsWith('.stage-'))continue
            const magic=Buffer.from(await file.slice(0,16).arrayBuffer()).toString('latin1')
            if(file.type.startsWith('image/')||/\.(jpe?g|png|hei[cf]|avif|webp|gif|tiff?|bmp|dng|svg)$/i.test(file.name)||
              /^(\xff\xd8|\x89PNG|GIF8|RIFF....WEBP|BM|II\*|MM\x00)|^....ftyp(hei.|mif1|avif)/s.test(magic))
              return reject('Photo requires a new tab. Keep this draft and reselect the photo there.',422)
          }
        }
        if(stagedPhotos){
          const resolved=await photos.resolve(req,peer,files)
          if(!resolved){
            finish('rejected')
            return json(410,{})
          }
          files=resolved
        }
        for (const file of files) {
          if (file.size > maxUploadBytes) {
            return reject(`attachment "${file.name}" too large (${file.size} bytes > ${maxUploadBytes}; raise WEB_RUNTIME_MAX_UPLOAD_MB)`)
          }
        }

        const required = req.headers.get('x-require-alias')
        const expected = req.headers.get('x-alias-revision')
        const strict = required !== null || expected !== null
        if (strict && (!chatId || !required || !expected || !/^\/[a-z0-9_]{1,32}$/i.test(required)
          || !/^[0-9a-f]{64}$/.test(expected) || !message.trim().startsWith('/') || files.length || topic
          || contentType.startsWith('multipart/') || required.toLowerCase() === '/activity'
          || required.slice(1).toLowerCase() in CONTROL_COMMANDS)) return reject('invalid strict alias')

        // Slash commands: pure-text messages only (a file with a /caption is a send).
        if (literal===null && files.length === 0 && message.trim().startsWith('/')) {
          const aliases = peerAliases(peer)
          const command = parseSlashCommand(message, Object.keys(aliases))
          if (req.headers.has('x-no-alias') && command?.kind === 'alias') return reject('alias changed; refresh commands')
          // Compare and expand the same snapshot, before control or verbatim fallback.
          if (strict && (command?.kind !== 'alias' || command.key !== required
            || revision(peer, command.key, aliases[command.key]!) !== expected)) {
            return reject('alias changed; refresh commands')
          }
          if (command?.kind === 'control') {
            const runtime = controlTargetRuntime(command.fleet, opts.activity?.controlRuntime(peer))
            log('command.control', { peer, verb: command.verb, fleet: command.fleet, runtime })
            const verdict = await control(peer, command.fleet, runtime)
            const text = controlVerdictText(command.verb, command.fleet, verdict.status, verdict.body, runtime)
            const recorded = system(text)
            return json(200, { ok: verdict.status >= 200 && verdict.status < 300, command: command.verb, message: recorded })
          }
          if (command?.kind === 'activity') {
            if (command.arg === 'status') {
              const on = activityEnabled(peer, env)
              const recorded = system(`/activity — ${on ? 'on' : 'off'} for ${peer}`)
              return json(200, { ok: true, command: 'activity', message: recorded })
            }
            try {
              setActivityEnabled(peer, command.arg === 'on', env)
            } catch (err) {
              return reject(`activity toggle failed: ${err instanceof Error ? err.message : String(err)}`, 200)
            }
            const recorded = system(`/activity — turned ${command.arg} for ${peer}`)
            return json(200, { ok: true, command: 'activity', message: recorded })
          }
          if (command?.kind === 'alias') {
            const expanded = expandAlias(aliases[command.key] ?? '', command.rest)
            if (expanded.length > MESSAGE_LIMIT) {
              return reject(`alias expansion too long (${expanded.length} > ${MESSAGE_LIMIT})`)
            }
            log('command.alias', { peer, alias: command.key, chars: expanded.length })
            message = expanded
          }
          // command === null → deliver verbatim (agent-side slash surfaces exist).
        }

        // Persist uploads AFTER validation, right before delivery.
        const attachments: string[] = []
        const attachmentNames: string[] = []
        const attachmentHashes: string[] = []
        for (const file of files) {
          try {
            const saved = await saveUpload(file)
            attachments.push(saved.path)
            attachmentNames.push(saved.name)
            attachmentHashes.push(saved.sha256 ?? '')
          } catch (err) {
            // Тот же контракт, что и у отказа доставки: исход, который владелец
            // ДОЛЖЕН прочитать, не отдаём 5xx — его тело подменит edge.
            return reject(`upload failed: ${err instanceof Error ? err.message : String(err)}`, 200)
          }
        }

        log('send.request', { peer, chars: message.length, topic: topic ?? null, attachments: attachments.length })
        // Метка времени — МОМЕНТ ПРИЁМА, до вердикта демона. Запись после вердикта
        // штамповала сообщение ПОЗЖЕ старта хода, который оно же и вызвало (замер
        // 17.07: приём 15:30:52.167 → pane-busy .706 → вердикт .927): в хронологии
        // ленты следствие вставало ВЫШЕ причины — владелец видел «Working» над
        // своим пузырём. Причинность держится конструкцией: приём ≤ инжект ≤ busy.
        const acceptedTs = new Date().toISOString()
        const outgoing = {
          ts: acceptedTs, dir:'out' as const, peer, text:message,
          ...(topic ? { topic } : {}),
          ...(attachments.length ? { attachments, attachmentNames, attachmentHashes } : {}),
        }
        const verdict:SendVerdict & {recorded?:ConsoleMessage} = opts.dialog && chatId
          ? await opts.dialog.submit({...outgoing,chatId})
          : await opts.send(peer, message, topic, attachments.length ? attachments : undefined)
        if (!verdict.ok) {
          if (chatId && !verdict.rejected) log('send.unconfirmed', { peer })
          else log('send.failed', { peer, reason: verdict.detail ?? 'delivery failed' })
          // 200 + ok:false, НЕ 5xx. Две причины, обе принципиальные:
          //  • Семантика: «пир остановлен / не разбудился» — ОЖИДАЕМЫЙ бизнес-исход
          //    запроса, а не отказ шлюза. Запрос обработан, вердикт отрицательный.
          //  • Транспорт: тело 5xx принадлежит edge'у — Cloudflare подменяет его
          //    своей HTML-страницей, и честная причина от демона до владельца НЕ
          //    долетает (наблюдалось живьём: в UI приходила CF-страница 502).
          // Клиент ключуется на body.ok, а не на статусе — контракт не меняется.
          if (chatId && !verdict.rejected) return json(200, { ok: false, peer, chatId, status: 'unknown' })
          return reject(verdict.detail ?? 'delivery failed', 200)
        }
        const recorded = verdict.recorded ?? opts.hub.record({...outgoing,...(chatId ? { chatId } : {})})
        finish('delivered', recorded.id)
        log('send.delivered', { peer, id: recorded.id, attachments: attachments.length })
        return json(200, { ok: true, message: bound.project(recorded) })
      }

      // ── peer commands surface (composer menu + control endpoint) ────────────
      const commandsMatch = path.match(/^\/api\/peer\/([a-z][a-z0-9-]{0,31})\/commands$/)
      if (commandsMatch) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const peer = commandsMatch[1]
        const aliases = peerAliases(peer)
        return json(200, {
          control: MENU_COMMANDS.map(name => ({
            name: `/${name}`,
            hint: name === 'activity' ? 'activity stream: on|off|status' : CONTROL_COMMANDS[name]?.hint ?? '',
          })),
          aliases: Object.entries(aliases).map(([name, template]) => ({
            name,
            revision: revision(peer, name, template),
            preview: template.replace(/\s+/g, ' ').trim().slice(0, 80),
          })),
          activity: activityEnabled(peer, env),
        })
      }

      const commandMatch = path.match(/^\/api\/peer\/([a-z][a-z0-9-]{0,31})\/command$/)
      if (commandMatch) {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST' })
        const peer = commandMatch[1]
        ingress.input(peer)
        let body: Record<string, unknown>
        try {
          body = (await req.json()) as Record<string, unknown>
        } catch (err) {
          return json(400, { error: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` })
        }
        const verb = typeof body.command === 'string' ? body.command.trim().toLowerCase().replace(/^\//, '') : ''
        const entry = CONTROL_COMMANDS[verb]
        if (!entry) return json(400, { error: `unknown command "${verb}"` })
        const runtime = controlTargetRuntime(entry.fleet, opts.activity?.controlRuntime(peer))
        log('command.control', { peer, verb, fleet: entry.fleet, runtime, via: 'endpoint' })
        const verdict = await control(peer, entry.fleet, runtime)
        const text = controlVerdictText(verb, entry.fleet, verdict.status, verdict.body, runtime)
        const recorded = recordSystem(peer, text)
        return json(200, { ok: verdict.status >= 200 && verdict.status < 300, command: verb, message: recorded })
      }

      // ── voice (веха 3): browser mic → STT; any message → TTS ─────────────────
      if (path === '/api/voice/health') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const provider = resolveVoiceProvider(env)
        return json(200, { ok: true, voice: provider ? { endpoint: provider.endpoint, version: provider.version ?? null } : null })
      }

      // Unlike full console TTS, the gateway can only speak a recorded
      // incoming reply. Gate verifies session, allowlist and claims the UUID.
      if (path === '/api/voice/tts-message') {
        const h = req.headers
        if (method !== 'POST' || h.get('x-owner') !== '1' || h.get('sec-fetch-site') !== 'same-origin' ||
            h.get('origin') !== 'http://' + h.get('host') || h.get('content-type') !== 'application/json' ||
            !CHAT_ID.test(h.get('x-chat-id') ?? '') || url.search) return json(403, { ok: false })
        const body = await req.json().catch(() => null) as Record<string, unknown> | null
        if (!body || Object.keys(body).length !== 3 || typeof body.peer !== 'string' ||
            !NAME_RE.test(body.peer) || body.peer === 'iapeer-system' || h.get('x-iapeer-peer') !== body.peer ||
            typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || body.id < 1 ||
            typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest)) return json(400, { ok: false })
        const raw = findMessage(body.id)
        const m = raw && bound.project(raw)
        if (!m || m.peer !== body.peer || m.dir !== 'in' || m.kind || m.runtime === 'core' ||
            m.topic === 'delivery-acceptance' || m.intelligence !== 'artificial' || !m.text.trim() ||
            createHash('sha256').update(m.text).digest('hex') !== body.digest) return json(409, { ok: false })
        try {
          const result = await (opts.tts ?? voiceTts)(m.text.slice(0, Math.min(2000,TTS_TEXT_LIMIT)).trim(), {}, env)
          if (result.ok) {
            const mime = result.contentType.split(';')[0]!.trim().toLowerCase()
            if (['audio/ogg','audio/mpeg','audio/wav','audio/mp4','audio/webm'].includes(mime)) {
              return new Response(result.body, { headers: {
                'content-type': mime, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
              } })
            }
            await result.body?.cancel()
          }
        } catch { /* Never propagate provider diagnostics. */ }
        return json(502, { ok: false })
      }

      if (path === '/api/voice/tts') {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST' })
        let body: Record<string, unknown>
        try {
          body = (await req.json()) as Record<string, unknown>
        } catch (err) {
          return json(400, { error: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` })
        }
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text) return json(400, { error: 'empty text' })
        if (text.length > TTS_TEXT_LIMIT) {
          return json(400, { error: `text too long for sync tts (${text.length} > ${TTS_TEXT_LIMIT})` })
        }
        const lang = typeof body.lang === 'string' ? body.lang : undefined
        const voice = typeof body.voice === 'string' ? body.voice : undefined
        const result = await (opts.tts ?? voiceTts)(text, { ...(lang ? { lang } : {}), ...(voice ? { voice } : {}) }, env)
        if (!result.ok) {
          log('voice.tts.failed', { status: result.status, error: result.error })
          return json(result.status, { ok: false, error: result.error })
        }
        log('voice.tts', { chars: text.length, engine: result.engine ?? null })
        return new Response(result.body, {
          headers: {
            'content-type': result.contentType,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          },
        })
      }

      if (path === '/api/voice/stt') {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST' })
        let form: FormData
        try {
          form = await req.formData()
        } catch (err) {
          return json(400, { error: `invalid multipart body: ${err instanceof Error ? err.message : String(err)}` })
        }
        ingress.input(String(form.get('peer') ?? '').trim().toLowerCase())
        const file = form.get('file')
        if (!(file instanceof File) || !file.size) return json(400, { error: 'missing audio file' })
        if (file.size > maxUploadBytes) return json(400, { error: `audio too large (${file.size} > ${maxUploadBytes})` })
        const lang = String(form.get('lang') ?? '').trim() || undefined
        const result = await (opts.stt ?? voiceStt)(file, { ...(lang ? { lang } : {}) }, env)
        if (!result.ok) {
          log('voice.stt.failed', { status: result.status, error: result.error })
          return json(result.status, { ok: false, error: result.error })
        }
        log('voice.stt', { bytes: file.size, chars: result.text.length })
        return json(200, { ok: true, text: result.text })
      }

      // ── notices: пир онемел из-за ошибки API (доки 19) ──────────────────────
      //
      // Notice — НЕ аппрув: он односторонний, его никто не ждёт, резолвить нечего
      // (док 19 §1). Поэтому здесь ТОЛЬКО чтение — POST'а нет ни у ядра, ни у нас.
      const noticeItem = path.match(/^\/api\/notices\/([A-Za-z0-9_.:-]{1,128})$/)
      if (path === '/api/notices' || noticeItem) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const suffix = noticeItem ? '/' + encodeURIComponent(noticeItem[1]) : ''
        const r = await fleetGetJson('/fleet/v1/notices' + suffix, env)
        if (!noticeItem && url.search === '?projection=owner-v1') {
          try {
            const rows = r.status === 200 && JSON.parse(r.body).notices
            if (Array.isArray(rows)) return Response.json({ notices: ownerNotices(rows, projected) },
              { headers: { 'cache-control': 'private, no-store' } })
          } catch { /* Fail closed. */ }
          return json(502, { ok: false })
        }
        if (r.status !== 200) return new Response(r.body, { status: r.status, headers: { 'content-type': r.contentType } })
        try {
          const body = JSON.parse(r.body)
          if (Array.isArray(body.notices)) body.notices = webNotices(body.notices, incidents)
          if (isNotifierKind(body.notice?.kind)) body.notice = incident(body.notice, incidents)
          return json(200, body)
        } catch { return json(502, { error: 'invalid notice board' }) }
      }

      // ── approvals: консоль как полноценная поверхность approval-контура ─────
      //
      // Ядро НЕ трогаем — контракт целиком уже выставлен демоном (доки 15/17):
      // очередь и решения живут в БРОКЕРЕ, он же единственный источник истины.
      // Отсюда и кросс-поверхностность: решение с любой поверхности (TG-кнопки,
      // tray, CLI, консоль) разрешает запрос ВЕЗДЕ; двойной ответ безопасен —
      // второй придёт на уже решённый id и получит отказ, а не сломает контур.
      if (path === '/api/approvals') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const r = await fleetGetJson('/fleet/v1/approvals', env)
        return new Response(r.body, { status: r.status, headers: { 'content-type': r.contentType } })
      }

      const approvalItem = path.match(/^\/api\/approvals\/([A-Za-z0-9_.:-]{1,128})$/)
      if (approvalItem) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const r = await fleetGetJson(`/fleet/v1/approvals/${encodeURIComponent(approvalItem[1])}`, env)
        return new Response(r.body, { status: r.status, headers: { 'content-type': r.contentType } })
      }

      const approvalDecision = path.match(/^\/api\/approvals\/([A-Za-z0-9_.:-]{1,128})\/(approve|deny)$/)
      if (approvalDecision) {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST' })
        ingress.input(req.headers.get('x-iapeer-peer') ?? undefined)
        const [, id, decision] = approvalDecision
        let body: Record<string, unknown> = {}
        try {
          body = (await req.json()) as Record<string, unknown>
        } catch {
          // тело необязательно: у approve его может не быть вовсе
        }
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined
        // Аудит-трейс (approvals.log) не должен врать про источник решения:
        // `via` — поверхность (форма согласована с iapeer 15.07: поле тела, ядро
        // ≥0.4.91 пропускает его verbatim; молчащему клиенту via больше не
        // подставляется), `approver` — кто именно решил.
        const payload = {
          via: RUNTIME,
          approver: `${opts.owner} (web console)`,
          ...(decision === 'deny' && reason ? { reason } : {}),
        }
        const r = await fleetPostJson(`/fleet/v1/approvals/${encodeURIComponent(id)}/${decision}`, payload, env)
        log('approval.decision', { id, decision, status: r.status, reason: reason ?? null })
        // Тот же контракт, что у /api/send: исход, который владелец должен
        // прочитать, не отдаём 5xx — тело 5xx подменит edge.
        if (r.status >= 200 && r.status < 300) return json(200, { ok: true, id, decision })
        let detail = r.body.slice(0, 300)
        try {
          const parsed = JSON.parse(r.body) as Record<string, unknown>
          if (typeof parsed.error === 'string') detail = parsed.error
        } catch {}
        return json(200, { ok: false, id, decision, error: detail, status: r.status })
      }

      // ── fleet panel (loopback proxy) ───────────────────────────────────────
      if (path === '/api/fleet/snapshot') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const r = await fleetGetJson('/fleet/v1/snapshot', env)
        if (r.status === 200) {
          try {
            const snapshot = JSON.parse(r.body)
            noteFleetSnapshot(snapshot)
            previews.fleet(snapshot.peers)
            if (Array.isArray(snapshot.notices)) snapshot.notices = webNotices(snapshot.notices, incidents)
            opts.activity?.projectFleet(snapshot)
            return json(200, snapshot)
          } catch { return json(502, { error: 'invalid fleet snapshot' }) }
        }
        return new Response(r.body, { status: r.status, headers: { 'content-type': r.contentType } })
      }

      if (path === '/api/fleet/events') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const replay = Number(url.searchParams.get('replay') ?? '0') || 0
        const upstream = await fleetOpenEvents(replay, env)
        if (!upstream.ok) return new Response(upstream.body, { status: upstream.status, headers: JSON_HEADERS })
        // Pass-through: the browser's EventSource reconnect + the fleet client
        // obligations (snapshot re-fetch, dedup) live in client.html.
        return new Response(upstream.response.body, { headers: SSE_HEADERS })
      }

      // Discovery health for doctor / the client footer.
      if (path === '/api/health') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const endpoint = resolveFleetEndpoint(env)
        return json(200, { ok: true, fleet: endpoint ? { base: endpoint.base, version: endpoint.version ?? null } : null })
      }

      return json(404, { error: `unknown path ${path}` })
    },
  })
  ingress.beat()
  const stop = server.stop.bind(server)
  server.stop = close => {
    photos.stop()
    ingress.stop()
    return stop(close)
  }
  return server
}
