// node tests/single-photo.mjs <package> <playwright-core> wk|chrome [out] [input-png] [baseline]
// Intercepted synthetic Gate. A supplied screenshot stays local; no daemon, files API or live peer.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'

const [pkg,pw,engine,...opts]=process.argv.slice(2)
const baseline=opts.at(-1)==='baseline'
if(baseline)opts.pop()
const [out,input]=opts
assert(['wk','chrome'].includes(engine)&&opts.length<=2)
if(out)mkdirSync(out,{recursive:true,mode:0o700})
const html=readFileSync(resolve(pkg,'src/client.html'),'utf8')
const png=size=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s='+size,
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],{maxBuffer:8*1024*1024})
const portrait=input?readFileSync(input):png('750x1624')
assert.deepEqual([portrait.readUInt32BE(16),portrait.readUInt32BE(20)],[750,1624])
const images=[portrait,png('512x512'),png('80x60'),png('960x540')]
const caption='На снимке видно, как участники проекта собраны в одну группу. Если нажать на её заголовок, откроется список действий каждого помощника. Ниже можно посмотреть, как выглядит ответ в общем чате.'
const peer='boris',family='a'.repeat(32)
const stamp=id=>new Date(Date.now()-(12-id)*45000).toISOString()
const msg=(id,dir,text)=>({id,dir,peer,ts:stamp(id),text,chatId:crypto.randomUUID()})
const key=n=>String(n).padStart(64,'0')
const messages=[msg(1,'in','Проверил карточку помощников.'),msg(2,'out','Покажи, как это выглядит в чате.'),
  {...msg(3,'in',caption),runtime:'codex',files:[{name:'photo.png',index:0,token:key(3)}]},
  msg(4,'out','Спасибо, вижу.')]
const peers=['boris','linus','darwin','coach','doc','mentor','index','perplex'].map((personality,i)=>({
  personality,intelligence:'artificial',last_active_ms:Date.now()-i*480000,last_active_runtime:'codex',
  runtimes:[{runtime:'codex',status:i<3?'live':'asleep',activity:'idle'}]
}))
const previews=['Спасибо, вижу.','Проверил изменения.','Сводка за неделю готова.','Сегодня силовая тренировка.',
  'Все службы доступны.','Разберём задачу на занятии.','Обновил указатель.','Нашёл три источника.']
  .map((text,i)=>({id:i+100,text,peer:peers[i].personality,dir:i?'in':'out',ts:stamp(4-i*10)}))
const rows={
  '/api/meta':{owner:'demo',accessProfile:'gate-v1',sessionFamily:family,chatPreviews:1,ownerFeatures:{files:1}},
  '/api/fleet/snapshot':{peers},'/api/chat-previews':{previews},
  '/api/runtime-limits':{peer,models:{codex:{model:'gpt-6.3-astra',effort:'high'}},
    codex:[300,10080].map((minutes,i)=>({minutes,remaining:i?81:92,resetAt:Math.floor(Date.now()/1000)+minutes*55}))},
  '/api/turns':{turns:[],hasOlder:false}
}
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  for(const [width,height] of [[1510,799],[375,812]]){
    const mobile=width===375
    const p=await browser.newPage({viewport:{width,height},colorScheme:'dark',locale:'ru-RU',
      isMobile:mobile,hasTouch:mobile,deviceScaleFactor:mobile?2:1,serviceWorkers:'block'})
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    p.setDefaultTimeout(5000)
    await p.addInitScript(family=>{
      window.gateReady=true
      window.gateVerifiedFamily=family
      window.EventSource=class extends EventTarget{
        constructor(){super();queueMicrotask(()=>{this.dispatchEvent(new Event('open'));this.onopen?.()})}
        close(){}
      }
    },family)
    await p.route(/^https?:/,async r=>{
      const req=r.request(),url=new URL(req.url()),path=url.pathname
      if(url.origin!=='https://photo.invalid'||req.method()!=='GET')return r.abort()
      if(path==='/')return r.fulfill({contentType:'text/html',body:html})
      if(path==='/api/messages')return r.fulfill({json:{messages:url.searchParams.get('peer')===peer?messages:[],sessionStarts:[],hasOlder:false}})
      if(path==='/api/owner-file/boris/3/0/'+key(3)&&url.search==='?preview=1'){
        assert.equal(req.headers()['x-session-family'],family)
        return r.fulfill({body:portrait,headers:{'content-type':'application/octet-stream','content-disposition':'attachment; filename="fixture"',
          'content-length':String(portrait.length),'x-photo-preview':'png'}})
      }
      if(path.startsWith('/api/photo/boris/'))return r.fulfill({body:images[Number(path.split('/').at(-1))],contentType:'image/png'})
      return r.fulfill({json:rows[path]||{}})
    })
    await p.goto('https://photo.invalid/')
    await p.locator('.peer[data-peer=boris]').click()
    const row=id=>p.locator('#log .msg[data-row="'+id+'"]')
    const ready=async id=>{
      await row(id).scrollIntoViewIfNeeded()
      await p.waitForFunction(id=>{
        const imgs=document.querySelectorAll('.msg[data-row="'+id+'"] .album img.photo')
        return imgs.length>0&&[...imgs].every(i=>i.complete&&i.naturalWidth)
      },id)
      await p.evaluate(()=>{chatLog.scrollTop=chatLog.scrollHeight})
    }
    const measure=id=>row(id).evaluate(el=>{
      const grid=el.querySelector('.album'),img=grid.querySelector('img.photo')
      const pic=img.getBoundingClientRect(),album=grid.getBoundingClientRect(),text=el.querySelector('.mtext').getBoundingClientRect()
      const low=Math.max(chatLog.getBoundingClientRect().top,$('chatHeader').getBoundingClientRect().bottom)
      const high=Math.min(chatLog.getBoundingClientRect().bottom,$('composerWrap').getBoundingClientRect().top)
      return {w:pic.width,h:pic.height,nw:img.naturalWidth,nh:img.naturalHeight,fit:getComputedStyle(img).objectFit,
        inside:pic.left>=album.left-1&&pic.right<=album.right+1&&pic.top>=album.top-1&&pic.bottom<=album.bottom+1,
        top:pic.top,bottom:pic.bottom,low,high,caption:text.width,end:text.bottom,grid:album.width,height:album.height,
        gap:chatLog.scrollHeight-chatLog.clientHeight-chatLog.scrollTop,overflow:chatLog.scrollWidth-chatLog.clientWidth}
    })
    const single=async(id,portrait)=>{
      const b=await measure(id),why=JSON.stringify(b)
      assert(b.w>0&&b.h>0&&b.overflow<=1&&b.inside,why)
      assert(['contain','scale-down'].includes(b.fit)||Math.abs(b.w-b.h*b.nw/b.nh)<=1,why)
      if(!baseline){
        assert(b.w<=b.nw+1&&b.h<=b.nh+1,why)
        assert(Math.abs(b.w-b.h*b.nw/b.nh)<=1,why)
        assert(Math.abs(b.w-Math.min(b.nw,b.grid,b.height*b.nw/b.nh))<=1,why)
      }
      if(portrait){
        assert(b.caption>=(mobile?255:365),why)
        assert(b.bottom<=b.high+1&&b.bottom>b.low&&b.end<=b.high+1,why)
        assert(baseline?b.height>500:b.height>=340&&b.height<=410&&b.top>=b.low-1,why)
      }else assert(b.height<=420,why)
      return Math.round(b.height)
    }
    const resize=async id=>{
      const initial=await measure(id)
      assert(Math.abs(initial.gap)<=2,JSON.stringify(initial))
      if(mobile)await p.focus('#input')
      for(const [w,h] of mobile?[[375,467],[375,812]]:[[1180,616],[1430,965]]){
        if(mobile)await p.evaluate(h=>{
          Object.defineProperty(visualViewport,'height',{value:h,configurable:true})
          visualViewport.dispatchEvent(new Event('resize'))
        },h)
        else await p.setViewportSize({width:w,height:h})
        // Let native layout and reading-anchor updates finish, without
        // calling ready(), scrollIntoView or any manual scroll correction.
        await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(done)))))
        const b=await measure(id),why=JSON.stringify({viewport:[w,h],...b})
        if(mobile){
          assert.equal(await p.evaluate(()=>document.documentElement.classList.contains('keyboard')),h===467)
          assert(Math.abs(initial.h-b.h)<=1&&Math.abs(initial.w-b.w)<=1,why)
        }else{
          assert(Math.abs(b.gap)<=2,why)
          assert(b.inside&&b.h>0&&b.top>=b.low-1&&b.bottom<=b.high+1&&b.end<=b.high+1,why)
        }
        console.log(engine,w,h,'photo',Math.round(b.h),'gap',b.gap)
      }
    }
    await ready(3)
    assert.equal(await row(3).locator('.mtext').textContent(),caption)
    await p.waitForFunction(()=>state.previews.size===8&&!dirtyTurn)
    if(out)await p.screenshot({path:resolve(out,'single-'+(baseline?'before':'after')+'-'+engine+'-'+width+'.png')})
    const heights=[await single(3,true)]
    for(const [i,indices] of [[0],[1],[2],[3],[0,1]].entries()){
      const id=5+i
      await p.evaluate(m=>appendLive(m),{...msg(id,'out',caption),photos:indices.map(key)})
      await ready(id)
      if(indices.length===1){
        heights.push(await single(id,i===0))
        if(i===0&&!baseline)await resize(id)
      }else{
        const tiles=await row(id).locator('.album > .open-photo').evaluateAll(ns=>ns.map(n=>n.getBoundingClientRect()))
        assert.equal(tiles.length,2)
        assert(Math.abs(tiles[0].top-tiles[1].top)<=1&&tiles[0].right<tiles[1].left)
        assert(Math.abs(tiles[0].width/tiles[0].height-.75)<.01)
      }
    }
    assert.deepEqual(errors,[])
    console.log('PASS',engine,width,baseline?'baseline':'candidate','in/own/square/small/wide',heights)
    await p.close()
  }
}finally{await browser.close()}
