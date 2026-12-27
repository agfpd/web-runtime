// node tests/helper-cards.mjs <package> <playwright-core> wk|chrome [screenshots]
// A real client over a synthetic journal and stream; no daemon or network.
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture(){
  const peer='boris',runtime='codex',start=Date.now()-90000
  const stamp=ms=>new Date(start+ms).toISOString()
  const ask='Проверь голосовой режим на телефоне. Всё готово к запуску?'
  const answer='Запись и воспроизведение работают. Задержки при смене сети больше нет.'
  const peers=['boris','linus','darwin','coach','doc','mentor','index','perplex','natalya'].map((personality,i)=>({
    personality,intelligence:'artificial',last_active_ms:start+50000-i*500000,last_active_runtime:runtime,
    runtimes:[{runtime,status:i<3?'live':'asleep',activity:'idle'}]
  }))
  const previews=[answer,'Проверил изменения.','Сводка за неделю готова.','Сегодня силовая тренировка.',
    'Все службы доступны.','Разберём задачу на занятии.','Обновил указатель.','Нашёл три источника.','See you tomorrow!']
    .map((text,i)=>({text,id:100+i,peer:peers[i].personality,dir:'in',ts:stamp(50000-i*500000)}))
  const helper=(action,name)=>({kind:'text',phase:'helper',text:'Помощник · '+action+(name?' · Агент: '+name:'')})
  const steps=[
    {kind:'text',phase:'commentary',text:'Проверю подключение, передачу звука и лимиты.'},
    ...['Station','Integration','Voice limits'].map(name=>helper('Сообщение',name)),
    helper('Завершено','Voice limits'),helper('Завершено','Integration'),
    {tool:'Read',completed:true},{tool:'Shell',completed:true},
    {kind:'text',phase:'final_answer',text:answer}
  ].map((s,i)=>({...s,at:start+1000+i*5000}))
  const turn={id:peer+':'+start,peer,runtime,startedAt:start,afterId:1,steps,durationMs:46000}
  const rows={
    '/api/meta':{owner:'demo',accessProfile:'console-v1',chatPreviews:1},
    '/api/runtime-limits':{peer,models:{codex:{model:'gpt-6.3-astra',effort:'high'}},
      codex:[300,10080].map((minutes,i)=>({minutes,remaining:i?81:92,resetAt:Math.floor(Date.now()/1000)+minutes*55}))},
    '/api/fleet/snapshot':{peers},'/api/chat-previews':{previews},
    '/api/messages':{messages:[{id:1,peer,dir:'out',text:ask,ts:stamp(-1000)}],sessionStarts:[],hasOlder:false},
    '/api/turns':{turns:[turn],hasOlder:false}
  }
  window.fetch=async u=>new Response(JSON.stringify(rows[new URL(u,location.href).pathname]||{}))
  window.EventSource=class extends EventTarget{
    constructor(){super();queueMicrotask(()=>{this.dispatchEvent(new Event('open'));this.onopen?.()})}
    close(){}
  }
  let seq=0,turnId=peer+':live'
  window.emit=e=>{
    const event={peer,turnId,runtime,ts:stamp(60000),seq:++seq,at:start+60000+seq,...e}
    handleActivity(event)
    window.replay=()=>handleActivity(event)
  }
  window.agent=(action,name)=>emit(helper(action,name))
  window.followUp=()=>{
    turnId=peer+':last'
    emit({kind:'turn-start'})
    for(let i=0;i<24;i++)emit({kind:'tool',tool:'Read',isError:true})
    agent('Завершено','Station')
    agent('Дополнение','Station')
    agent('Завершено','Integration')
  }
}

const [pkg,pw,engine,out]=process.argv.slice(2)
assert(['wk','chrome'].includes(engine))
if(out)mkdirSync(out,{recursive:true,mode:0o700})
const html=readFileSync(resolve(pkg,'src/client.html'),'utf8')
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  for(const width of [375,1280]){
    const mobile=width===375,site='https://helpers.invalid/'
    const p=await browser.newPage({viewport:{width,height:mobile?812:860},deviceScaleFactor:mobile?2:1,
      colorScheme:'dark',locale:'ru-RU',hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'})
    p.setDefaultTimeout(4000)
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    await p.addInitScript(fixture)
    await p.route('**/*',r=>r.request().url()===site?r.fulfill({contentType:'text/html',body:html}):r.abort())
    const act=el=>mobile?el.tap():el.click()
    const summary=async el=>(await el.innerText()).replace(/\s+/g,' ')
    const shot=async name=>{
      if(!out)return
      if(!mobile)await p.mouse.move(1,1)
      await p.screenshot({path:resolve(out,'helpers-'+engine+'-'+width+'-'+name+'.png')})
    }
    const fit=async()=>{
      const clipped=await p.locator('#log,.helper-group,.helper-group .group-toggle,.helper-row,.helper-row .tname')
        .evaluateAll(nodes=>nodes.filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+1).map(n=>n.className))
      assert.deepEqual(clipped,[])
    }
    await p.goto(site)
    await act(p.locator('#peers .peer[data-peer=boris]'))
    await p.waitForFunction(()=>state.historyLoaded.boris&&!state.historyLoading.boris&&state.previews.size===9)
    const work=p.locator('.turn > .thead').first()
    await act(work)
    const grouped=p.locator('.action-group.helper-group')
    const toggle=grouped.first().locator(':scope > button.group-toggle')
    const rows=grouped.first().locator('.group-body .tcard.helper-row')
    await toggle.waitFor()
    assert.equal(await grouped.count(),1)
    assert.equal(await toggle.getAttribute('aria-expanded'),'false')
    assert.equal(await toggle.locator('.chev').count(),1)
    assert.equal(await rows.count(),0)
    assert.match(await summary(toggle),/Station.*Integration.*Voice limits.*2 агента завершили работу/)
    assert.equal(await p.locator('.tcard:not(.helper-row)').count(),2)
    const marks=toggle.locator('.helper-mark')
    assert.equal(await marks.count(),3)
    const colors=await marks.evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).color))
    assert.equal(new Set(colors).size,3)
    await fit()
    await shot('compact')
    const top=(await toggle.boundingBox()).y
    await act(toggle)
    assert(Math.abs((await toggle.boundingBox()).y-top)<=1,'Unnecessary header displacement')
    assert.equal(await toggle.getAttribute('aria-expanded'),'true')
    assert.deepEqual(await rows.locator('.tname').allInnerTexts(),[
      'Сообщение агенту Station','Сообщение агенту Integration','Сообщение агенту Voice limits',
      'Voice limits завершил работу','Integration завершил работу'
    ])
    assert.deepEqual(await rows.locator('.helper-mark:visible').evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).color)),
      [...colors,colors[2],colors[1]])
    assert.deepEqual(await p.locator('.tcard').evaluateAll(nodes=>nodes.map(n=>+n.dataset.step)),[1,2,3,4,5,6,7])
    await fit()
    await shot('expanded')
    await act(toggle)
    assert.equal(await toggle.getAttribute('aria-expanded'),'false')
    assert.equal(await rows.count(),0)
    await act(work)
    await p.fill('#input','До встречи завтра')
    await p.evaluate(()=>{
      $('input').setSelectionRange(3,10)
      emit({kind:'turn-start'})
      agent('Запущен','Station')
      agent('Взаимодействие','Integration')
    })
    const active=p.locator('.turn.live > .thead')
    await act(active)
    await toggle.press('Enter')
    assert.equal(await toggle.getAttribute('aria-expanded'),'true')
    assert.deepEqual(await rows.locator('.tname').allInnerTexts(),['Запустил агента Station','Взаимодействие с агентом Integration'])
    await p.evaluate(()=>{
      agent('Дополнение','Station')
      agent('Завершено · Shell ×3','Voice limits')
      replay()
      emit({kind:'tool',tool:'Read',completed:true})
      agent('Запущен','<img src=invalid>')
      emit({kind:'text',phase:'commentary',text:'Сверяю результаты.'})
      agent('Завершено')
    })
    await p.waitForFunction(()=>!dirtyTurn)
    assert.equal(await toggle.getAttribute('aria-expanded'),'true')
    assert.equal(await grouped.count(),2)
    assert.deepEqual(await rows.locator('.tname').allInnerTexts(),['Запустил агента Station','Взаимодействие с агентом Integration',
      'Дополнение агенту Station','Voice limits завершил работу · 3 команды'])
    await act(active)
    assert.equal(await grouped.count(),3)
    for(const i of [1,2]){
      const button=grouped.nth(i).locator('.group-toggle')
      assert.equal(await button.getAttribute('aria-expanded'),'false')
      await act(button)
      assert.equal(await grouped.nth(i).locator('.helper-row:visible').count(),1)
    }
    assert.deepEqual(await grouped.locator('.helper-row .tname').allInnerTexts().then(v=>v.slice(-2)),
      ['Запустил помощника','Помощник завершил работу'])
    assert.equal(await grouped.locator('img').count(),0)
    assert(!(await p.locator('#log').textContent()).includes('src=invalid'))
    await p.evaluate(()=>emit({kind:'turn-end',durationMs:8000}))
    await p.waitForFunction(()=>!dirtyTurn)
    assert.equal(await p.locator('.helper-row:visible').count(),6)
    assert.deepEqual(await p.locator('#input').evaluate(n=>[n.value,n.selectionStart,n.selectionEnd]),['До встречи завтра',3,10])
    await toggle.press('Space')
    assert.equal(await toggle.getAttribute('aria-expanded'),'false')
    assert.equal(await p.locator('.helper-row:visible').count(),2)
    await p.evaluate(()=>followUp())
    await p.waitForFunction(()=>!dirtyTurn)
    await act(active)
    const last=p.locator('.turn.live .helper-group .group-toggle')
    await last.waitFor()
    if(mobile){
      await p.evaluate(()=>{chatLog.scrollTop=chatLog.scrollHeight})
      const box=()=>last.evaluate(el=>{
        const h=el.getBoundingClientRect(),log=chatLog.getBoundingClientRect()
        return {top:h.top,bottom:h.bottom,end:el.nextElementSibling.querySelector('.helper-row')?.getBoundingClientRect().bottom,
          low:Math.max(log.top,$('chatHeader').getBoundingClientRect().bottom),
          high:Math.min(log.bottom,$('composerWrap').getBoundingClientRect().top)}
      })
      const before=await box()
      assert(before.high-before.bottom<32&&before.bottom<=before.high+1,JSON.stringify(before))
      await last.tap()
      const after=await box()
      assert(after.top>=after.low-1&&after.bottom<=after.high&&after.end<=after.high+1,JSON.stringify({before,after}))
      assert.equal(await p.locator('.turn.live .helper-row:visible').count(),3)
      // The same toggle now has room below, in a still-scrollable log.
      await last.tap()
      await p.evaluate(()=>{for(let i=0;i<12;i++)emit({kind:'tool',tool:'Read',isError:true})})
      await p.waitForFunction(()=>!dirtyTurn)
      await last.evaluate(el=>el.scrollIntoView({block:'center'}))
      const center=await box()
      assert(center.high-center.bottom>150)
      await last.tap()
      assert(Math.abs((await box()).top-center.top)<=1,'Helper header moved away from the reader')
    }
    assert.match(await summary(last),/1 агент завершил работу/)
    await fit()
    assert.deepEqual(errors,[])
    console.log('PASS',engine,width,'history, live, names, order, counts, fallback, keyboard, selection')
    await p.close()
  }
}finally{await browser.close()}
