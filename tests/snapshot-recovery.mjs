// node tests/snapshot-recovery.mjs <package> <playwright-core directory> wk|chrome
// Controlled response bodies, real client deadlines. No external requests.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture(){
  window.gateReady=true
  const family=window.gateVerifiedFamily='a'.repeat(32)
  window.reads=[]
  window.EventSource=class extends EventTarget {
    constructor(){super();queueMicrotask(()=>{this.dispatchEvent(new Event('open'));this.onopen?.()})}
    close(){}
  }
  window.fetch=async (path,{signal}={})=>{
    const json=data=>new Response(JSON.stringify(data))
    if(path==='/api/meta')return json({owner:'demo',accessProfile:'gate-v1',sessionFamily:family})
    if(path==='/api/messages')return json({messages:[],sessionStarts:[],hasOlder:false})
    if(path.startsWith('/api/turns'))return json({turns:[],hasOlder:false})
    if(path!=='/api/fleet/snapshot')return json({})
    return new Promise(resolve=>{
      const send=(...names)=>resolve(json({peers:names.map(personality=>({
        personality,intelligence:'artificial',default_runtime:'codex',
        runtimes:[{runtime:'codex',agent:true,status:'live'}]
      }))}))
      reads.push({signal,send,fail:()=>resolve(new Response('',{status:503})),
        stall:()=>resolve({status:200,text:()=>new Promise((_,reject)=>{
          signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
        })})})
    })
  }
}
const [pkg,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  const page=await browser.newPage({viewport:{width:375,height:812},hasTouch:true,isMobile:true,serviceWorkers:'block'})
  const errors=[],url='https://chat.invalid/',body=readFileSync(resolve(pkg,'src/client.html'))
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(5000)
  await page.addInitScript(fixture)
  await page.route(/^https?:/,r=>r.request().url()===url?r.fulfill({body,contentType:'text/html'}):r.abort())
  await page.goto(url)
  const count=()=>page.evaluate(()=>reads.length)
  const wait=n=>page.waitForFunction(n=>reads.length===n,n)
  const rows=()=>page.locator('#peers .peer').evaluateAll(els=>els.map(el=>el.dataset.peer))
  const idle=()=>page.waitForFunction(()=>$('refreshSpinner').hidden&&!waiting.has('fleet'))
  await wait(1)
  await page.waitForSelector('#refreshSpinner')
  await page.evaluate(()=>{
    void loadSnapshot() // queue a catch-up; neither it nor the old timer may survive
    document.body.inert=true
    dispatchEvent(new Event('gate-suspend'))
    window.gateLocal=true
    document.body.inert=false
    dispatchEvent(new Event('gate-local'))
    void loadSnapshot()
  })
  assert(await page.evaluate(()=>reads[0].signal.aborted))
  await page.waitForTimeout(800)
  assert.equal(await count(),1)
  await page.evaluate(()=>{
    window.gateLocal=false
    void loadSnapshot() // overlay accepts the same family before gate-resume
    dispatchEvent(new Event('gate-resume'))
    reads[1].send('echo')
  })
  const echo=page.locator('.peer[data-peer="echo"]')
  await echo.waitFor()
  await page.evaluate(()=>reads[0].send('stale')) // transport ignored abort
  await page.waitForTimeout(1650)
  assert.deepEqual(await rows(),['echo'])
  assert.equal(await count(),2)
  await idle()
  await echo.click()
  await page.fill('#input','draft')
  await page.evaluate(()=>{
    for(let i=0;i<10;i++)void loadSnapshot()
    reads[2].fail()
  })
  await page.waitForFunction(()=>retries.has('snapshot'))
  await page.evaluate(()=>fleetStream.dispatchEvent(new Event('turn-ended')))
  await page.waitForTimeout(950)
  assert.equal(await count(),3,'dirty fetch/event bypassed backoff')
  await wait(4)
  await page.evaluate(()=>reads[3].stall())
  await page.click('#back')
  await echo.waitFor()
  await page.waitForSelector('#refreshSpinner')
  await page.waitForFunction(()=>reads[3].signal.aborted,null,{timeout:15000})
  assert.equal(await count(),4)
  await wait(5)
  await page.evaluate(()=>reads[4].send('echo','new'))
  await page.locator('.peer[data-peer="new"]').waitFor()
  await idle()
  await echo.click()
  assert.equal(await page.inputValue('#input'),'draft')
  await page.evaluate(()=>{
    void loadSnapshot()
    window.gateVerifiedFamily='b'.repeat(32)
    reads[5].send('other')
  })
  await page.waitForTimeout(850)
  assert.equal(await count(),6)
  assert.deepEqual((await rows()).sort(),['echo','new'])
  assert.deepEqual(errors,[])
  console.log(engine,'PASS: suspend, local, late response, resume, retry, body timeout, back, draft, family')
}finally{await browser.close()}
