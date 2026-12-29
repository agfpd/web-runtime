// node tests/album-browser.mjs /path/to/playwright-core [/path/to/chrome]
// No server or profile. Intercept HTTP only: WebKit decodes video via blob:.
// Set ALBUM_BEFORE to a 0.22.59 client.html to assert the original symptom.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
const {webkit,chromium}=await import(resolve(process.argv[2],'index.mjs'))
const html=readFileSync(process.env.ALBUM_BEFORE||new URL('../src/client.html',import.meta.url),'utf8')
const fixture=(...output)=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=180x320:r=12:d=3',...output,'pipe:1'])
const clip=fixture('-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4')
const poster=fixture('-frames:v','1','-c:v','png','-f','image2pipe')
const family='a'.repeat(32)
for(const [name,engine] of [['wk',webkit],['chrome',chromium]]){
  const browser=await engine.launch(engine===webkit?{}:{executablePath:process.argv[3],args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
  try{
    for(const gate of [true,false]){
      const p=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:402,height:850},colorScheme:'dark',serviceWorkers:'block'})
      const errors=[],originals=[],previews=[]
      let slow=false
      p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
      p.setDefaultTimeout(6000)
      const row=(id,dir,names)=>({
        id,dir,peer:'blue',ts:new Date().toISOString(),text:'Caption '+id,chatId:crypto.randomUUID(),
        ...gate?{}:{attachments:names,attachmentNames:names},
        files:names.map((name,index)=>({name,index,token:(id*10+index).toString(16).padStart(64,'0')}))
      })
      const messages=[row(1,'in',['unsupported.mov','missing.png','note.txt']),row(2,'out',['sample.mp4','photo.png'])]
      await p.addInitScript(gate=>{
        window.gateReady=gate
        window.EventSource=class extends EventTarget{close(){}}
      },gate)
      await p.route(/^https?:/,async route=>{
        const req=route.request(),url=new URL(req.url()),path=url.pathname
        const json=obj=>route.fulfill({json:obj})
        if(req.method()!=='GET'||url.hostname!=='chat.invalid'){errors.push(req.method()+' '+path);return route.abort()}
        if(path==='/')return route.fulfill({contentType:'text/html',body:html})
        if(path==='/api/meta')return json({owner:'sample',accessProfile:gate?'gate-v1':'console-v1',sessionFamily:family,ownerFeatures:{files:1}})
        if(path==='/api/fleet/snapshot')return json({peers:[{personality:'blue',intelligence:'artificial',runtimes:[]}]})
        if(path==='/api/turns')return json({turns:[],hasOlder:false})
        if(path==='/api/messages')return json({messages,hasOlder:false,sessionStarts:[]})
        if(path.startsWith('/api/owner-file/')){
          const [,,kind,peer,id,index,token]=path.split('/')
          const preview=url.search==='?preview=1',headers=req.headers()
          if(kind!=='owner-file'||peer!=='blue'||messages[id-1]?.files[index]?.token!==token||
             (gate?headers['x-session-family']!==family||headers['x-owner']!=='1':headers['x-iapeer-peer']!==peer))errors.push('invalid grant')
          if(url.search==='?size=1')return route.fulfill({body:'',headers:{'Content-Length':'0','X-File-Size':'42'}})
          ;(preview?previews:originals).push([id,index])
          if(preview&&id==='1')return route.fulfill({status:404})
          if(!preview&&slow)await new Promise(resolve=>setTimeout(resolve,750))
          const body=id==='1'?Buffer.from('invalid video'):preview||index==='1'?poster:clip
          return route.fulfill({body,headers:{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="fixture"',
            'Content-Length':String(body.length),...preview?{'X-Photo-Preview':'png'}:{}}})
        }
        if(path.startsWith('/api/file/'))errors.push('direct original loaded')
        return json({})
      })
      const open=async()=>{
        await p.goto('https://chat.invalid/')
        await p.tap('.peer[data-peer=blue]')
        await p.waitForSelector('.msg.out')
      }
      const ready=()=>p.waitForFunction(()=>[...document.querySelectorAll('.msg.out .album img')].filter(i=>i.naturalHeight===320).length===2)
      await open()
      const out=p.locator('.msg.out')
      if(process.env.ALBUM_BEFORE){
        assert.match(await out.innerText(),/MP4/)
        if(gate)assert.match(await out.innerText(),/Download · photo.png/)
        assert.equal(await out.locator('.album .videoPlay').count(),0)
        console.log(name,{gate},'BEFORE: MP4 card, no mixed album')
        await p.close();continue
      }
      await ready()
      assert.deepEqual(originals,[])
      assert.doesNotMatch(await out.innerText(),/MP4|Download|\.mp4|\.png/)
      assert.equal(await out.locator('.mtext').innerText(),'Caption 2')
      assert.equal(await out.locator('.album > .pair').count(),2)
      // A staged mixed batch has no grants yet: only its own RAM covers
      // are allowed. Simulate a slow final upload, never a POST.
      await p.evaluate(async()=>{
        const src=document.querySelector('.msg.out .photo').src
        const blob=await (await fetch(src)).blob()
        const files=['sample.mp4','photo.png'].map(name=>new File([blob],name))
        for(const [i,f] of files.entries()){
          thumbnails.set(f,blob)
          photoSizes.set(f,{w:180,h:320,video:!i})
        }
        const pending={peer:'blue',chatId:crypto.randomUUID(),originalFiles:files,files:2,text:'Staging',status:'sending',progress:43,at:Date.now()}
        staged.set(pending,new AbortController())
        queueAttempt(pending)
        paintPending(false)
      })
      await p.waitForFunction(()=>[...document.querySelectorAll('.optimistic img')].filter(i=>i.naturalHeight===320).length===2)
      await p.tap('.cancel-upload:has([aria-valuenow="43"])')
      assert.equal(await p.evaluate(()=>{
        const pending=pendingFor('blue').at(-1)
        dropAttempt(pending)
        paintPending(false)
        return staged.get(pending).signal.aborted
      }),true)
      assert.deepEqual(originals,[])
      const input=p.locator('#input')
      await input.fill('Draft')
      await out.locator('.open-photo').tap()
      await p.waitForSelector('#viewer[open] #downloadPhoto')
      await p.tap('#closePhoto')
      await out.locator('.videoPlay').tap()
      await p.waitForFunction(()=>{
        const video=document.querySelector('#movieViewer[open] video')
        return video?.videoWidth===180&&video.currentTime>.1
      })
      await p.evaluate(()=>{window.active=document.querySelector('#movieViewer video');active.pause();active.currentTime=1;renderLog(true)})
      await p.waitForFunction(()=>active.readyState>=2&&!active.seeking)
      await p.tap('#movieClose')
      await p.waitForSelector('.movieSlot video')
      await out.locator('.movieExpand').tap()
      assert.equal(await p.evaluate(()=>active===document.querySelector('#movieViewer video')&&Math.abs(active.currentTime-1)<.1),true)
      const dl=p.waitForEvent('download')
      await p.tap('#downloadMovie')
      assert.deepEqual(readFileSync(await (await dl).path()),clip)
      await p.tap('#movieClose')
      assert.deepEqual(originals,[['2','0']])
      assert.equal(await input.inputValue(),'Draft')
      await p.locator('.msg.in .videoPlay').tap()
      await p.waitForSelector('#movieViewer[open] #downloadMovie')
      assert.match(await p.locator('#movieStatus').innerText(),/Не удалось/)
      await p.tap('#movieClose')
      await p.waitForSelector(gate?'.msg.in .bound-file[data-index="1"]':'.msg.in .att[data-index="1"]')
      await p.evaluate(()=>window.dispatchEvent(new Event('gate-suspend')))
      assert.equal(await p.locator('.msg.incoming-files .album img[src],#movieViewer video,.movieSlot video').count(),0)
      await p.evaluate(()=>window.dispatchEvent(new Event('gate-resume')))
      await ready()
      await open()
      await ready()
      assert.deepEqual(originals,[['2','0'],['1','0']])
      slow=true
      await out.locator('.videoPlay').tap()
      await p.waitForSelector('#movieViewer[open] #moviePoster[src^="blob:"]')
      await p.tap('#movieClose')
      await p.waitForTimeout(840)
      assert.equal(await p.locator('#movieViewer[open],#moviePoster[src],#movieViewer video,.movieSlot video').count(),0)
      assert.deepEqual(errors,[])
      console.log(name,{gate},'PASS: album, tap, scrub, resume, original, fallback, draft, suspend, reload',{previews:previews.length,originals:originals.length})
      await p.close()
    }
  }finally{await browser.close()}
}
