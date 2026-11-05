// Manual browser fixture: bun tests/history-smoke.fixture.ts. No host daemon,
// credentials, delivery or mutation routes; terminate with SIGTERM to clean up.
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HistoryStore, TurnStore } from '../src/history.ts'
import { MessageHub, startConsoleServer } from '../src/server.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-history-smoke-'))
const store = new HistoryStore(join(tmp, 'messages'))
const turns = new TurnStore(join(tmp, 'turns'))
const base = Date.UTC(2026, 10, 1)
for (let i = 1; i <= 2005; i++) store.append({ id: i, peer: 'boris',
  ts: new Date(base + i * 1000).toISOString(), dir: 'in', text: `[smoke] message ${i}` })
for (const peer of ['boris', 'linus']) for (let i = 605; i >= 1; i--) turns.append({
  id: `${peer}:${String(i).padStart(4, '0')}`, peer, runtime: 'codex',
  startedAt: base + i * 1000, endedAt: base + i * 1000 + 1,
  afterId: 0, durationMs: 1, tokens: null,
  steps: [{ kind: 'inbound', at: base + i * 1000, from: 'doc', fromRuntime: 'claude', body: `[smoke] IAP ${peer} ${i}` }],
})
const inner = startConsoleServer({ port: 0, owner: 'smoke-owner', hub: new MessageHub(), store, turns,
  env: { IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: tmp, HOME: tmp },
  sessionStarts: peer => [base + (peer === 'boris' ? 2004 : 3000) * 1000],
  send: async () => ({ ok: false, detail: 'fixture: delivery disabled' }),
})
const outer = Bun.serve({ hostname: '127.0.0.1', port: Number(process.argv[2] ?? 18787), async fetch(req) {
  const url = new URL(req.url)
  if (req.method !== 'GET') return new Response('fixture: mutation disabled', { status: 403 })
  if (url.pathname === '/api/fleet/snapshot') return Response.json({ peers: ['boris', 'linus'].map(personality => ({
    personality, intelligence: 'artificial', description: 'isolated smoke fixture',
    runtimes: [{ runtime: 'codex', status: 'asleep' }],
  })) })
  if (url.pathname === '/api/approvals') return Response.json({ approvals: [] })
  if (url.pathname === '/api/notices') return Response.json({ notices: [] })
  if (url.pathname === '/api/voice/health') return Response.json({ ok: false })
  if (['/api/fleet/events', '/api/activity', '/api/activity/summary'].includes(url.pathname)) return new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(': fixture\n\n')) },
  }), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
  // Fail closed: only the real candidate page/history/readonly endpoints below.
  if (!['/', '/api/messages', '/api/turns', '/api/meta', '/api/health', '/api/stream',
    '/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/api/push/key'].includes(url.pathname)
    && !/^\/api\/peer\/(boris|linus)\/commands$/.test(url.pathname))
    return new Response('fixture: route disabled', { status: 404 })
  return fetch(`http://127.0.0.1:${inner.port}${url.pathname}${url.search}`)
} })
console.log(`History browser fixture http://127.0.0.1:${outer.port}; boris=2005 messages/605 turns, linus=0 messages/605 turns`)
const stop = () => { outer.stop(true); inner.stop(true); rmSync(tmp, { recursive: true, force: true }); process.exit(0) }
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
