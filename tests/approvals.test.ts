// Approvals: консоль — поверхность approval-контура ядра. Ядро НЕ трогаем: очередь
// и решения живут в БРОКЕРЕ демона (доки 15/17), консоль — ещё одно его лицо.
// Проверяем свою половину: прокси, пометку источника в аудит-трейсе, честный
// исход при гонке поверхностей и edge-proof контракт ответа.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer } from '../src/server.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-approvals-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

// Поддельный демон на loopback + router.json, чтобы discovery его нашёл.
const daemon = Bun.serve({
  port: 0,
  fetch: async req => {
    const url = new URL(req.url)
    if (url.pathname === '/fleet/v1/approvals') {
      return Response.json({
        api: 1,
        approvals: [
          {
            id: 'apv-1', personality: 'linus', runtime: 'codex', kind: 'tool', tool: 'Bash',
            summary: 'rm -rf /tmp/cache', content: 'rm -rf /tmp/cache\n# полный текст действия',
            createdMs: Date.now(), expiresMs: Date.now() + 300_000,
          },
        ],
      })
    }
    if (url.pathname === '/fleet/v1/approvals/apv-1') {
      return Response.json({ id: 'apv-1', content: 'rm -rf /tmp/cache\n# полный текст действия' })
    }
    if (url.pathname === '/fleet/v1/approvals/apv-1/approve' && req.method === 'POST') {
      lastDecision = { path: url.pathname, body: await req.json() }
      return Response.json({ ok: true })
    }
    if (url.pathname === '/fleet/v1/approvals/apv-1/deny' && req.method === 'POST') {
      lastDecision = { path: url.pathname, body: await req.json() }
      return Response.json({ ok: true })
    }
    // уже решён на другой поверхности — брокер отказывает
    if (url.pathname === '/fleet/v1/approvals/apv-gone/approve') {
      return Response.json({ error: 'unknown approval id: apv-gone' }, { status: 404 })
    }
    return Response.json({ error: 'not found' }, { status: 404 })
  },
})
let lastDecision: { path: string; body: Record<string, unknown> } | null = null

const root = join(tmp, '.iapeer')
Bun.write(join(root, 'state', 'iapeer', 'router.json'), JSON.stringify({
  tcp: `http://127.0.0.1:${daemon.port}/mcp`, version: '0.4.90', fleet: 1,
}))
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv

const server = startConsoleServer({ port: 0, owner: 'arthur', hub: new MessageHub(), env, send: async () => ({ ok: true }) })
const base = `http://127.0.0.1:${server.port}`
afterAll(() => { server.stop(true); daemon.stop(true) })

describe('approvals — прокси очереди брокера', () => {
  test('GET /api/approvals отдаёт очередь с полным телом действия', async () => {
    const res = await fetch(`${base}/api/approvals`)
    const body = (await res.json()) as { approvals: Array<Record<string, unknown>> }
    expect(res.status).toBe(200)
    expect(body.approvals.length).toBe(1)
    const a = body.approvals[0]
    expect(a.personality).toBe('linus')
    expect(a.kind).toBe('tool')
    expect(a.content).toContain('rm -rf /tmp/cache') // полный текст, не только badge
    expect(typeof a.expiresMs).toBe('number') // отсчёт до default-deny брокера
  })

  test('GET /api/approvals/<id> отдаёт одну заявку', async () => {
    const res = await fetch(`${base}/api/approvals/apv-1`)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { content: string }).content).toContain('полный текст')
  })
})

describe('approvals — решение', () => {
  test('approve помечает ПОВЕРХНОСТЬ и решившего (аудит-трейс не врёт про источник)', async () => {
    const res = await fetch(`${base}/api/approvals/apv-1/approve`, { method: 'POST' })
    const body = (await res.json()) as { ok: boolean; decision: string }
    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.decision).toBe('approve')
    // via — форма согласована с iapeer (поле тела; ядро ≥0.4.91 пишет его в
    // approvals.log verbatim). Без него ядро честно оставляет поле пустым.
    expect(lastDecision?.body.via).toBe('web')
    expect(lastDecision?.body.approver).toBe('arthur (web console)')
  })

  test('deny доносит причину до агента', async () => {
    const res = await fetch(`${base}/api/approvals/apv-1/deny`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'не трогай кэш' }),
    })
    expect(res.status).toBe(200)
    expect(lastDecision?.body.reason).toBe('не трогай кэш')
    expect(lastDecision?.body.via).toBe('web')
    expect(lastDecision?.body.approver).toBe('arthur (web console)')
  })

  test('ГОНКА ПОВЕРХНОСТЕЙ: решён в TG → консоль получает честный исход, а не 5xx', async () => {
    const res = await fetch(`${base}/api/approvals/apv-gone/approve`, { method: 'POST' })
    // Не 5xx (его тело подменит edge) — владелец должен прочитать причину.
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; error: string; status: number }
    expect(body.ok).toBe(false)
    expect(body.error).toContain('unknown approval id')
    expect(body.status).toBe(404) // исходный код брокера сохраняем для диагностики
  })

  test('невалидный id/метод не проходят', async () => {
    expect((await fetch(`${base}/api/approvals/apv-1/approve`)).status).toBe(405) // GET на решение
    expect((await fetch(`${base}/api/approvals/${'x'.repeat(200)}`)).status).toBe(404)
  })
})
