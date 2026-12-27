// node tests/work-blocks.mjs <package> <playwright-core> wk|chrome
// Synthetic stream, real client and Back. Simulate the keyboard by
// changing visualViewport; this does not emulate a native swipe.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
const [root,pw,engine]=process.argv.slice(2)
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})

function fixture(){
  const base=Date.now()-20*60_000
  const peers=['blue','red','green','gray'].map(personality=>({personality,intelligence:'artificial',
    last_active_ms:Date.now(),runtimes:[{runtime:'codex',status:'live',activity:'unknown'}]}))
  const messages=Array.from({length:24},(_,i)=>({peer:'blue',dir:'out',id:i+1,ts:new Date(base-1000+i).toISOString(),text:'Previous '+i}))
  const rows={
    '/api/meta':{owner:'demo',accessProfile:'console-v1'},
    '/api/fleet/snapshot':{peers},
    '/api/messages':{messages,hasOlder:false,sessionStarts:[]},
    '/api/turns':{turns:[],hasOlder:false}
  }
  window.EventSource=class extends EventTarget{close(){}}
  window.fetch=async u=>new Response(JSON.stringify(rows[new URL(u,location.href).pathname]||{}))
  window.busy=()=>summaryStream.dispatchEvent(new MessageEvent('summary',{data:JSON.stringify({
    peers:peers.slice(0,3).map(({personality:peer},i)=>({peer,runtime:'codex',busy:true,since:new Date(base).toISOString(),
      tool:i===0?'exec_command':undefined,label:'Unverified details'}))
  })}))
  let at=base
  window.emit=e=>handleActivity({peer:'blue',turnId:'blue:long',runtime:'codex',at:++at,ts:new Date(at).toISOString(),...e})
  window.setup=()=>{
    emit({kind:'turn-start'})
    for(let i=0;i<9;i++)emit({kind:'tool',tool:'Read',isError:true})
    emit({kind:'text',phase:'commentary',text:'Public update'})
    emit({kind:'tool',tool:'Shell',completed:true})
    appendLive({peer:'blue',id:25,ts:new Date(++at).toISOString(),text:'Next question',dir:'out'})
    emit({kind:'tool',tool:'permission',outcome:'pending'})
    for(let i=0;i<30;i++)emit({kind:'tool',tool:'Read',isError:true,input:'Row '+i})
    emit({kind:'tool',tool:'exec_command',callId:'exec'})
  }
}
try{
  for(const keyboard of [false,true]){
    const p=await browser.newPage({viewport:{width:375,height:812},hasTouch:true,isMobile:true,serviceWorkers:'block'})
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    await p.addInitScript(fixture)
    p.setDefaultTimeout(5000)
    await p.route('**/*',r=>r.request().url()==='https://work.invalid/'?r.fulfill({contentType:'text/html',body:html}):r.abort())
    await p.goto('https://work.invalid/')
    const peer=p.locator('#peers .peer[data-peer=blue]')
    await peer.waitFor()
    await p.evaluate(()=>busy())
    const working=async()=>{
      assert.deepEqual(await p.locator('#peers .working').allTextContents(),Array(3).fill('Работает'))
      assert.match(await peer.locator('.preview.act').innerText(),/Shell.*20 мин/s)
      assert.doesNotMatch(await peer.innerText(),/Unverified/)
    }
    await working()
    await peer.tap()
    await p.waitForFunction(()=>state.historyLoaded.blue)
    await p.fill('#input','Draft for blue')
    await p.evaluate(keyboard=>{
      $('input').setSelectionRange(2,7)
      if(keyboard){
        Object.defineProperty(visualViewport,'height',{value:435,configurable:true})
        visualViewport.dispatchEvent(new Event('resize'))
      }
      setup()
    },keyboard)
    const active=p.locator('.turn.live > .thead')
    await p.waitForFunction(()=>document.querySelector('.live .work-label')?.textContent==='Выполняю команду')
    await p.waitForTimeout(180)
    assert.deepEqual(await p.locator('.turn .work-label').allTextContents(),['9 действий','1 действие','Выполняю команду'])
    const clipped=()=>p.locator('.turn .thead,.turn .work-label').evaluateAll(nodes=>
      nodes.filter(n=>n.scrollWidth>n.clientWidth).map(n=>n.innerText))
    assert.deepEqual(await clipped(),[])
    assert.equal(await p.locator('.turn.live,.turn .pulse').count(),2)
    assert.equal(await p.locator('.turn.collapsed .tcard,.turn .stats').count(),0)
    assert.equal(await p.locator('.tcomment').innerText(),'Public update')
    assert.match(await p.locator('.tcard').innerText(),/подтверждения/)
    const height=(await active.boundingBox()).height
    await p.evaluate(()=>emit({kind:'tool-result',callId:'exec',output:'OK'}))
    await p.waitForFunction(()=>document.querySelector('.live .work-label')?.textContent==='Работаю')
    await p.evaluate(()=>emit({kind:'tool',tool:'view_image',callId:'photo'}))
    await p.waitForFunction(()=>document.querySelector('.live .work-label')?.textContent.includes('изображение'))
    assert.equal((await active.boundingBox()).height,height)
    assert.deepEqual(await clipped(),[])
    await active.tap()
    const pos=await active.evaluate(el=>({
      top:el.getBoundingClientRect().top,low:$('chatHeader').getBoundingClientRect().bottom,
      end:el.parentElement.querySelectorAll('.tcard')[1].getBoundingClientRect().bottom,
      high:$('composerWrap').getBoundingClientRect().top,overflow:chatLog.scrollWidth-chatLog.clientWidth
    }))
    assert(pos.top>=pos.low-1&&pos.end<=pos.high&&pos.overflow<=1,JSON.stringify(pos))
    assert.equal(await p.locator('.turn.live .tcard').count(),32)
    await p.evaluate(()=>{
      emit({kind:'tool-result',callId:'photo',output:'OK'})
      emit({kind:'text',text:'New reply',phase:'commentary'})
    })
    await p.waitForFunction(()=>document.querySelectorAll('.work-label').length===4)
    assert.equal(await p.locator('.turn.live.collapsed').count(),1)
    assert.equal(await p.locator('.turn:not(.live) .tlist .err').count(),30)
    await p.evaluate(()=>{
      emit({kind:'tool',tool:'Read',completed:true})
      emit({kind:'text',phase:'final_answer',text:'Public final'})
      emit({kind:'turn-end',durationMs:1213000,tokens:5000})
    })
    await p.waitForFunction(()=>!document.querySelector('.turn.live'))
    assert.deepEqual(await p.locator('.tcomment').allTextContents(),['Public update','New reply','Public final'])
    assert.equal(await p.locator('.turn .err').count(),30)
    assert.equal(await p.locator('.stats').count(),0)
    await p.locator('.turn > .thead').last().tap()
    assert.match(await p.locator('.turn .stats').innerText(),/токен/)
    assert.deepEqual(await p.locator('#input').evaluate(i=>[i.value,i.selectionStart,i.selectionEnd]),['Draft for blue',2,7])
    await p.goBack()
    await peer.waitFor()
    await working()
    await peer.tap()
    await p.locator('.turn-answer').waitFor()
    assert.equal(await p.locator('.turn .err').count(),30)
    assert.equal(await p.locator('.turn-answer').count(),1)
    await p.evaluate(()=>summaryStream.dispatchEvent(new Event('error')))
    assert.equal(await p.locator('#peers .working').count(),0)
    assert.deepEqual(errors,[])
    console.log('PASS',engine,{keyboard,pos})
    await p.close()
  }
}finally{await browser.close()}
