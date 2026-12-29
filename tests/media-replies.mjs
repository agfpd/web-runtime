// node tests/media-replies.mjs <package root> <playwright-core directory> wk|chrome
// Intercepted history and live rows only. No server, send or original file.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const [root,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const png=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=320x180',
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'])
const caption='Обычный ответ с **выделенным фрагментом**. '.repeat(5)
const browser=await (engine==='wk'?webkit.launch():chromium.launch({channel:'chrome',args:['--disable-background-networking']}))
try{
  for(const gate of [true,false])for(const width of [320,1410]){
    const mobile=width===320,errors=[]
    const p=await browser.newPage({viewport:{width,height:844},hasTouch:mobile,isMobile:mobile,
      colorScheme:mobile?'dark':'light',serviceWorkers:'block'})
    p.setDefaultTimeout(5000)
    p.on('pageerror',e=>errors.push(e.message))
    const row=(id,names=[],text=caption)=>({id,dir:'in',peer:'sample',runtime:'codex',text,
      ts:new Date(Date.now()-60000+id*1000).toISOString(),
      files:names.map((name,index)=>({index,name,token:String(id*10+index).padStart(64,'0')})),
      ...(gate?{}:{attachments:names,attachmentNames:names})})
    const messages=[row(1),{...row(2,[],'Вопрос'),dir:'out'},row(3,['photo.jpg']),
      row(4,['clip.mp4'],''),row(5,['audio.ogg']),row(6,['a.png','b.mp4','c.pdf']),
      {...row(7,[],''),unavailableFiles:['report.pdf']}]
    await p.addInitScript(gate=>{
      window.gateReady=gate
      window.EventSource=class extends EventTarget{close(){}}
    },gate)
    await p.route(/^https?:/,async route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname
      const json=body=>route.fulfill({json:body})
      if(req.method()!=='GET'||url.origin!=='https://chat.invalid'){errors.push(path);return route.abort()}
      if(path==='/')return route.fulfill({body:html,contentType:'text/html'})
      if(path==='/api/meta')return json({owner:'demo',accessProfile:gate?'gate-v1':'console-v1',
        sessionFamily:'a'.repeat(32),ownerFeatures:{files:1,tts:1}})
      if(path==='/api/fleet/snapshot')return json({peers:[{personality:'sample',intelligence:'artificial',runtimes:[]}]})
      if(path==='/api/turns')return json({turns:[],hasOlder:false})
      if(path==='/api/messages')return json({messages,hasOlder:false,sessionStarts:[]})
      if(path==='/api/voice/health')return json({voice:true})
      if(path.startsWith('/api/owner-file/')){
        if(url.search==='?size=1')return route.fulfill({body:'',headers:{'X-File-Size':'42'}})
        if(url.search!=='?preview=1'){errors.push(path);return route.abort()}
        if(/\/sample\/(5|9)\//.test(path))return route.fulfill({status:404})
        return route.fulfill({body:png,headers:{'Content-Type':'application/octet-stream',
          'Content-Disposition':'attachment; filename="t.png"','Content-Length':String(png.length),'X-Photo-Preview':'png'}})
      }
      if(path.startsWith('/api/file/'))errors.push('original read')
      return json({})
    })
    await p.goto('https://chat.invalid/')
    await p.click('.peer[data-peer=sample]')
    const msg=id=>p.locator('.msg[data-row="'+id+'"]')
    await msg(7).waitFor()
    for(const m of [row(8,['live.png']),row(9,['missing.jpg'])])
      await p.evaluate(data=>esStream.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(data)})),m)
    await msg(9).waitFor()
    async function check(){
      assert.deepEqual(await p.locator('#log').evaluate(log=>{
        const rect=e=>e.getBoundingClientRect(),near=(a,b)=>Math.abs(a-b)<=1
        const plain=log.querySelector('[data-row="1"] .mtext p'),axis=rect(plain)
        const problems=[]
        for(const el of log.querySelectorAll('.msg.in')){
          const id=el.dataset.row,meta=el.querySelector('.mmeta'),text=el.querySelector('.mtext')
          const visible=[...el.children].filter(e=>rect(e).height)
          if(getComputedStyle(el).backgroundColor!=='rgba(0, 0, 0, 0)'||
             getComputedStyle(el,'::before').content!=='none')problems.push([id,'bubble'])
          if(!meta.textContent.includes('codex')||getComputedStyle(meta).textAlign!=='left')problems.push([id,'stamp'])
          if(visible.some(e=>!near(rect(e).left,axis.left))||visible.at(-1)!==meta)problems.push([id,'axis'])
          if(visible.some((e,i)=>i&&Math.abs(rect(e).top-rect(visible[i-1]).bottom)>10))problems.push([id,'gap'])
          if(!text.textContent){
            if(rect(text).height||el.querySelector('.spk'))problems.push([id,'empty caption'])
          }else{
            const r=rect(text.querySelector('p'))
            if(!near(r.width,axis.width)||!near(r.height,axis.height)||!el.querySelector('.spk'))problems.push([id,'wrap'])
          }
        }
        if(log.scrollWidth>log.clientWidth+1)problems.push('overflow')
        return problems
      }),[])
    }
    await check()
    for(const id of [3,4,6,8]){
      // Wait for each tile while it is inside the reader. A previous
      // portrait placeholder may have shrunk during the original scroll.
      await p.waitForFunction(id=>{
        const album=document.querySelector('.msg[data-row="'+id+'"] .album')
        if(!album)return false
        const box=album.getBoundingClientRect()
        if(box.top<document.querySelector('#chatHeader').getBoundingClientRect().bottom||
           box.bottom>document.querySelector('#composerWrap').getBoundingClientRect().top)
          album.scrollIntoView({block:'center',behavior:'instant'})
        const images=album.querySelectorAll('img')
        return images.length>0&&[...images].every(img=>img.naturalWidth===320)
      },id,{polling:150})
    }
    await msg(9).scrollIntoViewIfNeeded()
    await msg(9).locator(gate?'.bound-file':'.att').waitFor()
    assert.equal(await msg(9).locator('.album').count(),0)
    assert.equal(await msg(4).locator('.videoPlay').count(),1)
    assert.equal(await msg(5).locator(gate?'.bound-file':'audio').count(),1)
    assert.equal(await msg(6).locator('.document').count(),1)
    assert.equal(await msg(6).locator('.album>.pair').count(),2)
    assert.equal(await msg(7).locator('.file-unavailable').count(),1)
    assert.notEqual(await msg(2).evaluate(e=>getComputedStyle(e).backgroundColor),'rgba(0, 0, 0, 0)')
    const shift=await msg(8).evaluate(async el=>{
      const top=el.getBoundingClientRect().top
      renderLog(true)
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
      return el.isConnected?Math.abs(el.getBoundingClientRect().top-top):Infinity
    })
    assert(shift<=1,'Repaint moved the media reply by '+shift)
    await check()
    await p.fill('#input','Черновик')
    await msg(8).locator('.mtext strong').first().evaluate(el=>getSelection().selectAllChildren(el))
    if(mobile)await p.tap('#replySelection')
    else await p.click('#replySelection')
    assert.equal(await p.textContent('#quoteText'),'выделенным фрагментом')
    assert.equal(await p.inputValue('#input'),'Черновик')
    assert.deepEqual(errors,[])
    await p.close()
    console.log(engine,gate?'paired':'full',width,'PASS: media, metadata, plain caption axis, fallback and live replies')
  }
}finally{await browser.close()}
