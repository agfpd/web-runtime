// node tests/history-lab.mjs <extracted-package> <playwright-core> wk|chrome <out> [manual]
// H26_VIEW=375x730 H26_THEME=dark H26_MODE=detailed (or standard)
// H26_LATE=1: final requires late confirmation, not an explicit public phase.
// In manual mode use Enter in the terminal to advance one stage at a time.
// This is real Web, *not* Gate. Only generated data, a fresh browser and a
// throwaway HOME. No external requests, signed owner route or real IAP.
import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {fixture,text} from './history-fixture.mjs'

async function interactive({browser,page,next,shot,reload,steps}){
  console.log('Synthetic Alpha. Enter: next | s: screenshot | r: reload Alpha | q: quit\n'+steps.join(' → '))
  const cli=createInterface({input:process.stdin,output:process.stdout})
  page.on('close',()=>cli.close())
  browser.on('disconnected',()=>cli.close())
  let serial=0
  try{
    for await(const cmd of cli){
      if(cmd==='q')break
      if(cmd==='s')await shot('manual-'+(++serial))
      else if(cmd==='r')await reload()
      else if(!cmd.trim()){
        if(!await page.evaluate(()=>(typeof selectedPeer==='undefined'?state.selected:selectedPeer)==='alpha'&&document.body.classList.contains('chatting'))){
          console.log('Select Alpha to observe this stage, or use r.')
        }else if(!await next())console.log('Done. Inspect, reload, save a screenshot or quit.')
      }
    }
  }finally{cli.close()}
}

async function automatic({page,next,shot,act,reload,mode,baseline,origin}){
  async function seePhoto(){
    // Posters are intentionally lazy. Returning to history at the bottom
    // on a short screen can leave the media message above the viewport.
    await page.locator('#log .msg.in .album').scrollIntoViewIfNeeded()
    await page.waitForFunction(()=>document.querySelector('#log .msg.in .album img')?.naturalWidth)
  }
  for(let name;(name=await next());){
    if(name==='live')await page.getByText(text.start,{exact:false}).first().waitFor()
    if(name==='photo')await seePhoto()
    await shot(name)
    if(name==='problem')break
    if(name==='final'&&!baseline){
      const toggles=page.locator('#log .turn > .thead')
      const count=await toggles.count()
      assert(count>=2,'Comments must delimit independent work blocks')
      const exchange=page.locator('#log .inbound,#log .outbound')
      assert.deepEqual(await exchange.locator('.inbody').allTextContents(),[text.ask])
      assert.equal(await page.locator('#log .inbound').count(),0,'Unverified input outside work')
      const answer=page.locator('.turn-answer').filter({hasText:text.final})
      assert.equal(await answer.count(),1)
      assert(await answer.isVisible())
      for(let i=0;i<count;i++){
        const toggle=toggles.nth(i)
        assert.equal(await toggle.getAttribute('aria-expanded'),'false')
        await act(toggle)
        assert.equal(await page.locator('#log .thead[aria-expanded=true]').count(),i+1)
      }
      const opened=page.locator('#log .turn:not(.collapsed)')
      assert.equal(await opened.locator('.inbound').count(),1)
      assert.equal(await opened.locator('.tcard.outbound').count(),1)
      assert(await exchange.first().evaluate(n=>n.classList.contains('outbound')))
      const legacy=opened.locator('.inbound')
      assert.match(await legacy.innerText(),/Источник не подтверждён/)
      assert.equal(await opened.locator('.iap-owner,.iap-files').count(),0)
      assert.equal(await legacy.locator('.inbody,.iap-slot').count(),0)
      await act(legacy.locator('.iap-toggle'))
      assert.deepEqual(await exchange.locator('.inbody').allTextContents(),[text.ask,text.reply])
      const group=page.locator('#log .action-group > .group-toggle').first()
      await group.waitFor()
      if(await group.getAttribute('aria-expanded')!=='true')await act(group)
      const entry=page.locator('.action-group .tcard').nth(1)
      if(mode==='detailed'){
        await act(entry.locator('.thdr'))
        await entry.locator('.tbody').filter({hasText:'240  mobile'}).waitFor()
      }
      await shot('expanded')
      assert(await answer.isVisible())
      for(let i=count-1;i>=0;i--){
        await act(toggles.nth(i))
        assert.equal(await page.locator('#log .thead[aria-expanded=true]').count(),i)
      }
      assert.deepEqual(await exchange.locator('.inbody').allTextContents(),[text.ask])
      assert.equal(await legacy.count(),0)
      assert(await answer.isVisible())
    }
  }
  const {turns}=await fetch(origin+'/api/turns?peer=alpha&scope=sessions').then(r=>r.json())
  assert.deepEqual(turns.map(t=>t.tokens),[198802,8456,9012])
  assert.doesNotMatch(JSON.stringify(turns),/DO_NOT_SHOW_|cat current.csv|240  mobile/)
  const first=turns[0]
  if(baseline)assert.equal(first.inbound?.from,'reviewer')
  else {
    const i=first.steps.findIndex(s=>s.kind==='inbound'&&s.body===text.reply)
    assert(i>0&&first.steps[i-1].input===text.ask)
    const reply=first.steps[i]
    assert.equal(reply.legacyIap,true)
    assert(!reply.files&&!reply.fileRef)
    assert(!turns.some(t=>t.inbound?.from==='demo'||t.steps.some(s=>s.kind==='inbound'&&s.from==='demo')),
      'Ordinary Web requests must not be repeated as IAP')
    assert.deepEqual(first.steps.filter(s=>s.phase).map(s=>s.phase),
      ['commentary','commentary','helper','helper','final_answer'])
  }
  await reload()
  await seePhoto()
  await shot('reload')
  const visible=await page.locator('#log').innerText()
  assert.doesNotMatch(visible,/DO_NOT_SHOW_|73700|73\.7k/)
  let order=-1
  for(const key of ['request',...baseline?[]:['final'],'graph','media','followup','summary','error']){
    const index=visible.indexOf(text[key])
    assert(index>order,'Missing/out of order: '+key)
    if(baseline&&['media','summary'].includes(key)){
      assert.notEqual(index,visible.lastIndexOf(text[key]),'Did not reproduce old double reply: '+key)
    }else assert.equal(index,visible.lastIndexOf(text[key]),'Duplicate: '+key)
    order=index
  }
  assert.equal(await next(),'marathon')
  await shot('marathon')
  assert.equal(await next(),'finish')
  await shot('finish')
  const {turns:[audit]}=await fetch(origin+'/api/turns?peer=alpha&limit=1').then(r=>r.json())
  assert.equal(audit.steps.filter(s=>s.tool==='exec'&&s.scriptCompleted).length,13)
  assert.equal(audit.steps.filter(s=>s.tool==='Shell').length,11)
  assert.equal(audit.steps.filter(s=>s.tool==='Web').length,2)
}

export async function runLab({pkg,pw,engine,out,manual=false,
  view=process.env.H26_VIEW||(engine==='wk'?'375x730':'1280x900'),
  theme=process.env.H26_THEME||(engine==='wk'?'dark':'light'),mode=process.env.H26_MODE||'detailed',
  late=process.env.H26_LATE==='1',fixtureKey
},drive=manual?interactive:automatic){
  assert(['wk','chrome'].includes(engine)&&out&&pw&&pkg)
  assert(['light','dark'].includes(theme)&&/^\d{3,4}x\d{3,4}$/.test(view))
  const [width,height]=view.split('x').map(Number)
  const mobile=width<=640,prefix=[engine,view,theme,mode].join('-')+(late?'-late-':'-')
  const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
  mkdirSync(out,{recursive:true,mode:0o700})
  const {origin,stages,delivery,shutdown}=await fixture(pkg,mode,late,fixtureKey)
  let browser,page
  const errors=[]
  let done
  const close=()=>done??=(async()=>{
    try{await browser?.close()}finally{await shutdown()}
  })()
  const interrupt=async()=>{await close();process.exit(130)}
  process.once('SIGINT',interrupt)
  process.once('SIGTERM',interrupt)
  try{
    browser=await (engine==='wk'?webkit:chromium).launch({headless:!manual,
      ...engine==='chrome'?{channel:'chrome',args:['--disable-background-networking']}:{} })
    page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,
      colorScheme:theme,serviceWorkers:'block',...mobile?{
        userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'
      }:{}})
    page.setDefaultTimeout(8000)
    page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
    await page.context().route(/^https?:/,r=>new URL(r.request().url()).origin===origin?r.continue():r.abort())
    const act=locator=>mobile?locator.tap():locator.click()
    const open=async()=>{
      await page.waitForSelector('#peers [data-peer=alpha]',{state:'attached'})
      if(await page.evaluate(()=>(typeof selectedPeer==='undefined'?state.selected:selectedPeer)!=='alpha'))await act(page.locator('#peers [data-peer=alpha]'))
      await page.waitForFunction(()=>(typeof selectedPeer==='undefined'?state.selected:selectedPeer)==='alpha'&&(typeof hasHistory==='function'?hasHistory('alpha')&&!isHistoryLoading('alpha'):state.historyLoaded.alpha&&!state.historyLoading.alpha)&&!!detailMode)
    }
    const reload=async()=>{await page.reload();await open()}
    const shot=async name=>{
      assert(/^[a-z\d-]+$/i.test(name))
      const path=join(out,prefix+name+'.png')
      await page.screenshot({path})
      return path
    }
    await page.goto(origin)
    await open()
    const baseline=await page.evaluate(()=>(typeof meta==='undefined'?state.meta:meta).version==='0.22.60')
    const steps=Object.keys(stages)
    let i=0
    const next=async()=>{
      if(i===steps.length)return
      const name=steps[i++]
      await stages[name]()
      // Wait for the actual SSE cursor, not a fixed number of animation frames.
      await page.waitForFunction(({name,text})=>{
        const turns=typeof peerTurns==='function'?peerTurns('alpha'):turnsFor('alpha'),t=turns.at(-1),steps=t?.steps||[]
        const has=value=>(typeof journalMessages==='function'?journalMessages():state.messages).some(m=>m.peer==='alpha'&&m.text===value)
        switch(name){
          case 'live':return t?.live&&t.tokens===12418&&has(text.request)
          case 'running':return t?.live&&steps.some(s=>s.tool==='exec_command')
          case 'compared':return t?.live&&steps.some(s=>s.outbound&&s.input===text.ask)
          case 'checked':return t?.live&&t.tokens===198802
          case 'final':return t&&!t.live&&steps.some(s=>s.text===text.final)
          case 'next':return t?.live&&t.tokens===8456&&has(text.graph)
          case 'photo':return t?.live&&has(text.media)&&steps.some(s=>s.outbound&&s.input===text.media)
          case 'interrupt':return t?.live&&has(text.followup)&&steps.at(-1)?.tool==='Shell'
          case 'answers':return t&&!t.live&&has(text.summary)
          case 'problem':return t&&!t.live&&t.tokens===9012&&has(text.error)
          case 'marathon':return t?.live&&t.tokens===36251&&has(text.audit)
          case 'finish':return t&&!t.live&&steps.some(s=>s.text===text.audited)
        }
      },{name,text})
      await wait(180)
      console.log(i+'/'+steps.length,name)
      return name
    }
    await drive({browser,page,origin,steps,next,act,reload,shot,mode,baseline,delivery})
    assert.deepEqual(errors,[])
    console.log('PASS',prefix,out)
  }catch(e){
    if(page&&!page.isClosed()){
      await page.screenshot({path:join(out,prefix+'failure.png')}).catch(()=>{})
      console.error(await page.evaluate(()=>({log:document.querySelector('#log')?.innerText.slice(-700),
        turns:(typeof peerTurns==='function'?peerTurns('alpha'):state.turns?.alpha)?.slice(-2).map(t=>[t.live,t.tokens,t.steps.map(s=>s.kind||s.tool)])})).catch(()=>null))
    }
    throw e
  }finally{
    process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt)
    await close()
  }
}

if(resolve(process.argv[1]||'.')===fileURLToPath(import.meta.url)){
  const [pkg,pw,engine,out,mode]=process.argv.slice(2)
  assert(mode===undefined||mode==='manual')
  await runLab({pkg,pw,engine,out,manual:mode==='manual'})
}
