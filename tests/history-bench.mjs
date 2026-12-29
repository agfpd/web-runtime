// node tests/history-bench.mjs <package> <playwright-core> wk|chrome <out> [--optimized]
// Run each package several times in alternation. Isolated Web, no Gate.
// All times in ms, subject to browser clock precision. This is not FPS.
import assert from 'node:assert/strict'
import {runLab} from './history-lab.mjs'

const [pkg,pw,engine,out,guard]=process.argv.slice(2)
assert(!guard||guard==='--optimized')
await runLab({pkg,pw,engine,out,view:'402x812',theme:'dark',mode:'detailed'},async({page,delivery,browser})=>{
  console.log('engine',engine,browser.version())
  const draft='Черновик следующего вопроса.'
  await page.locator('#input').fill(draft)
  await delivery.begin('Сравни все 60 замеров.','Начинаю сравнение.')
  await page.locator('.tcomment').filter({hasText:'Начинаю сравнение.'}).waitFor()
  await page.locator('.turn.live.collapsed').waitFor()
  await page.evaluate(async()=>{
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
    await frame();await frame()
    const t=liveTurn('alpha')
    if(!t||t.steps.length!==1)throw Error('Unexpected starting turn')
    const stats={events:0,frames:0,patches:0,rebuilds:0,workMs:0}
    const ids=[]
    let start,depth=0,seq=t.lastSeq
    function tick(){
      if(stats.layoutMs!==undefined)return
      stats.frames++
      requestAnimationFrame(tick)
    }
    // Measure the union of handler and rendering intervals. In particular,
    // include deferred patchTurn calls without double-counting inline ones.
    const originals={handleActivity,patchTurn,renderLog}
    for(const [key,fn] of Object.entries(originals)){
      window[key]=function(...args){
        const e=args[0]
        if(key==='handleActivity'&&start===undefined){
          start=performance.now()
          requestAnimationFrame(tick)
        }
        if(start===undefined)return fn(...args)
        if(key==='patchTurn')stats.patches++
        if(key==='renderLog')stats.rebuilds++
        const before=performance.now()
        depth++
        const result=fn(...args)
        if(--depth===0)stats.workMs+=performance.now()-before
        if(key==='handleActivity'){
          const i=++stats.events
          if(e.turnId!==t.key||e.seq!==++seq||t.lastSeq!==seq||t.steps.length!==1+Math.min(i,60))
            throw Error('SSE ledger update was dropped or deferred')
          if(i<=60){
            if(e.kind!=='tool'||e.tool!=='Shell'||!e.detailId||t.steps[i].detailId!==e.detailId)
              throw Error('Incorrect step '+i)
            ids.push(e.detailId)
          }else{
            if(i!==61||e.kind!=='tokens'||t.tokens!==60123)throw Error('Invalid end of burst')
            // Sample after the application's scheduled callback and force
            // layout. Also report elapsed time to the following frame (it
            // includes refresh waits, observers, glass, OS scheduling, etc.).
            requestAnimationFrame(()=>{
              void chatLog.scrollHeight
              stats.layoutMs=performance.now()-start
              requestAnimationFrame(()=>{
                stats.nextFrameMs=performance.now()-start
                Object.assign(window,originals)
                window.burstResult={...stats,distinct:new Set(ids).size}
              })
            })
          }
        }
        return result
      }
    }
  })
  delivery.burst()
  await page.waitForFunction(()=>window.burstResult)
  assert.equal(await page.locator('.turn.live .tcard').count(),0)
  await page.locator('.turn.live > .thead').click()
  const burst=await page.evaluate(()=>{
    const cards=Array.from(chatLog.querySelectorAll('.turn.live .tcard'),n=>Number(n.dataset.step))
    return {...window.burstResult,cards,draft:document.querySelector('#input').value,
      tokens:chatLog.querySelector('.live .tinfo')?.textContent.includes(fmtTokens(60123))}
  })
  assert.equal(burst.events,61)
  assert.equal(burst.distinct,60)
  assert.deepEqual(burst.cards,Array.from({length:60},(_,i)=>i+1))
  assert.equal(burst.tokens,true)
  assert.equal(burst.draft,draft)
  console.log('SSE',JSON.stringify({...burst,cards:burst.cards.length,draft:true}))
  if(guard){
    assert.equal(burst.rebuilds,0)
    assert(burst.patches>0&&burst.patches<=burst.frames,'Expected at most one patch per frame')
  }
  delivery.end()
  await page.waitForFunction(()=>!liveTurn('alpha')&&!document.querySelector('.turn.live'))
  assert.equal(await page.locator('.turn:not(.collapsed) .tcard').count(),60)

  // Separate renderer-only workload: deterministic projected records, no
  // network or pagination. From empty DOM through forced synchronous layout.
  const history=await page.evaluate(async()=>{
    const peer='alpha',sampleMessages=[],turns=[],order=[]
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
    disconnectActivity()
    for(let i=0;i<200;i++){
      const startedAt=1700000000000+i*60000,id=i*2+1,key=peer+':'+startedAt
      sampleMessages.push({peer,id,dir:'out',chatId:'draft-'+i,text:'Сверь выборку №'+i+'.',ts:new Date(startedAt-1000).toISOString()},
        {peer,id:id+1,dir:'in',text:'Итог №'+i+': ошибок нет.',ts:new Date(startedAt+5000).toISOString()})
      turns.push(restoreTurn({peer,id:key,startedAt,runtime:'codex',durationMs:4000,tokens:1200,afterId:id,
        steps:Array.from({length:13},(_,j)=>({tool:'Shell',completed:true,at:startedAt+j,
          detailId:(i*13+j+1).toString(16).padStart(32,'0')}))}))
      order.push(String(id),key,String(id+1))
    }
    messages.splice(0,messages.length,...sampleMessages)
    adoptTurns(peer,turns)
    // Inject the entire bounded view, not a simulated earlier-page click
    // (which would also render the non-ledger start marker on new clients).
    showAll.alpha=false
    cutoff.alpha=null
    noOlder.alpha=noOlderTurns.alpha=true
    sessionStarts.alpha=[]
    const times=[]
    for(let i=0;i<6;i++){
      chatLog.replaceChildren()
      void chatLog.scrollHeight
      await frame()
      const start=performance.now()
      renderLog()
      void chatLog.scrollHeight
      if(i)times.push(performance.now()-start) // discard one warmup
      const actual=Array.from(chatLog.children,n=>n.dataset.row||n.dataset.turn)
      if(actual.length!==order.length||order.some((key,k)=>actual[k]!==key))throw Error('Lost history order')
      await frame()
    }
    const count=selector=>chatLog.querySelectorAll(selector).length
    return {times,median:[...times].sort((a,b)=>a-b)[2],messages:count('.msg'),turns:count('.turn.collapsed'),
      cards:count('.tcard'),elements:count('*'),steps:turns.reduce((n,t)=>n+t.steps.length,0)}
  })
  console.log('renderLog',JSON.stringify(history))
  assert.equal(history.messages,400)
  assert.equal(history.turns,200)
  assert.equal(history.steps,2600)
  if(guard)assert.equal(history.cards,0,'Successful folded tools must stay out of the DOM')
  const turn=page.locator('#log .turn').nth(99)
  await turn.locator('.thead').click()
  await turn.locator('.group-toggle').click()
  assert.deepEqual(await turn.locator('.tcard:visible').evaluateAll(nodes=>nodes.map(n=>+n.dataset.step)),
    Array.from({length:13},(_,i)=>i))
  await turn.locator('.thead').click()
  assert.equal(await page.locator('#log .tcard').count(),history.cards)
  assert.equal(await page.locator('#input').inputValue(),draft)
})
