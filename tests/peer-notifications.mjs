// node tests/peer-notifications.mjs <pkg> <playwright-core> wk|chrome [out]
// Synthetic subscriptions only. No registration, push service or real server.
import {mkdirSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

function fixture({gate,family,endpoint,endpointHash}){
  // The worker belongs to the app, not to opaque history documents.
  if(window!==window.top)return
  Object.defineProperty(navigator,'standalone',{value:true})
  if(gate){
    window.gateReady=true
    window.gateVerifiedFamily=family
    window.gateDropView=(body,family)=>window.drops.push({body,family})
  }
  window.drops=[];window.calls=[];window.views=[];window.fakeEndpoint=endpoint
  const sub={endpoint,toJSON(){return {endpoint,keys:{auth:'test',p256dh:'test'}}}}
  const sw=new EventTarget(),reg={
    active:{scriptURL:new URL(gate?'/gate-sw.js':'/sw.js',location.origin).href},
    update:async()=>{},pushManager:{getSubscription:async()=>({...sub,endpoint:fakeEndpoint})},
  }
  Object.assign(sw,{register:async()=>reg,getRegistration:async()=>reg,ready:Promise.resolve(reg)})
  Object.defineProperty(navigator,'serviceWorker',{value:sw})
  Object.defineProperty(window,'Notification',{value:{permission:'granted'}})
  Object.defineProperty(window,'PushManager',{value:class {}})
  document.hasFocus=()=>false
  window.EventSource=class extends EventTarget{close(){}}
  const interval=window.setInterval.bind(window)
  window.setInterval=(fn,ms,...args)=>{
    if(ms!==4000)return interval(fn,ms,...args)
    window.beat=fn
    return -1
  }
  const peers=['boris','linus','darwin','coach','mentor','doc','perplex'].map((personality,i)=>({
    personality,intelligence:'artificial',last_active_ms:Date.now()-i*780000,default_runtime:'codex',
    runtimes:[{runtime:'codex',agent:true,status:i<4?'live':'asleep'}]
  }))
  const messages=Array.from({length:24},(_,i)=>({id:i+25,peer:'boris',dir:i%2?'in':'out',
    ts:new Date(Date.now()-(24-i)*60000).toISOString(),
    text:['С чего начнём сегодня?','С обзора вчерашних изменений. Потом проверим уведомления на телефоне.',
      'Что уже готово?','Сводка на одну страницу и подробный отчёт.',
      'Давай сначала короткую версию.','В чате теперь видны все ответы. Работу над задачей можно раскрыть отдельно.',
      'А длинные сообщения?','Они остались в ленте вместе с таблицами и примерами кода.',
      'Как мы проверим это на телефоне?','Начнём с узкого экрана и посмотрим, как ведёт себя переписка с открытой клавиатурой.',
      'Хорошо. Проверь и тёмную тему.','Проверил. Команды и ссылки читаются на обоих фонах.',
      'А если свернуть приложение?','После возвращения ты продолжишь с того места, где остановился.',
      'Хочу получать меньше уведомлений.','Можно отключить их для одного агента. Сообщения останутся в чате.',
      'Где найти эту настройку?','Нажми на имя агента вверху чата.',
      'На компьютере это тоже отключит уведомления?','Нет, у каждого устройства своя настройка.',
      'Как вернуться к конкретному ответу?','Нажми на уведомление. Нужное сообщение будет выделено в ленте.',
      'А если я уже читаю переписку?','Пока чат открыт на этом устройстве, уведомления от этого агента не приходят.'][i]}))
  const cutoff=Date.now()-50*60000
  const older=Array.from({length:23},(_,i)=>({id:i+2,peer:'boris',dir:'in',
    ts:new Date(cutoff+(i+1)*60000).toISOString(),text:'Рабочая запись '+(i+1)}))
  const scoped=[...older,...messages]
  window.historyRequests=[]
  window.holdTurns=true
  const previews=peers.map((p,i)=>({peer:p.personality,id:i+100,dir:'in',ts:new Date(p.last_active_ms).toISOString(),
    text:['Пока чат открыт на этом устройстве…','Проверил на телефоне.','Сводка готова.','В пятницу день отдыха.',
      'Завтра разберём следующий пример.','Все службы доступны.','Нашёл три источника.'][i]}))
  const settings=window.settingsTest={key:'vapid',enabled:true,endpointHash,ready:true,muted:[],
    subscriptionId:'a'.repeat(32),viewEpoch:'b'.repeat(32),serverMs:800000000000}
  const fixtureStart=performance.now()
  const rows={
    '/api/meta':{owner:'demo',chatPreviews:1,messagePage:40,...gate?{accessProfile:'gate-v1',gatePush:true,gateDialog:1,sessionFamily:family}:{accessProfile:'console-v1',pushDialog:1}},
    '/api/fleet/snapshot':{peers},'/api/chat-previews':{previews},
    '/api/turns':{turns:[],hasOlder:false},'/api/push/key':{key:'vapid'},
    '/api/push/subscribe':{ok:true},'/api/runtime-limits':{peer:'boris',
      models:{codex:{model:'gpt-6.3-astra',effort:'ultra',contextUsed:132908,contextWindow:258400}},
      codex:[300,10080].map((minutes,i)=>({minutes,remaining:i?82:91,resetAt:Math.floor(Date.now()/1000)+minutes*55}))}
  }
  window.notify=route=>{
    const event=new Event('message')
    let ack=false
    Object.assign(event,{origin:location.origin,source:reg.active,ports:[{postMessage(m){ack=m.ok}}],
      data:{type:gate?'gate-reply':'web-reply',route:route.repeat(32)}})
    sw.dispatchEvent(event)
    return ack
  }
  window.fetch=async(input,opts={})=>{
    const url=new URL(input,location.href),path=url.pathname
    const json=(data,status=200)=>new Response(JSON.stringify(data),{status})
    if(path==='/api/turns'&&window.holdTurns&&url.searchParams.get('peer')==='boris'){
      window.holdTurns=false
      await new Promise(resolve=>window.finishTurns=resolve)
      delete window.finishTurns
    }
    if(path==='/api/messages'){
      const q=url.searchParams
      if(q.get('peer')!=='boris')return json({messages:[],sessionStarts:[],hasOlder:false})
      historyRequests.push(url.search)
      const list=q.get('limit')==='40'?scoped.slice(-40):scoped
      return json({messages:list,cutoff,sessionStarts:[cutoff],hasOlder:true})
    }
    const api=gate?'/api/gate-push/':'/api/push/'
    if(!path.startsWith(api))return json(rows[path]||{})
    const body=opts.body?JSON.parse(opts.body):null
    const call={path,body,keepalive:opts.keepalive,headers:opts.headers}
    calls.push(call)
    if(path===api+(gate?'key':'device'))return json({...settings,serverMs:settings.serverMs+Math.floor(performance.now()-fixtureStart)})
    if(path===api+'view'){
      views.push(call)
      if(window.loseBeat){window.loseBeat=false;throw new TypeError('network')}
      if(body.viewEpoch!==settings.viewEpoch||body.subscriptionId!==settings.subscriptionId)return json({},409)
      return new Response(null,{status:204})
    }
    if(path===api+'mute'){
      if(window.holdMute){
        window.holdMute=false
        const ok=await new Promise(resolve=>window.finishMute=resolve)
        delete window.finishMute
        if(!ok)return json({},503)
      }
      if(body.subscriptionId!==settings.subscriptionId)return json({},409)
      settings.muted=body.muted?[body.peer]:[]
      settings.subscriptionId=crypto.randomUUID().replaceAll('-','')
      return json({ok:true})
    }
    if(path===api+'resolve')return json({peer:'boris',id:({a:30,b:42,c:1,d:4,e:38,f:42})[body.route[0]]})
    return json(rows[path]||{})
  }
}

const [pkg,pw,engine,out]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
const body=readFileSync(resolve(pkg,'src/client.html'),'utf8'),url='https://chat.invalid/'
const endpoint='https://device.invalid/test',endpointHash=createHash('sha256').update(endpoint).digest('hex'),family='d'.repeat(32)
if(out)mkdirSync(out,{recursive:true,mode:0o700})
try{
  for(const gate of [true,false])for(const phone of [true,false]){
    const viewport=phone?{width:375,height:812}:{width:1510,height:799}
    const p=await browser.newPage({viewport,locale:'ru-RU',isMobile:phone,hasTouch:phone,
      serviceWorkers:'block',deviceScaleFactor:phone?2:1,colorScheme:phone?'dark':'light'})
    const errors=[]
    p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
    p.setDefaultTimeout(5500)
    await p.addInitScript(fixture,{gate,family,endpoint,endpointHash})
    await p.route(/^https?:/,r=>r.request().url()===url?r.fulfill({body,contentType:'text/html'}):r.abort())
    const shot=async suffix=>{if(out&&gate)await p.screenshot({path:resolve(out,'push-'+engine+'-'+viewport.width+'-'+suffix+'.png')})}
    await p.goto(url+(phone?'#reply='+'b'.repeat(32):''))
    if(!phone)await p.click('.peer[data-peer=boris]')
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='boris'&&state.previews.size===7)
    if(phone){
      await p.waitForSelector('.msg.push-target[data-row="42"]')
      // openWindow may also deliver the click after the fragment was consumed.
      assert(await p.evaluate(()=>notify('b')))
      await p.waitForFunction(()=>!gatePendingReply())
      assert.equal(await p.evaluate(()=>calls.filter(c=>c.path.endsWith('/resolve')).length),1)
    }
    assert(await p.evaluate(()=>!!window.finishTurns&&state.historyLoading.boris&&chatLog.querySelectorAll('.msg').length===40))
    assert.equal(await p.evaluate(()=>location.hash),'')
    await p.evaluate(()=>window.finishTurns())
    await p.waitForFunction(()=>!state.historyLoading.boris)
    if(await p.isVisible('#latest'))await p.click('#latest')
    const box=p.locator('#peerNotifications')
    const closeMenu=async()=>{
      await p.click('#peerPushDone')
      await p.waitForFunction(()=>!goingBack&&!screens[level].dialog)
    }
    const menu=async()=>{
      await p.click('#chatPeer')
      await p.waitForSelector('#peerNotifications:enabled')
    }
    await menu()
    assert(await box.isChecked())
    await shot('on')
    const switchY=(await box.boundingBox()).y
    await p.evaluate(()=>window.holdMute=true)
    await box.click()
    await p.waitForFunction(()=>!!window.finishMute)
    assert(!await box.isChecked())
    assert(await box.isDisabled())
    assert(Math.abs((await box.boundingBox()).y-switchY)<1)
    await closeMenu()
    await p.evaluate(()=>selectPeer('linus'))
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='linus')
    await menu()
    assert(await box.isChecked())
    assert.doesNotMatch(await p.innerText('#peerPushStatus'),/Сохраняем/)
    await closeMenu()
    await p.evaluate(()=>selectPeer('boris'))
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='boris')
    await p.click('#chatPeer')
    await p.waitForFunction(()=>!deviceReading)
    assert(!await box.isChecked())
    assert(await box.isDisabled())
    const priorCalls=await p.evaluate(()=>{window.finishMute(false);return calls.length})
    await p.waitForSelector('#peerNotifications:enabled')
    assert(await p.evaluate(n=>calls.slice(n).some(c=>/\/(device|key)$/.test(c.path)),priorCalls))
    assert(await box.isChecked())
    assert.match(await p.innerText('#peerPushStatus'),/не подтверждено/)
    assert(Math.abs((await box.boundingBox()).y-switchY)<1)
    await box.click()
    await p.waitForFunction(()=>settingsTest.muted.length===1&&!$('peerNotifications').disabled)
    assert(!await box.isChecked())
    await shot('off')
    await closeMenu()
    await menu()
    assert(!await box.isChecked())
    await box.click()
    await p.waitForFunction(()=>settingsTest.muted.length===0&&!$('peerNotifications').disabled)
    await closeMenu()
    await p.fill('#input','Черновик')
    await p.evaluate(()=>{$('input').setSelectionRange(2,5);chatLog.scrollTop=220})
    const cursor=()=>p.evaluate(()=>[$('input').value,$('input').selectionStart,$('input').selectionEnd])
    await p.waitForTimeout(200)
    const top=await p.evaluate(()=>chatLog.scrollTop)
    const before=await p.evaluate(()=>{const n=views.length;window.loseBeat=true;beat();return n})
    await p.waitForFunction(n=>views.length>n&&!window.loseBeat,before)
    await p.evaluate(()=>beat())
    await p.waitForFunction(n=>views.length===n+2&&views.at(-1).body.peer==='boris',before)
    const online=await p.evaluate(()=>{const n=views.length;dispatchEvent(new Event('online'));return n})
    await p.waitForFunction(n=>views.length>n&&views.at(-1).body.peer==='boris',online)
    assert.equal(await p.evaluate(()=>chatLog.scrollTop),top)
    assert.deepEqual(await cursor(),['Черновик',2,5])
    const target=async(which,id)=>{
      await p.evaluate(which=>notify(which),which)
      const row=p.locator('.msg.push-target[data-row="'+id+'"]')
      await row.waitFor()
      assert(await row.evaluate(el=>{
        const r=el.getBoundingClientRect()
        return r.top>=$('chatHeader').getBoundingClientRect().bottom&&r.bottom<=$('composerWrap').getBoundingClientRect().top
      }))
      assert.deepEqual(await cursor(),['Черновик',2,5])
    }
    await target('a',30)
    await shot('target')
    await target('f',42)
    const olderBefore=await p.evaluate(()=>state.olderBefore.boris)
    assert.equal(await p.locator('.msg[data-row="4"]').count(),0)
    await target('d',4)
    assert.equal(await p.evaluate(()=>state.olderBefore.boris),olderBefore)
    const current=await p.evaluate(()=>{notify('c');return chatLog.scrollTop})
    await p.waitForTimeout(200)
    assert.equal(await p.evaluate(()=>chatLog.scrollTop),current)
    assert(!await p.evaluate(()=>!!state.showAll.boris))
    assert(await p.evaluate(()=>historyRequests.every(q=>new URLSearchParams(q).get('scope')==='sessions'&&
      !new URLSearchParams(q).has('before'))&&!chatLog.querySelector('.push-target')))
    await p.evaluate(()=>{settingsTest.viewEpoch='f'.repeat(32);beat()})
    await p.waitForFunction(()=>views.at(-1)?.body.viewEpoch===settingsTest.viewEpoch)
    await p.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))})
    assert(await p.evaluate(()=>views.at(-1)?.body.peer===''&&views.at(-1).keepalive))
    await p.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))})
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='boris')
    assert(await p.evaluate(()=>views.every(({body},i)=>/^[0-9a-f]{32}$/.test(body.tab)&&body.tab===views[0].body.tab&&
      Number.isSafeInteger(body.seq)&&(!i||body.seq>views[i-1].body.seq)&&Math.abs(body.at-settingsTest.serverMs)<60000)))
    if(gate){
      assert(await p.evaluate(f=>views.every(v=>v.headers['X-Owner']==='1'&&v.headers['X-Session-Family']===f),family))
      await p.evaluate(()=>{document.body.inert=true;dispatchEvent(new Event('gate-suspend'))})
      assert(await p.evaluate(f=>drops.at(-1)?.body.peer===''&&drops.at(-1)?.family===f,family))
      const n=await p.evaluate(()=>{const count=views.length;beat();dispatchEvent(new Event('online'));return count})
      await p.waitForTimeout(100)
      assert.equal(await p.evaluate(()=>views.length),n)
      await p.evaluate(()=>{document.body.inert=false;dispatchEvent(new Event('gate-resume'))})
      await p.waitForFunction(n=>views.length>n,n)
    }
    await p.evaluate(()=>selectPeer('linus'))
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='linus')
    assert.equal(await p.evaluate(()=>views.at(-2)?.body.peer),'')
    await p.fill('#input','Other draft')
    const n=await p.evaluate(gate=>{
      if(gate){document.body.inert=true;dispatchEvent(new Event('gate-suspend'))}
      return calls.filter(c=>c.path.endsWith('/resolve')).length
    },gate)
    assert(await p.evaluate(()=>notify('e')))
    if(gate){
      assert.deepEqual(await p.evaluate(()=>[state.selected,calls.filter(c=>c.path.endsWith('/resolve')).length]),['linus',n])
      await p.evaluate(()=>{document.body.inert=false;dispatchEvent(new Event('gate-resume'))})
    }
    await p.waitForSelector('.msg.push-target[data-row="38"]')
    assert.deepEqual(await cursor(),['Черновик',2,5])
    await p.evaluate(()=>selectPeer('linus'))
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='linus')
    // Losing the ACK must not undo a subsequent manual choice or consume again.
    assert(await p.evaluate(()=>notify('e')))
    await p.waitForFunction(()=>!gatePendingReply())
    assert.deepEqual(await p.evaluate(()=>[state.selected,$('input').value,calls.filter(c=>c.path.endsWith('/resolve')).length]),
      ['linus','Other draft',n+1])
    await p.evaluate(()=>{window.fakeEndpoint='https://device.invalid/other';beat()})
    await p.waitForFunction(()=>views.at(-1)?.body.peer==='')
    await p.click('#chatPeer')
    await p.waitForFunction(()=>!deviceReading)
    assert(await box.isDisabled())
    assert.deepEqual(errors,[])
    console.log(engine,gate?'Gate':'Direct',viewport.width,'PASS')
    await p.close()
  }
}finally{await browser.close()}
