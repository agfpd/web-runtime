// Offline replay. Run from the checkout under test, with a local Playwright Core.
// bun tests/actions-replay.mjs <rollout> <playwright-core-directory> <chrome> [screenshot-prefix]
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createReadStream } from 'node:fs'
const [, , source, pw, executablePath, prefix] = process.argv
const { chromium } = await import(resolve(pw, 'index.mjs'))
const { createRichReader, ActivityEngine } = await import(resolve('src/activity.ts'))
const { TurnStore } = await import(resolve('src/history.ts'))
const lines = []
const input = createInterface({ input: createReadStream(source) })
for await (const line of input) {
  const n = Number(line.slice(0, 100).match(/"ordinal":(\d+)/)?.[1])
  if (n < 3521 || !n) continue
  if (n > 3609) break
  if (!/^\{"timestamp":"2026-12-16T10:/.test(line)) throw Error('Wrong recording')
  // Only visible action carriers. No reasoning or model messages.
  if (/"type":"(?:custom_tool_call(?:_output)?|function_call(?:_output)?|task_started|token_count|item_completed)"/.test(line.slice(0, 130))
      && !line.slice(0, 400).includes('"type":"Reasoning"')) lines.push(line)
}
const tmp = mkdtempSync(join(tmpdir(), 'web-replay-'))
const file = join(tmp, basename(source))
writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
const pct = a => {
  a.sort((x,y) => x-y)
  return [0.5,0.95].map(q => +a[Math.ceil(q * a.length)-1].toFixed(3))
}
let events, turns
try {
  const read = () => createRichReader(file, 'codex', false).poll()
  for (let i=0;i<15;i++) read()
  const times = []
  const cpu = process.cpuUsage()
  for (let i=0;i<150;i++) {
    const t = performance.now()
    events = read()
    JSON.stringify(events)
    times.push(performance.now()-t)
  }
  const usage = process.cpuUsage(cpu)
  console.log({ lines:lines.length, events:events.length, bytes:Buffer.byteLength(JSON.stringify(events)),
    readAndEncodeMs:pct(times), cpuMs:(usage.user+usage.system)/150000 })
  const watcher = {turnSteps:[],turnByCall:new Map(),steps:0}
  for (const e of events) ActivityEngine.prototype.absorbStep(watcher,e)
  const db = join(tmp,'turns')
  new TurnStore(db).append({id:'tester:1',peer:'tester',runtime:'codex',startedAt:events[0].at,
    endedAt:events.at(-1).at,durationMs:events.at(-1).at-events[0].at,tokens:null,afterId:0,steps:watcher.turnSteps})
  const store = new TurnStore(db)
  store.load()
  turns = store.query()
} finally { rmSync(tmp,{ recursive:true, force:true }) }
if (!events.length) throw Error('No recording')
const browser = await chromium.launch({executablePath, headless:true})
try {
  for (const width of [390,1280]) {
    const page = await browser.newPage({viewport:{width,height:880},offline:true})
    await page.route('**/*', r=>r.abort())
    const html = readFileSync('src/client.html','utf8').split('\nloadMeta();')[0]
    await page.setContent(html + '\nstate.selected="tester";state.historyLoaded.tester=true;document.body.classList.add("chatting");</script></body></html>')
    const metrics = await page.evaluate(events => {
      const sample = [{kind:'turn-start',runtime:'codex'}, ...events]
      const times = []
      for (let i=0;i<24;i++) {
        state.turns.tester = []
        const start = performance.now()
        for (const e of sample) handleActivity({...e,peer:'tester',turnId:'tester:1',ts:'2026-12-16T10:49:23Z'})
        void document.body.offsetWidth
        if (i>=4) times.push(performance.now()-start)
      }
      const log = document.querySelector('#log')
      if (log.scrollWidth > log.clientWidth+1) throw Error('overflow')
      log.scrollTop=0
      return {times,cards:log.querySelectorAll('.tcard').length, sends:log.querySelectorAll('.outbound').length}
    }, events)
    console.log({width,cards:metrics.cards,sends:metrics.sends,liveRenderMs:pct(metrics.times)})
    if (!metrics.cards) throw Error('empty render')
    if (prefix) await page.screenshot({path:prefix+'-'+width+'.png'})
    if (events.some(e=>e.outbound)) {
      const first = page.locator('.outbound').first()
      if (!(await first.innerText()).includes('arthur · telegram · accepted')) throw Error('receipt')
      await page.evaluate(()=>handleActivity({kind:'turn-end',peer:'tester',turnId:'tester:1'}))
      await first.locator('.thdr').click({timeout:1500})
      if (!(await first.innerText()).includes('0.7.2')) throw Error('missing text')
      await first.locator('.thdr').click()
      if ((await first.innerText()).includes('0.7.2')) throw Error('not folded')
      await page.evaluate(async turns=>{
        state.turns.tester=[]
        fetchJson=async()=>({status:200,body:{turns,hasOlder:false}})
        await loadPeerTurns('tester',false)
        renderLog()
      },turns)
      if (await page.locator('.outbound:visible').count()!==3) throw Error('history receipts')
      await first.locator('.thdr').click({timeout:1500})
      if (!(await first.innerText()).includes('0.7.2')) throw Error('history text')
      if (prefix) await page.screenshot({path:prefix+'-history-'+width+'.png'})
      await page.evaluate(()=>{
        handleActivity({kind:'turn-start',peer:'tester',turnId:'tester:2'})
        handleActivity({kind:'tool',peer:'tester',turnId:'tester:2',tool:'Computer Use',
          label:'Inspect <img> mobile layout',input:'private details'})
      })
      const cua=page.locator('.tcard').last()
      if (!(await cua.innerText()).includes('Inspect <img>') || await cua.locator('img').count() ||
          (await cua.innerText()).includes('private details')) throw Error('CUA title')
    }
    await page.close()
  }
} finally { await browser.close() }
