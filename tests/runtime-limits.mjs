// node tests/runtime-limits.mjs <package> <playwright-core directory> wk|chrome [out]
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture({phone,single}){
  if(phone)Object.defineProperty(navigator,'standalone',{value:true})
  window.gateReady=window.gateContinuity=true
  const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
  const names=single?['boris','linus','darwin','coach','doc','mentor','index','perplex']:['alpha','beta']
  const peers=names.map((personality,i)=>({
    personality,intelligence:'artificial',default_runtime:single||!i?'codex':'opencode',
    last_active_ms:Date.now()-i*900000,last_active_runtime:single||!i?'codex':'opencode',
    runtimes:(single?['codex']:i?['opencode']:['codex','claude','opencode'])
      .map(runtime=>({runtime,status:i>2?'asleep':'live',agent:true}))
  }))
  const previews=['Оба варианта готовы.','Проверил изменения.','Сводка за неделю готова.','Тренировка в пятницу.',
    'Все службы доступны.','Разберём задачу на занятии.','Обновил указатель.','Нашёл три источника.']
    .slice(0,peers.length).map((text,i)=>({text,id:10+i,peer:names[i],dir:'in',ts:new Date(peers[i].last_active_ms).toISOString()}))
  const rows={
    '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1',chatPreviews:1},
    '/api/fleet/snapshot':{peers},
    '/api/chat-previews':{previews},
    '/api/turns':{turns:[],hasOlder:false}
  }
  const codex=[300,10080].map((minutes,i)=>({minutes,remaining:i?82:91,resetAt:Math.floor(Date.now()/1000)+minutes*58}))
  window.currentModel={model:'gpt-6.3-astra',effort:'ultra',contextUsed:single?215180:42180,contextWindow:258400}
  // Exercise the client's real minute callback. Do not accelerate expiry,
  // viewport animations or network timers, or refresh limits from the test.
  const interval=window.setInterval.bind(window)
  window.setInterval=(fn,delay,...args)=>{
    if(delay!==60000||fn.name==='loadSnapshot')return interval(fn,delay,...args)
    window.minute=()=>fn(...args)
    return -1
  }
  window.requests=0
  window.EventSource=class extends EventTarget {
    constructor(){super();queueMicrotask(()=>{this.dispatchEvent(new Event('open'));this.onopen?.()})}
    close(){}
  }
  window.fetch=async input=>{
    const url=new URL(input,location.href),peer=url.searchParams.get('peer')
    const reply=data=>new Response(JSON.stringify(data))
    if(url.pathname==='/api/runtime-limits'){
      requests++
      window.lastRequestAt=performance.now()
      if(window.stall)await new Promise(resolve=>{window.resumeRequest=resolve;window.stall=false})
      return reply(peer===names[0]?{peer,codex,claude:codex,models:{
        codex:currentModel,
        claude:{model:'claude-opus-4-6',effort:'medium',contextUsed:44200,contextWindow:200000},
        opencode:{model:'qwen4',contextUsed:1100,contextWindow:2000}
      }}:{peer,models:{opencode:{model:'second-peer'}}})
    }
    if(single&&url.pathname==='/api/messages')return reply({messages:peer?[
      'Я собрал примеры для проверки на телефоне и компьютере.',
      'Что теперь видно в заголовке?',
      'Под названием модели показано, сколько контекста занято. Ниже остались лимиты на пять часов и на неделю.',
      'Покажи оба варианта.',
      'Оба варианта готовы.'
    ].map((text,i)=>({peer,id:i+1,dir:i%2?'out':'in',ts:new Date(Date.now()-(5-i)*45000).toISOString(),text})):[],
      sessionStarts:[],hasOlder:false})
    if(url.pathname==='/api/messages')return reply({messages:peer?[
      {id:peer==='alpha'?1:2,peer,dir:'in',ts:new Date().toISOString(),text:'First message'}
    ]:[],sessionStarts:[],hasOlder:false})
    return reply(rows[url.pathname]||{})
  }
}

const [pkg,pw,engine,out]=process.argv.slice(2)
if(out)mkdirSync(out,{recursive:true,mode:0o700})
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
const body=readFileSync(resolve(pkg,'src/client.html'),'utf8'),url='https://chat.invalid/'
try{
  for(const single of [true,false])for(const phone of [false,true]){
    const viewport=phone?{width:375,height:812}:single?{width:1510,height:799}:{width:1280,height:900}
    const page=await browser.newPage({viewport,colorScheme:single?'dark':'light',locale:'ru-RU',
      hasTouch:phone,isMobile:phone,deviceScaleFactor:phone?2:1,serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(5000)
    await page.addInitScript(fixture,{phone,single})
    await page.route(/^https?:/,r=>r.request().url()===url?r.fulfill({body,contentType:'text/html'}):r.abort())
    await page.goto(url)
    await page.click(single?'.peer[data-peer="boris"]':'.peer[data-peer="alpha"]')
    await page.waitForSelector('#limits .limit-model')
    await page.waitForSelector('#log .msg')
    const models=['GPT-6.3 Astra · Ultra','Claude Opus 4.6 · Medium','qwen4']
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),single?models.slice(0,1):models)
    assert.equal(await page.locator('#limits .rdot').count(),single?1:3)
    if(!single)assert.match(await page.innerText('#limits [data-runtime="opencode"]'),/qwen4\s+нет данных/)
    const row=page.locator('#limits .limit-row[data-runtime=codex]')
    const context=row.locator('.limit-context')
    const normalize=value=>value.replace(/\s+/g,' ')
    const check=async used=>{
      const expected='Контекст '+used+' / 258 400'
      assert.equal(await context.count(),1)
      assert(await context.isVisible())
      assert.match(await context.textContent(),/258[\u00a0\u202f]400/)
      assert.equal(normalize(await context.textContent()),expected)
      assert(normalize(await row.getAttribute('aria-label')).includes(expected))
      assert.match(normalize(await row.innerText()),/GPT-6\.3 Astra · Ultra Контекст [\d ]+ \/ 258 400 5h 91% ↻ .* · 7d 82% ↻ /)
      const separate=await row.evaluate(el=>{
        const model=el.querySelector('.limit-model').getBoundingClientRect()
        const ctx=el.querySelector('.limit-context'),r=ctx.getBoundingClientRect()
        const quota=document.createRange()
        quota.selectNodeContents(ctx.parentElement.lastChild)
        return model.bottom<=r.top+1&&r.bottom<=quota.getBoundingClientRect().top+1&&r.width>0&&r.top>=0&&
          r.bottom<=$('chatHeader').getBoundingClientRect().bottom+1&&ctx.scrollWidth<=ctx.clientWidth+1
      })
      assert(separate,'Context must have its own visible line between model and limits')
    }
    await check(single?'215 180':'42 180')
    const layout=async()=>{
      await page.waitForTimeout(200)
      const rects=await page.evaluate(()=>{
        const rect=s=>document.querySelector(s).getBoundingClientRect()
        const box=$('limits')
        return [box.scrollWidth-box.clientWidth,box.scrollHeight-box.clientHeight,document.documentElement.scrollWidth-innerWidth,
          rect('#log .msg').top-rect('#chatHeader').bottom,rect('#composerWrap').top-rect('#log .msg').bottom,
          visualViewport.height+visualViewport.offsetTop-rect('#composerWrap').bottom]
      })
      console.log(engine,viewport.width,'overflow + clearance',rects)
      assert(rects.slice(0,3).every(v=>v<=1)&&rects.slice(3).every(v=>v>=-1))
    }
    await layout()
    if(single){
      await page.waitForFunction(()=>state.previews.size===8&&$('refreshSpinner').hidden)
      if(out)await page.screenshot({path:resolve(out,'context-'+engine+'-'+viewport.width+'.png')})
      assert.deepEqual(errors,[])
      await page.close()
      continue
    }
    const claude=page.locator('#limits [data-runtime=claude] .limit-context')
    assert.equal(normalize(await claude.innerText()),'Контекст 44 200 / 200 000')
    assert.equal(await page.locator('#limits [data-runtime=opencode] .limit-context').count(),0)
    if(phone){
      await page.fill('#input','draft')
      await page.evaluate(()=>{
        Object.defineProperty(visualViewport,'height',{value:435,configurable:true})
        visualViewport.dispatchEvent(new Event('resize'))
      })
      await layout()
      await check('42 180')
      assert(await page.evaluate(()=>document.activeElement===$('input')))
    }
    const tick=async model=>{
      const total=await page.evaluate(model=>{
        const before=requests
        window.currentModel=model
        minute()
        return before+1
      },model)
      await page.waitForFunction(total=>requests===total,total)
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(done)))
    }
    const base={model:'gpt-6.3-astra',effort:'ultra'}
    const valid={...base,contextUsed:42180,contextWindow:258400}
    await tick({...valid,contextUsed:215180})
    await check('215 180')
    await tick(valid) // Compaction is a lower reading, not stale telemetry.
    await check('42 180')
    await page.evaluate(()=>paintLimits(['codex'],{models:{codex:currentModel}}))
    assert.equal(normalize(await row.innerText()),'GPT-6.3 Astra · Ultra Контекст 42 180 / 258 400 Лимиты: нет данных')
    await tick({...base,contextUsed:1_000_000_000,contextWindow:1_000_000_000})
    assert.equal(normalize(await context.textContent()),'Контекст 1 000 000 000 / 1 000 000 000')
    await tick(base) // Previous server with no counter fields.
    assert.equal(await context.count(),0)
    assert.match(await row.innerText(),/Ultra\s+5h 91% ↻ .* · 7d 82% ↻ /s)
    const invalid=[{contextUsed:0},{contextUsed:-1},{contextUsed:258401},{contextUsed:1.5},{contextUsed:'42180'},
      {contextWindow:null},{contextWindow:258400.5},{contextWindow:1_000_000_001},{contextWindow:'258400'},
      {model:null},{model:'../private'},{model:'sk-unknown'}]
    for(const patch of invalid){
      await tick({...valid,...patch})
      assert.equal(await context.count(),0,JSON.stringify(patch))
      assert.doesNotMatch(await row.getAttribute('aria-label'),/Контекст/)
    }
    await tick(valid)
    await check('42 180')
    // Read the server counter only after sealing a live turn, not on every token update.
    const beforeTurn=await page.evaluate(()=>{
      const before=requests
      let seq=0
      window.activity=(kind,id=1)=>handleActivity({peer:'alpha',runtime:'codex',turnId:'alpha:test-'+id,
        kind,seq:++seq,ts:new Date().toISOString(),at:Date.now(),tokens:seq*100,durationMs:400})
      activity('turn-start')
      for(let i=0;i<24;i++)activity('tokens')
      return before
    })
    await page.waitForTimeout(375)
    assert.equal(await page.evaluate(()=>requests),beforeTurn)
    const endedAt=await page.evaluate(()=>{
      currentModel.contextUsed=50123
      const start=performance.now()
      activity('turn-end')
      return start
    })
    await page.waitForFunction(n=>requests>n,beforeTurn,{timeout:2000})
    const latency=await page.evaluate(()=>lastRequestAt)-endedAt
    assert(latency>=290&&latency<1500,'Expected a 300 ms delayed refresh, got '+latency+' ms')
    await check('50 123')
    await page.evaluate(()=>{activity('turn-end');activity('turn-end')})
    await page.waitForTimeout(375)
    assert.equal(await page.evaluate(()=>requests),beforeTurn+1,'Sealed replay requested limits')
    assert.equal(normalize(await claude.innerText()),'Контекст 44 200 / 200 000')
    await page.evaluate(async()=>{
      const agent=state.peers.find(p=>p.personality==='alpha').runtimes.find(r=>r.runtime==='codex')
      agent.status='stopped'
      await loadLimits(false)
    })
    assert.equal(await row.count(),0)
    assert(await claude.isVisible())
    await page.evaluate(async()=>{
      state.peers.find(p=>p.personality==='alpha').runtimes.find(r=>r.runtime==='codex').status='live'
      await loadLimits(false)
    })
    await check('50 123')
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
    const beforeSwitch=await page.evaluate(()=>{
      const before=requests
      activity('turn-start',2)
      activity('turn-end',2)
      selectPeer('beta')
      return before
    })
    await page.waitForFunction(()=>$('limits').textContent.includes('second-peer'))
    await page.evaluate(async()=>{resumeRequest();await oldRequest})
    await page.waitForTimeout(375)
    assert.equal(await page.evaluate(()=>requests),beforeSwitch+1,'Only the new peer should refresh')
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),['second-peer'])
    assert.equal(await page.locator('#limits .limit-context').count(),0)
    await page.evaluate(()=>{state.peers.find(p=>p.personality==='beta').runtimes[0].status='stopped';loadLimits(false)})
    assert.equal(await page.textContent('#limits'),'')
    assert.deepEqual(errors,[])
    await page.close()
  }
}finally{await browser.close()}
