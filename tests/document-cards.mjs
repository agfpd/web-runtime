// node tests/document-cards.mjs <package root> <playwright-core directory> wk|chrome [screenshot directory]
// Synthetic Gate only. Nothing is posted, no owner session or real file is used.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

const [root,pw,engine,shots]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQIHWNgYAAAAAMAAU9ICq8AAAAASUVORK5CYII=','base64')
const family='a'.repeat(32)
const report='Сравнительный отчёт по подразделениям за декабрь — итоговая редакция'
const row=(id,dir,text,names)=>({
  peer:'echo',dir,id,text,ts:new Date(2026,11,28,14,15+id).toISOString(),chatId:crypto.randomUUID(),
  files:names.map((name,index)=>({name,index,token:(id*10+index).toString(16).padStart(64,'0')}))
})
const messages=[
  row(1,'out','Снимок и описание',['photo.png','Описание.md']),
  row(2,'out','Сверь с прошлой версией',[report+' 25-12-26.PDF']),
  row(3,'in','**Готово.** Изменения отметил в отчёте. Ниже — текст и исходные данные.',[report+' 26-12-26.txt','Данные.zip']),
  row(4,'in','',['/private/tmp/Резюме & выводы.md'])
]
const originals={'3/0':Buffer.alloc(2036,32),'3/1':Buffer.alloc(134400)}
originals['3/0'].write('# Отчёт')
originals['3/1'].write('zip fixture')
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  for(const width of [320,402,430]){
    const p=await browser.newPage({viewport:{width,height:850},hasTouch:true,isMobile:true,serviceWorkers:'block',
      colorScheme:width===402?'dark':'light'})
    p.setDefaultTimeout(6000)
    const errors=[],reads=[]
    p.on('pageerror',e=>errors.push(e.message))
    p.on('popup',()=>errors.push('popup'))
    await p.addInitScript(family=>{
      window.gateReady=window.gateContinuity=true
      window.gateVerifiedFamily=family
      window.EventSource=class extends EventTarget{close(){}}
      Object.defineProperty(window,'navigation',{value:undefined})
      Object.defineProperty(navigator,'standalone',{value:true})
    },family)
    await p.route(/^https?:/,async route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname
      const json=body=>route.fulfill({json:body})
      if(req.method()!=='GET'||url.hostname!=='chat.invalid'){errors.push(path);return route.abort()}
      if(path==='/')return route.fulfill({contentType:'text/html',body:html})
      if(path==='/api/meta')return json({owner:'demo',accessProfile:'gate-v1',sessionFamily:family,ownerFeatures:{files:1,tts:1}})
      if(path==='/api/fleet/snapshot')return json({peers:[{personality:'echo',intelligence:'artificial',runtimes:[]}]})
      if(path==='/api/turns')return json({turns:[],hasOlder:false})
      if(path==='/api/messages')return json({messages,hasOlder:false,sessionStarts:[]})
      if(path.startsWith('/api/owner-file/')){
        const [,,,peer,id,index,token]=path.split('/'),h=req.headers()
        if(peer!=='echo'||messages[id-1]?.files[index]?.token!==token||h['x-owner']!=='1'||
           h['x-session-family']!==family||req.isNavigationRequest())errors.push('invalid request')
        if(url.search==='?size=1')return route.fulfill({body:'',headers:{'Content-Length':'0',
          'X-File-Size':id==='2'?'2516582':index==='1'?'134400':'2036'}})
        const preview=/^\?(thumb|preview)=1$/.test(url.search)
        if(preview&&id==='3'&&index==='1')return route.fulfill({status:404})
        const body=preview&&id==='1'&&index==='0'?png:!url.search&&originals[id+'/'+index]
        if(!body){errors.push(id+'/'+index+url.search);return route.abort()}
        if(!preview)reads.push(id+'/'+index)
        return route.fulfill({body,headers:{'Content-Type':'application/octet-stream','Content-Length':String(body.length),
          'Content-Disposition':'attachment; filename="attachment.bin"',...preview?{'X-Photo-Preview':'png'}:{}}})
      }
      if(path.startsWith('/api/file/'))errors.push('unbound download')
      return json({})
    })
    await p.goto('https://chat.invalid/')
    await p.tap('.peer[data-peer=echo]')
    const row=id=>p.locator('.msg[data-row="'+id+'"]')
    await p.waitForSelector('.album img[src]')
    await p.waitForFunction(()=>document.querySelectorAll('.bound-file:not([hidden]) .file-size:not(:empty)').length===5)
    assert.equal(await row(1).locator('.bound-file:visible').count(),1)
    assert.equal(await row(2).locator('.file-size').textContent(),'2.4 MB')
    // Both dates and enough of the shared name to identify it must be visible.
    for(const [id,date] of [[2,'25-12-26'],[3,'26-12-26']]){
      assert(await row(id).locator('.document .file-name bdi').evaluate((stem,date)=>{
        const range=document.createRange()
        range.selectNodeContents(stem.lastChild)
        const box=stem.getBoundingClientRect(),end=range.getBoundingClientRect()
        return String(range)===date&&end.left>=box.left+30&&end.right<=box.right+1
      },date))
    }
    assert.equal(await row(3).locator('.spk').count(),1)
    assert.equal(await row(4).locator('.file-name').textContent(),'Резюме & выводы.md')
    assert.equal(await row(4).locator('[title*="/private"]').count(),0)
    assert.deepEqual(reads,[])
    assert.deepEqual(await p.locator('.msg.in').evaluateAll(rows=>rows.map(r=>getComputedStyle(r).backgroundColor)),
      ['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)'])
    assert(await p.locator('.msg').evaluateAll(rows=>rows.every(row=>{
      const last=[...row.querySelectorAll('.bound-file:not([hidden])')].at(-1)
      return last&&row.querySelector('.mmeta').getBoundingClientRect().top>=last.getBoundingClientRect().bottom
    })))
    const picker=p.waitForEvent('filechooser')
    await p.tap('#attachBtn')
    const chooser=await picker
    assert(chooser.isMultiple())
    await chooser.setFiles([{name:report+'.pdf',mimeType:'application/pdf',buffer:Buffer.alloc(205000)},
      {name:'План.txt',mimeType:'text/plain',buffer:Buffer.alloc(1210)}])
    await p.waitForSelector('#chips .file-chip:nth-child(2)')
    await p.fill('#input','Вот ещё два файла')
    await p.evaluate(()=>{$('input').blur();jumpLatest()})
    assert.deepEqual(await p.locator('#chips .csize').allTextContents(),['200.2 KB','1.2 KB'])
    // Outgoing bubble tails extend 5px; check their actual controls and text instead.
    assert.deepEqual(await p.locator('#log,.mtext,.file-card,.file-name>span,.file-meta,.bound-file:visible,.file-share,.file-chip')
      .evaluateAll(nodes=>nodes.filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>[n.className,n.clientWidth,n.scrollWidth])),[])
    assert(await p.locator('.bound-file:visible,.file-share,.file-chip button,.spk').evaluateAll(nodes=>
      nodes.every(n=>n.offsetWidth>=44&&n.offsetHeight>=44)))
    if(shots)await p.screenshot({path:resolve(shots,engine+'-cards-'+width+'.png'),animations:'disabled'})
    await p.tap('#chips .file-chip:first-child button')
    assert.deepEqual(await p.locator('#chips .cname').allTextContents(),['План.txt'])
    await p.fill('#input','Дополнил план')
    // Check routing independently of the viewer's own save and history tests.
    await p.evaluate(()=>{
      const original=openDocument
      window.opens=[]
      openDocument=(id,f,share)=>{opens.push([id,f.index,!!share]);if(!share)original(id,f)}
      for(const b of document.querySelectorAll('.bound-file,.file-share'))b.click()
    })
    assert.deepEqual(await p.evaluate(()=>opens),[])
    await row(2).locator('.file-share').tap()
    await row(3).locator('.document').tap()
    await p.waitForSelector('#docViewer[open]')
    assert.deepEqual(await p.evaluate(()=>opens),[[2,0,true],[3,0,false]])
    await p.waitForFunction(()=>!!reader?.blob)
    await p.tap('#docClose')
    await p.waitForFunction(()=>!reader&&!goingBack)
    const zip=row(3).locator('.bound-file[data-index="1"]')
    const before=await zip.innerHTML(),download=p.waitForEvent('download')
    await zip.tap()
    const saved=await download
    assert.equal(saved.suggestedFilename(),'Данные.zip')
    assert.deepEqual(readFileSync(await saved.path()),originals['3/1'])
    await saved.delete()
    assert.equal(await zip.innerHTML(),before)
    assert.equal(await p.inputValue('#input'),'Дополнил план')
    assert.deepEqual(await p.locator('#chips .cname').allTextContents(),['План.txt'])
    assert.deepEqual(reads,['3/0','3/1'])
    assert.deepEqual(errors,[])
    await p.close()
    console.log(engine,width,'PASS: cards, album, size, speech, drafts, open, save action and ZIP')
  }
}finally{await browser.close()}
