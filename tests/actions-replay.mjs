// Offline replay. Run from the checkout under test, with a local Playwright Core.
// bun tests/actions-replay.mjs <rollout> <playwright-core-directory> <chrome> [screenshot-prefix]
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createReadStream } from 'node:fs'
const [, , source, pw, executablePath, prefix] = process.argv
process.umask(0o077)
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
      const toggle = page.locator('.script-toggle').first()
      const details = page.locator('.script-detail')
      const visible = page.locator('.tcard:visible')
      const count = await visible.count()
      if (count !== 17 || await details.count() !== 11 || !(await toggle.innerText()).includes('11 calls hidden')) throw Error('mixed block')
      await toggle.click({timeout:1500})
      if (await visible.count() !== 28) throw Error('missing actions')
      const wrapper = details.first()
      await wrapper.locator('.thdr').click()
      const before = (await wrapper.boundingBox()).y
      await page.evaluate(()=>{
        const add=e=>handleActivity({...e,peer:'tester',turnId:'tester:1'})
        add({kind:'tokens',tokens:123})
        add({kind:'tool',tool:'exec',callId:'oops',at:Date.now()})
        add({kind:'tool-result',callId:'oops',output:'Script failed',isError:true})
        add({kind:'thinking'})
      })
      const after = (await wrapper.boundingBox()).y
      const original = events.find(e=>e.tool==='exec')
      const result = events.find(e=>e.kind==='tool-result' && e.callId===original.callId)
      const raw = await wrapper.textContent()
      if (Math.abs(before-after)>1 || !raw.includes(original.input) || !raw.includes(result.output)) throw Error('script detail lost or moved')
      console.log({visible:count,hidden:11,drift:after-before,input:original.input.length,output:result.output.length})
      if (prefix) await page.screenshot({path:prefix+'-details-'+width+'.png'})
      await wrapper.locator('.thdr').click()
      await toggle.click()
      if (await page.locator('.wrapper.err:visible').count() !== 1) throw Error('hidden error')
      const first = page.locator('.outbound').first()
      const assertCompact = async () => {
        if (await first.locator('.tglyph').count() || await first.locator('.tname').textContent() !== 'IAP →' ||
            await first.locator('.tlabel').textContent() !== 'arthur · telegram') throw Error('compact receipt')
      }
      await assertCompact()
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
      await assertCompact()
      await first.locator('.thdr').click({timeout:1500})
      if (!(await first.innerText()).includes('0.7.2')) throw Error('history text')
      if (prefix) await page.screenshot({path:prefix+'-history-'+width+'.png'})
      await first.locator('.thdr').click()
      await toggle.click()
      await wrapper.locator('.thdr').click()
      if (!(await wrapper.textContent()).includes(result.output)) throw Error('script history')
      await page.evaluate(()=>{
        handleActivity({kind:'turn-start',peer:'tester',turnId:'tester:2'})
        handleActivity({kind:'tool',peer:'tester',turnId:'tester:2',tool:'Computer Use',
          label:'Inspect <img> mobile layout',input:'private details'})
      })
      const cua=page.locator('.tcard').last()
      if (!(await cua.innerText()).includes('Inspect <img>') || await cua.locator('img').count() ||
          (await cua.innerText()).includes('private details')) throw Error('CUA title')
      await page.evaluate(()=>{
        const emit=e=>handleActivity({...e,peer:'tester',turnId:'tester:3'})
        emit({kind:'turn-start'})
        emit({kind:'tool',tool:'exec',callId:'solo'})
        emit({kind:'tool-result',callId:'solo',output:'Script completed\nOutput: 42'})
        emit({kind:'tool',tool:'exec',callId:'no-result'})
      })
      const solo=page.locator('.turn[data-turn="tester:3"]')
      if (await solo.locator('.wrapper:visible').count()!==2 || await solo.locator('.script-toggle').count()) throw Error('pure JS')
      const steps = ['accepted','queued','pending','unknown','failed'].map((outcome,i)=>({
        tool:'IAP', outbound:true, outcome, isError:outcome==='failed', label:'arthur · telegram',
        input:'Offline example', at:Date.now()+i
      }))
      for (const mode of ['live','history']) {
        await page.evaluate(async ({mode,steps})=>{
          state.turns.tester=[]
          const turn = {peer:'tester',runtime:'codex',id:'tester:4',startedAt:steps[0].at,steps}
          if (mode==='live') {
            const emit=e=>handleActivity({...e,peer:turn.peer,turnId:turn.id})
            emit({kind:'turn-start'})
            for (const s of steps) emit({kind:'tool',...s})
          } else {
            fetchJson=async()=>({status:200,body:{turns:[turn],hasOlder:false}})
            await loadPeerTurns(turn.peer,false)
            renderLog()
          }
        },{mode,steps})
        await assertCompact()
        const labels = await page.locator('.outbound:visible .tlabel').allTextContents()
        const expected = ['', ' · queued', ' · confirmation pending', ' · unknown', ' · failed']
        if (labels.length!==5 || expected.some((suffix,i)=>labels[i]!=='arthur · telegram'+suffix)) throw Error(mode+' outcomes')
        if (prefix) await page.screenshot({path:prefix+'-statuses-'+mode+'-'+width+'.png'})
      }
    }
    await page.close()
  }
} finally { await browser.close() }
