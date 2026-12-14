// Offline A/B: real Chrome in disposable contexts, real Web HTTP and EventSource.
// mkdir "$P/before"; git archive dfb4617 | tar -xf - -C "$P/before"
// npm i --prefix "$P" --ignore-scripts --no-audit --no-fund playwright-core@1.66.0
// bun scripts/proof-notifier-browser.ts "$P"
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'

const out = resolve(process.argv[2])
const { chromium } = await import(join(out, 'node_modules/playwright-core/index.mjs'))
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] })
const first = 'nu-11111111-1111-4111-8111-111111111111'
const second = 'nu-22222222-2222-4222-8222-222222222222'
const start = Date.now()
const gap = { kind: 'delivery-audit-gap', audience: 'owner', personality: 'notifier', runtime: 'notifier',
  id: first.replace('nu-', 'gap-'), errorType: 'audit_gap', revision: 1, createdMs: start, expiresMs: start + 86400000,
  summary: 'UNSAFE_FIXTURE', content: 'UNSAFE_FIXTURE' }
function notice(revision: number, waiting: number, unknown = 0, expired = 0, accepted = 0, id = first) {
  const open = waiting + unknown > 0
  return { kind: 'notifier-undelivered', audience: 'owner', personality: 'notifier', runtime: 'notifier',
    errorType: 'undelivered', id, revision, recovered: !open && expired === 0,
    createdMs: start, lastMs: start + revision, expiresMs: open ? 8640000000000000 : start + 86400000,
    counts: { waiting, unknown, expired, accepted }, count: 1, unclassified: revision < 3 ? 1 : 0,
    summary: 'Waiting: ' + waiting, content: 'UNSAFE_FIXTURE', diagnostic: 'UNSAFE_FIXTURE' }
}
const monitor = { kind: 'monitor-silent', audience: 'owner', personality: 'notifier', runtime: 'notifier',
  id: first.replace('nu-', 'ms-'), errorType: 'monitor_silent', revision: 1, recovered: false,
  createdMs: start, expiresMs: 8640000000000000, content: 'UNSAFE_FIXTURE' }
const legacy = { kind: 'peer-mute', id: 'n99', personality: 'legacy', runtime: 'claude',
  errorType: 'rate_limit', count: 2, summary: 'Legacy test', content: 'Legacy details' }

async function until(test: () => boolean) {
  const end = Date.now() + 5000
  while (!test()) { assert(Date.now() < end, 'event timed out'); await Bun.sleep(10) }
}

async function check(before: boolean) {
  const phase = before ? 'before' : 'after'
  const lib = await import(join(before ? join(out, 'before') : resolve(import.meta.dir, '..'), 'src/server.ts'))
  const root = mkdtempSync('/tmp/web-notices-')
  const env = { IAPEER_ROOT: root, HOME: root, IAPEER_TEST_SANDBOX: '1' }
  let rows: any[] = [notice(1, 1)]
  let stream: ReadableStreamDefaultController<Uint8Array>
  let connections = 0, gets = 0, writes = 0, hold = false
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const encoder = new TextEncoder()
  const daemon = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(req) {
    if (req.method !== 'GET') { writes++; return new Response('', { status: 403 }) }
    const path = new URL(req.url).pathname
    if (path === '/fleet/v1/events') return new Response(new ReadableStream({
      start(controller) {
        connections++
        stream = controller
        controller.enqueue(encoder.encode('retry: 150\n: ready\n\n'))
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
    if (path === '/fleet/v1/notices') {
      gets++
      const body = Response.json({ api: 1, notices: rows })
      if (hold) { hold = false; entered.resolve(); await release.promise }
      return body
    }
    if (path === '/fleet/v1/notices/' + first) return Response.json({ api: 1, notice: rows[0] })
    if (path === '/fleet/v1/snapshot') return Response.json({ api: 1, peers: [], notices: rows })
    return Response.json({ approvals: [] })
  } })
  mkdirSync(join(root, 'state/iapeer'), { recursive: true })
  writeFileSync(join(root, 'state/iapeer/router.json'), JSON.stringify({ tcp: 'http://127.0.0.1:' + daemon.port, fleet: 1 }))
  const web = lib.startConsoleServer({ env, port: 0, owner: 'fixture', hub: new lib.MessageHub(),
    send: async () => { writes++; throw new Error('no sending') } })
  const origin = 'http://127.0.0.1:' + web.port
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1150, height: 780 } })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on('pageerror', (e: Error) => errors.push(e.message))
  await page.route('**/*', (route: any) => {
    const request = route.request()
    if (request.method() === 'GET' && new URL(request.url()).origin === origin) return route.continue()
    writes++
    return route.abort()
  })
  const evidence: any[] = []
  const hint = () => stream.enqueue(encoder.encode('event: notice-raised\ndata: {}\n\n'))
  async function frame(label: string) {
    const title = await page.locator('.ntc-title').textContent()
    const cards = await page.locator('.ntc').allInnerTexts()
    const revisions = await page.locator('.ntc').evaluateAll((nodes: any[]) => nodes.map(n => n.dataset.revision))
    evidence.push({ label, title, cards, revisions, connections, gets })
    console.log(phase, label, title, revisions)
    if (!before && label !== 'legacy') assert.doesNotMatch([title, ...cards].join(' '), /went silent|UNSAFE_FIXTURE/i)
    if (cards.length) await page.locator('#notices').screenshot({ path: join(out, phase + '-' + label + '.png') })
    return { title, cards, revisions }
  }
  const settled = async (pending: Promise<any>) => {
    await (await pending).finished()
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  }
  const response = () => page.waitForResponse(origin + '/api/notices')
  async function update(data: any[]) {
    rows = data
    const pending = response()
    hint()
    await settled(pending)
  }
  try {
    await page.goto(origin)
    await until(() => connections === 1 && gets >= (before ? 1 : 2))
    await page.locator('#ntc-head').click()
    const initial = await frame('open')
    if (before) assert.match(initial.title, /went silent/)
    else {
      assert.deepEqual(initial.revisions, ['1'])
      assert.match(initial.cards[0], /Of these, cause unknown: 1/)
      for (const path of ['/api/notices', '/api/notices/' + first, '/api/fleet/snapshot']) {
        const result = await fetch(origin + path)
        const text = await result.text()
        assert.equal(result.status, 200)
        assert(text.includes(first))
        assert(!text.includes('UNSAFE_FIXTURE'))
      }
    }
    hold = true
    hint()
    await Promise.race([entered.promise, Bun.sleep(5000).then(() => { throw Error('no delayed GET') })])
    await update([notice(2, 2), notice(1, 1), notice(2, 2)])
    const duplicates = await frame('duplicates')
    assert.equal(duplicates.cards.length, before ? 3 : 1)
    const old = response()
    release.resolve()
    await settled(old)
    const outOfOrder = await frame('slow-old')
    assert.match(outOfOrder.cards[0], before ? /Waiting: 1/ : /Waiting: 2/)
    rows = [notice(3, 0, 2)]
    const reconnected = before ? null : response()
    stream!.close()
    await until(() => connections === 2)
    if (reconnected) await settled(reconnected)
    const resumed = await frame('reconnect')
    if (!before) {
      assert.deepEqual(resumed.revisions, ['3'])
      assert.match(resumed.cards[0], /Unknown: 2/)
      assert.match(resumed.cards[0], /Of these, cause unknown: 0/)
      await update([notice(4, 0, 0, 1, 1)])
      assert.match((await frame('expired')).title, /incomplete/)
      await update([notice(5, 0, 0, 0, 2)])
      assert.match((await frame('recovered')).title, /recovered/)
      await update([notice(2, 2)])
      assert.deepEqual((await frame('stale')).revisions, ['5'])
      const other = notice(1, 1, 0, 0, 0, second)
      await update([notice(5, 0, 0, 0, 2), other])
      const two = await frame('two')
      assert.deepEqual(two.revisions, ['5', '1'])
      assert(two.cards[0].includes(first) && two.cards[1].includes(second))
      await page.locator('[data-dismiss="' + second + '"]').click()
      await update(rows)
      assert.deepEqual((await frame('dismissed')).revisions, ['5'])
      await update([notice(5, 0, 0, 0, 2), notice(2, 2, 0, 0, 0, second), legacy])
      assert.deepEqual((await frame('mixed')).revisions, ['5', '2', undefined])
      await update([gap, gap, other])
      const audit = await frame('gap')
      assert.deepEqual(audit.revisions, ['1', '2'])
      assert.doesNotMatch(audit.cards[0], /Waiting|Unknown|Accepted|Expired|recovered|failed|cause unknown/i)
      assert.match(audit.cards[0], /records are incomplete/)
      assert.match(audit.cards[1], /Waiting: 2/)
      const reconnectGap = response()
      stream!.close()
      await settled(reconnectGap)
      assert.deepEqual((await frame('gap-reconnect')).revisions, ['1', '2'])
      await page.reload()
      await page.locator('#ntc-head').click()
      assert.deepEqual((await frame('gap-reload')).revisions, ['1', '2'])
      await page.locator('[data-dismiss="' + gap.id + '"]').click()
      await page.reload()
      await page.locator('#ntc-head').click()
      assert.deepEqual((await frame('gap-dismissed')).revisions, ['2'])
      await update([monitor, monitor])
      const silent = await frame('monitor')
      assert.deepEqual(silent.revisions, ['1'])
      assert.match(silent.cards[0], /The iapeer-monitor log has not updated for over 10 minutes or is unavailable/)
      assert.doesNotMatch(silent.cards[0], /Waiting|Accepted|reset time|cause unknown/)
      await update([{ ...monitor, recovered: true, revision: 2, expiresMs: start + 86400000 }, monitor])
      await update([monitor])
      const restored = await frame('restored')
      assert.deepEqual(restored.revisions, ['2'])
      assert.match(restored.cards[0], /The iapeer-monitor log is updating again/)
      await update([legacy])
      assert.match((await frame('legacy')).title, /legacy went silent/)
      await page.locator('.ntc-more').click()
      assert.equal(await page.locator('.ntc-body').innerText(), 'Legacy details')
    }
    assert.equal(writes, 0)
    assert.deepEqual(errors, [])
    writeFileSync(join(out, phase + '.json'), JSON.stringify({ chrome: browser.version(), writes, evidence }, null, 2))
  } finally {
    release.resolve()
    await context.close()
    web.stop(true)
    daemon.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
}
try { await check(true); await check(false) } finally { await browser.close() }
