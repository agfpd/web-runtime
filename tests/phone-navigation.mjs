// node tests/phone-navigation.mjs <package> <playwright-core directory> wk|chrome
// Simulated standalone / Safari. Synthetic touch sequences + real same-document
// traversals, including an OS Back racing the drag. No Gate, live peers or keys.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture(standalone){
  Object.defineProperty(navigator,'standalone',{value:standalone})
  window.gateReady=window.gateContinuity=true
  const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
  const peers=Array.from({length:30},(_,i)=>({personality:'agent'+i,intelligence:'artificial',runtimes:[]}))
  const messages=Array.from({length:32},(_,i)=>({
    peer:'agent2',dir:'in',id:i+1,ts:new Date(i*60000).toISOString(),text:'Message '+i
  }))
  const rows={
    '/api/meta':{owner:'demo',sessionFamily,accessProfile:'gate-v1'},
    '/api/fleet/snapshot':{peers},
    '/api/messages':{messages,sessionStarts:[],hasOlder:false},
    '/api/turns':{turns:[],hasOlder:false}
  }
  window.EventSource=class extends EventTarget {close(){}}
  window.fetch=async url=>new Response(JSON.stringify(rows[new URL(url,location.href).pathname]||{}))
  window.touch=(type,x,y=330,selector='#log',two=false,cancelable=true)=>{
    const t={identifier:1,clientX:x,clientY:y}
    const e=new Event(type,{bubbles:true,cancelable})
    const touches=two?[t,{...t,identifier:2}]:[t]
    Object.assign(e,{touches:type==='touchend'?[]:touches,changedTouches:[t]})
    document.querySelector(selector).dispatchEvent(e)
    return e.defaultPrevented
  }
}

const [pkg,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
const body=readFileSync(resolve(pkg,'src/client.html'),'utf8')
const url='https://chat.invalid/'
try{
  for(const mode of ['tab','app','reduced']){
    const p=await browser.newPage({viewport:{width:402,height:874},hasTouch:true,isMobile:true,
      serviceWorkers:'block',reducedMotion:mode==='reduced'?'reduce':'no-preference'})
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    p.setDefaultTimeout(5000)
    await p.addInitScript(fixture,mode!=='tab')
    await p.route('**/*',r=>{
      const path=r.request().url()
      if(path===url||path===url+'outside')return r.fulfill({body:path===url?body:'<p>Outside</p>',contentType:'text/html'})
      return r.abort()
    })
    await p.goto(url+'outside')
    await p.goto(url)
    const chat=async()=>{
      await p.tap('.peer[data-peer="agent2"]')
      await p.waitForFunction(()=>state.historyLoaded.agent2&&level===1)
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
    if(mode!=='tab'){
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
      $('log').scrollTop=112
      return [state.selected,history.state.level,history.length,$('log').scrollTop,document.activeElement.id]
    })
    assert(before[3]>100&&before[4]==='input')
    const stillHere=async()=>{
      await p.waitForFunction(()=>!$('chat').style.transform)
      assert(!await p.isVisible('#peers'))
      assert.equal(await p.inputValue('#input'),'unsent')
      assert.deepEqual(await p.evaluate(()=>[state.selected,history.state.level,history.length,$('log').scrollTop,document.activeElement.id]),before)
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
    assert.equal(claimed,mode!=='tab')
    await end()
    if(mode==='tab'){
      await stillHere()
      await p.evaluate(()=>history.back())
    }
    await list()
    if(mode!=='tab'){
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
    }
    assert.deepEqual(errors,[])
    await p.close()
  }
}finally{await browser.close()}
