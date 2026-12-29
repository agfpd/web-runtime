// Real Web on loopback, synthetic Fleet, transcripts and media. No IAP,
// live profiles, browser cache, keys or external service are needed.
// node tests/phone-lab.mjs <package> <playwright-core dir> wk|chrome <output dir> [before|manual]
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomUUID as uuid} from 'node:crypto'
import {once} from 'node:events'
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'

const [pkg,pw,engine,dest,mode]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const manual=mode==='manual',before=mode==='before'
const dir=realpathSync(mkdtempSync(join(tmpdir(),'web-phone-')))
const out=resolve(dest),root=join(dir,'root'),owner=join(dir,'owner'),sink=join(dir,'fake-iap')
const env={HOME:dir,TMPDIR:dir,IAPEER_ROOT:root,IAPEER_BIN_DIR:join(dir,'bin'),IAPEER_TEST_SANDBOX:'1',
  IAP_BIN:sink,WEB_RUNTIME_IAP_BIN:sink,WEB_RUNTIME_IAPEER_BIN:sink,PATH:'/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin'}
const write=(path,data)=>{
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,typeof data==='string'?data:JSON.stringify(data)+'\n',{mode:0o600})
}
const peers=['alpha','delta'].map(personality=>({personality,intelligence:'artificial',default_runtime:'codex',
  runtimes:['codex'],cwd:join(dir,personality)}))
const fleet=createServer((req,res)=>{
  if(req.url.startsWith('/fleet/v1/events')){
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': ready\n\n');return
  }
  const rows=peers.map(p=>({...p,runtimes:[{runtime:'codex',status:'live',activity:p.personality==='delta'?'working':'idle'}]}))
  res.setHeader('Content-Type','application/json')
  res.end(JSON.stringify({peers:rows,approvals:[],notices:[]}))
})
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port}
const lines=(...arr)=>arr.map(x=>JSON.stringify(x)+'\n').join('')
const ts=()=>new Date().toISOString()
const session=(id,source='cli',extra={})=>({type:'session_meta',timestamp:ts(),
  payload:{source,thread_source:'user',cwd:peers[1].cwd,id,session_id:id,...extra}})
const event=(type,fields)=>({timestamp:ts(),type:'event_msg',payload:{type,...fields}})
const tokens=n=>event('token_count',{info:{last_token_usage:{input_tokens:n}}})
const call=(name,id=uuid())=>({timestamp:ts(),type:'response_item',payload:{type:'function_call',name,arguments:'{}',call_id:id}})
const rollout=id=>join(dir,'.codex/sessions/rollout-'+id+'.jsonl')
const parent=uuid(),children=[uuid(),uuid()],turn=uuid()
const start=event('task_started',{turn_id:turn,root_turn_id:turn})
const pane=join(root,'logs/lifecycle/codex-delta.log')
const caption='Видео и фото · одна подпись'
const clip=join(out,'clip.mp4'),photo=join(out,'photo.png')
let browser,child,timer,page
async function shutdown(){
  clearInterval(timer)
  await browser?.close()
  if(child?.exitCode===null&&child.signalCode===null){
    const ended=once(child,'exit');child.kill('SIGTERM');await ended
  }
  fleet.closeAllConnections();fleet.close()
  rmSync(dir,{recursive:true,force:true})
}
process.once('SIGINT',async()=>{await shutdown();process.exit(130)})
process.once('SIGTERM',async()=>{await shutdown();process.exit(143)})
try{
  mkdirSync(out,{recursive:true,mode:0o700})
  const make=(...args)=>execFileSync('ffmpeg',['-loglevel','error','-y',...args],{cwd:dir})
  make('-f','lavfi','-i','testsrc2=s=960x540:r=25:d=5','-c:v','libx264','-preset','ultrafast','-crf','17','wide.mp4')
  make('-display_rotation','90','-i','wide.mp4','-c','copy',clip)
  make('-f','lavfi','-i','gradients=size=480x720:c0=orange:c1=teal:x0=0:y0=0:x1=200:y1=720','-frames:v','1',photo)
  write(join(out,'note.txt'),'plain file')
  write(join(out,'broken.mp4'),'not a video')
  for(const p of peers)mkdirSync(p.cwd)
  write(join(owner,'.iapeer/peer-profile.json'),{personality:'demo',default_runtime:'web',runtimes:['web'],intelligence:'natural'})
  write(join(root,'peers-profiles.json'),{peers})
  write(join(root,'state/iapeer/router.json'),{tcp:'http://127.0.0.1:'+await listen(fleet),fleet:1})
  write(join(root,'logs/iapeer/turns.log'),'ev=turn-started personality=delta runtime=codex at='+Date.now()+'\n')
  write(pane,'hot')
  write(rollout(parent),lines(session(parent),start,call('spawn_agent'),call('shell'),tokens(198802)))
  timer=setInterval(()=>{const t=new Date();utimesSync(pane,t,t)},450)
  writeFileSync(sink,`#!/bin/sh
set -eu
case "$1" in
  submission) [ "$*" = 'submission --protocol --binary-only --dialog' ] || exit 1; echo '{"version":2,"ready":false}';;
  live-runtime) echo codex;;
  send)
    [ "$2:$3" = alpha:--message-file ] && [ "$PEER_IDENTITY:$PEER_RUNTIME" = web-demo:web ] || exit 1
    /bin/cat "$4" >> "$HOME/received"
    echo delivered;;
  *) exit 1;;
esac
`,{mode:0o700})
  const probe=createServer(),port=await listen(probe),origin='http://127.0.0.1:'+port
  await new Promise(done=>probe.close(done))
  const bun=execFileSync('which',['bun'],{encoding:'utf8'}).trim()
  child=spawn(bun,[resolve(pkg,'src/cli.ts'),'run','--port',String(port)],{env,cwd:owner,stdio:['pipe','ignore','pipe']})
  let stderr=''
  child.stderr.on('data',b=>stderr+=b)
  for(let i=0;;i++){
    assert(i<80&&child.exitCode===null,stderr)
    const meta=await fetch(origin+'/api/meta').then(r=>r.json()).catch(()=>null)
    if(meta?.owner==='demo'){console.log(engine,meta.version);break}
    await wait(120)
  }
  browser=await (engine==='wk'?webkit:chromium).launch({headless:!manual,...engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']}})
  page=await browser.newPage({viewport:{width:402,height:874},hasTouch:true,isMobile:true,colorScheme:'dark',serviceWorkers:'block',
    userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'})
  page.setDefaultTimeout(8500)
  const errors=[],originals=[],previews=[]
  let commits=0
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  page.on('request',req=>{
    const u=new URL(req.url())
    if(u.pathname.startsWith('/api/owner-file/'))(u.search?previews:originals).push(u.pathname.split('/')[5])
    if(u.pathname==='/api/send')commits++
  })
  await page.route(/^https?:/,r=>new URL(r.request().url()).origin===origin?r.continue():r.abort())
  await page.addInitScript(()=>{
    const send=window.fetch
    window.fetch=async(path,options)=>{
      if(path==='/api/photo-part'){
        if(window.failPart)return new Response(null,{status:422})
        await new Promise(done=>setTimeout(done,450))
      }
      return send(path,options)
    }
  })
  const shot=name=>page.screenshot({path:join(out,engine+'-'+name+'.png')})
  const openPeer=async id=>{
    if(await page.evaluate(id=>document.querySelector('#log')?.dataset.peer!==id,id))
      await page.tap('#peers [data-peer='+id+']')
    // The "before" control intentionally opens an older, pre-module build.
    await page.waitForFunction(before
      ? id=>state.selected===id&&state.historyLoaded[id]
      : id=>selectedPeer===id&&hasHistory(id),id)
  }
  const pick=async files=>{
    const picker=page.waitForEvent('filechooser')
    await page.tap('#attachBtn')
    await (await picker).setFiles(files)
  }
  await page.goto(origin)
  await openPeer('delta')
  await page.waitForFunction(()=>document.querySelector('.live .tinfo')?.textContent.match(/199(?:k| тыс\.)/))
  const samples=[]
  const sample=async id=>{
    await wait(840)
    const info=await page.evaluate(()=>{
      const live=document.querySelector('.turn.live')
      return {labels:live?.querySelector('.tinfo')?.textContent.match(/[.,\d]+(?:k tokens| тыс\. токенов)/)?.[0],
        cards:live?.querySelectorAll('.tcard').length,top:live?.getBoundingClientRect().top}
    })
    samples.push(info);await shot('idle-'+id)
  }
  await sample('root')
  for(const [i,id] of children.entries()){
    const sub=uuid()
    const meta=session(id,{subagent:{thread_spawn:{parent_thread_id:parent,depth:1}}},
      {thread_source:'subagent',session_id:parent,parent_thread_id:parent})
    write(rollout(id),lines(meta,start,call('spawn_agent'),event('task_started',{turn_id:sub,root_turn_id:turn}),
      ...Array.from({length:11-i*6},()=>call('exec')),tokens([73674,55347][i])))
    await sample(i)
    appendFileSync(rollout(parent),lines(tokens(198802)))
    await sample('back'+i)
  }
  console.log('idle without touch',samples)
  if(!before)assert(samples.every(s=>['199k tokens','199 тыс. токенов'].includes(s.labels)&&s.cards===samples[0].cards&&s.top===samples[0].top))
  else assert(samples.some(s=>s.labels==='73.7k tokens'))
  await page.tap('#back');await openPeer('alpha')
  if(manual){
    console.log('Manual lab active, synthetic files:',out,'— close browser to stop')
    await page.waitForEvent('close',{timeout:0})
  }else{
    await pick([clip,photo])
    await page.fill('#input',caption)
    await page.waitForFunction(before
      ? ()=>state.pendingFiles.some(f=>jobs.get(f)?.video&&jobs.get(f)?.progress>0)
      : ()=>draftFiles.some(f=>draftStage(f)?.video&&draftStage(f)?.progress>0))
    if(!before){
      await page.waitForFunction(()=>[...document.querySelectorAll('#chips img')].filter(i=>i.naturalWidth>0).length===2)
      assert(await page.locator('#chips .photo-progress').first().isVisible())
      assert(await page.locator('#chips img').first().evaluate(i=>Math.abs(i.naturalWidth/i.naturalHeight-9/16)<.01))
    }
    await shot('draft')
    console.log('draft',await page.locator('#chips').innerText())
    if(!before){
      assert(await page.locator('#sendBtn').isEnabled())
      await page.tap('#sendBtn')
      await shot('queued')
    }else{
      assert(await page.locator('#sendBtn').isDisabled())
      await page.tap('#sendBtn')
    }
    await page.waitForSelector('.msg.out:not(.pending)')
    const row=page.locator('#log .msg.out:not(.pending)').last()
    const album=async()=>{
      await page.waitForFunction(()=>[...document.querySelectorAll('.msg.out:not(.pending) .album img')].filter(el=>el.naturalWidth).length===2)
      assert.equal(await row.locator('.album').count(),1)
      assert.equal((await row.innerText()).split(caption).length,2)
      assert.doesNotMatch(await row.innerText(),/MP4|Download|clip\.mp4|photo\.png/)
    }
    if(!before)await album()
    await wait(650)
    console.log('chat',await row.innerText())
    await shot('chat')
    assert.equal(commits,1)
    const received=readFileSync(join(dir,'received'),'utf8')
    if(before)assert.match(received,/\[web console/)
    else assert.equal(received,caption)
    await page.reload()
    await openPeer('alpha')
    if(!before){
      await album();await shot('reload')
      await page.tap('#back');await openPeer('alpha');await album()
      assert.equal(originals.length,0)
      assert(previews.length>=4)
      await row.locator('.videoPlay').tap()
      await page.waitForFunction(()=>document.querySelector('#movieViewer video')?.readyState>=2)
      await wait(420)
      await shot('play')
      assert.equal(originals.length,1)
      const saved=page.waitForEvent('download')
      await page.tap('#downloadMovie')
      assert.deepEqual(readFileSync(await (await saved).path()),readFileSync(clip))
      assert.equal(originals.length,1)
      await page.tap('#movieClose')
      await row.locator('.open-photo').tap()
      await page.waitForFunction(()=>document.querySelector('#viewerPhoto')?.naturalWidth)
      await shot('photo')
      await page.tap('#closePhoto')
      // Reject a part while a real upload is armed. A retry retries the
      // transfer only. Exercise explicit cancellation and chat switches.
      const unsent='Сохранить этот черновик'
      await pick([clip])
      await page.fill('#input',unsent)
      await page.waitForFunction(()=>draftStage(draftFiles[0])?.progress>0)
      await page.tap('#sendBtn')
      await page.waitForSelector('#waitSend')
      await page.evaluate(()=>window.failPart=true)
      await page.waitForSelector('.photo-retry')
      await page.waitForSelector('#waitSend',{state:'hidden'})
      await shot('failed')
      assert.equal(await page.inputValue('#input'),unsent)
      assert.equal(commits,1)
      await page.evaluate(()=>window.failPart=false)
      await page.tap('.photo-retry')
      await page.tap('#sendBtn')
      await page.tap('#cancelWait')
      assert.equal(await page.inputValue('#input'),unsent)
      await shot('cancelled')
      await page.tap('#sendBtn')
      await page.waitForSelector('#waitSend')
      await page.tap('#back')
      await openPeer('delta')
      assert.equal(await page.inputValue('#input'),'')
      await page.tap('#back');await openPeer('alpha')
      assert.equal(await page.inputValue('#input'),unsent)
      await page.waitForFunction(()=>draftStage(draftFiles[0])?.status==='ready')
      await shot('return')
      assert.equal(commits,1)
      assert(await page.locator('#waitSend').isHidden())
      assert.match(await page.innerText('#sendError'),/Не отправлено/)
      await page.tap('#chips .photo-remove')
      assert.equal(await page.inputValue('#input'),unsent)
      assert.equal(await page.locator('#chips .chip').count(),0)
    }
    assert.deepEqual(errors,[])
    console.log('PASS', {commits,previews:previews.length,originals:originals.length})
  }
}catch(e){
  if(page&&!page.isClosed()){
    await page.screenshot({path:join(out,engine+'-failure.png')}).catch(()=>{})
    console.error(await page.evaluate(()=>document.body.innerText.slice(-500)).catch(()=>null))
  }
  throw e
}finally{await shutdown()}
