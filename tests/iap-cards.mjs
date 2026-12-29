// node tests/iap-cards.mjs <package> <playwright-core dir> wk|chrome
// Synthetic old and live turns. No daemon, credentials or network.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function fixture(){
  window.gateReady=true
  const family=window.gateVerifiedFamily='a'.repeat(32)
  window.EventSource=class extends EventTarget{close(){}}
  const reply=data=>new Response(JSON.stringify(data))
  const long='Visible <img> '+('first line\nsecond line\n'.repeat(30))+'last line'
  const incoming={from:'alice',fromRuntime:'codex',body:long}
  const sent={tool:'IAP',outbound:true,label:'charlie · codex'}
  const steps=[
    {...sent,input:'[Restricted]',outcome:'accepted',messageId:'2'.repeat(32),detailId:'3'.repeat(32)},
    {kind:'inbound',...incoming},
    {...sent,input:long,outcome:'failed',isError:true},
    ...Array.from({length:24},()=>({tool:'Read',outcome:'unknown'})),
    {kind:'text',text:'Public update',phase:'commentary'},
    {kind:'inbound',...incoming,body:'[Restricted]',messageId:'4'.repeat(32)},
    {kind:'inbound',...incoming,fromIntelligence:'natural',body:'Peer <img> message',messageId:'6'.repeat(32)},
    {kind:'inbound',from:'demo',fromRuntime:'telegram',body:'Owner text',messageId:'7'.repeat(32)},
    {...sent,label:'demo · telegram',input:'Owner reply',outcome:'accepted',messageId:'8'.repeat(32)},
    {...sent,input:'Peer reply',outcome:'queued',messageId:'9'.repeat(32)},
    {kind:'inbound',...incoming,messageId:'a'.repeat(32)}
  ]
  const inbound={...incoming,body:'[Restricted]',messageId:'1'.repeat(32)}
  const old={peer:'blue',id:'blue:old',startedAt:10,afterId:0,inbound,steps}
  const rows={
    '/api/meta':{owner:'demo',accessProfile:'gate-v1',sessionFamily:family,toolDetails:1},
    '/api/detail-mode':{enabled:true,revision:'7'.repeat(32)},
    '/api/fleet/snapshot':{peers:[{personality:'blue',intelligence:'artificial',runtimes:[]}]},
    '/api/turns':{turns:[old],hasOlder:false},
    '/api/messages':{messages:[],hasOlder:false,sessionStarts:[]}
  }
  window.calls=[]
  window.longBody=long
  window.stepCount=steps.length
  window.overlap=id=>{
    const t=turnById('blue','blue:'+id)
    mergeRestoredTurns('blue',[{...t,id:t.key}],null)
    renderLog(true)
  }
  window.emit=e=>handleActivity({...e,peer:'blue',turnId:'blue:live'})
  window.begin=()=>{
    emit({kind:'turn-start'})
    emit({...inbound,kind:'inbound'})
    for(const s of steps)emit({...s,kind:s.kind==='inbound'?'inbound-step':s.kind||'tool'})
  }
  window.fetch=async(url,opts)=>{
    const path=new URL(url,location.href).pathname
    if(path!=='/api/tool-detail')return reply(rows[path]||{})
    const q=JSON.parse(opts.body),id=q.detailId[0]
    calls.push(id)
    if(q.revision!=='7'.repeat(32)||q.peer!=='blue'||opts.headers['X-Session-Family']!==family||
       opts.headers['X-Action-View']!=='1')return new Response(null,{status:403})
    if(id==='a'||window.missing)return new Response(null,{status:404})
    if(window.hold)await new Promise(resolve=>window.release=resolve)
    const input=id==='3'?JSON.stringify({arguments:{personality:'charlie',message:'Signed 2 '+long}}):'Signed '+id+' '+long
    return reply({...q,tool:'IAP',input})
  }
}

const [pkg,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
const body=readFileSync(resolve(pkg,'src/client.html'),'utf8')
try{
  for(const mode of ['old','live']){
    const p=await browser.newPage({isMobile:true,hasTouch:true,serviceWorkers:'block',viewport:{width:390,height:812}})
    p.setDefaultTimeout(4500)
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    await p.addInitScript(fixture)
    const root='https://chat.invalid/'
    await p.route('**/*',r=>r.request().url()===root?r.fulfill({body,contentType:'text/html'}):r.abort())
    await p.goto(root)
    await p.tap('.peer[data-peer=blue]')
    await p.waitForFunction(()=>hasHistory('blue')&&usableDetail())
    if(mode==='live'){
      await p.evaluate(()=>begin())
      await p.waitForFunction(()=>!dirtyTurn)
    }
    const turn=p.locator('.turn[data-turn="blue:'+mode+'"]')
    const transcript=async()=>(await turn.allTextContents()).join('')
    const parent=turn.locator('.thead').first()
    await parent.waitFor()
    assert.equal(await parent.getAttribute('aria-expanded'),'false')
    assert(await turn.locator('.outbound.err').isVisible())
    assert(await turn.locator('.tcomment').filter({hasText:'Public update'}).isVisible())
    const cards=turn.locator('.inbound,.outbound')
    const button=i=>cards.nth(i).locator('button.iap-toggle')
    const calls=()=>p.evaluate(()=>window.calls)
    const text=await p.evaluate(()=>longBody)
    assert.equal(await cards.count(),10)
    assert.equal(await turn.locator('button.iap-toggle[aria-expanded=false]').count(),6)
    assert.equal(await turn.locator('.iap-slot,img').count(),0)
    const visible=['Peer <img> message','Owner text','Owner reply','Peer reply']
    assert.deepEqual(await turn.locator('.inbody').allTextContents(),visible)
    assert.equal(await turn.locator('.iap-owner').count(),1)
    assert.match(await cards.nth(6).innerText(),/demo → blue[\s\S]*telegram/)
    assert.match(await cards.nth(7).innerText(),/blue → demo · telegram · Отправил/)
    assert.match(await cards.nth(8).innerText(),/blue → charlie · codex · В очереди/)
    const owner=await cards.nth(6).boundingBox(),peer=await cards.nth(5).boundingBox()
    assert(owner.x>peer.x&&Math.abs(peer.x+peer.width-owner.x-owner.width)<1)
    assert(await cards.evaluateAll(nodes=>nodes.every(n=>!n.closest('.turn').querySelector('.thead'))))
    assert.deepEqual(await calls(),[])
    await parent.tap()
    assert.match(await button(0).innerText(),/alice → blue/)
    assert.match(await button(1).innerText(),/blue → charlie.*Отправил/)
    assert.match(await button(3).innerText(),/Ошибка отправки/)
    for(const i of [2,3]){
      await button(i).press('Enter')
      assert.equal(await button(i).getAttribute('aria-expanded'),'true')
      assert.equal(await cards.nth(i).locator('.inbody').textContent(),text)
      assert.equal(await cards.nth(i).locator('.inmore,.clamp,img').count(),0)
      await button(i).press('Space')
      assert.equal(await cards.nth(i).locator('.inbody').count(),0)
    }
    assert.deepEqual(await calls(),[])
    await button(1).evaluate(el=>el.scrollIntoView({block:'center'}))
    const y=async()=>(await button(1).boundingBox()).y
    const top=await y()
    await button(1).tap()
    const signed=cards.nth(1).locator('.iap-full')
    await signed.waitFor()
    assert.deepEqual(await calls(),['2'])
    assert(Math.abs(await y()-top)<=1)
    assert.equal(await signed.textContent(),'Signed 2 '+text)
    if(mode==='live'){
      await signed.evaluate(el=>{
        const sel=getSelection()
        sel.setBaseAndExtent(el.firstChild,0,el.firstChild,8)
        emit({kind:'tool',tool:'Read',outcome:'unknown'})
      })
      await p.waitForFunction(()=>turnById('blue','blue:live').steps.length===stepCount+1&&!dirtyTurn)
      assert.equal(await p.evaluate(()=>String(getSelection())),'Signed 2')
      assert(Math.abs(await y()-top)<=1)
    }
    await cards.nth(1).locator('.iap-details').click()
    await cards.nth(1).locator('.tbody [data-field=input]').waitFor()
    assert.equal((await transcript()).split('Signed 2').length,2)
    await button(1).tap()
    assert.equal(await turn.locator('.iap-slot,.iap-details,.iap-full').count(),0)
    assert.deepEqual(await calls(),['2','3'])
    await button(0).tap()
    await cards.first().locator('.iap-full').waitFor()
    await parent.tap()
    assert((await transcript()).includes('Signed 1'))
    assert.equal(await button(0).getAttribute('aria-expanded'),'true')
    assert.deepEqual(await calls(),['2','3','1'])
    await p.evaluate(()=>{const job=iapBodies.get('1'.repeat(32));job.expires=0;armIap(job)})
    assert(!(await transcript()).includes('Signed 1'))
    await parent.tap()
    assert.deepEqual(await calls(),['2','3','1'],'Expiring a message must not reopen it on paint')
    await cards.first().locator('.iap-read').tap()
    await cards.first().locator('.iap-full').waitFor()
    await button(1).tap()
    await signed.waitFor()
    assert.deepEqual(await calls(),['2','3','1','1','2'])
    await p.evaluate(()=>applyMode(null))
    assert(!(await transcript()).includes('Signed'))
    await p.evaluate(()=>applyMode({enabled:true,revision:'7'.repeat(32)}))
    await button(1).tap()
    await p.evaluate(()=>window.hold=true)
    await button(1).tap()
    await p.waitForFunction(()=>!!window.release)
    await button(1).tap()
    await p.evaluate(()=>release())
    await p.waitForFunction(()=>!iapRunning)
    assert(!(await transcript()).includes('Signed'))
    assert.deepEqual(await calls(),['2','3','1','1','2','2'])
    await p.evaluate(()=>window.hold=false)
    await button(1).tap()
    await signed.waitFor()
    await button(4).tap()
    const other=turn.locator('.iap-full').filter({hasText:'Signed 4'})
    await other.waitFor()
    await parent.tap()
    assert.equal(await turn.locator('.iap-full').count(),2)
    assert.equal(await other.textContent(),'Signed 4 '+text)
    await button(4).tap()
    assert.equal(await turn.locator('.iap-full').count(),1)
    await button(1).tap()
    assert.equal(await turn.locator('.iap-full').count(),0)
    assert.deepEqual(await calls(),['2','3','1','1','2','2','2','4'])
    if(mode==='live'){
      await cards.first().locator('.iap-read').tap()
      await cards.first().locator('.iap-full').waitFor()
      await p.evaluate(()=>emit({kind:'inbound',from:'delta',body:'[Restricted]',messageId:'5'.repeat(32)}))
      await button(0).filter({hasText:'delta'}).waitFor()
      assert.equal(await button(0).getAttribute('aria-expanded'),'false')
      assert.equal(await turn.locator('.iap-slot').count(),0)
      assert(!(await calls()).includes('5'),'A replacement must not inherit a previous read')
    }
    await button(1).tap()
    await signed.waitFor()
    await cards.nth(1).locator('.iap-details').click()
    await cards.nth(1).locator('.tbody [data-field=input]').waitFor()
    const requests=await calls()
    await signed.evaluate((el,mode)=>{
      getSelection().setBaseAndExtent(el.firstChild,0,el.firstChild,8)
      if(mode==='live')emit({kind:'turn-end',durationMs:1000})
      overlap(mode)
    },mode)
    assert.equal(await p.evaluate(()=>String(getSelection())),'Signed 2')
    assert.equal(await cards.count(),10)
    assert.equal(await button(1).getAttribute('aria-expanded'),'true')
    assert.equal(await cards.nth(1).locator('.iap-details').getAttribute('aria-expanded'),'true')
    assert.equal(await signed.textContent(),'Signed 2 '+text)
    assert.deepEqual(await turn.locator('.inbody:not(.iap-full)').allTextContents(),visible)
    assert.deepEqual(await calls(),requests,'No re-fetch on history overlap')
    await button(9).tap()
    await p.waitForFunction(()=>calls.at(-1)==='a'&&!iapRunning)
    assert.equal(await cards.nth(9).locator('.inbody').textContent(),text)
    assert.equal(await cards.nth(9).locator('img,.intrunc').count(),0)
    await p.evaluate(()=>window.missing=true)
    await button(4).tap()
    await p.waitForFunction(()=>calls.at(-1)==='4'&&!iapRunning)
    assert.equal(await cards.nth(4).locator('.intrunc').textContent(),'Сообщение недоступно.')
    assert.deepEqual(errors,[])
    console.log(engine,mode,'PASS IAP: per-card disclosure, anchor, receipt, expiry, revoke, late response')
    await p.close()
  }
}finally{await browser.close()}
