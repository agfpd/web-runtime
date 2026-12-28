// node tests/incoming-priority.mjs <package root> <playwright-core> wk|chrome
// Real scrolling, IntersectionObserver, fetch and image decode; synthetic grants only.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const [root,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const png=size=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s='+size,
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'])
const small=png('128x96'),large=png('800x600'),family='a'.repeat(32)
const row=(id,names,text='Caption')=>({id,dir:'in',peer:'echo',text,ts:new Date().toISOString(),
  files:names.map((name,index)=>({name,index,token:String(id*100+index).padStart(64,'0')}))})
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  const p=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:375,height:812},serviceWorkers:'block'})
  p.setDefaultTimeout(6000)
  const errors=[],log=[]
  let messages,active=0,peak=0
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  await p.addInitScript(family=>{
    window.gateReady=true
    window.gateVerifiedFamily=family
    window.EventSource=class extends EventTarget{close(){}}
    const raw=window.fetch.bind(window)
    window.fetch=async(...args)=>{
      const response=await raw(...args)
      if(response.url.includes('/echo/6/')&&[401,403].includes(response.status)){
        // The paired overlay ends its lease before returning the denial.
        dispatchEvent(new Event('gate-forget-previews'))
        window.forgotten=true
      }
      return response
    }
  },family)
  await p.route(/^https?:/,async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname
    const json=body=>route.fulfill({json:body})
    if(req.method()!=='GET'||url.hostname!=='chat.invalid'){errors.push(path);return route.abort()}
    if(path==='/')return route.fulfill({body:html,contentType:'text/html'})
    if(path==='/api/meta')return json({owner:'test',accessProfile:'gate-v1',sessionFamily:family,
      mediaThumb:1,ownerFeatures:{files:1,mediaThumb:1}})
    if(path==='/api/fleet/snapshot')return json({peers:[{personality:'echo',intelligence:'artificial',runtimes:[]}]})
    if(path==='/api/turns')return json({turns:[],hasOlder:false})
    if(path==='/api/messages')return json({messages:url.searchParams.get('peer')?messages:[],hasOlder:false,sessionStarts:[]})
    if(path.startsWith('/api/owner-file/')){
      const [,,,peer,mid,index,token]=path.split('/'),h=req.headers()
      if(peer!=='echo'||messages.find(m=>m.id===+mid)?.files[index]?.token!==token||
        h['x-session-family']!==family||h['x-owner']!=='1')errors.push('invalid grant')
      if(url.search!=='?thumb=1')errors.push('unexpected size '+url.search)
      const key=mid+':'+index,n=log.filter(k=>k===key).length+1
      log.push(key)
      peak=Math.max(peak,++active)
      await sleep(35)
      active--
      if(key==='2:0'||key==='5:0')return route.fulfill({status:404})
      if(key==='2:1'&&n===1)return route.fulfill({status:503})
      if(key==='3:0'&&n<3)return route.abort('failed')
      if(key==='3:1')return route.fulfill({status:429})
      if(mid==='3'&&+index>=2&&+index<=5)return route.fulfill({status:[401,403,404,410][+index-2]})
      if(key==='4:0')return route.fulfill({status:502})
      if(key==='6:0')return route.fulfill({status:401})
      const body=key==='3:6'?large:key==='3:7'?Buffer.alloc(100):key==='3:9'?small.subarray(0,33):small
      return route.fulfill({body,headers:{'Content-Type':'application/octet-stream','Content-Length':String(body.length),
        'Content-Disposition':'attachment; filename="fixture"','X-Photo-Preview':key==='3:8'?'wrong':'png'}})
    }
    if(path.startsWith('/api/file/')||path.startsWith('/api/photo/'))errors.push('unbound request')
    return json({})
  })
  const open=async list=>{
    messages=list
    log.length=0
    await p.goto('https://chat.invalid/')
    await p.tap('.peer[data-peer=echo]')
    await p.waitForSelector('.msg.incoming-files')
  }
  const decoded=mid=>p.waitForFunction(id=>document.querySelector('.msg[data-row="'+id+'"] img.photo')?.naturalWidth===128,mid)
  await open([row(5,['first.bin','visible.png','report.pdf','report.txt'])])
  await decoded(5)
  await p.waitForFunction(()=>incomingCache.size===2&&!incomingJob)
  assert.deepEqual(log,['5:1','5:0'],'Photo before unknown file, no speculative document reads')
  await open([row(1,['above.jpg'],'Long caption. '.repeat(120)),row(2,['first.bin','visible.png'])])
  const inView=await p.evaluate(()=>{
    const bottom=id=>document.querySelector('[data-row="'+id+'"] .open-photo').getBoundingClientRect().bottom
    const top=document.querySelector('#chatHeader').getBoundingClientRect().bottom
    return bottom(1)<=top&&document.querySelector('[data-row="1"]').getBoundingClientRect().bottom>top&&bottom(2)>top
  })
  assert(inView,'The first row must intersect, but not its tile')
  await p.waitForFunction(()=>incomingCache.size>0)
  assert.equal(log[0],'2:1')
  await decoded(2)
  assert.deepEqual(log.slice(0,2),['2:1','2:1'],'Visible photo and its single retry before unknown file or hidden tile')
  await p.waitForFunction(()=>incomingCache.size===3&&!incomingJob)
  assert.deepEqual(log.slice(2).sort(),['1:0','2:0'])
  assert.equal(peak,1)
  await open([row(3,Array(10).fill('test.jpg'))])
  const counts=()=>Array.from({length:10},(_,i)=>log.filter(k=>k==='3:'+i).length)
  await p.waitForFunction(()=>incomingCache.size===10&&!incomingJob)
  await sleep(1550)
  const beforeRecovery=[2,2,1,1,1,1,1,1,1,1]
  assert.deepEqual(counts(),beforeRecovery)
  const locked=await p.evaluate(()=>{
    document.body.inert=true
    dispatchEvent(new Event('gate-suspend'))
    dispatchEvent(new Event('online'))
    return document.body.inert
  })
  assert(locked)
  await sleep(350)
  assert.deepEqual(counts(),beforeRecovery)
  await p.evaluate(()=>{
    document.body.inert=false
    dispatchEvent(new Event('gate-resume'))
  })
  await decoded(3)
  await p.waitForFunction(()=>!incomingJob)
  await p.evaluate(()=>{for(let i=0;i<5;i++)dispatchEvent(new Event('online'))})
  await sleep(1550)
  assert.deepEqual(counts(),[3,3,1,1,1,1,1,1,1,1],'Only one recovery; no denied, revoked or malformed retry')
  await open([row(4,['revoked.jpg'])])
  await p.waitForSelector('.missing-thumb')
  await p.evaluate(()=>{
    state.messages.find(m=>m.id===4).files=[]
    dispatchEvent(new Event('online'))
  })
  await sleep(1550)
  assert.deepEqual(log,['4:0'])
  await open([row(6,['denied.jpg'])])
  await p.waitForFunction(()=>window.forgotten&&!incomingJob)
  await p.evaluate(()=>dispatchEvent(new Event('online')))
  await p.waitForSelector('.thumb-error')
  await sleep(1450)
  assert.deepEqual(log,['6:0'])
  assert.equal(peak,1)
  assert.deepEqual(errors,[])
  console.log(engine,'PASS: visible tile, single flight, retry, locked online, bounded recovery, revoked/invalid')
}finally{await browser.close()}
