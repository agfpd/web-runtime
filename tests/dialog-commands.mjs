// node tests/dialog-commands.mjs <package> <playwright-core dir> wk|chrome
// Synthetic Gate + direct profiles. No daemon, real files, credentials or network.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
const [pkg,pw,engine]=process.argv.slice(2),mobile=engine==='wk'
assert(mobile||engine==='chrome')
const body=readFileSync(resolve(pkg,'src/client.html'))
const url='https://commands.invalid/'
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const browser=await (mobile?webkit.launch():chromium.launch({channel:'chrome',args:['--disable-background-networking']}))

function setup(gate){
  const family='a'.repeat(32)
  if(gate){
    window.gateReady=window.gateContinuity=true
    window.gateVerifiedFamily=family
  }
  const lab=window.lab={posts:[],runtime:'codex',history:[],unexpected:[],menus:0}
  const json=x=>Response.json(x)
  window.EventSource=class extends EventTarget{
    constructor(path){
      super()
      if(path.startsWith('/api/fleet/events'))lab.switchTo=runtime=>{
        lab.runtime=runtime
        this.dispatchEvent(new MessageEvent('started',{data:'{}'}))
      }
      if(path.startsWith('/api/stream'))lab.emit=row=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(row)}))
      queueMicrotask(()=>{this.dispatchEvent(new Event('open'));this.onopen?.()})
    }
    close(){}
  }
  window.fetch=async (input,opt={})=>{
    const u=new URL(input,location.href),path=u.pathname
    if(u.origin!==location.origin)throw Error('unexpected origin')
    if(opt.method==='POST'&&['/api/send','/api/send-files'].includes(path)){
      const h=Object.fromEntries(new Headers(opt.headers)),chatId=h['x-chat-id']
      const form=opt.body instanceof FormData
      const {message,peer}=form?Object.fromEntries(opt.body):JSON.parse(opt.body)
      const files=form?opt.body.getAll('files').map(f=>f.name):[]
      const id=lab.posts.push({path,files,h,message,peer})
      const common={peer,chatId}
      if(lab.reject){lab.reject=false;return json({...common,ok:false,status:'rejected',error:'Alias changed'})}
      const system=!form&&/^\/(stop|interrupt|compact|new|activity)\b/.test(message)
      const row={id,...common,dir:'out',ts:new Date().toISOString(),text:message,...(system?{kind:'system'}:{mode:'native'})}
      if(lab.late){lab.late=false;lab.old=row;return json({...common,ok:false,status:'unknown'})}
      lab.history.push(row)
      return json({ok:true,message:row})
    }
    if((opt.method||'GET')!=='GET'){lab.unexpected.push(path);return json({})}
    const runtime=lab.runtime,peer=u.searchParams.get('peer')
    if(path==='/api/meta')return json({owner:'demo',literalInput:1,...(gate?
      {accessProfile:'gate-v1',gateDialog:1,sessionFamily:family,pendingKey:'b'.repeat(64),ownerFeatures:{files:1}}:
      {accessProfile:'console-v1'})})
    if(path==='/api/fleet/snapshot')return json({peers:[{personality:'echo',default_runtime:runtime,last_active_runtime:runtime,
      intelligence:'artificial',runtimes:[{runtime,status:'live',agent:true}]}]})
    if(path==='/api/peer/echo/commands'){
      lab.menus++
      return json({activityWritable:true,control:['/stop','/new','/compact','/activity'].map(name=>({name})),
        aliases:[{name:'/note',revision:'a'.repeat(64)}]})
    }
    if(path==='/api/runtime-limits'){
      if(lab.hold){lab.hold=false;await new Promise(done=>lab.resume=done)}
      return json({peer,models:{[runtime]:{model:runtime+'-model'}}})
    }
    if(path==='/api/send-status'){
      const chatId=u.searchParams.get('id')
      if(lab.old?.chatId!==chatId)throw Error('unexpected receipt')
      return new Promise(done=>lab.release=()=>{
        lab.history.push(lab.old)
        done(json({peer,chatId,status:'recorded',messageId:lab.old.id}))
      })
    }
    if(path==='/api/messages')return json({messages:lab.history,sessionStarts:[],hasOlder:false})
    if(path==='/api/turns')return json({turns:[],hasOlder:false})
    return json({})
  }
}

async function run(gate){
  const p=await browser.newPage({viewport:mobile?{width:375,height:812}:{width:1180,height:800},
    isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'})
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  p.setDefaultTimeout(4000)
  await p.route('**/*',r=>r.request().url()===url?r.fulfill({body,contentType:'text/html'}):r.abort())
  await p.addInitScript(setup,gate)
  const input=p.locator('#input'),dialog=p.locator('#confirmControl')
  const click=s=>mobile?p.tap(s):p.click(s)
  const posts=()=>p.evaluate(()=>lab.posts)
  const send=async text=>{await input.fill(text);await click('#sendBtn')}
  let count=0
  const next=async message=>{
    await p.waitForFunction(n=>lab.posts.length>=n,++count)
    const rows=await posts(),row=rows.at(-1)
    assert.equal(rows.length,count)
    assert.equal(row.message,message)
    assert.equal(row.peer,'echo')
    assert.equal(new Set(rows.map(r=>r.h['x-chat-id'])).size,count)
    return row
  }
  const prompt=async text=>{
    await send(text);await dialog.waitFor()
    assert((await dialog.innerText()).includes(text))
    assert.equal((await posts()).length,count)
  }
  const switchTo=async rt=>{
    await p.evaluate(rt=>lab.switchTo(rt),rt)
    await p.waitForFunction(rt=>document.querySelector('#chatPeer').dataset.engine===rt&&
      document.querySelector('#limits .limit-row')?.dataset.runtime===rt,rt)
  }
  try{
    await p.goto(url)
    await click('.peer[data-peer=echo]')
    await p.waitForFunction(()=>lab.menus&&document.querySelector('.limit-model'))
    for(const text of ['/stop','/interrupt','/new','/compact','/activity on','/activity off']){
      if(gate&&text==='/interrupt'){
        await send(text)
        assert.equal(await dialog.isVisible(),false)
        assert.match(await p.locator('#sendError').innerText(),/\/stop/)
        assert.equal(await input.inputValue(),text)
        assert.equal((await posts()).length,count)
        continue
      }
      await prompt(text);await click('#cancelControl')
      assert.equal(await input.inputValue(),text)
      await prompt(text);await click('#approveControl')
      const {h}=await next(text)
      assert.equal(h['x-web-literal'],undefined)
      assert.equal(h['x-confirm-control'],gate?'echo:'+text.slice(1).split(' ')[0]+':'+h['x-chat-id']:undefined)
      if(!gate)assert.equal(h['x-no-alias'],'1')
    }
    for(const text of ['/activity','/activity status','стоп','// /stop\n\tпример  ','  /tmp/a.txt\n']){
      await send(text)
      const {h}=await next(text)
      assert.equal(h['x-confirm-control'],undefined)
      assert.equal(h['x-web-literal'],text.includes('//')||text.includes('/tmp/')?'1':undefined)
    }
    const alias='/note  запись'
    await p.evaluate(()=>lab.reject=true)
    await send(alias)
    const {h}=await next(alias)
    assert.equal(h['x-alias-revision'],'a'.repeat(64))
    assert.equal(h['x-require-alias'],gate?undefined:'/note')
    assert.equal(h['x-web-literal'],undefined)
    await p.waitForSelector('.pending.rejected')
    const file={name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('sample')}
    for(const first of [true,false]){
      const caption=first?'/stop':'//files/2026  '
      await input.fill(first?'':caption)
      await p.setInputFiles('#fileInput',file)
      await p.waitForSelector('#chips .chip')
      if(first)await input.fill(caption)
      await click('#sendBtn')
      const row=await next(caption)
      assert.equal(row.path,gate?'/api/send-files':'/api/send')
      assert.deepEqual(row.files,['note.txt'])
      assert.equal(row.h['x-confirm-control']||row.h['x-web-literal']||row.h['x-no-alias'],undefined)
    }
    await p.evaluate(()=>lab.late=true)
    await prompt('/stop');await click('#approveControl');await next('/stop')
    await p.waitForFunction(()=>!!lab.release)
    await prompt('/new')
    await p.evaluate(()=>lab.hold=true)
    await switchTo('claude')
    assert.equal(await dialog.isVisible(),false,'stale confirmation /new')
    assert.equal(await input.inputValue(),'/new')
    // A late receipt and its SSE replay belong in the history exactly once.
    // The active recipient and the next typed command belong to the new visit.
    await prompt('/compact')
    await p.evaluate(()=>lab.release())
    const prior=p.locator('.sysnote[data-row="'+count+'"]')
    await prior.waitFor({state:'attached'})
    await p.evaluate(()=>lab.emit(lab.old))
    assert.equal(await prior.count(),1)
    assert.equal(await input.inputValue(),'/compact')
    assert.equal(await dialog.isVisible(),true)
    assert.equal(await p.locator('#chatPeer').getAttribute('data-engine'),'claude')
    await switchTo('codex')
    assert.equal(await dialog.isVisible(),false,'stale confirmation /compact')
    assert.equal(await input.inputValue(),'/compact')
    const draft='  следующий вопрос\n'
    await input.fill(draft)
    await p.waitForFunction(()=>document.querySelector('.limit-model')?.textContent==='codex-model')
    // A late limit lookup from the previous runtime must not repaint the header.
    await p.evaluate(async()=>{
      lab.resume()
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    })
    assert.equal(await p.locator('.limit-model').textContent(),'codex-model')
    assert.equal(await input.inputValue(),draft)
    assert.equal(await p.locator('#chatPeer').getAttribute('data-engine'),'codex')
    assert.equal((await posts()).length,count)
    assert.deepEqual(await p.evaluate(()=>lab.unexpected),[])
    assert.deepEqual(errors,[])
    console.log(engine,gate?'gate':'direct',count,'POSTs: commands, literals, alias refusal, captions, runtime switch PASS')
  }finally{await p.close()}
}
try{for(const gate of [false,true])await run(gate)}finally{await browser.close()}
