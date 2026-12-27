// node tests/runtime-limits.mjs <package> <playwright-core directory> wk|chrome
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture(phone){
  if(phone)Object.defineProperty(navigator,'standalone',{value:true})
  window.gateReady=window.gateContinuity=true
  const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
  const peers=['alpha','beta'].map((personality,i)=>({
    personality,intelligence:'artificial',default_runtime:i?'opencode':'codex',
    runtimes:(i?['opencode']:['codex','claude','opencode']).map(runtime=>({runtime,status:'live',agent:true}))
  }))
  const rows={
    '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1'},
    '/api/fleet/snapshot':{peers},
    '/api/turns':{turns:[],hasOlder:false}
  }
  const codex=[300,10080].map((minutes,i)=>({minutes,remaining:i?82:91,resetAt:Math.floor(Date.now()/1000)+minutes*58}))
  window.requests=0
  window.EventSource=class extends EventTarget {close(){}}
  window.fetch=async input=>{
    const url=new URL(input,location.href),peer=url.searchParams.get('peer')
    const reply=data=>new Response(JSON.stringify(data))
    if(url.pathname==='/api/runtime-limits'){
      requests++
      if(window.stall)await new Promise(resolve=>{window.resumeRequest=resolve;window.stall=false})
      return reply(peer==='alpha'?{peer,codex,claude:codex,models:{
        codex:{model:'gpt-6.3-astra',effort:'ultra'},
        claude:{model:'claude-opus-4-6',effort:'medium'},
        opencode:{model:'qwen4'}
      }}:{peer,models:{opencode:{model:'second-peer'}}})
    }
    if(url.pathname==='/api/messages')return reply({messages:peer?[
      {id:peer==='alpha'?1:2,peer,dir:'in',ts:new Date().toISOString(),text:'First message'}
    ]:[],sessionStarts:[],hasOlder:false})
    return reply(rows[url.pathname]||{})
  }
}

const [pkg,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
const body=readFileSync(resolve(pkg,'src/client.html'),'utf8'),url='https://chat.invalid/'
try{
  for(const phone of [false,true]){
    const page=await browser.newPage({viewport:phone?{width:375,height:812}:{width:1280,height:900},
      hasTouch:phone,isMobile:phone,serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(5000)
    await page.addInitScript(fixture,phone)
    await page.route('**/*',r=>r.request().url()===url?r.fulfill({body,contentType:'text/html'}):r.abort())
    await page.goto(url)
    await page.click('.peer[data-peer="alpha"]')
    await page.waitForSelector('#limits .limit-model')
    await page.waitForSelector('#log .msg')
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),['GPT-6.3 Astra · Ultra','Claude Opus 4.6 · Medium','qwen4'])
    assert.equal(await page.locator('#limits .rdot').count(),3)
    assert.match(await page.innerText('#limits [data-runtime="codex"]'),/Ultra\s+5h 91% ↻ .* · 7d 82% ↻ /s)
    assert.match(await page.innerText('#limits [data-runtime="opencode"]'),/qwen4\s+нет данных/)
    const layout=async()=>{
      await page.waitForTimeout(200)
      const rects=await page.evaluate(()=>{
        const rect=s=>document.querySelector(s).getBoundingClientRect()
        const box=$('limits')
        return [box.scrollWidth-box.clientWidth,box.scrollHeight-box.clientHeight,document.documentElement.scrollWidth-innerWidth,
          rect('#log .msg').top-rect('#chatHeader').bottom,rect('#composerWrap').top-rect('#log .msg').bottom,
          visualViewport.height+visualViewport.offsetTop-rect('#composerWrap').bottom]
      })
      console.log(engine,phone?'375':'1280','overflow + clearance',rects)
      assert(rects.slice(0,3).every(v=>v<=1)&&rects.slice(3).every(v=>v>=-1))
    }
    await layout()
    if(phone){
      await page.fill('#input','draft')
      await page.evaluate(()=>{
        Object.defineProperty(visualViewport,'height',{value:435,configurable:true})
        visualViewport.dispatchEvent(new Event('resize'))
      })
      await layout()
      assert(await page.evaluate(()=>document.activeElement===$('input')))
    }
    await page.evaluate(()=>{
      const before=requests
      for(let i=0;i<10;i++)loadLimits(false)
      if(requests!==before)throw Error('render requested limits')
      paintLimits(['codex','claude'],{codex:[{minutes:300,remaining:8,resetAt:Math.floor(Date.now()/1000)+900}],
        models:{codex:{model:'sk-should-not-leak-here',effort:'arbitrary'},claude:{model:'../private',effort:'high'}}})
    })
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),['High'])
    assert.match(await page.innerText('#limits'),/5h 8% ↻/)
    await page.evaluate(()=>{window.stall=true;window.oldRequest=loadLimits()})
    await page.waitForFunction(()=>window.resumeRequest)
    await page.evaluate(()=>selectPeer('beta'))
    await page.waitForFunction(()=>$('limits').textContent.includes('second-peer'))
    await page.evaluate(async()=>{resumeRequest();await oldRequest})
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),['second-peer'])
    await page.evaluate(()=>{state.peers.find(p=>p.personality==='beta').runtimes[0].status='stopped';loadLimits(false)})
    assert.equal(await page.textContent('#limits'),'')
    assert.deepEqual(errors,[])
    await page.close()
  }
}finally{await browser.close()}
