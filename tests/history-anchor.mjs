// node tests/history-anchor.mjs <package> <playwright-core> wk|chrome
// Offline: real client and pagination, generated projected API pages, no Gate.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

const [pkg,pw,engine]=process.argv.slice(2)
assert(['wk','chrome'].includes(engine))
const html=readFileSync(resolve(pkg,'src/client.html'),'utf8')
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const peer='alpha',base=Date.UTC(2026,10,10)
const messages=Array.from({length:1000},(_,i)=>{
  const id=i+1
  return {peer,id,ts:new Date(base+1000*id).toISOString(),dir:id%2?'out':'in',text:('m'+id+' ').padEnd(300,'x')}
})
// Every seventh turn straddles a message. Half of its 24 steps start
// exactly at the message timestamp: message first, then a second header.
// A final already delivered as a bubble still has an empty anchor.
const turns=Array.from({length:250},(_,i)=>{
  const afterId=4*i+2,startedAt=base+1000*afterId+50
  const steps=Array.from({length:24},(_,j)=>({tool:'Shell',completed:true,
    at:startedAt+j+(i%7===0&&j>=12?938:0)}))
  if(i%7===0){
    messages[afterId].dir='in'
    steps.push({kind:'text',phase:'final_answer',at:startedAt+990,text:messages[afterId].text})
  }
  return {id:peer+':'+startedAt,peer,runtime:'codex',afterId,startedAt,durationMs:1500,steps}
})
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:
  {channel:'chrome',args:['--disable-background-networking']})
try{
  for(const blank of [false,true]){
    const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(8000)
    const sessionStarts=(blank?[5000,4000]:[976,917]).map(s=>base+s*1000)
    const cutoff=sessionStarts.at(-1)
    const origin='https://anchor.invalid'
    const served={messages:[],turns:[]}
    await page.addInitScript(()=>{window.EventSource=class extends EventTarget{close(){}}})
    await page.route('**/*',route=>{
      const u=new URL(route.request().url()),q=u.searchParams
      if(u.origin!==origin)return route.abort()
      if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html})
      const ok=json=>route.fulfill({json})
      if(u.pathname==='/api/meta')return ok({owner:'demo',accessProfile:'console-v1',
        messagePage:40,turnPage:12,olderMessagePage:250,olderTurnPage:50})
      if(u.pathname==='/api/fleet/snapshot')return ok({peers:[{personality:peer,intelligence:'artificial',runtimes:[]}]})
      if(u.pathname==='/api/messages'||u.pathname==='/api/turns'){
        const msg=u.pathname==='/api/messages',key=msg?'messages':'turns'
        if(!q.has('peer'))return ok({messages:[]})
        const scoped=q.get('scope')==='sessions',before=Number(q.get('before'))||Infinity
        const rows=msg?messages:turns,limit=Number(q.get('limit'))
        const at=r=>msg?Date.parse(r.ts):r.startedAt
        const items=rows.filter(r=>(msg?r.id:at(r))<before&&(!scoped||at(r)>=cutoff)).slice(-limit)
        served[key].push(...items.map(r=>r.id))
        return ok({[key]:items,hasOlder:items[0]!==rows[0],...(scoped?{sessionStarts,cutoff}:{})})
      }
      return ok({})
    })
    await page.goto(origin)
    await page.locator('#peers [data-peer=alpha]').tap()
    await page.waitForFunction(()=>state.historyLoaded.alpha&&!state.historyLoading.alpha)
    await page.locator('#input').fill('Черновик')
    const report=await page.evaluate(async blank=>{
      const log=document.querySelector('#log')
      const frame=()=>new Promise(done=>requestAnimationFrame(done))
      const rows=()=>Array.from(log.children).filter(n=>n.dataset.row||n.dataset.block)
      const id=n=>n.dataset.row||n.dataset.block
      // Linear oracle, independent of the application's anchor search.
      function first(nodes){
        const y=Math.max(log.getBoundingClientRect().top,document.querySelector('#chatHeader').getBoundingClientRect().bottom)+6
        return nodes.find(n=>{
          const r=n.getBoundingClientRect()
          return r.height>0&&r.bottom>=y
        })
      }
      const drift=[],bad=[]
      for(let page=0;page<=5;page++){
        await frame();await frame()
        const nodes=rows(),old=log.querySelector('#older')
        const start=log.innerText.includes('Начало истории')
        if(start!==(page===5)||!!old!==(page<5))throw Error('Incorrect history boundary at page '+page)
        if(document.querySelector('#input').value!=='Черновик')throw Error('Lost draft')
        if(page===5)break
        if(!page&&(!nodes.length)!==blank)throw Error('Wrong scoped history')
        const scrolled=log.scrollTop>0
        log.scrollTop=0
        const before=first(nodes),top=before?.getBoundingClientRect().top
        if(!before&&(page||!blank))throw Error('Missing visible anchor')
        // First page requires opt-in. Subsequent pages auto-load on scroll.
        if(!page||!scrolled)old.click()
        const timeout=performance.now()+6000
        while(state.loadingOlder.alpha||log.contains(old)){
          if(performance.now()>timeout||state.historyError.alpha)throw Error('Stalled page '+page)
          await frame()
        }
        await frame();await frame()
        if(before){
          const after=rows().find(n=>id(n)===id(before))
          if(!after)throw Error('Lost row '+id(before))
          drift.push(Math.abs(after.getBoundingClientRect().top-top))
        }
      }
      const nodes=rows(),max=log.scrollHeight-log.clientHeight
      for(let i=0;i<41;i++){
        log.scrollTop=Math.round(i*max/41)
        const expected=id(first(nodes)),actual=readPosition()?.id
        if(expected!==actual)bad.push({expected,actual})
      }
      return {drift,bad,order:nodes.map(id),hidden:nodes.filter(n=>!n.getBoundingClientRect().height).length}
    },blank)
    const expected=[]
    for(const m of messages){
      expected.push(String(m.id))
      const i=Math.floor(m.id/4)
      if(m.id%4===2)expected.push(turns[i].id+'#0')
      if(m.id%4===3&&i%7===0)expected.push(turns[i].id+'#12',turns[i].id+'#24:message')
    }
    console.log(engine,blank?'blank':'main',{drift:report.drift,bad:report.bad.length,hidden:report.hidden})
    assert.deepEqual(errors,[])
    assert.deepEqual(report.order,expected)
    assert.equal(report.hidden,36)
    for(const records of [messages,turns]){
      const ids=records===messages?served.messages:served.turns
      assert.equal(ids.length,records.length)
      assert.deepEqual(new Set(ids),new Set(records.map(r=>r.id)))
    }
    assert.equal(report.drift.length,blank?4:5)
    assert(Math.max(...report.drift)<=1,'Raw anchor drift exceeds 1 px')
    assert.deepEqual(report.bad,[])
    await page.close()
  }
}finally{await browser.close()}
