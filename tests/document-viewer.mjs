// node tests/document-viewer.mjs <package root> <playwright-core directory> wk|chrome
// Synthetic Gate, intercepted requests and share sheet. No real device or session.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'

const [root,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQIHWNgYAAAAAMAAU9ICq8AAAAASUVORK5CYII=','base64')
const family='b'.repeat(32),txt='# Отчёт\n\n**Итог**\n\n<img src=x onerror=alert(1)>\n\n'+('Текст\n'.repeat(100))
const originals=[txt,'%PDF-1.5\nfixture','## Read me']
const files=['длинное-'.repeat(9)+'тест.txt','report.PDF','note.md'].map((name,index)=>({name,index,token:String(index).repeat(64)}))
const messages=Array.from({length:32},(_,i)=>({peer:'echo',dir:'in',id:i+1,ts:new Date(i*60000).toISOString(),text:'Row '+i}))
messages[31].files=files
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  const p=await browser.newPage({viewport:{width:320,height:690},isMobile:true,hasTouch:true,serviceWorkers:'block'})
  p.setDefaultTimeout(6000)
  const errors=[],requests=[],downloads=[]
  let pages='02',busy=true,slow=false,roots=0,resolves=0
  p.on('pageerror',e=>errors.push(e.message))
  p.on('popup',()=>errors.push('popup'))
  p.on('download',d=>downloads.push(d))
  await p.addInitScript(family=>{
    if(window.top!==window)return
    window.gateReady=window.gateContinuity=true
    window.gateVerifiedFamily=family
    window.EventSource=class extends EventTarget{close(){}}
    Object.defineProperty(window,'navigation',{value:undefined})
    Object.defineProperty(navigator,'standalone',{configurable:true,value:true})
    window.shares=[]
    Object.defineProperty(navigator,'canShare',{value:()=>true})
    Object.defineProperty(navigator,'share',{value:async({files:[file]})=>{
      const active=navigator.userActivation.isActive
      shares.push([active,file.name,file.type,await file.text()])
      if(shares.length===1)throw new DOMException('Cancelled','AbortError')
    }})
  },family)
  await p.route(/^https?:/,async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname
    const json=body=>route.fulfill({json:body})
    if(path==='/api/gate-push/resolve'){resolves++;return json({peer:'blue'})}
    if(req.method()!=='GET'||url.hostname!=='chat.invalid'){errors.push(path);return route.abort()}
    if(path==='/'){roots++;return route.fulfill({contentType:'text/html',body:html})}
    if(path==='/api/meta')return json({owner:'demo',accessProfile:'gate-v1',sessionFamily:family,ownerFeatures:{files:1},gatePush:true})
    if(path==='/api/fleet/snapshot')return json({peers:['echo','blue'].map(personality=>({personality,intelligence:'artificial',runtimes:[]}))})
    if(path==='/api/turns')return json({turns:[],hasOlder:false})
    if(path==='/api/messages')return json({messages:url.searchParams.get('peer')==='echo'?messages:[],hasOlder:false,sessionStarts:[]})
    // Exercise the compatibility path; pdf-scroll.mjs uses the real worker.
    if(path==='/pdf-display.js')return route.fulfill({status:404})
    if(path.startsWith('/api/owner-file/')){
      const [,,,peer,id,index,token]=path.split('/'),h=req.headers()
      if(peer!=='echo'||id!=='32'||files[index]?.token!==token||h['x-owner']!=='1'||h['x-session-family']!==family||
         req.isNavigationRequest()||url.search&&!/^\?(page=[12]|size=1)$/.test(url.search))errors.push('invalid request')
      if(url.search==='?size=1')return route.fulfill({body:'',headers:{
        'Content-Length':'0','X-File-Size':String(Buffer.byteLength(originals[index]))}})
      requests.push(index+url.search)
      if(slow)await wait(700)
      if(busy&&url.search){busy=false;return route.fulfill({status:429})}
      const body=url.search?png:Buffer.from(originals[index])
      return route.fulfill({body,headers:{'Content-Type':'application/octet-stream','Content-Length':String(body.length),
        'Content-Disposition':'attachment; filename="attachment.bin"',...url.search?{'X-Photo-Preview':'png','X-PDF-Pages':pages}:{}}})
    }
    if(path.startsWith('/api/file/'))errors.push('unbound download')
    return json({})
  })
  await p.goto('https://chat.invalid/')
  await p.tap('.peer[data-peer=echo]')
  const open=i=>p.tap('.bound-file[data-index="'+i+'"]')
  const closed=()=>p.waitForFunction(()=>!isDocumentOpen()&&!$('docViewer').open&&!goingBack&&level===1&&selectedPeer==='echo'&&
    !$('docName').textContent&&!$('docContent').childElementCount)
  await p.waitForSelector('.bound-file.document')
  await p.fill('#input','unsent')
  await p.evaluate(()=>{$('input').setSelectionRange(1,4);$('input').blur();jumpLatest()})
  await wait(350)
  const snapshot=()=>p.evaluate(()=>[selectedPeer,$('input').value,$('input').selectionStart,$('input').selectionEnd,
    $('log').scrollTop,history.state.level])
  const before=await snapshot()
  assert(before[4]>0)
  assert.deepEqual(requests,[])
  await open(0)
  await p.waitForSelector('#docContent strong')
  assert.equal(await p.locator('#docContent strong').innerText(),'Итог')
  assert.equal(await p.locator('#docContent img,#docViewer iframe,#docViewer object').count(),0)
  assert(await p.evaluate(()=>['docClose','docSave'].every(id=>$(id).offsetHeight===44)&&$('docScroll').scrollHeight>$('docScroll').clientHeight))
  await p.tap('#docSource')
  assert.equal(await p.textContent('#docContent'),txt)
  await p.evaluate(()=>{
    $('docScroll').scrollTop=500
    appendLive({id:33,peer:'echo',dir:'in',text:'New row',ts:new Date().toISOString()})
  })
  assert.deepEqual(await p.evaluate(()=>shares),[])
  await p.tap('#docSave')
  await p.waitForFunction(()=>shares.length===1)
  await p.tap('#docSave')
  await p.waitForFunction(()=>shares.length===2)
  assert.deepEqual(await p.evaluate(()=>shares),Array(2).fill([true,files[0].name,'text/plain',txt]))
  await p.tap('#docClose')
  await closed()
  assert.deepEqual(await snapshot(),before)
  await p.evaluate(()=>{window.traversals=0;addEventListener('popstate',()=>traversals++);history.forward()})
  await p.waitForFunction(()=>traversals===2)
  await closed()
  assert.deepEqual(requests,['0'])
  await open(1)
  await p.waitForSelector('#docRetry')
  assert.equal(await p.locator('#docContent img').count(),0)
  pages='2'
  await p.tap('#docRetry')
  await p.waitForSelector('#docContent [data-page="2"] img')
  assert.equal(await p.locator('#docContent img').count(),2)
  assert.equal(await p.locator('#docZoom,#docNext,#docPrev').count(),0)
  assert.deepEqual(requests,['0','1','1?page=1','1?page=1','1?page=1','1?page=2'])
  assert.equal(await p.evaluate(()=>shares.length),2)
  await p.tap('#docSave')
  await p.waitForFunction(()=>shares.length===3)
  assert.deepEqual(await p.evaluate(()=>shares[2]),[true,files[1].name,'application/pdf',originals[1]])
  await p.goBack()
  await closed()
  assert.deepEqual(await snapshot(),before)
  assert.equal(downloads.length,0)
  slow=true
  const pending=p.waitForRequest(r=>r.url().includes('/echo/32/2/')&&!new URL(r.url()).search)
  await open(2)
  await pending
  await p.evaluate(()=>dispatchEvent(new Event('gate-forget-previews')))
  await closed()
  slow=false
  await open(0)
  await wait(850)
  assert.equal(await p.textContent('#docName'),files[0].name)
  await p.evaluate(()=>dispatchEvent(new Event('gate-suspend')))
  await closed()
  await p.evaluate(()=>{dispatchEvent(new Event('gate-resume'));Object.defineProperty(navigator,'standalone',{value:false})})
  await open(2)
  await p.waitForSelector('#docContent h2')
  const dl=p.waitForEvent('download')
  await p.tap('#docSave')
  const saved=await dl
  assert.equal(saved.suggestedFilename(),'note.md')
  assert.equal(readFileSync(await saved.path(),'utf8'),originals[2])
  await saved.delete()
  await p.evaluate(()=>{location.hash='reply='+'f'.repeat(32)})
  await p.waitForFunction(()=>pendingReply&&!location.hash&&!goingBack&&history.state?.level===2)
  await p.goBack()
  await p.waitForFunction(()=>selectedPeer==='blue'&&level===1&&!goingBack)
  await p.goBack()
  await p.waitForFunction(()=>!selectedPeer&&!level)
  await p.tap('.peer[data-peer=echo]')
  assert.equal(await p.inputValue('#input'),'unsent')
  assert.deepEqual([roots,resolves,downloads.length,errors],[1,1,1,[]])
  console.log(engine,'PASS: document Back, draft, reading anchor, share, cancel, download, lease, push')
}finally{await browser.close()}
