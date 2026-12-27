import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
// node tests/send-browser.mjs /path/to/playwright-core [path/to/chrome]
// No backend: all HTTP requests intercepted, SSE and send outcomes scripted.
const {webkit,chromium}=await import(resolve(process.argv[2],'index.mjs'))
function mock(){
 window.posts=[]; window.streams=[];window.unexpected=[]
 window.EventSource=class extends EventTarget{
   constructor(url){super();this.url=url;streams.push(this)}
   close(){this.closed=true}
 }
 window.signal=(m)=>streams.findLast(e=>e.url.startsWith('/api/stream')&&!e.closed)
   .dispatchEvent(new MessageEvent('message',{data:JSON.stringify(m)}))
 window.fetch=async (path,opts={})=>{
  const url=new URL(path,location.href), peer=url.searchParams.get('peer')
  const ok=body=>new Response(JSON.stringify(body))
  const rows=JSON.parse(sessionStorage.getItem('fixture')||'[]')
  switch(url.pathname){
   case '/api/meta':return ok({owner:'demo',accessProfile:'console-v1'})
   case '/api/fleet/snapshot':return ok({peers:['blue','green'].map(personality=>({personality,intelligence:'artificial',runtimes:[]}))})
   case '/api/turns':return ok({turns:[],hasOlder:false})
   case '/api/messages':return ok({hasOlder:false,messages:rows.filter(x=>!peer||x.peer===peer)})
   case '/api/send-status':{
    const chatId=url.searchParams.get('id')
    const m=rows.find(x=>x.chatId===chatId&&peer===x.peer)
    return ok({chatId,peer,status:m?'delivered':'unknown',messageId:m?.id})
   }
   case '/api/send':{
    const {peer,message}=JSON.parse(opts.body)
    const chatId=new Headers(opts.headers).get('X-Chat-ID')
    const row={id:posts.length+10,peer,text:message,dir:'out',ts:new Date().toISOString(),...(chatId?{chatId}:{})}
    return new Promise((resolve,reject)=>posts.push({row,lose:()=>reject(new TypeError('Load failed')),answer:()=>resolve(ok({ok:true,message:row})),deny:(error='Not submitted')=>resolve(ok({ok:false,status:'rejected',peer,chatId,error}))}))
   }
   default: unexpected.push(path);return ok({})
  }
 }
}
for(const [name,engine] of [['wk',webkit],['chrome',chromium]]){
 const b=await engine.launch(engine===webkit?{}:{executablePath:process.argv[3],args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
 try{
  const html=readFileSync(new URL('../src/client.html',import.meta.url),'utf8')
  const p=await b.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844},serviceWorkers:'block'})
  const errors=[]
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  p.setDefaultTimeout(3500)
  await p.addInitScript(mock)
  await p.route('**/*',r=>r.request().url()==='https://chat.invalid/'?r.fulfill({contentType:'text/html',body:html}):r.abort())
  const peer=async id=>{await p.locator('#peers [data-peer='+id+']').click();await p.waitForFunction(()=>!!state.historyLoaded[state.selected])}
  const input=p.locator('#input'), pend=p.locator('.msg.pending')
  const send=async text=>{await input.fill(text);await p.click('#sendBtn')}
  await p.goto('https://chat.invalid/')
  await peer('blue')
  await send('Here')
  await p.evaluate(()=>{signal(posts[0].row);posts[0].lose()})
  await p.waitForTimeout(100)
  assert.equal(await input.inputValue(),'')
  assert.equal(await p.locator('.msg.out:not(.pending)').count(),1)
  assert.equal(await pend.count(),0)
  await send('same')
  await p.evaluate(()=>posts[1].lose())
  await p.waitForSelector('.pending.unknown')
  await send('same')
  await p.evaluate(()=>{signal({...posts[1].row,id:101,chatId:crypto.randomUUID()});signal({...posts[1].row,id:102,peer:'green'});signal(posts[2].row);posts[2].answer()})
  assert.equal(await pend.count(),1)
  assert.equal(await pend.getAttribute('data-chat-id'),await p.evaluate(()=>posts[1].row.chatId))
  await input.fill('new draft')
  await p.evaluate(()=>signal(posts[1].row))
  assert.equal(await pend.count(),0)
  assert.equal(await input.inputValue(),'new draft')
  await send('slow')
  await input.fill('another draft')
  await p.click('#back');await peer('green');await input.fill('green draft')
  await p.evaluate(()=>posts[3].answer())
  assert.equal(await input.inputValue(),'green draft')
  await p.click('#back');await peer('blue')
  assert.equal(await input.inputValue(),'another draft')
  assert.equal(await pend.count(),0)
  await send('reject')
  await p.evaluate(()=>posts[4].deny())
  await p.click('.edit-send')
  assert.equal(await input.inputValue(),'reject')
  await send('receipt only')
  await p.evaluate(()=>{sessionStorage.setItem('fixture',JSON.stringify([posts[5].row]));posts[5].lose()})
  await pend.waitFor({state:'detached'})
  await send('reload')
  await p.evaluate(()=>posts[6].lose())
  await p.waitForSelector('.unknown')
  assert.equal(await p.evaluate(()=>posts.length),7)
  const last=await p.evaluate(()=>posts[6].row)

  await p.reload();await peer('blue')
  assert.match(await pend.innerText(),/reload/)
  await p.click('.check-send')
  assert.equal(await p.evaluate(()=>posts.length),0)
  await p.evaluate(row=>sessionStorage.setItem('fixture',JSON.stringify([row])),last)
  await p.reload();await peer('blue')
  assert.equal(await pend.count(),0)
  assert.equal(await input.inputValue(),'')
  assert.equal(await p.evaluate(()=>posts.length),0)
  await send('double click')
  await p.evaluate(()=>{document.querySelector('#sendBtn').click();document.querySelector('#sendBtn').click()})
  assert.equal(await p.evaluate(()=>posts.length),1)
  await p.evaluate(()=>signal({...posts[0].row,id:300}))
  await input.fill('do not overwrite')
  await p.evaluate(()=>posts[0].lose())
  assert.equal(await input.inputValue(),'do not overwrite')
  await send(' \tFirst\n')
  await p.evaluate(()=>posts.at(-1).deny('subagent-view'))
  await p.waitForFunction(()=>document.querySelector('#sendError').innerText.includes('iapeer attach blue codex'))
  assert.equal(await input.inputValue(),' \tFirst\n')
  await send('later')
  await input.fill('new draft')
  await p.evaluate(()=>posts.at(-1).deny('subagent-view'))
  await p.waitForFunction(()=>document.querySelector('#sendError').innerText.includes('iapeer attach blue codex'))
  assert.equal(await input.inputValue(),'new draft')
  assert.equal(await p.evaluate(()=>posts.length),3)
  await send('interrupted')
  await p.reload();await peer('blue')
  assert.match(await pend.innerText(),/interrupted/)
  assert.equal(await p.evaluate(()=>posts.length),0)
  assert.deepEqual(errors,[])
  console.log(name,'race/identical/mismatch/drafts/HTTP-only/explicit denial/reload/status PASS')
  await p.close()
 }finally{await b.close()}
}
