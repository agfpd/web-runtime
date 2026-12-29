// Synthetic test vectors. WebKit is real; keyboard geometry is injected, not iOS.
// node tests/phone-scenes.mjs <playwright-core> <loopback preview url> <artifact prefix> [webkit|chromium] [baseline]
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
const [,,pw,url,out,engine='webkit',mode='candidate']=process.argv
assert.equal(new URL(url).hostname,'127.0.0.1')
const strict=mode!=='baseline'
const browser=await (await import(resolve(pw,'index.mjs')))[engine].launch(engine==='chromium'?{executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'}:{})
const page=await browser.newPage({viewport:{width:402,height:874},deviceScaleFactor:3,isMobile:true,hasTouch:true,colorScheme:'dark'})
page.setDefaultTimeout(4000)
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
page.on('console',m=>{if(m.text().includes('Origin null is not allowed')) errors.push('manifest blocked')})
const settle=()=>page.waitForTimeout(220)
const q=s=>page.locator(s)
const select=async()=>{
  await q('[data-peer="example-0"]').click()
  await q('#log .msg').first().waitFor()
  await settle()
}
async function geometry(height,offsetTop,scale=1){
  await page.evaluate(v=>{
    for(const [k,value] of Object.entries(v)) Object.defineProperty(visualViewport,k,{value,configurable:true})
    visualViewport.dispatchEvent(new Event('resize'))
    visualViewport.dispatchEvent(new Event('scroll'))
  },{height,offsetTop,scale})
  await settle()
}
async function measure(label){
  const metrics=await page.evaluate(()=>{
    const rect=sel=>document.querySelector(sel).getBoundingClientRect()
    const v=visualViewport
    const button=rect('#cmdBtn'), right=rect('#sendBtn').width?rect('#sendBtn'):rect('#micBtn')
    const input=rect('#input'), log=document.querySelector('#log')
    return {area:v.height, pan:v.offsetTop, active:document.activeElement.id,
      font:getComputedStyle(document.querySelector('#input')).fontSize,
      input:[input.x,input.width], menu:button.width,
      x:[button.left,innerWidth-right.right],gap:v.height+v.offsetTop-rect('#island').bottom,
      widthExcess:document.documentElement.scrollWidth-innerWidth,
      chatExcess:log.scrollWidth-log.clientWidth, tail:Math.round(log.scrollHeight-log.clientHeight-log.scrollTop),
      available:rect('#composerWrap').top-rect('#chatHeader').bottom,
      header:rect('#peerPill').top-v.offsetTop,doc:[scrollX,scrollY]}
  })
  console.log(label,JSON.stringify(metrics))
  if(label!=='again') await page.screenshot({path:out+'-'+label+'.png',clip:{x:0,y:metrics.pan,width:402,height:metrics.area}})
  if(strict){
    assert.equal(metrics.widthExcess,0);assert.equal(metrics.chatExcess,0)
    assert.equal(metrics.font,'16px')
    assert.equal(metrics.menu,44)
    assert.equal(metrics.x[0],metrics.x[1])
    assert.ok(metrics.x.every(n=>n>=0) && metrics.gap>=0 && metrics.gap<=48 && metrics.available>80 && metrics.header>=0)
    assert.deepEqual(metrics.doc,[0,0])
    assert.ok(Math.abs(metrics.tail)<3)
    if(label==='open'||label==='again') assert.equal(metrics.active,'input')
  }
  return metrics.input
}
async function hitTargets(){
  await page.evaluate(()=>{
    const incoming=journalMessages().filter(m=>m.peer===selectedPeer&&m.dir==='in')
    const stamp=(n,text)=>Object.assign(incoming.at(-n),{text,runtime:'codex'})
    stamp(1,'Hi')
    stamp(2,'Read ['+'a linked title '.repeat(4)+'](https://example.invalid/) before tapping')
    stamp(3,'- one\n- two')
    renderLog()
  })
  for(const width of [320,402]){
    await page.setViewportSize({width,height:874})
    await settle()
    const head=q('#log .thead').last()
    assert.ok((await head.boundingBox()).height>=44)
    for(const row of (await q('#log .msg.in').all()).slice(-3)){
      await row.evaluate(el=>el.scrollIntoView({block:'center'}))
      await settle()
      const hit=await row.evaluate(el=>{
        const button=el.querySelector('.spk'), b=button.getBoundingClientRect()
        const icon=button.querySelector('svg').getBoundingClientRect()
        const free=[...el.querySelectorAll('a,.sourceToggle')].every(n=>
          [...n.getClientRects()].every(r=>r.right<=b.left||r.bottom<=b.top))
        const active=[b.left+1,b.right-1].every(x=>[b.top+1,b.bottom-1].every(y=>
          button.contains(document.elementFromPoint(x,y))))
        return {size:[b.width,b.height],icon:[icon.width,icon.height],free,active}
      })
      assert.deepEqual(hit,{size:[44,44],icon:[14,14],free:true,active:true})
    }
  }
}
try{
  console.log(engine,browser.version(),mode)
  await page.goto(url+'?inspect')
  await settle()
  const boundary=await page.evaluate(async()=>{
    const ok=[]
    for(const k of ['localStorage','sessionStorage','cookie','serviceWorker']) {
      try {void (k==='cookie'?document.cookie:k==='serviceWorker'?navigator.serviceWorker:window[k])}
      catch(e){if(e.name==='SecurityError')ok.push(k)}
    }
    const blocked=await new Promise(resolve=>{
      const x=new XMLHttpRequest()
      x.open('GET','/phone-check/forbidden');x.onerror=()=>resolve(true);x.onload=()=>resolve(false);x.send()
    })
    return {origin:self.origin,ok,blocked}
  })
  console.log('isolation',boundary)
  assert.equal(boundary.origin,'null');assert.equal(boundary.ok.length,4);assert.equal(boundary.blocked,true)
  if(strict){await select();await hitTargets()}
  await page.goto(url)
  await select()
  await page.evaluate(()=>{
    const style=document.querySelector('style')
    style.textContent=style.textContent.replace(/env\(safe-area-inset-(top|bottom)[^)]*\)/g,(_,s)=>s==='top'?'59px':'34px')
    const t=typeof peerTurns==='function'?peerTurns(selectedPeer)[0]:state.turns[state.selected][0]
    t.steps.unshift(...Array.from({length:5},(_,i)=>({kind:'inbound',from:'sample',fromRuntime:'codex',body:'Long example '+i+' '+('text for a mobile layout. '.repeat(30)),at:t.startedAt})))
    t.openBlocks=new Set(blocksForTurn(t).filter(b=>!b.outside).map(b=>b.ref))
    for(const s of t.steps.slice(0,5))s.open=true
    renderLog()
  })
  await settle()
  const idle=await measure('full')
  await q('#input').focus()
  if(strict)assert.deepEqual(await q('#input').evaluate(el=>{
    const r=el.getBoundingClientRect();return [r.x,r.width]
  }),idle)
  await q('#input').fill('Keep this draft')
  await geometry(488,120)
  const typing=await measure('open')
  if(strict)assert.deepEqual(typing,idle)
  await q('#input').blur()
  await geometry(874,0)
  await measure('closed')
  await q('#input').focus()
  await geometry(488,0)
  await measure('again')
  await geometry(300,85,1.5)
  assert.equal(await page.evaluate(()=>visualViewport.scale),1.5)
  await geometry(488,0)
  await page.evaluate(()=>{const log=document.querySelector('#log');log.scrollTop=log.scrollHeight*.25})
  await settle()
  const before=await q('#log').evaluate(log=>log.scrollTop)
  await geometry(874,0)
  await page.evaluate(()=>{window.dispatchEvent(new Event('online'))})
  await settle()
  const drift=await q('#log').evaluate(log=>log.scrollTop)-before
  console.log('read drift',drift)
  if(strict) assert.ok(Math.abs(drift)<=2)
  await q('#attachBtn').click()
  await page.waitForFunction(()=>document.querySelectorAll('#chips .chip').length===8&&!blockedBatch())
  await q('#back').click()
  await q('[data-peer="example-2"]').click()
  if(strict) assert.equal(await q('#input').inputValue(),'')
  await page.evaluate(()=>selectPeer('example-0'))
  if(strict) {assert.equal(await q('#input').inputValue(),'Keep this draft');assert.equal(await q('.chip').count(),8)}
  await page.waitForFunction(()=>!blockedBatch())
  await page.evaluate(()=>{sendCurrent();selectPeer('example-2')})
  await page.waitForTimeout(850)
  if(strict){
    assert.equal(await q('#input').inputValue(),'')
    await page.evaluate(()=>selectPeer('example-0'))
    await q('.edit-send').click()
    assert.equal(await q('#input').inputValue(),'Keep this draft');assert.equal(await q('.chip').count(),8)
    await page.evaluate(()=>{sendCurrent();document.querySelector('#input').value='new draft'})
    await page.waitForTimeout(850)
    assert.equal(await q('#input').inputValue(),'new draft')
    await q('.edit-send').click()
    assert.equal(await q('#input').inputValue(),'new draft')
    await q('#input').fill('')
    await q('.edit-send').click()
    assert.equal(await q('#input').inputValue(),'Keep this draft')
    await page.goto(url+'?error')
    await page.waitForFunction(()=>retryPending('snapshot'))
    await q('[data-peer="example-0"]').click()
    await page.waitForFunction(()=>retryPending('history'))
    await page.waitForFunction(()=>!historyFailed(selectedPeer)&&peerTurns(selectedPeer)?.length)
    await page.goto(url+'?slow')
    await q('[data-peer="example-0"]').click({timeout:17000})
    await page.waitForFunction(()=>retryPending('history'),null,{timeout:17000})
    await page.waitForFunction(()=>!historyFailed(selectedPeer)&&peerTurns(selectedPeer)?.length)
    console.log('draft, failure and stalled GET recovery OK')
    assert.deepEqual(errors,[])
  }
  const desk=await browser.newPage({viewport:{width:1280,height:800}})
  await desk.goto(url)
  await desk.locator('[data-peer="example-0"]').click()
  await desk.locator('#log .msg').first().waitFor()
  await desk.waitForTimeout(300)
  await desk.screenshot({path:out+'-desktop.png'})
  assert.equal(await desk.locator('#sidebar').evaluate(e=>e.offsetWidth),Math.round(1280*.26))
  await desk.close()
} finally {await browser.close()}
