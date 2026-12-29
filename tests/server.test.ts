import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer, type SendVerdict } from '../src/server.ts'
import { parseIapEnvelope } from '../src/envelope.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-server-'))
// Point discovery at an empty sandbox root → fleet endpoints degrade honestly.
const env = { ...process.env, IAPEER_ROOT: join(tmp, '.iapeer'), IAPEER_TEST_SANDBOX: '1' }

const sent: Array<{ target: string; message: string; topic?: string }> = []
let verdict: SendVerdict = { ok: true }
/** Задержка вердикта доставки — моделирует будимого пира (wake занимает секунды). */
let deliveryProbe: {start:number; verdict:number}|undefined

const hub = new MessageHub()
const server = startConsoleServer({
  port: 0,
  owner: 'arthur',
  hub,
  env,
  send: async (target, message, topic) => {
    sent.push({ target, message, ...(topic ? { topic } : {}) })
    const probe=deliveryProbe
    if(probe){
      probe.start=Date.now()
      await Bun.sleep(10)
      probe.verdict=Date.now()
    }
    return verdict
  },
})
const base = `http://127.0.0.1:${server.port}`

describe('MessageHub', () => {
  test('records with growing ids, caps the ring, fans out to subscribers', () => {
    const small = new MessageHub(2)
    const got: number[] = []
    const unsub = small.subscribe(m => got.push(m.id))
    small.record({ ts: 't', dir: 'out', peer: 'a', text: '1' })
    small.record({ ts: 't', dir: 'out', peer: 'a', text: '2' })
    small.record({ ts: 't', dir: 'out', peer: 'a', text: '3' })
    expect(small.list().map(m => m.text)).toEqual(['2', '3'])
    expect(got).toEqual([1, 2, 3])
    unsub()
  })

  test('recordInbound maps envelope fields', () => {
    const h = new MessageHub()
    const envlp = parseIapEnvelope(
      '<iap from="boris" runtime="claude" intelligence="artificial" topic="t">' +
        '<msg>ответ</msg></iap>',
    )
    const m = h.recordInbound(envlp)
    expect(m.dir).toBe('in')
    expect(m.peer).toBe('boris')
    expect(m.runtime).toBe('claude')
    expect(m.topic).toBe('t')
    expect(m.text).toBe('ответ')
  })
})

describe('console HTTP surface', () => {
  test('GET / serves the client page', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('iapeer console')
  })

  test('PDF scripts are fixed, same-package assets served only on exact GETs', async () => {
    for (const name of ['pdf-display.js', 'pdf-worker.mjs']) {
      const url = base + '/' + name
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/javascript')
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; connect-src 'none'")
      expect(res.headers.get('cache-control')).toContain('no-store')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      const expected = readFileSync(new URL('../vendor/pdfjs/' + name, import.meta.url))
      expect(expected.length).toBeGreaterThan(0)
      expect(Buffer.from(await res.arrayBuffer()).equals(expected)).toBe(true)
      for (const suffix of ['?v=1', '?', '/'])
        expect((await fetch(url + suffix)).status).toBe(404)
      expect((await fetch(url, { headers: { Range: 'bytes=0-1' } })).status).toBe(404)
      for (const method of ['HEAD', 'POST'])
        expect((await fetch(url, { method })).status).toBe(405)
    }
    expect((await fetch(base + '/pdf-worker.js')).status).toBe(404)
  })

  test('GET /api/meta reports owner + runtime', async () => {
    const res = await fetch(`${base}/api/meta`)
    const body = (await res.json()) as Record<string, unknown>
    expect(res.status).toBe(200)
    expect(body.owner).toBe('arthur')
    expect(body.runtime).toBe('web')
  })

  test('POST /api/send validates input', async () => {
    const bad = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'BAD NAME', message: 'x' }),
    })
    expect(bad.status).toBe(400)

    const empty = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: '   ' }),
    })
    expect(empty.status).toBe(400)

    const huge = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: 'x'.repeat(16001) }),
    })
    expect(huge.status).toBe(400)
  })

  test('POST /api/send delivers, records, and streams the outbound message', async () => {
    verdict = { ok: true }
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: 'привет', topic: 'mvp' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; message: { peer: string; dir: string } }
    expect(body.ok).toBe(true)
    expect(body.message.peer).toBe('boris')
    expect(body.message.dir).toBe('out')
    expect(sent.at(-1)).toEqual({ target: 'boris', message: 'привет', topic: 'mvp' })

    const list = await fetch(`${base}/api/messages`).then(r => r.json()) as { messages: Array<{ text: string }> }
    expect(list.messages.some(m => m.text === 'привет')).toBe(true)
  })

  // Отказ доставки — ОЖИДАЕМЫЙ бизнес-исход, не отказ шлюза: отдаём 200 + ok:false.
  // 5xx здесь семантически неверен И небезопасен: его тело принадлежит edge'у
  // (Cloudflare подменяет его своей HTML-страницей — наблюдалось живьём), из-за
  // чего честная причина от демона не долетала до владельца. Клиент ключуется на
  // body.ok, не на статусе. Ничего не записывается — фантомов нет.
  test('POST /api/send surfaces a delivery failure as 200+ok:false (edge-proof) and records nothing', async () => {
    const before = hub.list().length
    verdict = { ok: false, detail: 'not delivered: peer offline' }
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: 'потеряется?' }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = (await res.json()) as { ok: boolean; error: string }
    expect(body.ok).toBe(false)
    expect(body.error).toContain('offline')
    expect(hub.list().length).toBe(before)
    verdict = { ok: true }
  })

  test('no user-facing outcome of /api/send is a 5xx (edge would replace the body)', async () => {
    verdict = { ok: false, detail: 'not delivered: "voice-notifier" (claude) is stopped' }
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'voice-notifier', message: 'тест отката' }),
    })
    expect(res.status).toBeLessThan(500)
    const body = (await res.json()) as { ok: boolean; error: string }
    expect(body.ok).toBe(false)
    expect(body.error).toContain('stopped')
    verdict = { ok: true }
  })

  test('GET /api/stream pushes recorded messages as SSE', async () => {
    const res = await fetch(`${base}/api/stream`)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    // First chunk is the retry preamble; then record a message and expect it framed.
    hub.record({ ts: new Date().toISOString(), dir: 'in', peer: 'boris', text: 'через стрим' })
    let seen = ''
    for (let i = 0; i < 10 && !seen.includes('через стрим'); i++) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value)
    }
    expect(seen).toContain('event: message')
    expect(seen).toContain('через стрим')
    await reader.cancel()
  })

  test('fleet proxy degrades honestly when the daemon is not discoverable', async () => {
    const res = await fetch(`${base}/api/fleet/snapshot`)
    expect(res.status).toBe(502)
    const body = (await res.json()) as { error: string }
    expect(body.error).toContain('fleet API')
  })

  test('unknown path → 404, wrong method → 405', async () => {
    expect((await fetch(`${base}/api/nope`)).status).toBe(404)
    expect((await fetch(`${base}/api/messages`, { method: 'POST' })).status).toBe(405)
  })
})

// ПРИЧИННОСТЬ метки исходящего — регресс «Working выше пузыря» (владелец, 17.07).
// Запись сообщения ПОСЛЕ вердикта демона штамповала его позже старта хода, который
// оно же и вызвало: pane-busy наступает до возврата вердикта (замер: приём
// 15:30:52.167 → pane-busy .706 → вердикт .927), и в хронологической ленте
// следствие вставало ВЫШЕ причины. Метка обязана быть моментом ПРИЁМА: тогда
// «приём ≤ инжект ≤ busy» держится конструкцией, а не удачей гонки.
describe('метка исходящего — момент приёма, не вердикта', () => {
  test('доставка медленная (будимый пир) — метка всё равно ранняя', async () => {
    const probe=deliveryProbe={start:0,verdict:0}
    const before = Date.now()
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer: 'boris', message: 'причинность' }),
    })
    deliveryProbe=undefined
    const body = (await res.json()) as { ok: boolean; message: { ts: string } }
    expect(body.ok).toBe(true)
    // Сравниваем с реальными границами вызова, а не с обещанной
    // длительностью таймера: Date.now() может измерить 400 мс как 399.
    expect(probe.verdict).toBeGreaterThan(probe.start)
    expect(Date.parse(body.message.ts)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(body.message.ts)).toBeLessThanOrEqual(probe.start)
  })
})

afterAll(() => {
  server.stop(true)
  rmSync(tmp, { recursive: true, force: true })
})
