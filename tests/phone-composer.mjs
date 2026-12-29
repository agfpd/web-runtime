// node tests/phone-composer.mjs <package> <playwright-core dir> wk|chrome <phone-lab clip.mp4> [before]
// The page never leaves chat.invalid. No daemon, owner keys or real sends.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function gateFixture(){
  window.gateReady=window.gateContinuity=true
  const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
  window.EventSource=class extends EventTarget {close(){}}
  const offsets=new Map(), rows={
    '/api/meta':{owner:'test',sessionFamily,accessProfile:'gate-v1',ownerFeatures:{photoStage:1,videoStage:1,files:1,chunks:1}},
    '/api/fleet/snapshot':{peers:['blue','green'].map(personality=>({personality,intelligence:'artificial',runtimes:[]}))},
    '/api/messages':{messages:[],sessionStarts:[],hasOlder:false},'/api/turns':{turns:[],hasOlder:false}
  }
  window.commits=[];window.hold=true;window.removed=0
  window.fetch=async (url,opts={})=>{
    const path=new URL(url,location.href).pathname
    const h=new Headers(opts.headers), id=h.get('X-Chat-ID'), offset=Number(h.get('X-Upload-Offset'))
    const ok=data=>new Response(JSON.stringify(data))
    if(path==='/api/photo-part'){
      if(offset&&hold)await new Promise((resolve,reject)=>{
        window.release=()=>{window.hold=false;resolve()}
        opts.signal.addEventListener('abort',()=>reject(Error()),{once:true})
      })
      const next=offset+opts.body.size
      offsets.set(id,next)
      return ok({next})
    }
    if(path==='/api/photo-check')return ok({next:offsets.get(id)})
    if(path==='/api/photo-cancel'){window.removed++;return new Response(null,{status:204})}
    if(path==='/api/upload-part'){window.form=await opts.body.text();return ok({next:offset+opts.body.size})}
    if(path==='/api/upload-commit'){
      commits.push([h.get('X-Iapeer-Peer'),h.get('X-Session-Family'),form])
      throw Error('simulate lost receipt')
    }
    if(path==='/api/send'||path==='/api/send-files')commits.push(['unexpected'])
    return ok(rows[path]||{})
  }
}
const [pkg,pw,engine,clip,mode]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  const p=await browser.newPage({viewport:{width:402,height:874},hasTouch:true,isMobile:true,serviceWorkers:'block',
    userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'})
  p.setDefaultTimeout(7000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.addInitScript(gateFixture)
  // WebKit routes blob: as well if the pattern is **/*, breaking its native decoder.
  const body=readFileSync(resolve(pkg,'src/client.html'),'utf8')
  await p.route(/^https?:/,r=>r.request().url()==='https://chat.invalid/'?r.fulfill({body,contentType:'text/html'}):r.abort())
  const pick=async files=>{
    const event=p.waitForEvent('filechooser')
    await p.tap('#attachBtn')
    await (await event).setFiles(files)
  }
  const checkField=async value=>{
    assert.deepEqual(await p.locator('#input').evaluate(el=>[
      el.placeholder,el.getAttribute('aria-label'),el.matches(':placeholder-shown'),el.value
    ]),['Message','Message',value==='',value])
  }
  const setup=async()=>{
    await p.goto('https://chat.invalid/')
    await p.tap('[data-peer=blue]')
    await p.waitForFunction(()=>hasHistory('blue'))
    await pick(clip)
    await p.waitForFunction(()=>window.release)
    if(mode!=='before')await checkField('')
    await p.fill('#input','Caption 1')
    await p.waitForFunction(()=>document.querySelector('#chips img')?.naturalWidth>0)
  }
  const waitForSend=async()=>{
    await p.tap('#sendBtn')
    await p.waitForSelector('#waitSend')
    assert(await p.isDisabled('#sendBtn'))
  }
  const hidden=flag=>p.evaluate(value=>{
    Object.defineProperty(document,'hidden',{value,configurable:true})
    document.dispatchEvent(new Event('visibilitychange'))
  },flag)
  await setup()
  if(mode!=='before'){
    // Count both decoder entry points on real browser JPEG/PNG pixels.
    // Invalid dimensions must fail before either decoder is invoked.
    const photos=await p.evaluate(async()=>{
      const c=document.createElement('canvas')
      c.width=576;c.height=320
      c.getContext('2d').fillRect(0,0,100,100)
      const input=type=>new Promise(resolve=>c.toBlob(resolve,type))
      const png=await input('image/png'),jpg=await input('image/jpeg')
      const decode=Image.prototype.decode,bitmap=window.createImageBitmap,encode=c.toBlob
      const results=[],calls=[]
      let count=0
      try{
        Image.prototype.decode=function(){count++;return decode.call(this)}
        if(bitmap)window.createImageBitmap=(...args)=>{count++;return bitmap(...args)}
        HTMLCanvasElement.prototype.toBlob=function(cb,type,q){
          calls.push([this.width,this.height,type,q??null])
          return encode.call(this,cb,type,q)
        }
        for(const blob of [png,jpg]){
          const file=new File([blob],'sample',{type:blob.type})
          const clean=await cleanPhoto(file,file.type.slice(6))
          results.push([count,clean.blob.type,clean.thumbnail.type,calls.splice(0)])
          count=0
        }
        const bytes=await png.slice(0,33).arrayBuffer(),v=new DataView(bytes)
        for(const [w,h] of [[8193,1],[1,8193],[4001,4000],[1,1]]){
          v.setUint32(16,w);v.setUint32(20,h)
          const bad=new File([bytes],'bad.png',{type:'image/png'})
          if(await cleanPhoto(bad,'png').catch(()=>null))throw Error('truncated PNG accepted')
          results.push([count,calls.length,thumbnails.has(bad)])
          count=0
        }
      }finally{
        Image.prototype.decode=decode
        if(bitmap)window.createImageBitmap=bitmap
        HTMLCanvasElement.prototype.toBlob=encode
      }
      return results
    })
    const photo=type=>[1,type,'image/png',[[288,160,'image/png',.94],[576,320,type,.94]]]
    assert.deepEqual(photos,[photo('image/png'),photo('image/jpeg'),[0,0,false],[0,0,false],[0,0,false],[1,0,false]])
  }
  const geometry=await p.evaluate(()=>{
    const img=window.thumb=document.querySelector('#chips img'),ring=document.querySelector('.photo-progress')
    const c=document.createElement('canvas'),g=c.getContext('2d')
    g.drawImage(img,0,0,48,80)
    const colored=g.getImageData(0,0,48,80).data.filter((x,i)=>i%4!==3&&x>90).length
    return {ratio:img.naturalWidth/img.naturalHeight,colored,ring:ring.getBoundingClientRect().width,
      ack:+ring.getAttribute('aria-valuenow'),disabled:document.getElementById('sendBtn').disabled}
  })
  console.log(engine,geometry)
  if(mode==='before'){
    assert.equal(geometry.ring,0);assert(geometry.disabled)
    assert.match(await p.innerText('#chips'),/clip\.mp4/)
  }else{
    assert(geometry.colored>100&&Math.abs(geometry.ratio-9/16)<.01)
    assert(geometry.ring>=30&&geometry.ack>0&&geometry.ack<100&&!geometry.disabled)
    assert.doesNotMatch(await p.innerText('#chips'),/mp4|МБ/i)
    await p.tap('.photo-open')
    await p.waitForFunction(()=>document.querySelector('#draftVideo')?.currentTime>0)
    await p.tap('#draftClose')
    await p.waitForFunction(()=>level===1&&!goingBack)
    assert.equal(await p.getAttribute('#draftVideo','src'),null)
    await p.focus('#input')
    await p.evaluate(()=>{
      Object.defineProperty(visualViewport,'height',{value:370,configurable:true})
      visualViewport.dispatchEvent(new Event('resize'))
    })
    await waitForSend()
    assert(await p.evaluate(()=>['input','attachBtn','sendBtn','cancelWait'].every(id=>{
      const e=document.getElementById(id),r=e.getBoundingClientRect()
      return r.bottom<=370&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    })))
    await p.fill('#input','Caption 2')
    await p.waitForSelector('#waitSend',{state:'hidden'})
    await waitForSend()
    await p.evaluate(()=>window.dispatchEvent(new Event('offline')))
    await p.waitForSelector('#waitSend',{state:'hidden'})
    await waitForSend()
    await p.evaluate(()=>{document.body.inert=true;window.dispatchEvent(new Event('gate-suspend'))})
    await p.evaluate(()=>{window.hold=false;document.body.inert=false;window.dispatchEvent(new Event('gate-resume'))})
    await p.waitForSelector('.chip[data-photo=ready]')
    assert.equal(await p.inputValue('#input'),'Caption 2')
    assert.match(await p.innerText('#sendError'),/Не отправлено/)
    assert(await p.evaluate(()=>document.querySelector('#chips img')===thumb&&thumb.naturalWidth>0))
    assert.equal(await p.evaluate(()=>commits.length),0)
    await setup();await waitForSend()
    await p.tap('#cancelWait')
    await p.waitForSelector('#waitSend',{state:'hidden'})
    await waitForSend()
    await p.tap('#back')
    await p.tap('[data-peer=green]')
    assert.equal(await p.inputValue('#input'),'')
    await p.evaluate(()=>release())
    await p.tap('#back')
    await p.tap('[data-peer=blue]')
    await p.waitForSelector('.chip[data-photo=ready]')
    await checkField('Caption 1')
    assert.match(await p.innerText('#sendError'),/Не отправлено/)
    assert.equal(await p.evaluate(()=>commits.length),0)
    await setup();await waitForSend()
    await p.tap('.photo-progress')
    await p.waitForFunction(()=>window.removed===1)
    assert.equal(await p.locator('.chip').count(),0)
    await checkField('Caption 1')
    assert.equal(await p.evaluate(()=>commits.length),0)
    await pick({name:'unsupported.mp4',mimeType:'video/mp4',buffer:Buffer.from('0000ftypisom0000')})
    await p.waitForFunction(()=>document.querySelector('.photo-open')?.textContent.includes('Без превью'))
    await p.tap('.photo-open')
    await p.waitForSelector('#draftFallback')
    await p.tap('#draftClose')
    await p.waitForFunction(()=>level===1&&!goingBack)
    assert.equal(await p.evaluate(()=>commits.length),0)
    await setup();await waitForSend();await hidden(true)
    await p.evaluate(()=>release())
    await p.waitForSelector('.chip[data-photo=ready]')
    assert.equal(await p.evaluate(()=>commits.length),0)
    await hidden(false)
    await p.waitForSelector('.unknown')
    await p.fill('#input','Following draft')
    await hidden(true);await hidden(false)
    const commits=await p.evaluate(()=>window.commits)
    assert.equal(commits.length,1)
    assert.deepEqual(commits[0].slice(0,2),['blue','a'.repeat(32)])
    assert.match(commits[0][2],/Caption 1/)
    assert.match(commits[0][2],/\.stage-.*\.video-clip\.mp4/)
    assert.equal(await p.inputValue('#input'),'Following draft')
    await pick({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('note')})
    await p.waitForSelector('#chips .cname')
    await checkField('Following draft')
    await p.fill('#input','')
    await checkField('')
    await p.tap('#sendBtn')
    await p.waitForFunction(()=>window.commits.length===2)
    const form=await p.evaluate(()=>window.commits[1][2])
    assert.match(form,/name="message"\r\n\r\n\r\n--/)
    assert.match(form,/filename="note\.txt"/)
    await checkField('')
    console.log(engine,'poster, playback, fallback, edit/offline/gate/cancel/switch, visibility, lost receipt PASS')
  }
  assert.deepEqual(errors,[])
}finally{await browser.close()}
