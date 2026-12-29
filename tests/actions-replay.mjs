// Offline replay. No console, Fleet, live profiles or IAP required.
// bun tests/actions-replay.mjs --synthetic <playwright-core-directory> <chrome> [screenshot-prefix]
// To explicitly replay the original narrow clip instead, substitute its local
// rollout path for --synthetic. Screenshots are opt-in and may contain text.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createReadStream } from 'node:fs'
const [, , source, pw, executablePath, prefix] = process.argv
if (!source || !pw || !executablePath) throw Error('Specify --synthetic or an explicit local clip, Playwright Core and Chrome')
process.umask(0o077)
const { chromium } = await import(resolve(pw, 'index.mjs'))
const { createRichReader, ActivityEngine } = await import(resolve('src/activity.ts'))
const { TurnStore } = await import(resolve('src/history.ts'))
const { ToolDetails } = await import(resolve('src/toolDetails.ts'))
const synthetic=source==='--synthetic'
const recipient=synthetic?'demo':'arthur'
async function originalClip() {
  const lines=[]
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
  return lines
}
function syntheticClip(){
  // Same cardinalities as the regression clip. These are data, never executed.
  const lines=[], thread_id='test', turn_id='turn'
  const add=(type,payload)=>lines.push(JSON.stringify({
    timestamp:new Date(Date.parse('2026-12-16T10:49:23Z')+100*lines.length).toISOString(), type,payload
  }))
  const item=row=>add('event_msg',{type:'item_completed',thread_id,turn_id,item:{id:'exec-'+lines.length,status:'completed',...row}})
  add('session_meta',{id:thread_id,source:'cli'})
  add('event_msg',{type:'task_started',turn_id})
  for(let i=0;i<11;i++){
    const call_id='wrapper-'+i
    add('response_item',{type:'custom_tool_call',name:'exec',call_id,input:'text("fixture '+i+'")'})
    const read=()=>item({type:'CommandExecution',command:['sh','-c','cat report.txt'],parsed_cmd:[{type:'read'}],exit_code:0})
    read()
    if(i<3)read()
    if(i===2||i===6||i===10)item({type:'McpToolCall',server:'iapeer',tool:'send_to_peer',
      arguments:{personality:recipient,message:'Release 0.7.2 · '+i},
      result:{structuredContent:{ok:true,delivered_to:{personality:recipient,runtime:'telegram'}}}})
    add('response_item',{type:'custom_tool_call_output',call_id,output:'Script completed\nOutput: '+i})
  }
  return lines
}
const lines=synthetic?syntheticClip():await originalClip()
const tmp = mkdtempSync(join(tmpdir(), 'web-replay-'))
const file = join(tmp, basename(source))
const pct = a => {
  a.sort((x,y) => x-y)
  return [0.5,0.95].map(q => +a[Math.ceil(q * a.length)-1].toFixed(3))
}
let events, turns
try {
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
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
  if (!events.length) throw Error('No recording')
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
  // Retain the old inline replay's exact input/output assertions but use
  // the real projected completion flags for grouping on live and reload.
  const details=new ToolDetails({IAPEER_ROOT:tmp,HOME:tmp})
  for(const e of events)if(e.kind==='tool-result'){
    e.scriptCompleted=details.event({...e,peer:'tester',turnId:'tester:1'}).scriptCompleted
  }
  const rows=details.history(turns[0]).steps
  turns[0].steps.forEach((s,i)=>{s.scriptCompleted=rows[i].scriptCompleted})
} finally { rmSync(tmp,{ recursive:true, force:true }) }
const scripts=turns[0].steps.filter(s=>!s.mcpServer&&!s.mcpTool&&['exec','wait'].includes(s.tool)&&s.output?.startsWith('Script completed\n'))
const scriptIndex=turns[0].steps.findIndex(s=>s.tool==='exec'&&scripts.includes(s))
assert.equal(scripts.length,11)
assert(scriptIndex>=0)
const original=turns[0].steps[scriptIndex]
assert(original.input&&original.output)
assert.equal(turns[0].steps.filter(s=>s.tool).length,28)
assert.equal(turns[0].steps.filter(s=>s.outbound).length,3)

function mock(owner){
  window.EventSource=class extends EventTarget { close(){} }
  window.titleCalls=[]
  window.fetch=async(path,opts={})=>{
    const ok=body=>new Response(JSON.stringify(body))
    switch(new URL(path,location.href).pathname){
      case '/api/meta':return ok({owner,accessProfile:'console-v1',toolDetails:1})
      case '/api/fleet/snapshot':return ok({peers:[{personality:'tester',intelligence:'artificial',runtimes:[]}]})
      case '/api/messages':return ok({messages:[],hasOlder:false})
      case '/api/turns':return ok({turns:window.offlineTurns||[],hasOlder:false})
      case '/api/detail-mode':return ok({enabled:false,revision:'0'.repeat(32)})
      case '/api/tool-detail':{
        const q=JSON.parse(opts.body)
        titleCalls.push(q.detailId)
        if(opts.method!=='POST'||opts.headers['X-Action-View']!=='1'||q.revision!=='1'.repeat(32)||
           q.peer!=='tester'||q.turnId!=='tester:2')return new Response(null,{status:403})
        if(q.detailId==='a'.repeat(32))return ok({...q,tool:'Computer Use',input:'Inspect <img> mobile layout'})
        return ok({...q,peer:'wrong',tool:'Computer Use',input:'Wrong identity'})
      }
      default:return ok({})
    }
  }
}
const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
try {
  const html=readFileSync('src/client.html','utf8')
  for(const width of [390,1280]){
    const page=await browser.newPage({viewport:{width,height:880},serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(3500)
    await page.addInitScript(mock,recipient)
    await page.route('**/*',r=>r.request().url()==='https://replay.invalid/'?r.fulfill({contentType:'text/html',body:html}):r.abort())
    await page.goto('https://replay.invalid/')
    await page.locator('#peers [data-peer=tester]').click()
    await page.waitForFunction(()=>hasHistory('tester'))
    const metrics=await page.evaluate(async events=>{
      const sample=[{kind:'turn-start',runtime:'codex'},...events]
      const times=[]
      for(let i=0;i<24;i++){
        adoptTurns('tester',[])
        // Compare whole bursts including a frame boundary and forced layout.
        // Timing only the dispatch loop would hide deferred render work.
        await new Promise(requestAnimationFrame)
        const start=performance.now()
        for(const e of sample)handleActivity({...e,peer:'tester',turnId:'tester:1',ts:'2026-12-16T10:49:23Z'})
        await new Promise(requestAnimationFrame)
        void document.body.offsetWidth
        if(i>=4)times.push(performance.now()-start)
        if(document.querySelectorAll('#log .tcard').length!==3||document.querySelectorAll('#log .outbound').length!==3)
          throw Error('only the three owner receipts should be outside the fold')
        for(const head of document.querySelectorAll('#log .thead[aria-expanded=false]'))head.click()
        if(document.querySelectorAll('#log .tcard').length!==28)throw Error('missing actions after expansion')
      }
      const log=document.querySelector('#log')
      if(log.scrollWidth>log.clientWidth+1)throw Error('overflow')
      log.scrollTop=0
      return {times,cards:log.querySelectorAll('.tcard').length,sends:log.querySelectorAll('.outbound').length}
    },events)
    console.log({width,cards:metrics.cards,sends:metrics.sends,burstThroughFrameMs:pct(metrics.times)})
    assert.equal(metrics.cards,28)
    assert.equal(metrics.sends,3)
    const turn=id=>page.locator('.turn[data-turn="tester:'+id+'"]')
    const main=turn(1),heads=main.locator('.thead')
    const script=main.locator('.tcard[data-step="'+scriptIndex+'"]')
    const headers=main.locator('.thdr,.group-toggle')
    const visible=main.locator('.tcard:visible')
    const toggle=async(row,open)=>{
      const buttons=row.locator('.thead')
      await buttons.first().waitFor()
      for(const button of await buttons.all()){
        if(await button.getAttribute('aria-expanded')!==String(open))await button.click()
        assert.equal(await button.getAttribute('aria-expanded'),String(open))
      }
    }
    const expandGroups=async row=>{
      const folded=row.locator('.group-toggle[aria-expanded=false]:visible')
      for(let i=0;await folded.count();i++){
        assert(i<28,'group did not expand')
        await folded.first().click()
      }
    }
    const shot=async name=>{if(prefix)await page.screenshot({path:prefix+'-'+name+width+'.png'})}
    const receipt=async()=>{
      const first=main.locator('.outbound').first()
      assert.equal(await main.locator('.outbound:visible').count(),3)
      const label=(await first.locator('.thdr').innerText()).trim()
      assert.equal(label,'IAP · tester → '+recipient+' · telegram · Отправил')
      assert((await first.innerText()).includes('0.7.2'),'receipt body')
    }
    const assertScript=async()=>{
      assert.equal(await script.locator('.thdr').getAttribute('aria-expanded'),'true')
      assert(await script.locator('.tbody').isVisible(),'disclosure hidden')
      const body=await script.locator('.tbody').textContent()
      assert(body.includes(original.input)&&body.includes(original.output),'script detail lost')
    }
    await shot('')
    await receipt()
    const count=await visible.count()
    const groups=async()=>{
      if(!synthetic)return
      assert.equal(await visible.count(),3,'unexpected rows outside the mixed groups')
      const toggles=main.locator('.action-group .group-toggle:visible')
      assert.deepEqual(await toggles.allInnerTexts(),['Читал файлы 6 раз','Читал файлы 4 раза','Читал файлы 4 раза'])
    }
    await groups()
    assert(!/JavaScript|custom_tool_call|send_to_peer|Script completed|[{}]/.test((await headers.allTextContents()).join(' ')),'raw tool heading')
    await expandGroups(main)
    assert.equal(await visible.count(),28)
    const opened=script.locator('.thdr[role=button]')
    await opened.click()
    await assertScript()
    const before=(await script.boundingBox()).y
    await page.evaluate(()=>{
      const add=e=>handleActivity({...e,peer:'tester',turnId:'tester:1'})
      add({kind:'tokens',tokens:123})
      add({kind:'tool',tool:'exec',callId:'oops',at:Date.now()})
      add({kind:'tool-result',callId:'oops',output:'Script failed',isError:true})
      add({kind:'thinking'})
    })
    await page.waitForFunction(()=>!dirtyTurn)
    const after=(await script.boundingBox()).y
    assert(Math.abs(before-after)<=1,'script detail moved')
    await assertScript()
    console.log({visible:count,scripts:scripts.length,drift:after-before,input:original.input.length,output:original.output.length})
    await shot('details-')
    await page.evaluate(()=>handleActivity({kind:'turn-end',peer:'tester',turnId:'tester:1',durationMs:13000}))
    await main.locator('.thead').filter({hasText:'Работал'}).waitFor()
    assert.equal(await heads.first().getAttribute('aria-expanded'),'true','manual disclosure closed at finish')
    await assertScript()
    await opened.click()
    assert(!await script.locator('.tbody').isVisible())
    await toggle(main,false)
    await receipt()
    assert.equal(await main.locator('.tcard').count(),3,'folded commands must not be hidden DOM')
    assert((await heads.last().innerText()).includes('Работал 13 с'))
    await toggle(main,true)
    assert.equal(await main.locator('.err:visible').last().getAttribute('data-step'),String(turns[0].steps.length),'lost error')
    await receipt()

    const history=async rows=>page.evaluate(async rows=>{
      adoptTurns('tester',[])
      window.offlineTurns=rows
      if(!await loadPeerTurns('tester',false))throw Error('history unavailable')
      renderLog()
    },rows)
    await history(turns)
    assert.equal(await heads.first().getAttribute('aria-expanded'),'false')
    assert.equal(await main.locator('.tcard').count(),3)
    await receipt()
    await toggle(main,true)
    await receipt()
    await shot('history-')
    await groups()
    await expandGroups(main)
    assert.equal(await visible.count(),28)
    await opened.click()
    await assertScript()

    // The title is a separate, permission-bound request. A raw label,
    // unmatched response or private tool body must never be a caption.
    await page.evaluate(()=>{
      const emit=e=>handleActivity({...e,peer:'tester',turnId:'tester:2'})
      emit({kind:'turn-start'})
      for(const c of ['a','b'])emit({kind:'tool',tool:'Computer Use',label:'HIDDEN',input:'private details',
        detailId:'c'.repeat(32),webTitleId:c.repeat(32),mcpServer:'cua_repl',mcpTool:'js'})
    })
    const cua=turn(2),captions=cua.locator('.web-caption')
    await toggle(cua,true)
    await captions.nth(1).waitFor({state:'attached'})
    assert.equal(await captions.count(),2)
    assert.deepEqual(await page.evaluate(()=>titleCalls),[])
    assert(!/HIDDEN|private details/.test(await cua.innerText()))
    await page.evaluate(()=>applyMode({enabled:true,revision:'1'.repeat(32)},0))
    await captions.first().locator('.verified-title').waitFor()
    assert.deepEqual((await page.evaluate(()=>titleCalls)).sort(),['a'.repeat(32),'b'.repeat(32)])
    assert.equal(await captions.first().innerText(),'Inspect <img> mobile layout')
    assert.equal(await cua.locator('img').count(),0)
    assert(!/Wrong identity|HIDDEN|private details/.test(await cua.innerText()))
    await page.evaluate(()=>applyMode(null))
    assert(!(await cua.textContent()).includes('Inspect <img>'),'caption survived mode loss')

    await page.evaluate(()=>{
      const emit=e=>handleActivity({...e,peer:'tester',turnId:'tester:3'})
      emit({kind:'turn-start'})
      emit({kind:'tool',tool:'exec',callId:'solo'})
      emit({kind:'tool-result',callId:'solo',output:'Script completed\nOutput: 42'})
      emit({kind:'tool',tool:'exec',callId:'no-result'})
    })
    await toggle(turn(3),true)
    await turn(3).locator('.tcard').nth(1).waitFor()
    assert.equal(await turn(3).locator('.tcard:visible').count(),2,'running script grouped with a result')
    assert.equal(await turn(3).locator('.group-toggle').count(),0)
    const labels=['Отправил','В очереди','Ждёт подтверждения','Статус неизвестен','Ошибка отправки']
    const steps=['accepted','queued','pending','unknown','failed'].map((outcome,i)=>({
      tool:'IAP',outbound:true,outcome,isError:outcome==='failed',label:recipient+' · telegram',input:'Offline example '+i,at:Date.now()+i
    }))
    for(const mode of ['live','history']){
      if(mode==='live')await page.evaluate(steps=>{
        adoptTurns('tester',[])
        const emit=e=>handleActivity({...e,peer:'tester',turnId:'tester:4'})
        emit({kind:'turn-start'})
        for(const step of steps)emit({kind:'tool',...step})
      },steps)
      else await history([{peer:'tester',runtime:'codex',id:'tester:4',startedAt:steps[0].at,durationMs:1000,steps}])
      const row=turn(4)
      await row.locator('.outbound.err').waitFor()
      const outcomes=async expected=>{
        const actual=await row.locator('.outbound:visible .thdr').allInnerTexts()
        assert.deepEqual(actual.map(s=>s.trim()),expected.map(s=>'IAP · tester → '+recipient+' · telegram · '+s))
      }
      assert.equal(await row.locator('.iap-toggle').count(),0,'owner messages cannot be hidden in peer disclosures')
      await outcomes(labels)
      await shot('statuses-'+mode+'-')
      assert.deepEqual(await row.locator('.tcard').evaluateAll(nodes=>nodes.map(n=>+n.dataset.step)),[0,1,2,3,4])
    }
    assert.deepEqual(errors,[])
    await page.close()
  }
} finally {await browser.close()}
