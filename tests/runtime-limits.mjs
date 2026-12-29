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
  window.fleet=peers
  window.posts=[]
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
  window.currentModel={model:'gpt-6.3-astra',effort:'ultra',contextUsed:single?132908:42180,contextWindow:258400}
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
  window.fetch=async (input,opts)=>{
    if(opts?.method&&opts.method!=='GET')posts.push(input)
    const url=new URL(input,location.href),peer=url.searchParams.get('peer')
    const reply=data=>new Response(JSON.stringify(data))
    if(url.pathname==='/api/runtime-limits'){
      requests++
      window.lastRequestAt=performance.now()
      if(window.stall)await new Promise(resolve=>{window.resumeRequest=resolve;window.stall=false})
      if(window.override)return reply({peer,...override})
      return reply(peer===names[0]?{peer,codex,claude:codex.map(w=>({...w,remaining:w.remaining-30})),models:{
        codex:currentModel,
        claude:{model:'claude-opus-4-6',effort:'medium',contextUsed:44200,contextWindow:200000},
        opencode:{model:'qwen4',contextUsed:1100,contextWindow:2000}
      }}:{peer,models:{opencode:{model:'second-peer'}}})
    }
    if(single&&url.pathname==='/api/messages')return reply({messages:peer?[
      'Я собрал примеры для проверки на телефоне и компьютере.',
      'Что теперь видно в заголовке?',
      'Под названием модели показано, сколько контекста занято. Для каждого лимита видны остаток и время сброса.',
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
      hasTouch:phone,isMobile:phone,deviceScaleFactor:single&&out?3:phone?2:1,serviceWorkers:'block'})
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
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),models.slice(0,1))
    assert.equal(await page.locator('#limits .rdot').count(),0)
    assert.equal(await page.locator('#limitDetails').isVisible(),false)
    const row=page.locator('#limits .limit-row[data-runtime=codex]')
    const context=row.locator('.limit-context')
    const normalize=value=>value.replace(/\s+/g,' ')
    const check=async(used,compact,capacity=258400,rt='codex')=>{
      const target=page.locator('#limits .limit-row[data-runtime='+rt+']')
      const ctx=target.locator('.limit-context')
      const exact='Контекст '+used.toLocaleString('ru-RU')+' / '+capacity.toLocaleString('ru-RU')
      assert.equal(await target.locator('.rdot').count(),0)
      assert.equal(await ctx.count(),1)
      assert(await ctx.isVisible())
      assert.equal(await ctx.textContent(),compact)
      assert.equal(await ctx.getAttribute('role'),'img')
      assert.equal(await ctx.getAttribute('title'),exact)
      assert.equal(await ctx.getAttribute('aria-label'),exact)
      const info=await ctx.evaluate(el=>{
        const svg=el.querySelector(':scope > svg.context-ring')
        const arc=svg.querySelector('circle.context-arc:nth-of-type(2)')
        const row=el.closest('.limit-row'),pill=$('peerPill').getBoundingClientRect()
        const wide=pill.width>=568
        const box=wide?pill:row.getBoundingClientRect()
        const model=row.querySelector('.limit-model').getBoundingClientRect()
        const r=el.getBoundingClientRect(),ring=svg.getBoundingClientRect(),text=svg.nextElementSibling.getBoundingClientRect()
        const quota=row.querySelector('.limit-windows')
        const q=quota.getBoundingClientRect()
        const periods=Array.from(quota.querySelectorAll('.limit-window'),s=>s.getBoundingClientRect())
        return {
          separate:model.bottom<=r.top+1&&r.top>=0&&(wide?
            periods.length===2&&Math.abs(periods[0].left-periods[1].left)<1&&periods[0].bottom<=periods[1].top+1&&
            Math.abs(periods[0].top-model.top)<1&&Math.abs(periods[1].top-r.top)<1&&
            q.left>=model.right&&q.left>=r.right&&q.right<=pill.right-39&&
            model.left>=$('chatPeer').getBoundingClientRect().right&&getComputedStyle(quota).fontSize==='12px':
            r.bottom<=q.top+1)&&
            r.bottom<=$('chatHeader').getBoundingClientRect().bottom+1&&el.scrollWidth<=el.clientWidth+1,
          dx:(ring.left+text.right-box.left-box.right)/2,dy:(ring.top+ring.bottom-text.top-text.bottom)/2,
          visible:ring.width>0&&ring.width===ring.height&&text.width>0&&ring.right<=text.left,
          quota:quota.textContent,stroke:getComputedStyle(arc).stroke,
          dash:arc.getAttribute('stroke-dasharray').split(' ').map(Number),
          length:arc.getAttribute('pathLength'),transform:arc.getAttribute('transform')
        }
      })
      const model=models[rt==='codex'?0:1]
      assert.equal(await target.getAttribute('aria-label'),rt+': '+[model,exact,info.quota].join(', '))
      assert.match(normalize(info.quota),rt==='codex'?/^5h 91% ↻ .* · 7d 82% ↻ /:/^5h 61% ↻ .* · 7d 52% ↻ /)
      assert(info.separate&&info.visible&&Math.abs(info.dx)<=1&&Math.abs(info.dy)<=2,JSON.stringify(info))
      assert.equal(info.length,'100')
      assert.equal(info.transform,'rotate(-90 7 7)')
      assert.equal(info.stroke,rt==='codex'?'rgb(0, 136, 255)':'rgb(255, 149, 0)')
      assert.equal(info.dash.length,2)
      assert.equal(info.dash[1],100)
      assert(Math.abs(info.dash[0]-100*used/capacity)<1e-6,'Arc must use exact counters, not rounded labels')
    }
    if(single)await check(132908,'133k/258k')
    else await check(42180,'42k/258k')
    assert.equal(await page.evaluate(()=>matchMedia('(hover:hover) and (pointer:fine)').matches),!phone)
    for(const part of ['svg.context-ring','svg.context-ring + span']){
      const {x,y,width,height}=await context.locator(part).boundingBox()
      const point={x:x+width/2,y:y+height/2}
      if(!phone)await page.mouse.move(point.x,point.y)
      const hit=await context.evaluate((el,{x,y})=>document.elementFromPoint(x,y)?.closest('.limit-context')===el,point)
      assert(hit,part)
      if(!phone)assert(await context.evaluate(el=>el.matches(':hover')))
    }
    if(!phone)await page.mouse.move(0,0)
    const layout=async()=>{
      await page.waitForTimeout(200)
      const rects=await page.evaluate(()=>{
        const rect=s=>document.querySelector(s).getBoundingClientRect()
        const box=$('limits')
        return [box.scrollWidth-box.clientWidth,box.scrollHeight-box.clientHeight,document.documentElement.scrollWidth-innerWidth,
          rect('#log .msg').top-rect('#chatHeader').bottom,rect('#composerWrap').top-rect('#log .msg').bottom,
          visualViewport.height+visualViewport.offsetTop-rect('#composerWrap').bottom]
      })
      console.log(engine,page.viewportSize().width,'overflow + clearance',rects)
      assert(rects.slice(0,3).every(v=>v<=1)&&rects.slice(3).every(v=>v>=-1))
    }
    const shot=async suffix=>{
      if(!out)return
      const prefix=resolve(out,'context-'+engine+'-'+page.viewportSize().width+'-'+suffix)
      await page.screenshot({path:prefix+'.png',scale:phone?'device':'css'})
      await page.locator('#peerPill').screenshot({path:prefix+'-detail.png'})
    }
    await layout()
    if(single){
      await page.waitForFunction(()=>previews.size===8&&$('refreshSpinner').hidden)
      const before=await page.evaluate(()=>requests)
      for(const width of phone?[375]:[1510,1180]){
        await page.setViewportSize({...viewport,width})
        for(const theme of ['dark','light']){
          await page.evaluate(mode=>applyTheme(mode),theme)
          await layout()
          await check(132908,'133k/258k')
          if(!phone)assert((await page.locator('#peerPill').boundingBox()).height<=54)
          await shot(theme)
        }
      }
      if(!phone){
        // A narrow lane in an otherwise wide viewport must still stack.
        await page.evaluate(()=>document.body.style.setProperty('--lane','460px'))
        await layout()
        await check(132908,'133k/258k')
        await page.evaluate(async()=>{
          document.body.style.removeProperty('--lane')
          window.override={models:{codex:{...currentModel,model:'model-'+'m'.repeat(58)}},
            codex:[{minutes:10080,remaining:39,resetAt:Math.floor(Date.now()/1000)+604000}]}
          await loadLimits()
        })
        await layout()
        assert(await row.evaluate(el=>{
          const box=s=>el.querySelector(s).getBoundingClientRect(),pill=$('peerPill').getBoundingClientRect()
          const label=el.querySelector('.limit-model'),slot=box('.limit-window')
          return label.title===label.textContent&&label.title.length>64&&box('.limit-model span+span').right<=slot.left&&
            Math.abs(slot.top+slot.bottom-pill.top-pill.bottom)<2&&slot.height<=16&&pill.height<=54
        }))
        await shot('one')
        await page.evaluate(()=>{window.override={};return loadLimits()})
        assert.match(await row.innerText(),/Codex\s+нет данных/)
        await layout()
      }
      assert.equal(await page.evaluate(()=>requests),before+(phone?0:2),'Geometry or theme change fetched limits')
      assert.deepEqual(errors,[])
      await page.close()
      continue
    }
    const claude=page.locator('#limits [data-runtime=claude] .limit-context')
    const details=page.locator('#limitDetails')
    const inspect=async selector=>phone?page.tap(selector):page.click(selector)
    const snapshot=()=>page.evaluate(()=>[requests,posts,selectedPeer,$('input').dataset.recipient,
      $('input').value,$('input').selectionStart,$('input').selectionEnd,document.activeElement.id,
      $('log').scrollTop,history.length,history.state,commandRoute(selectedPeer)])
    await page.fill('#input','оставить как есть')
    await page.evaluate(()=>$('input').setSelectionRange(2,6))
    for(const width of phone?[320,375,430]:[740,1180,1280]){
      await page.setViewportSize({...viewport,width})
      for(const theme of ['light','dark']){
        await page.evaluate(mode=>applyTheme(mode),theme)
        await layout()
        const before=await snapshot()
        assert.equal(before[7],'input')
        assert((await page.locator('#limits').boundingBox()).height>=44)
        await inspect('#limits .limit-context')
        await details.waitFor()
        assert.equal(await page.getAttribute('#limits','aria-expanded'),'true')
        assert.equal(await details.locator('tr[aria-current]').getAttribute('data-runtime'),'codex')
        assert.deepEqual(await details.locator('tbody tr').evaluateAll(rows=>rows.map(r=>r.dataset.runtime)),['codex','claude','opencode'])
        assert.match(await details.locator('tr[data-runtime=claude]').innerText(),/61%.*52%/s)
        assert.match(await details.locator('tr[data-runtime=opencode]').innerText(),/Нет данных/)
        assert.equal(await details.locator('button,input,a,select,[role=button]').count(),0)
        assert(await details.evaluate(el=>{
          const r=el.getBoundingClientRect()
          return r.left>=0&&r.right<=innerWidth+1&&r.top>=$('limits').getBoundingClientRect().bottom&&
            r.bottom<=innerHeight+1&&el.scrollWidth<=el.clientWidth+1
        }))
        await shot(theme+'-multi')
        await inspect('#limitDetails tr[data-runtime=claude] td')
        assert(await details.isVisible())
        assert.deepEqual(await snapshot(),before)
        if(theme==='light')await page.keyboard.press('Escape')
        else await inspect('#limits .limit-windows')
        assert(!(await details.isVisible()))
        assert.deepEqual(await snapshot(),before)
      }
    }
    await page.setViewportSize(viewport)
    await page.locator('#limits').focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(()=>document.activeElement.id),'limitDetails')
    await page.keyboard.press('Escape')
    assert.equal(await page.evaluate(()=>document.activeElement.id),'limits')
    await inspect('#limits')
    const change=rt=>page.evaluate(rt=>{fleet[0].last_active_runtime=rt;return loadSnapshot()},rt)
    await change('claude')
    await claude.waitFor()
    await check(44200,'44k/200k',200000,'claude')
    assert.equal(await details.locator('tr[aria-current]').getAttribute('data-runtime'),'claude')
    await change('opencode')
    await page.waitForSelector('#limits [data-runtime=opencode] .limit-model')
    await page.waitForFunction(()=>$('limits').textContent.includes('qwen4'))
    assert.match(await page.innerText('#limits'),/qwen4\s+нет данных/)
    assert.equal(await page.locator('#limits .limit-context').count(),0)
    await change('codex')
    await context.waitFor()
    await inspect('#log')
    assert(!(await details.isVisible()))
    if(phone){
      await page.fill('#input','draft')
      await page.evaluate(()=>{
        Object.defineProperty(visualViewport,'height',{value:435,configurable:true})
        visualViewport.dispatchEvent(new Event('resize'))
      })
      await layout()
      await check(42180,'42k/258k')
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
    await check(215180,'215k/258k')
    await tick(valid) // Compaction is a lower reading, not stale telemetry.
    await check(42180,'42k/258k')
    await page.evaluate(async()=>{window.override={models:{codex:currentModel}};await loadLimits();delete window.override})
    assert.equal(normalize(await row.innerText()),'GPT-6.3 Astra · Ultra 42k/258k Лимиты: нет данных')
    assert.equal(normalize(await context.getAttribute('title')),'Контекст 42 180 / 258 400')
    await tick({...valid,contextUsed:0}) // Zero after compaction must clear the last known value.
    assert.equal(await context.count(),0)
    assert.equal(await row.locator('.rdot').count(),1)
    assert.doesNotMatch(await row.getAttribute('aria-label'),/Контекст/)
    for(const [contextUsed,contextWindow,compact] of [[1,999,'1/999'],[999,1000,'999/1k'],[1500,2499,'2k/2k']]){
      await tick({...base,contextUsed,contextWindow})
      await check(contextUsed,compact,contextWindow)
    }
    await tick({...base,contextUsed:1_000_000_000,contextWindow:1_000_000_000})
    await check(1_000_000_000,'1000000k/1000000k',1_000_000_000)
    await tick(base) // Previous server with no counter fields.
    assert.equal(await context.count(),0)
    assert.equal(await row.locator('.rdot').count(),1)
    assert.match(await row.locator('.limit-windows').textContent(),/^5h 91% ↻ .* · 7d 82% ↻ /)
    assert.match(await row.innerText(),/Ultra\s+5h 91% ↻ .*7d 82% ↻ /s)
    const invalid=[{contextUsed:-1},{contextUsed:258401},{contextUsed:1.5},{contextUsed:'42180'},
      {contextWindow:null},{contextWindow:258400.5},{contextWindow:1_000_000_001},{contextWindow:'258400'},
      {model:null},{model:'../private'},{model:'sk-unknown'}]
    for(const patch of invalid){
      await tick({...valid,...patch})
      assert.equal(await context.count(),0,JSON.stringify(patch))
      assert.equal(await row.locator('.rdot').count(),1)
      assert.doesNotMatch(await row.getAttribute('aria-label'),/Контекст/)
    }
    await tick(valid)
    await check(42180,'42k/258k')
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
    await check(50123,'50k/258k')
    await page.evaluate(()=>{activity('turn-end');activity('turn-end')})
    await page.waitForTimeout(375)
    assert.equal(await page.evaluate(()=>requests),beforeTurn+1,'Sealed replay requested limits')
    await page.evaluate(async()=>{
      const agent=fleetPeers().find(p=>p.personality==='alpha').runtimes.find(r=>r.runtime==='codex')
      agent.status='stopped'
      await loadLimits(false)
    })
    assert.equal(await row.count(),0)
    assert(await claude.isVisible())
    await check(44200,'44k/200k',200000,'claude')
    assert.doesNotMatch(await details.locator('[data-runtime=codex]').textContent(),/%/)
    await page.evaluate(async()=>{
      fleetPeers().find(p=>p.personality==='alpha').runtimes.find(r=>r.runtime==='codex').status='live'
      await loadLimits(false)
    })
    await check(50123,'50k/258k')
    await page.evaluate(async()=>{
      const before=requests
      for(let i=0;i<10;i++)loadLimits(false)
      if(requests!==before)throw Error('render requested limits')
      window.override={codex:[{minutes:300,remaining:8,resetAt:Math.floor(Date.now()/1000)+900}],
        models:{codex:{model:'sk-should-not-leak-here',effort:'arbitrary'},claude:{model:'../private',effort:'high'}}}
      await loadLimits()
      delete window.override
    })
    assert.deepEqual(await page.locator('#limits .limit-model').allTextContents(),['Codex'])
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
    await page.evaluate(()=>{fleetPeers().find(p=>p.personality==='beta').runtimes[0].status='stopped';loadLimits(false)})
    assert.equal(await page.textContent('#limits'),'Лимиты')
    await inspect('#limits')
    assert.equal(await details.locator('tr[aria-current]').count(),0)
    assert.match(await details.innerText(),/Остановлен/)
    assert.doesNotMatch(await details.innerText(),/%|second-peer|claude|Astra/i)
    await page.evaluate(()=>window.dispatchEvent(new Event('gate-suspend')))
    assert.equal(await page.textContent('#limitDetails'),'')
    assert.equal(await page.textContent('#limits'),'')
    assert.deepEqual(errors,[])
    await page.close()
  }
}finally{await browser.close()}
