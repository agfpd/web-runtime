// node tests/dialog-markdown.mjs <package> <playwright-core> wk|chrome [screenshot-dir]
// Fake Gate, event stream and clipboard; no calls to a host or a peer.
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
const [pkg,pw,engine,shots]=process.argv.slice(2)
assert(['wk','chrome'].includes(engine))
const html=readFileSync(resolve(pkg,'src/client.html'))
const phone=engine==='wk'
const {chromium,webkit}=await import(resolve(pw,'index.mjs'))
const browser=await (phone?webkit.launch():chromium.launch({channel:'chrome',args:['--disable-background-networking']}))

function setup({reply,scene}){
  const sessionFamily='a'.repeat(32),peer='boris',start=Date.now()-87000
  window.gateReady=window.gateContinuity=true
  window.gateVerifiedFamily=sessionFamily
  window.writes=[]
  Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){
    if(window.denied)throw new DOMException('denied','NotAllowedError')
    writes.push(text)
  }}})
  const peers=['boris','linus','mentor','coach','doc','natalya','darwin','index','perplex']
    .map((personality,i)=>({personality,default_runtime:'codex',intelligence:'artificial',
      last_active_ms:start-i*1800000,last_active_runtime:'codex',runtimes:[{runtime:'codex',status:i<2?'live':'asleep',agent:true}]}))
  const previews=['Сравнил время загрузки.','Сборка готова.','Разберём пример с индексами.','Сегодня день отдыха.',
    'Проверил резервную копию.','До встречи в пятницу!','План на неделю готов.','Разобрал заметки.','Сверил источники.']
    .map((text,i)=>({text,id:100+i,peer:peers[i].personality,dir:'in',ts:new Date(start-i*1800000).toISOString()}))
  window.row=(id,text,extra)=>({peer,id,ts:new Date(start+id*4000).toISOString(),dir:'in',runtime:'codex',text,...extra})
  const messages=[row(1,'Чат теперь открывается быстрее? Как проверить?',{dir:'out',mode:'native',chatId:'a'.repeat(32)})]
  const turn={id:peer+':trial',peer,afterId:1,runtime:'codex',durationMs:6000,startedAt:start+5000,
    steps:[{kind:'text',phase:'commentary',text:'Сравню оба варианта на одной сети.',at:start+6000},
      {kind:'tool',tool:'Read',completed:true,at:start+7000},{kind:'tool',tool:'Shell',outcome:'finished',at:start+8000},
      {kind:'text',phase:'final_answer',text:reply,at:start+10000}]}
  let stream,activity
  window.EventSource=class extends EventTarget{
    constructor(path){
      super()
      if(path.startsWith('/api/stream'))stream=this
      if(path.startsWith('/api/activity?'))activity=this
      queueMicrotask(()=>{if(!this.closed){this.dispatchEvent(new Event('open'));this.onopen?.()}})
    }
    close(){this.closed=true}
  }
  window.arrive=m=>stream.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(m)}))
  window.perform=()=>{
    const events=[{kind:'turn-start',at:turn.startedAt,afterId:1},...turn.steps,
      {kind:'turn-end',durationMs:turn.durationMs,at:start+11000}]
    events.forEach((e,i)=>activity.dispatchEvent(new MessageEvent('activity',{data:JSON.stringify({
      peer,turnId:turn.id,runtime:turn.runtime,seq:i+1,ts:new Date(e.at).toISOString(),...e
    })})))
  }
  // Native dialog delivers both messages independently of /api/activity.
  if(scene==='native'){
    messages.push(row(2,turn.steps[0].text,{ts:new Date(turn.steps[0].at).toISOString()}))
    turn.steps=turn.steps.slice(1,-1)
  }
  if(scene!=='live')messages.push(row(3,reply))
  window.fetch=async(input,opt={})=>{
    const url=new URL(input,location.href)
    if(scene!=='markdown'&&url.href===location.origin+'/api/voice/tts-message'&&opt.method==='POST'){
      window.spoken=JSON.parse(opt.body).id
      return new Promise((_,reject)=>opt.signal.addEventListener('abort',()=>reject(opt.signal.reason)))
    }
    if((opt.method||'GET')!=='GET'||url.origin!==location.origin){window.unexpected=true;throw Error('unexpected request')}
    const data={
      '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1',ownerFeatures:{files:1,tts:scene==='markdown'?0:1},chatPreviews:1,messagePage:40,turnPage:12},
      '/api/fleet/snapshot':{peers},'/api/chat-previews':{previews},
      '/api/messages':{messages:url.searchParams.has('peer')?messages:[],sessionStarts:[],hasOlder:false},
      '/api/turns':{turns:scene==='live'?[]:[turn],hasOlder:false},
      '/api/runtime-limits':{peer,models:{codex:{model:'gpt-6.3-astra',effort:'high'}},
        codex:[300,10080].map((minutes,i)=>({minutes,remaining:i?78:91,resetAt:Math.floor(Date.now()/1000)+minutes*55}))}
    }
    return Response.json(data[url.pathname]||{})
  }
}

const code='const log = document\n  .getElementById("log");\nconst rows = log\n  .querySelectorAll(".msg");\nconsole.log(rows.length);'
const reply=['## Чат открывается быстрее','','| Загрузка | Было | Стало |','| --- | ---: | ---: |',
  '| Первый вход | 2,1 с | 0,7 с |','| Повторный | 0,8 с | 0,2 с |','',
  '1. Открой чат с телефона.','2. Вернись в список и войди ещё раз.','',
  'В обоих случаях должно быть **40 сообщений**. Для проверки в консоли:','','```js',code,'```','',
  '[Подробные замеры](https://example.invalid/results)'].join('\n')
const wide='  const x = "<a> & **'+ 'я'.repeat(170)+'**";  \n\treturn x;\n'
const literal='  **Текст** и <msg>отступы</msg>\n\n\tДва  пробела 👋  \n'
const brief=['Да. Первый вход в чат занял **0,7 секунды** вместо 2,1. При повторном открытии время сократилось с 0,8 до 0,2 секунды.',
  '', 'Чтобы проверить на телефоне:', '', '1. Открой чат и запомни последнюю реплику.',
  '2. Вернись в список и снова открой этот чат.', '',
  'Последняя реплика должна появиться сразу, даже если фотографии ещё загружаются.'].join('\n')
const origin='https://dialog.invalid/'
const width=phone?375:1280
// Inspect the rendered ancestors, not the class used to opt out of bubbles.
async function plain(md){
  const shape=await md.evaluate(el=>{
    const log=document.querySelector('#log'),axis=log.querySelector('.thead').getBoundingClientRect()
    const r=el.getBoundingClientRect(),decorated=[]
    for(let n=el;n!==log;n=n.parentElement){
      const s=getComputedStyle(n)
      if(s.backgroundColor!=='rgba(0, 0, 0, 0)'||s.backgroundImage!=='none'||s.boxShadow!=='none'||
        s.borderWidth!=='0px'||s.borderRadius!=='0px'||s.backdropFilter!=='none'||
        !['none','normal'].includes(getComputedStyle(n,'::before').content))decorated.push(n.className)
    }
    return {decorated,delta:Math.max(Math.abs(axis.left-r.left),Math.abs(axis.right-r.right)),
      width:r.width,height:r.height,color:getComputedStyle(el).color,body:getComputedStyle(document.body).color}
  })
  assert.deepEqual(shape.decorated,[])
  assert.equal(shape.color,shape.body)
  assert(shape.delta<=1&&shape.width>=(phone?width-32:590),JSON.stringify(shape))
  return [shape.width,shape.height]
}
async function run(theme,scene){
  const ctx=await browser.newContext({viewport:{width,height:phone?812:850},locale:'ru-RU',colorScheme:theme,
    hasTouch:phone,isMobile:phone,deviceScaleFactor:phone?2:1,serviceWorkers:'block'})
  const errors=[]
  await ctx.route('**/*',r=>r.request().url()===origin&&r.request().resourceType()==='document'?
    r.fulfill({body:html,contentType:'text/html; charset=utf-8'}):r.abort())
  await ctx.addInitScript(setup,{reply:scene==='markdown'?reply:brief,scene})
  const p=await ctx.newPage()
  p.setDefaultTimeout(5000)
  p.on('pageerror',e=>errors.push(e.message))
  const click=loc=>phone?loc.tap():loc.click()
  const bubble=id=>p.locator('#log .msg[data-row="'+id+'"]')
  // The outgoing bubble has a 5px ornamental tail; measure its actual body.
  const fit=async()=>assert.deepEqual(await p.locator('#log,.msg>.md,.md-code,.md-toolbar').evaluateAll(items=>
    items.filter(x=>x.scrollWidth>x.clientWidth+1).map(x=>[x.className,x.clientWidth,x.scrollWidth])),[])
  const shot=async suffix=>{
    if(!shots)return
    await p.evaluate(()=>document.fonts.ready)
    await p.screenshot({path:resolve(shots,[engine,width,theme,suffix].join('-')+'.png'),animations:'disabled'})
  }
  try{
    await p.goto(origin)
    await click(p.locator('.peer[data-peer="boris"]'))
    const response=bubble(3),copy=response.getByRole('button',{name:'Копировать код'})
    const work=p.locator('#log .turn > .thead').first()
    await bubble(1).waitFor()
    if(scene==='live')await p.evaluate(()=>perform())
    await work.waitFor()
    await plain(scene==='native'?bubble(2).locator('.md'):p.locator('#log .tcomment:not(.turn-answer)'))
    assert(await bubble(1).evaluate(el=>{
      const log=el.parentElement
      const right=log.getBoundingClientRect().left+log.clientWidth-parseFloat(getComputedStyle(log).paddingRight)
      return Math.abs(el.getBoundingClientRect().right-right)<=1&&getComputedStyle(el).borderRadius!=='0px'
    }))
    if(scene==='live'){
      const answer=p.locator('#log .turn-answer')
      const before=await plain(answer)
      await p.evaluate(text=>arrive(row(3,text)),brief)
      await response.waitFor()
      assert.equal(await answer.count(),0)
      assert.deepEqual(await plain(response.locator('.md')),before)
    }else await plain(response.locator('.md'))
    if(scene!=='markdown'){
      const stamp=response.locator('.sourceToggle'),voice=response.locator('.spk')
      const a=await stamp.boundingBox(),b=await voice.boundingBox(),body=await response.locator('.md').boundingBox()
      assert(a.x+a.width<=b.x&&body.y+body.height<=Math.min(a.y,b.y))
      if(phone)assert(Math.min(a.height,a.width,b.height,b.width)>=44)
      await fit()
      await shot(scene)
      await click(stamp)
      await response.locator('.sourceText').waitFor()
      await click(stamp)
      await click(voice)
      await p.waitForFunction(()=>window.spoken===3)
      await click(voice)
      await p.evaluate(()=>arrive(row(4,'Замеры **повторены**.',{topic:'проверка'})))
      await plain(bubble(4).locator('.md'))
      assert.equal(await bubble(4).locator('.mtopic').textContent(),'#проверка')
      assert.equal(await p.evaluate(()=>!!window.unexpected),false)
      assert.deepEqual(errors,[])
      console.log(engine,width,theme,scene,'PASS')
      return
    }
    await copy.waitFor()
    assert.equal(await work.getAttribute('aria-expanded'),'false')
    assert.equal(await response.locator('tbody td.md-right').count(),4)
    assert.equal(await response.locator('ol > li').count(),2)
    assert.equal(await response.locator('a').getAttribute('rel'),'noopener noreferrer')
    assert.equal(await response.locator('pre code').textContent(),code)
    assert.equal(await bubble(1).locator('.mode-iap').count(),0)
    await fit()
    await shot('dialog')
    await click(work)
    await p.locator('#log .turn .group-toggle').first().waitFor()
    await click(work)
    await p.locator('#input').fill('Следующий вопрос')
    if(phone){
      assert((await copy.boundingBox()).height>=44)
      await click(copy)
    }else await copy.press('Enter')
    await copy.getByText('Скопировано').waitFor()
    assert.deepEqual(await p.evaluate(()=>writes),[code])
    assert.equal(await p.inputValue('#input'),'Следующий вопрос')
    await p.evaluate(({wide,literal})=>{
      const owner=row(4,literal,{dir:'out',mode:'iap',chatId:'b'.repeat(32)})
      arrive(owner);arrive(owner)
      arrive(row(5,['- Итог','  - **Проверено**','  - `без дублей`','',
        '| Поле | Значение |','| --- | --- |','| Список | '+'пример'.repeat(40)+' |','',
        '```ts',wide,'```'].join('\n')))
    },{wide,literal})
    const own=bubble(4).locator('.mtext')
    await own.waitFor()
    assert.equal(await own.innerText(),literal)
    assert.equal(await own.textContent(),literal)
    assert.equal(await bubble(4).locator('.mode-iap').textContent(),'IAP')
    assert.equal(await own.evaluate(el=>{const s=getSelection();s.selectAllChildren(el);return String(s)}),literal)
    assert.equal(await bubble(5).locator('ul ul li').count(),2)
    await plain(bubble(5).locator('.md'))
    for(const selector of ['.md-grid','pre.cb']){
      assert(await bubble(5).locator(selector).evaluate(el=>{el.scrollLeft=32;return el.scrollLeft>0}))
    }
    await fit()
    await p.evaluate(()=>{
      arrive(row(6,'<img src=x onerror="alert(1)"> [x](javascript:alert(1))\n\n[Файл](file:///tmp/a)',
        {files:[{index:0,name:'Сводка.pdf',token:'a'.repeat(64)}]}))
      arrive(row(7,'x'.repeat(500),{dir:'out'}))
    })
    await bubble(6).locator('.bound-file').waitFor()
    // Only the attachment controls may contain icons, never the message body.
    assert.equal(await bubble(6).locator('img,.md svg,a,iframe,object,script').count(),0)
    await plain(bubble(6).locator('.md'))
    assert.equal(await bubble(7).locator('.mode-iap').count(),0)
    assert.equal(await p.evaluate(()=>String(getSelection())),literal)
    assert.equal(await work.getAttribute('aria-expanded'),'false')
    await fit()
    await p.evaluate(()=>{getSelection().removeAllRanges();window.denied=true})
    const second=bubble(5).locator('.md-copy')
    await click(second)
    await second.getByText('Код выделен').waitFor()
    assert.equal(await p.evaluate(()=>String(getSelection())),wide)
    assert.deepEqual(await p.evaluate(()=>writes),[code])
    assert.equal(await p.evaluate(()=>!!window.unexpected),false)
    assert.deepEqual(errors,[])
    console.log(engine,width,theme,'PASS')
  }finally{await ctx.close()}
}
try{
  if(shots)mkdirSync(shots,{mode:0o700,recursive:true})
  for(const theme of ['light','dark'])for(const scene of ['native','live','markdown'])await run(theme,scene)
}finally{await browser.close()}
