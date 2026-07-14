// The console server — ONE loopback HTTP surface serving both console faces:
//
//   • CHAT: POST /api/send (browser → fleet, via the injected `send` — the `iapeer
//     send` wrapper from the owner's web identity) and GET /api/stream (fleet →
//     browser: every message the MessageHub records is pushed as an SSE event).
//   • PANEL: GET /api/fleet/snapshot + GET /api/fleet/events — loopback pass-through
//     proxies of the daemon's Fleet API (docs 15). The browser NEVER talks to the
//     daemon; the daemon stays loopback-only.
//
// BINDING IS LOOPBACK-ONLY (constants.BIND_HOST) — a hard invariant, not a knob. The
// only intended external path is an operator-managed tunnel (with its own auth gate)
// terminating on this host and forwarding to 127.0.0.1:<port>. Every request is
// treated as the OWNER: the trust class equals the daemon's own tokenless loopback
// surface (same-host, same-uid) — the perimeter auth lives at the tunnel edge.
//
// History is a bounded in-memory ring (MessageHub): the console restart clears it —
// an honest MVP bound, documented in doctor + README.

import { NAME_RE, MESSAGE_LIMIT, TOPIC_LIMIT, BIND_HOST, RUNTIME, VERSION } from './constants.ts'
import { fleetGetJson, fleetOpenEvents, readRouterInfo, resolveFleetEndpoint } from './fleet.ts'
import type { IapEnvelope } from './envelope.ts'
// Bundled at build time (Bun text import) — the compiled bin serves the UI with no
// source tree on disk. bun-types declares *.html as HTMLBundle (the fullstack dev
// loader); the explicit `type: 'text'` attribute makes it a plain string at runtime,
// hence the unknown-cast.
import clientHtmlRaw from './client.html' with { type: 'text' }

const clientHtml = clientHtmlRaw as unknown as string

export interface ConsoleMessage {
  id: number
  /** ISO instant the console recorded the message (server clock). */
  ts: string
  dir: 'in' | 'out'
  /** The counterparty peer (sender for 'in', target for 'out'). */
  peer: string
  /** Sender's runtime/intelligence for 'in' (off the envelope). */
  runtime?: string
  intelligence?: string
  /** Sender's own dispatch instant off the envelope (`ts` attr), when present. */
  sentAt?: string
  topic?: string
  text: string
  attachments?: string[]
}

const RING_CAP = 500

/** Bounded in-memory message history + fan-out to live SSE subscribers. */
export class MessageHub {
  private ring: ConsoleMessage[] = []
  private nextId = 1
  private subscribers = new Set<(m: ConsoleMessage) => void>()

  constructor(private cap = RING_CAP) {}

  record(m: Omit<ConsoleMessage, 'id'>): ConsoleMessage {
    const message: ConsoleMessage = { ...m, id: this.nextId++ }
    this.ring.push(message)
    if (this.ring.length > this.cap) this.ring.splice(0, this.ring.length - this.cap)
    for (const fn of this.subscribers) {
      try {
        fn(message)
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

  subscribe(fn: (m: ConsoleMessage) => void): () => void {
    this.subscribers.add(fn)
    return () => this.subscribers.delete(fn)
  }
}

export interface SendVerdict {
  ok: boolean
  detail?: string
}

export interface ConsoleServerOptions {
  port: number
  owner: string
  /** Deliver one message to a fleet peer from the owner's web identity. */
  send: (target: string, message: string, topic?: string) => Promise<SendVerdict>
  hub: MessageHub
  env?: NodeJS.ProcessEnv
  /** Structured logger (stderr in prod; capture in tests). */
  log?: (evt: string, fields: Record<string, unknown>) => void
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

/** An SSE response fed by a subscribe/unsubscribe pair, with keep-alive comments so
 *  idle tunnel hops do not reap the connection. `setup` returns the teardown. */
function sseResponse(setup: (send: (event: string | undefined, data: string) => void) => () => void): Response {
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
      heartbeat = setInterval(() => raw(`: hb\n\n`), SSE_HEARTBEAT_MS)
      teardown = setup((event, data) => raw(`${event ? `event: ${event}\n` : ''}data: ${data}\n\n`))
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat)
      teardown?.()
    },
  })
  return new Response(stream, { headers: SSE_HEADERS })
}

/** Start the console HTTP server on 127.0.0.1:<port>. Returns the Bun server (its
 *  `.port` is authoritative — tests pass port 0 for an ephemeral bind). */
export function startConsoleServer(opts: ConsoleServerOptions) {
  const env = opts.env ?? process.env
  const log = opts.log ?? (() => {})

  return Bun.serve({
    hostname: BIND_HOST,
    port: opts.port,
    // The console proxies a long-lived SSE stream; never idle-kill it server-side.
    idleTimeout: 0,
    fetch: async (req: Request): Promise<Response> => {
      const url = new URL(req.url)
      const path = url.pathname
      const method = req.method.toUpperCase()

      // ── client ─────────────────────────────────────────────────────────────
      if (path === '/' || path === '/index.html') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        return new Response(clientHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }

      // ── meta ───────────────────────────────────────────────────────────────
      if (path === '/api/meta') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const router = readRouterInfo(env)
        return json(200, {
          owner: opts.owner,
          runtime: RUNTIME,
          version: VERSION,
          daemon: router ? { version: router.version ?? null, fleet: (router.fleet ?? 0) >= 1 } : null,
        })
      }

      // ── chat ───────────────────────────────────────────────────────────────
      if (path === '/api/messages') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        return json(200, { messages: opts.hub.list() })
      }

      if (path === '/api/stream') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        return sseResponse(send => opts.hub.subscribe(m => send('message', JSON.stringify(m))))
      }

      if (path === '/api/send') {
        if (method !== 'POST') return json(405, { error: 'method not allowed — POST /api/send' })
        let body: Record<string, unknown>
        try {
          body = (await req.json()) as Record<string, unknown>
        } catch (err) {
          return json(400, { error: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` })
        }
        const peer = typeof body.peer === 'string' ? body.peer.trim().toLowerCase() : ''
        const message = typeof body.message === 'string' ? body.message : ''
        const topic = typeof body.topic === 'string' && body.topic.trim() ? body.topic.trim() : undefined
        if (!NAME_RE.test(peer)) return json(400, { error: `invalid peer "${peer}"` })
        if (!message.trim()) return json(400, { error: 'empty message' })
        if (message.length > MESSAGE_LIMIT) {
          return json(400, { error: `message too long (${message.length} > ${MESSAGE_LIMIT})` })
        }
        if (topic && topic.length > TOPIC_LIMIT) {
          return json(400, { error: `topic too long (${topic.length} > ${TOPIC_LIMIT})` })
        }
        log('send.request', { peer, chars: message.length, topic: topic ?? null })
        const verdict = await opts.send(peer, message, topic)
        if (!verdict.ok) {
          log('send.failed', { peer, reason: verdict.detail ?? 'delivery failed' })
          return json(502, { ok: false, error: verdict.detail ?? 'delivery failed' })
        }
        const recorded = opts.hub.record({
          ts: new Date().toISOString(),
          dir: 'out',
          peer,
          ...(topic ? { topic } : {}),
          text: message,
        })
        log('send.delivered', { peer, id: recorded.id })
        return json(200, { ok: true, message: recorded })
      }

      // ── fleet panel (loopback proxy) ───────────────────────────────────────
      if (path === '/api/fleet/snapshot') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' })
        const r = await fleetGetJson('/fleet/v1/snapshot', env)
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
}
