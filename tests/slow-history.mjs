// node tests/slow-history.mjs <package-dir|tgz> <playwright-core dir> wk|chrome [case ...]
// Synthetic Gate: no server, daemon or Internet. Reads stay pending until
// explicitly released, even after abort (late bytes must not reach the UI).
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

function setup(warm){
  window.gateReady=window.gateContinuity=true
  const sessionFamily=window.gateVerifiedFamily='a'.repeat(32)
  const now=Date.now(),peers=['echo','other'].map(personality=>({
    personality,intelligence:'artificial',default_runtime:'codex',runtimes:[],
    last_active_ms:personality==='echo'&&warm?now:now-7200000
  }))
  const head=()=>(window.rollover?'a':'b').repeat(16)+(gap?'d':'c').repeat(16)
  let gap=false,stream,activity
  window.disconnect=()=>{gap=true;stream.open();activity?.open()} // reconnect without replay
  window.EventSource=class extends EventTarget{
    constructor(url){
      super()
      this.path=new URL(url,location.href).pathname
      if(this.path==='/api/stream')stream=this
      if(this.path==='/api/activity')activity=this
      queueMicrotask(()=>this.open())
    }
    open(){
      if(this.closed)return
      this.dispatchEvent(new Event('open'));this.onopen?.()
      if(this.path==='/api/activity'&&!window.missing)this.dispatchEvent(new MessageEvent('turn-head',{data:JSON.stringify({head:head()})}))
    }
    close(){this.closed=true}
  }
  window.reads=[]
  window.fetch=async(input,options={})=>{
    const {pathname,searchParams:q,origin}=new URL(input,location.href)
    const peer=q.get('peer')
    if(origin!==location.origin||(options.method||'GET')!=='GET'){
      reads.push({kind:'unexpected',path:pathname})
      throw Error('unexpected request')
    }
    if(pathname==='/api/meta')return Response.json({owner:'demo',sessionFamily,accessProfile:'gate-v1',messagePage:40,turnPage:12,recoverPage:40})
    if(pathname==='/api/fleet/snapshot')return Response.json({peers})
    if(!peer||!['/api/messages','/api/turns'].includes(pathname))return Response.json({messages:[]})
    const kind=pathname==='/api/turns'?'T':q.has('after')?'R':'M'
    const rec={peer,kind,bg:options.priority==='low',at:performance.now(),after:q.get('after')}
    reads.push(rec)
    options.signal?.addEventListener('abort',()=>{rec.aborted=true})
    const msg=id=>({peer,id,text:peer+' '+id,dir:'in',ts:new Date(now-50000+id*100).toISOString()})
    const turn=i=>({peer,id:peer+':'+i,startedAt:now-3000+i*100,afterId:1,runtime:'codex',steps:[{tool:'Read',completed:true}]})
    // Snapshot at GET start, not at completion.
    const body=kind==='T'?{turns:gap?[turn(1),turn(2)]:[turn(1)],head:head(),hasOlder:false}:
      kind==='R'?{messages:[msg(41)],hasMore:false}:window.rollover?
      {messages:[msg(77)],sessionStarts:[now-43000],cutoff:now-43000,hasOlder:true}:
      {messages:peer==='echo'?Array.from({length:40},(_,i)=>msg(i+1)):[msg(101)],sessionStarts:[],hasOlder:false}
    return new Promise(resolve=>{
      rec.release=(status=200)=>{rec.done=performance.now();resolve(Response.json(body,{status}))}
    })
  }
}

const [pkg,pw,engine,...cases]=process.argv.slice(2)
assert(['wk','chrome'].includes(engine))
const html=pkg.endsWith('.tgz')?execFileSync('tar',['-xOf',resolve(pkg),'package/src/client.html']):readFileSync(resolve(pkg,'src/client.html'))
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (engine==='wk'?webkit.launch():chromium.launch({channel:'chrome',args:['--disable-background-networking']}))
async function trial(mode){
  const page=await browser.newPage({viewport:{width:375,height:812},hasTouch:true,isMobile:true,serviceWorkers:'block'})
  const errors=[],site='https://history.invalid/'
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(3500)
  const ready=mode.startsWith('ready'),gap=mode.endsWith('-gap'),turns=mode.startsWith('turns')
  const denied=['401','403'].includes(mode)
  const warm=!denied&&!mode.endsWith('cold')&&mode!=='retry'
  const chat=peer=>page.locator('.peer[data-peer="'+peer+'"]')
  const release=async(kind,status=200,peer='echo')=>{
    const key={kind,peer,status}
    await page.waitForFunction(({kind,peer})=>reads.some(r=>r.peer===peer&&r.kind===kind&&!r.done),key)
    await page.evaluate(({kind,peer,status})=>reads.find(r=>r.peer===peer&&r.kind===kind&&!r.done).release(status),key)
  }
  const trace=()=>page.evaluate(()=>reads.map(({release,...r})=>r))
  const rows=()=>page.locator('#log .msg .mtext').allTextContents()
  try{
    await page.clock.install()
    await page.route('**/*',r=>r.request().url()===site?r.fulfill({body:html,contentType:'text/html'}):r.abort())
    await page.addInitScript(setup,warm)
    await page.goto(site)
    await chat('echo').waitFor()
    if(warm){
      await page.clock.fastForward(1300)
      await page.waitForFunction(()=>reads.some(r=>r.kind==='T'&&r.bg))
      if(!turns){
        await release('T')
        await page.waitForFunction(()=>reads.some(r=>r.kind==='M'&&r.bg))
        if(ready){await release('M');await page.waitForFunction(()=>chatPrepared('echo'))}
      }
    }
    if(gap&&!turns)await page.evaluate(()=>disconnect())
    if(mode==='missing')await page.evaluate(()=>{window.missing=true})
    if(mode==='rollover')await page.evaluate(()=>{window.rollover=true})
    if(mode==='expired')await page.evaluate(()=>{warmJob.at-=300001;window.rollover=true})
    const other=mode==='other'||mode.startsWith('switch')
    const interrupted=other||mode.startsWith('lock')
    await chat(mode==='other'?'other':'echo').tap()
    const draft='Мой текст'
    await page.locator('#input').fill(draft)
    if(gap&&turns)await page.evaluate(()=>disconnect())
    if(mode.startsWith('switch')){
      await page.locator('#back').tap()
      await chat('other').tap()
      await page.locator('#input').fill(draft)
    }
    if(mode==='expired'||mode==='rollover'){
      await page.waitForFunction(()=>reads.filter(r=>r.kind==='M').length===2)
      assert((await trace()).find(r=>r.kind==='M'&&r.bg).aborted)
      await release('M') // ignore the old, cancelled response
      assert.deepEqual(await rows(),[])
      await release('T');await release('M')
      await page.waitForFunction(()=>!state.historyLoading.echo)
      assert.deepEqual(await rows(),['echo 77'])
      assert(!await page.evaluate(()=>state.messages.some(m=>m.id<=40)))
    }else if(interrupted){
      if(!other)await page.evaluate(()=>{document.body.inert=true;dispatchEvent(new Event('gate-suspend'))})
      assert((await trace()).find(r=>r.peer==='echo'&&r.kind==='M').aborted)
      await release('M')
      if(!warm)await release('T')
      if(other){
        await release('M',200,'other');await release('T',200,'other')
        await page.locator('#log .msg').waitFor()
      }
      assert.deepEqual(await rows(),other?['other 101']:[])
      assert(!await page.evaluate(()=>state.messages.some(m=>m.peer==='echo')||state.historyLoaded.echo))
    }else if(denied){
      await release('T');await release('M',Number(mode))
      await page.waitForFunction(()=>!state.historyLoading.echo)
      await page.clock.fastForward(4000)
      assert.deepEqual(await rows(),[])
    }else{
      assert((await trace()).every(r=>!r.aborted),'selection cancelled its own warm read')
      if(mode==='retry'){
        await release('M',503)
        await page.waitForFunction(()=>reads.filter(r=>r.kind==='M').length===2)
        const [first,second]=(await trace()).filter(r=>r.kind==='M')
        assert(second.at-first.done>=1450&&second.at-first.done<2700,'retry after 1.5 seconds')
      }
      if(mode==='missing')await page.clock.fastForward(800)
      if(!ready)await release('M')
      await page.locator('#log .msg[data-row="40"]').waitFor()
      if(!warm||turns){
        assert.equal((await trace()).filter(r=>r.kind==='T').length,1)
        await release('T') // text was usable before turns
      }
      if(gap){
        await release('R');await release('T')
        await page.locator('#log .msg[data-row="41"]').waitFor()
      }
      if(mode==='missing')await release('T')
      await page.waitForFunction(n=>state.turns.echo?.length===n&&!state.historyLoading.echo,gap?2:1)
      assert.deepEqual(await rows(),Array.from({length:gap?41:40},(_,i)=>'echo '+(i+1)))
    }
    assert.equal(await page.locator('#input').inputValue(),draft)
    const log=await trace(),echo=log.filter(r=>r.peer==='echo')
    assert.equal(log.length,echo.length+(other?2:0))
    const expected=gap?'MRTT':mode==='retry'?'MMT':mode==='missing'?'MTT':
      ['expired','rollover'].includes(mode)?'MMTT':'MT'
    assert.equal(echo.map(r=>r.kind).sort().join(''),expected)
    if(gap)assert.equal(echo.find(r=>r.kind==='R').after,'40')
    if(!interrupted)assert(echo.every(r=>r.done&&(!r.aborted||expected==='MMTT'&&r.bg&&r.kind==='M')))
    assert.deepEqual(errors,[])
    console.log(engine,mode,echo.map(r=>r.kind+(r.bg?'b':'f')+(r.aborted?'!':'')).join(' '))
  }catch(e){console.error(engine,mode,await trace(),errors);throw e}
  finally{await page.close()}
}
try{
  const modes=['cold','ready','overlap','turns','retry','other','switch','lock','switch-cold','lock-cold','ready-gap','overlap-gap','turns-gap','401','403','rollover','expired','missing']
  for(const mode of cases.length?cases:modes){assert(modes.includes(mode));await trial(mode)}
}finally{await browser.close()}
