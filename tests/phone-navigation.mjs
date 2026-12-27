// node tests/phone-navigation.mjs <package> <playwright-core directory> wk|chrome
// Simulated standalone / Safari. Synthetic touch sequences + real same-document
// traversals, including an OS Back racing the drag. No Gate, live peers or keys.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture(mode){
  Object.defineProperty(navigator,'standalone',{value:mode==='ios'})
  if(mode==='ipad'){
    Object.defineProperty(navigator,'platform',{value:'MacIntel'})
    Object.defineProperty(navigator,'maxTouchPoints',{value:5})
  }
  if(mode!=='tab'&&mode!=='ios'){
    const media=window.matchMedia.bind(window)
    window.matchMedia=q=>media(q==='(display-mode: standalone)'?'all':q)
  }
  window.pops=[]
  addEventListener('popstate',e=>pops.push(e.state?.level))
  window.gateReady=window.gateContinuity=true
  const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
  const peers=Array.from({length:30},(_,i)=>({personality:'agent'+i,intelligence:'artificial',runtimes:[]}))
  const messages=Array.from({length:32},(_,i)=>({
    peer:'agent2',dir:'in',id:i+1,ts:new Date(i*60000).toISOString(),text:'Message '+i
  }))
  const rows={
    '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1',gatePush:true},
    '/api/gate-push/resolve':{peer:'agent2'},
    '/api/fleet/snapshot':{peers},
    '/api/messages':{messages,sessionStarts:[],hasOlder:false},
    '/api/turns':{turns:[],hasOlder:false}
  }
  window.EventSource=class extends EventTarget {close(){}}
  window.fetch=async (url,init)=>{
    const path=new URL(url,location.href).pathname
    if(path==='/api/gate-push/resolve'&&JSON.parse(init.body).route[0]==='d')return new Response('{"peer":"agent1"}')
    return new Response(JSON.stringify(rows[path]||{}))
  }
  window.touch=(type,x,y=330,selector='#log',two=false,cancelable=true)=>{
    const t={identifier:1,clientX:x,clientY:y}
    const e=new Event(type,{bubbles:true,cancelable})
    const touches=two?[t,{...t,identifier:2}]:[t]
    Object.assign(e,{touches:type==='touchend'?[]:touches,changedTouches:[t]})
    document.querySelector(selector).dispatchEvent(e)
    return e.defaultPrevented
  }
}

async function pushedEdge(p,list,installed){
  const down=()=>p.evaluate(()=>touch('touchstart',6))
  const end=()=>p.evaluate(()=>{touch('touchmove',135);touch('touchend',215)})
  assert.equal(await down(),installed)
  await p.evaluate(()=>touch('touchcancel',6))
  if(!installed)return
  for(const target of ['#input','#back','#sendBtn']){
    assert.equal(await p.evaluate(selector=>touch('touchstart',6,330,selector),target),false)
  }
  assert.equal(await p.evaluate(()=>touch('touchstart',17)),false)
  assert.equal(await p.evaluate(()=>touch('touchstart',6,330,'#log',false,false)),false)
  for(const stop of ['vertical','more','short','cancel','lock','page']){
    assert.equal(await down(),true)
    await p.evaluate(stop=>{
      if(stop==='vertical')touch('touchmove',12,380)
      if(stop==='more')touch('touchstart',10,330,'#log',true)
      if(stop==='cancel')touch('touchcancel',6)
      if(stop==='lock')dispatchEvent(new Event('gate-suspend'))
      if(stop==='page')dispatchEvent(new Event('pagehide'))
      touch('touchmove',125)
      touch('touchend',stop==='short'?40:215)
      if(stop==='lock')dispatchEvent(new Event('gate-resume'))
      if(stop==='page')dispatchEvent(new Event('pageshow'))
    },stop)
    assert.deepEqual(await p.evaluate(()=>[level,goingBack,state.selected,pops]),[1,false,'agent2',[]])
  }
  assert.equal(await down(),true)
  await p.evaluate(()=>acceptReply('d'.repeat(32)))
  await p.waitForFunction(()=>state.selected==='agent1')
  await end() // a replacement cannot inherit the old drag
  assert.equal(await down(),true)
  await p.evaluate(()=>touch('touchmove',160))
  assert.deepEqual(await p.evaluate(()=>[$('chat').style.transform,$('peers').clientHeight]),['',0])
  await p.goBack()
  await end() // the OS already committed
  await list()
  assert.deepEqual(await p.evaluate(()=>pops),[0])
  // A real fragment creates its own slot, including after a previous
  // Back left a forward entry. No second push above that slot.
  const n=await p.evaluate(()=>history.length)
  for(const route of ['a','b']){
    await p.evaluate(c=>{location.hash='reply='+c.repeat(32)},route)
    await p.waitForFunction(()=>!location.hash&&history.state?.level===1&&state.selected==='agent2')
    assert.equal(await p.evaluate(()=>history.length),n)
    if(route==='b'){
      await p.evaluate(()=>{location.hash='reply='+'d'.repeat(32)})
      await p.waitForFunction(()=>!location.hash&&history.state?.level===1&&state.selected==='agent1')
    }
    assert.equal(await down(),true)
    await end()
    await list()
  }
  await p.evaluate(()=>{pops.length=0;acceptReply('b'.repeat(32))})
  await p.waitForFunction(()=>state.selected==='agent2'&&history.state.level===1)
}

async function gatedHistory(p,chat,list,draft){
  // Mirror Gate ordering: online restores layout before gate-resume;
  // locally the same restoration runs just AFTER gate-local.
  const lock=()=>p.evaluate(()=>{
    window.savedTop=$('log').scrollTop
    document.body.inert=true
    document.body.style.visibility='hidden'
    document.body.style.setProperty('display','none','important')
    document.activeElement?.blur()
    for(const d of document.querySelectorAll('dialog[open]'))d.close()
    dispatchEvent(new Event('gate-suspend'))
  })
  const unlock=mode=>p.evaluate(mode=>{
    if(mode==='other')window.gateVerifiedFamily='d'.repeat(32)
    window.gateLocal=window.gateSessions=mode==='local'
    if(gateLocal)dispatchEvent(new Event('gate-local'))
    document.body.style.removeProperty('display')
    document.body.style.visibility=''
    document.body.inert=false
    $('log').scrollTop=savedTop
    if(!gateLocal)dispatchEvent(new Event('gate-resume'))
  },mode)
  const resume=()=>p.evaluate(()=>{
    window.gateLocal=window.gateSessions=false
    dispatchEvent(new Event('gate-resume'))
  })
  const lockedBack=async()=>{
    await lock()
    await p.goBack()
    assert.deepEqual(await p.evaluate(()=>[history.state.level,state.selected,$('input').value,
      document.body.inert,$('peers').clientHeight,$('chat').clientHeight]),[0,'agent2','unsent',true,0,0])
  }
  for(const mode of ['online','local']){
    await chat()
    await draft()
    const count=await p.evaluate(()=>pops.length)
    await lockedBack()
    await unlock(mode)
    assert.deepEqual(await p.evaluate(()=>[history.state.level,state.selected]),[0,null],mode)
    await list()
    assert.equal(await p.evaluate(()=>pops.length),count+1)
    await chat()
    await draft()
    await resume()
    await draft()
    assert(await p.isVisible('#chat'))
    await p.goBack()
    await list()
  }
  await chat()
  await lockedBack()
  await p.goForward() // the last real position wins
  await unlock('online')
  assert.equal(await p.evaluate(()=>history.state.level),1)
  await draft()
  await p.evaluate(()=>present($('confirmControl')))
  await p.tap('#cancelControl')
  await p.waitForFunction(()=>history.state.level===1)
  await lock()
  await p.goForward()
  await unlock('online')
  assert.deepEqual(await p.evaluate(()=>[history.state.level,state.selected,!!document.querySelector('dialog[open]')]),
    [2,'agent2',false])
  await p.goBack()
  await draft()
  await lockedBack()
  await unlock('other')
  assert.equal(await p.evaluate(()=>state.selected),'agent2','ignore a stale restore across families')
  await p.evaluate(()=>{window.gateVerifiedFamily=receiptScope})
  await resume()
  assert.equal(await p.evaluate(()=>state.selected),'agent2','no late replay')
}

const [pkg,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
const body=readFileSync(resolve(pkg,'src/client.html'),'utf8')
const url='https://chat.invalid/'
try{
  for(const mode of ['ios','ipad','iphone','tab','app','reduced']){
    const fallback=mode==='app'||mode==='reduced'
    const p=await browser.newPage({viewport:{width:402,height:874},hasTouch:true,isMobile:true,
      userAgent:fallback?'Android':mode==='ipad'?'Macintosh':mode==='ios'?'Standalone':'iPhone',
      serviceWorkers:'block',reducedMotion:mode==='reduced'?'reduce':'no-preference'})
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    p.setDefaultTimeout(5000)
    await p.addInitScript(fixture,mode)
    await p.route('**/*',r=>{
      const path=r.request().url()
      if(path===url||path===url+'outside')return r.fulfill({body:path===url?body:'<p>Outside</p>',contentType:'text/html'})
      return r.abort()
    })
    await p.goto(url+'outside')
    await p.goto(url)
    const rootLength=await p.evaluate(()=>history.length)
    const chat=async()=>{
      await p.tap('.peer[data-peer="agent2"]')
      await p.waitForFunction(()=>state.selected==='agent2'&&state.historyLoaded.agent2&&level===1)
    }
    const start=(target='#log')=>p.evaluate(target=>{
      touch('touchstart',6,330,target)
      return touch('touchmove',131,330,target)
    },target)
    const end=(x=218,target='#log')=>p.evaluate(([x,target])=>touch('touchend',x,330,target),[x,target])
    const list=async()=>{
      await p.waitForFunction(()=>level===0&&state.selected===null)
      assert.equal(p.url(),url)
      assert(await p.isVisible('#peers'))
      assert(!await p.isVisible('#chat'))
      assert(await p.evaluate(()=>!$('sidebar').inert&&!$('chat').style.transform))
    }
    await chat()
    assert.equal(await p.evaluate(()=>history.length),rootLength+1)
    if(mode==='ios'){
      await p.evaluate(()=>{
        for(const style of document.querySelectorAll('style'))
          style.textContent=style.textContent.replace(/env\(safe-area-inset-bottom[^)]*\)/g,'34px')
      })
      await p.waitForFunction(()=>parseFloat($('chat').style.getPropertyValue('--comp-h'))===$('composerWrap').offsetHeight&&
        Math.abs($('log').scrollHeight-$('log').clientHeight-$('log').scrollTop)<2)
      const geometry=()=>p.evaluate(()=>[$('input').getBoundingClientRect().y,$('log').scrollTop])
      const idle=await geometry()
      await p.tap('#input')
      await p.waitForTimeout(140)
      assert.deepEqual(await geometry(),idle,'First focus cannot move the composer or transcript before a resize')
      // No resize: still protect the hardware keyboard strip once settled.
      await p.waitForFunction(()=>parseFloat(getComputedStyle($('composerWrap')).paddingBottom)>=58)
      await p.evaluate(()=>$('input').blur())
      await p.tap('#input')
      const reserved=await p.evaluate(()=>{
        window.dispatchEvent(new Event('pagehide'))
        $('input').blur()
        window.dispatchEvent(new Event('pageshow'))
        return parseFloat(getComputedStyle($('composerWrap')).paddingBottom)
      })
      assert(reserved>=58,'OS resume must protect the accessory even with no focus and no resize')
    }
    await p.fill('#input','unsent')
    const before=await p.evaluate(()=>{
      $('input').setSelectionRange(1,4)
      $('log').scrollTop=112
      return [state.selected,history.state.level,history.length,$('log').scrollTop,document.activeElement.id]
    })
    assert(before[3]>100&&before[4]==='input')
    const draft=async()=>{
      assert.deepEqual(await p.evaluate(()=>[$('input').value,$('input').selectionStart,$('input').selectionEnd,
        $('log').scrollTop]),['unsent',1,4,before[3]])
    }
    const stillHere=async()=>{
      await p.waitForFunction(()=>!$('chat').style.transform)
      assert(!await p.isVisible('#peers'))
      assert.equal(await p.inputValue('#input'),'unsent')
      assert.deepEqual(await p.evaluate(()=>[state.selected,history.state.level,history.length,$('log').scrollTop,document.activeElement.id]),before)
    }
    if(!fallback){
      // The OS may move the entire web view and still cancel after a long
      // drag. Neither an extra directory mid-drag nor a local commit is OK.
      const drag=await p.evaluate(()=>{
        const down=touch('touchstart',6),move=touch('touchmove',117)
        return {down,move,x:$('chat').getBoundingClientRect().x,list:!!$('peers').clientHeight,
          preview:!!document.querySelector('main.edge-back'),inert:$('sidebar').inert}
      })
      const up=await end(117)
      await p.waitForTimeout(300) // outlast the fallback's settling animation
      const after=await p.evaluate(()=>({level,peer:state.selected,pops}))
      console.log(engine,mode,{drag,up,after})
      assert.deepEqual(drag,{down:false,move:false,x:0,list:false,preview:false,inert:false})
      assert.equal(up,false)
      assert.deepEqual(after,{level:1,peer:'agent2',pops:[]})
      await stillHere()
      await draft()
      const top=await p.evaluate(()=>screens[0].list)
      assert(top>0)
      // Native traversal before and after touchend, with a real outside entry.
      assert.equal(await start(),false)
      await p.goBack()
      assert.equal(await end(),false)
      await list()
      assert.equal(await p.evaluate(()=>$('peers').scrollTop),top)
      await chat()
      await draft()
      assert.equal(await start(),false)
      assert.equal(await end(),false)
      await p.goBack()
      await list()
      assert.deepEqual(await p.evaluate(()=>[history.length,history.state.spare,pops]),[rootLength+1,false,[0,0]])
      await chat()
      await draft()
      await p.tap('#back')
      await list()
      await p.tap('#settingsOpen')
      await p.tap('#healthBtn')
      assert.equal(await start('#healthDialog'),false)
      assert.equal(await end(218,'#healthDialog'),false)
      await p.goBack()
      await p.waitForFunction(()=>level===1&&!$('healthDialog').open)
      assert(await p.isVisible('#settings'))
      await p.goBack()
      await list()
      assert.deepEqual(await p.evaluate(()=>pops),[0,0,0,1,0])
      if(mode==='ios')await gatedHistory(p,chat,list,draft)
      // Cold push and an already open chat both return to the directory.
      await p.goto(url+'outside')
      await p.goto(url+'#reply='+'b'.repeat(32))
      await p.waitForFunction(()=>state.selected==='agent2'&&history.state.level===1)
      await pushedEdge(p,list,mode!=='tab')
      await p.goBack()
      await list()
      await p.tap('.peer[data-peer="agent1"]')
      await p.evaluate(()=>acceptReply('c'.repeat(32)))
      await p.waitForFunction(()=>state.selected==='agent2'&&history.state.level===1)
      assert.equal(await p.evaluate(()=>touch('touchstart',6)),false,'Push into a manual chat stays native')
      await p.goBack()
      await list()
      assert.deepEqual(await p.evaluate(()=>pops),[0,0])
      assert.deepEqual(errors,[])
      await p.close()
      continue
    }
    const claimed=await start()
    const dx=await p.evaluate(()=>$('chat').getBoundingClientRect().x)
    console.log(engine,mode,{claimed,dx})
    if(mode==='app'){
      assert.equal(dx,125)
      assert(await p.isVisible('#peers'))
      assert(await p.evaluate(()=>$('sidebar').inert&&screens[0].list>0&&$('peers').scrollTop===screens[0].list&&
        document.elementFromPoint(30,240).closest('#sidebar')===null))
      assert.equal(await p.evaluate(()=>{touch('touchmove',43);return $('chat').getBoundingClientRect().x}),37)
      await end(43)
      await stillHere()
      for(const test of ['away','vertical','pinch','uncancelable','cancel','zoom','suspend','photo','input']){
        const pass=await p.evaluate(test=>{
          const target=test==='photo'?'#viewerPhoto':test==='input'?'#input':'#log'
          const scale=value=>Object.defineProperty(visualViewport,'scale',{value,configurable:true})
          if(test==='zoom')scale(2)
          touch('touchstart',test==='away'?67:6,330,target)
          if(test==='vertical')touch('touchmove',12,375)
          if(['pinch','cancel','suspend'].includes(test)){
            touch('touchmove',105)
            if(test==='pinch')touch('touchstart',105,330,target,true)
            if(test==='cancel')touch('touchcancel',105)
            if(test==='suspend')window.dispatchEvent(new Event('gate-suspend'))
          }
          const captured=touch('touchmove',210,330,target,false,test!=='uncancelable')
          touch('touchend',210,330,target)
          if(test==='zoom')scale(1)
          if(test==='suspend')window.dispatchEvent(new Event('gate-resume'))
          return !captured&&!$('chat').style.transform
        },test)
        assert(pass,test)
        await stillHere()
      }
      // Lock wins even if the finger already committed the gesture.
      await p.evaluate(()=>{
        touch('touchstart',6)
        touch('touchmove',200)
        touch('touchend',200)
        document.body.inert=true
        window.dispatchEvent(new Event('gate-suspend'))
        document.body.inert=false
        window.dispatchEvent(new Event('gate-resume'))
      })
      await stillHere()
      await start()
    }else{
      assert.equal(dx,0)
      assert(!await p.isVisible('#peers'))
    }
    assert.equal(claimed,true)
    await end()
    await list()
    // A local swipe leaves an expendable list slot; a second entry
    // reuses it. Additional native traversal must not reach /outside.
    await chat()
    assert.equal(await p.inputValue('#input'),'unsent')
    assert.equal(await p.evaluate(()=>history.length),before[2])
    await start()
    await end()
    await list()
    assert(await p.evaluate(()=>history.state.spare))
    await p.evaluate(()=>history.back())
    await p.waitForFunction(()=>history.state?.level===0&&!history.state.spare)
    await list()
    await chat()
    await p.evaluate(()=>{
      touch('touchstart',6)
      touch('touchmove',126)
      touch('touchend',173)
      history.back()
    })
    await list()
    await chat()
    await p.evaluate(()=>present($('viewer')))
    assert.equal(await start('#viewerPhoto'),false)
    await end(218,'#viewerPhoto')
    assert(await p.isVisible('#viewer'))
    await p.evaluate(()=>$('viewer').close())
    await p.waitForFunction(()=>level===1)
    await p.tap('#back')
    await list()
    await p.tap('#settingsOpen')
    await p.tap('#healthBtn')
    await start('#healthDialog')
    await end(218,'#healthDialog')
    await p.waitForFunction(()=>level===1&&!$('healthDialog').open)
    assert(await p.isVisible('#settings'))
    await start('#settings')
    await end(218,'#settings')
    await list()
    assert(!await p.isVisible('#settings'))
    if(mode==='app'&&engine==='chrome'){
      await chat()
      const cdp=await p.context().newCDPSession(p)
      const send=(type,x)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:x?[{x,y:330}]:[]})
      await send('touchStart',6)
      for(const x of [34,78,146])await send('touchMove',x)
      await p.waitForFunction(()=>$('chat').getBoundingClientRect().x>130)
      await send('touchEnd')
      await list()
      await cdp.detach()
    }
    assert.deepEqual(errors,[])
    await p.close()
  }
}finally{await browser.close()}
