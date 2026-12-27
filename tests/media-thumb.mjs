// node tests/media-thumb.mjs <package root> <playwright-core> <Chrome>
// Synthetic media, intercepted routes only. No real session or host files.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

const [, ,root,pw,chrome]=process.argv
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const png=size=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s='+size,
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'])
const small=png('128x96'),large=png('800x600'),family='a'.repeat(32)
const local=png('132x288'),tall=png('294x640')
const options={isMobile:true,hasTouch:true,viewport:{width:402,height:1140},serviceWorkers:'block'}
const mode=(gate,enabled)=>({owner:'sample',accessProfile:gate?'gate-v1':'console-v1',sessionFamily:family,
  mediaThumb:enabled==='feature'?undefined:1,ownerFeatures:{files:1,mediaThumb:enabled==='meta'?undefined:1}})
const token=n=>String(n).padStart(64,'0')
const row=(id,dir,names)=>({id,dir,peer:'blue',ts:new Date().toISOString(),text:'Caption '+id,chatId:crypto.randomUUID(),
  files:names.map((name,index)=>({name,index,token:token(id*10+index)}))})
for(const [name,engine] of [['wk',webkit],['chrome',chromium]]){
  const browser=await engine.launch(engine===webkit?{}:{executablePath:chrome,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
  try{
    for(const gate of [true,false]){
      const page=await browser.newPage(options)
      page.setDefaultTimeout(5000)
      const log=[],errors=[]
      const messages=[row(1,'in',['sample.png']),row(2,'out',['clip.mp4','photo.jpg'])]
      if(gate)messages.push({...row(3,'out',['own.png','own2.png']),photos:[token(31),token(32)]})
      const own='.msg[data-row="3"]',mixed='.msg[data-row="2"]',incoming='.msg[data-row="1"]'
      let enabled='both',slow=false,deny=0,release
      const held=new Promise(resolve=>release=resolve)
      let releaseIncoming
      const delayed=new Promise(resolve=>releaseIncoming=resolve)
      page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
      await page.addInitScript(gate=>{
        window.gateReady=gate
        window.gateKeepPreviews=()=>gate
        window.EventSource=class extends EventTarget{close(){}}
        const original=window.fetch
        window.cancelled=0
        window.fetch=(path,options)=>{
          if(typeof path==='string'&&path.endsWith('?preview=1'))
            options.signal.addEventListener('abort',()=>window.cancelled++,{once:true})
          return original(path,options)
        }
      },gate)
      await page.route(/^https?:/,async route=>{
        const req=route.request(),url=new URL(req.url()),path=url.pathname
        const json=body=>route.fulfill({json:body})
        if(req.method()!=='GET'||url.hostname!=='chat.invalid'){errors.push(req.method()+' '+path);return route.abort()}
        if(path==='/')return route.fulfill({contentType:'text/html',body:html})
        if(path==='/api/meta')return json(mode(gate,enabled))
        if(path==='/api/fleet/snapshot')return json({peers:['blue','red'].map(personality=>({personality,intelligence:'artificial',runtimes:[]}))})
        if(path==='/api/turns')return json({turns:[],hasOlder:false})
        if(path==='/api/messages')return json({messages:url.searchParams.get('peer')==='blue'?messages:[],hasOlder:false,sessionStarts:[]})
        if(path.startsWith('/api/photo/')){
          const [, , ,peer,id,index,key]=path.split('/')
          const m=messages.find(m=>m.chatId===id)
          if(!gate||peer!=='blue'||m?.photos?.[index]!==key)errors.push('wrong photo route')
          log.push('photo:'+index+url.search)
          if(m?.id===4)await held
          if(deny&&url.search)return route.fulfill({status:deny})
          return route.fulfill({body:url.search?(m?.id===4?tall:small):large,contentType:'image/png'})
        }
        if(path.startsWith('/api/owner-file/')){
          const [, , ,peer,id,index,key]=path.split('/'),headers=req.headers()
          if(peer!=='blue'||messages[id-1]?.files[index]?.token!==key||id==='3'||
             (gate?headers['x-session-family']!==family||headers['x-owner']!=='1':headers['x-iapeer-peer']!==peer))errors.push('wrong grant')
          log.push(id+':'+index+url.search)
          const tile=url.search==='?thumb=1'
          if(tile&&deny)return route.fulfill({status:deny})
          if(slow&&!tile)await new Promise(resolve=>setTimeout(resolve,500))
          if(id==='15')await delayed
          const body=tile?(id==='15'?tall:small):large
          return route.fulfill({body,headers:{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="fixture"',
            'Content-Length':String(body.length),...url.search?{'X-Photo-Preview':'png'}:{}}})
        }
        if(path.startsWith('/api/file/'))errors.push('unbound original')
        return json({})
      })
      const open=async()=>{
        log.length=0
        await page.goto('https://chat.invalid/')
        await page.tap('.peer[data-peer=blue]')
      }
      const ready=width=>page.waitForFunction(({width,n})=>[...document.querySelectorAll('.msg .album img.photo')].filter(i=>i.naturalWidth===width).length===n,{width,n:gate?5:3})
      const tap=selector=>page.locator(selector+' .open-photo').first().tap()
      const enlarged=()=>page.waitForFunction(()=>document.querySelector('#viewer[open] #viewerPhoto')?.naturalWidth===800)
      const close=async()=>{await page.tap('#closePhoto');await page.waitForSelector('#viewerPhoto[src]',{state:'detached'})}
      const expected=['1:0','2:0','2:1',...gate?['photo:0','photo:1']:[]]
      await open()
      await ready(128)
      assert.deepEqual([...log].sort(),expected.map(x=>x+'?thumb=1').sort())
      const before=await page.locator(mixed+' .album').boundingBox()
      await tap(mixed)
      await enlarged()
      assert.equal(log.at(-1),'2:1?preview=1')
      const downloaded=page.waitForEvent('download')
      await page.tap('#downloadPhoto')
      assert.deepEqual(readFileSync(await (await downloaded).path()),large)
      assert.equal(log.at(-1),'2:1')
      await close()
      await ready(128)
      assert.deepEqual(await page.locator(mixed+' .album').boundingBox(),before)
      if(gate){
        await tap(own)
        await enlarged()
        assert.equal(log.at(-1),'photo:0')
        await close()
      }
      // Detail fetches are single-use and must not paint after close, a
      // permission interruption, or navigation to a different chat.
      slow=true
      const stale=page.waitForRequest(r=>r.url().endsWith('?preview=1'))
      await tap(incoming)
      await stale
      await page.evaluate(()=>{state.messages.find(m=>m.id===1).files[0].token='c'.repeat(64)})
      await page.waitForTimeout(560)
      assert.equal(await page.locator('#viewerPhoto').evaluate(img=>img.naturalWidth),128)
      await page.evaluate(t=>{state.messages.find(m=>m.id===1).files[0].token=t},token(10))
      await close()
      for(const event of ['close','suspend','switch']){
        const aborts=await page.evaluate(()=>window.cancelled)
        const start=page.waitForRequest(r=>r.url().endsWith('?preview=1'))
        await tap(incoming)
        await start
        if(event==='close')await close()
        else if(event==='suspend')await page.evaluate(()=>window.dispatchEvent(new Event('gate-suspend')))
        else await page.evaluate(()=>selectPeer('red'))
        await page.waitForFunction(n=>window.cancelled>n,aborts)
        await page.waitForTimeout(540)
        assert.equal(await page.locator('#viewer[open],#viewerPhoto[src]').count(),0)
        if(event==='suspend'){
          await page.evaluate(()=>window.dispatchEvent(new Event('gate-resume')))
          await ready(128)
        }
      }
      slow=false
      if(gate){
        // A returned receipt can outrun its tile. Keep the local cover
        // across a chat switch, but never use it to open the viewer.
        await open()
        await ready(128)
        const ack={...row(4,'out',['new.png']),photos:[token(41)]}
        await page.evaluate(({m,cover})=>{
          const blob=new Blob([Uint8Array.from(atob(cover),c=>c.charCodeAt(0))],{type:'image/png'})
          const file=new File([blob],'new.png')
          const size={w:735,h:1600}
          thumbnails.set(file,blob)
          photoSizes.set(file,size)
          const pending={peer:m.peer,chatId:m.chatId,files:1,originalFiles:[file],text:m.text,status:'sending',at:Date.now()}
          state.pending.push(pending)
          photoSizes.set(pending,size)
          paintPending(false)
        },{m:ack,cover:local.toString('base64')})
        const check=async selector=>{
          const r=await page.locator(selector).evaluate(img=>{
            const {width,height}=img.getBoundingClientRect()
            return {width,height,fit:getComputedStyle(img).objectFit}
          })
          assert(Math.abs(r.width-183.75)<1&&Math.abs(r.height-400)<1&&['contain','scale-down'].includes(r.fit),JSON.stringify(r))
        }
        await page.waitForFunction(()=>document.querySelector('.pending .photo')?.naturalWidth===132)
        await check('.pending .photo')
        messages.push(ack)
        await page.evaluate(m=>appendLive(m),ack)
        const covered=async()=>{
          await page.waitForFunction(()=>document.querySelector('[data-row="4"] .local-cover')?.naturalWidth===132)
          await check('[data-row="4"] .local-cover')
        }
        await covered()
        await page.evaluate(()=>selectPeer('red'))
        await page.evaluate(()=>selectPeer('blue'))
        await covered()
        assert(log.every(entry=>entry.endsWith('?thumb=1')))
        release()
        await page.waitForFunction(()=>document.querySelector('[data-row="4"] .photo')?.naturalWidth===294&&!document.querySelector('.local-cover'))
        await check('[data-row="4"] .photo')
        messages.pop()
      }
      deny=403
      await open()
      await page.waitForSelector(incoming+' .thumb-error')
      await page.waitForFunction(()=>incomingCache.size>=3)
      await page.evaluate(()=>{dispatchEvent(new Event('gate-suspend'));dispatchEvent(new Event('gate-resume'))})
      await page.waitForTimeout(350)
      assert.deepEqual([...log].sort(),expected.map(x=>x+'?thumb=1').sort())
      deny=404
      await open()
      await page.waitForSelector(incoming+' .missing-thumb')
      await page.waitForFunction(()=>incomingCache.size>=3)
      assert.deepEqual([...log].sort(),expected.map(x=>x+'?thumb=1').sort())
      await tap(incoming)
      await enlarged()
      assert.equal(log.at(-1),'1:0?preview=1')
      await close()
      deny=0
      for(enabled of gate?['meta','feature']:['feature']){
        await open()
        await ready(800)
        assert.deepEqual([...log].sort(),expected.map(x=>x.startsWith('photo')?x:x+'?preview=1').sort())
        const count=log.length
        await tap(incoming)
        await enlarged()
        await close()
        assert.equal(log.length,count)
      }
      // The visible bottom edge of a pending photo can be above the
      // reading line. A zero-sized lazy img would then never decode.
      enabled='both'
      await page.setViewportSize({width:375,height:812})
      messages.splice(0,messages.length,...Array.from({length:42},(_,i)=>
        row(i+1,i%2?'out':'in',i===14?['portrait.png']:[])))
      const request=page.waitForRequest(r=>r.url().includes('/blue/15/'))
      await open()
      const anchor=page.locator('.msg[data-row="16"]')
      await anchor.evaluate(el=>{
        chatLog.scrollTop+=Math.round(el.getBoundingClientRect().top-$('chatHeader').getBoundingClientRect().bottom-10)
      })
      await request
      const top=()=>anchor.evaluate(el=>el.getBoundingClientRect().top)
      const y=await top()
      releaseIncoming()
      await page.waitForFunction(()=>document.querySelector('[data-row="15"] .photo')?.naturalWidth===294)
      assert(Math.abs(await top()-y)<=1,'Late thumbnail displaced the reader')
      assert.deepEqual(log,['15:0?thumb=1'])
      assert.deepEqual(errors,[])
      console.log(name,{gate},'PASS: opt-in, thumbnails, tap, download, cancellation, grant change, 403, 404, legacy')
      await page.close()
    }
  }finally{await browser.close()}
}
