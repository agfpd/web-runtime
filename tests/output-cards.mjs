// node tests/output-cards.mjs <package root> <playwright-core directory> wk|chrome [screenshot directory]
// Synthetic incoming messages only. No daemon, Gate, filesystem grants or sends.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

const [root,pw,engine,shots]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const family='a'.repeat(32),revision='b'.repeat(32)
const row=(id,text,names=[],unavailableFiles=[])=>({
  id,dir:'in',peer:'echo',runtime:'codex',ts:new Date(2026,11,28,14,10+id).toISOString(),text,unavailableFiles,
  files:names.map((name,index)=>({name,index,token:(id*10+index).toString(16).padStart(64,'0')}))
})
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  for(const gate of [true,false]){
    const p=await browser.newPage({viewport:{width:gate?320:402,height:850},isMobile:true,hasTouch:true,
      colorScheme:gate?'light':'dark',serviceWorkers:'block'})
    p.setDefaultTimeout(6000)
    const messages=[
      row(1,':codex-file-citation{path="/example.txt" purpose="output"}'),
      row(2,'',[],['/test/Данные <заказа> & цены.pdf']),
      row(3,'**Готово.** Отчёт и таблица.',['Отчёт.docx','Данные.XLSX'],['Черновик.pdf'])
    ]
    // A full-profile row may combine a legacy slot and a grant with no legacy path.
    if(!gate)messages[2].attachments=['/test/Отчёт.docx']
    const live=row(4,'',['Итоги.md'])
    const errors=[],reads=[],originals=[]
    let recovering=true
    p.on('pageerror',e=>errors.push(e.message))
    p.on('popup',()=>errors.push('popup'))
    await p.addInitScript(({gate,family})=>{
      window.gateReady=window.gateContinuity=gate
      if(gate)window.gateVerifiedFamily=family
      window.EventSource=class extends EventTarget{close(){}}
      Object.defineProperty(window,'navigation',{value:undefined})
    },{gate,family})
    await p.route(/^https?:/,async route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname
      const json=body=>route.fulfill({json:body})
      if(req.method()!=='GET'||url.hostname!=='chat.invalid'){errors.push(path);return route.abort()}
      if(path==='/')return route.fulfill({body:html,contentType:'text/html'})
      if(path==='/api/meta')return json({owner:'demo',accessProfile:gate?'gate-v1':'console-v1',sessionFamily:family,
        ownerFeatures:{files:1,tts:1,mediaThumb:1},toolDetails:1,mediaThumb:1,messagePage:40,turnPage:12})
      if(path==='/api/detail-mode')return json({enabled:false,revision})
      if(path==='/api/voice/health')return json({voice:true})
      if(path==='/api/fleet/snapshot')return json({peers:[{personality:'echo',intelligence:'artificial',runtimes:[],last_active_ms:Date.now()}]})
      if(path==='/api/turns')return json({turns:[],hasOlder:false})
      if(path==='/api/messages'){
        if(url.searchParams.get('after')==='2'){
          recovering=false
          return json({messages:[messages[2]],hasMore:false})
        }
        const rows=messages.map(m=>recovering&&m.id===3?{...m,outputPending:true,files:[],unavailableFiles:['Отчёт.docx']}:m)
        return json({messages:url.searchParams.has('peer')?rows:[],hasOlder:false,sessionStarts:[]})
      }
      if(path.startsWith('/api/owner-file/')){
        const [,,,peer,id,index,token]=path.split('/'),h=req.headers()
        const file=messages[id-1]?.files[index]
        if(peer!=='echo'||file?.token!==token||req.isNavigationRequest()||
           (gate?h['x-owner']!=='1'||h['x-session-family']!==family:h['x-iapeer-peer']!==peer))errors.push('invalid request')
        reads.push(id+'/'+index+url.search)
        if(url.search==='?thumb=1'&&id==='3')return route.fulfill({status:404})
        const body=Buffer.from('**'+file?.name+'**')
        if(url.search==='?size=1')return route.fulfill({body:'',headers:{'Content-Length':'0','X-File-Size':String(body.length)}})
        if(url.search)errors.push(url.search)
        originals.push(file?.name)
        return route.fulfill({body,headers:{'Content-Type':'application/octet-stream','Content-Length':String(body.length),
          'Content-Disposition':'attachment; filename="attachment.bin"'}})
      }
      if(path.startsWith('/api/file/'))errors.push('unbound download')
      return json({})
    })
    const msg=id=>p.locator('.msg[data-row="'+id+'"]')
    const enter=async()=>{
      if(gate)await p.waitForFunction(()=>chatPrepared('echo'))
      await p.tap('.peer[data-peer=echo]')
      await msg(3).locator('.bound-file').first().waitFor()
      await p.waitForFunction(()=>detailMode?.enabled===false&&!isHistoryLoading('echo'))
      assert.equal(await msg(1).locator('.file-card,.bound-file').count(),0)
      assert.equal(await msg(1).locator('.mtext').innerText(),messages[0].text)
      assert.equal(await msg(2).locator('.file-name').textContent(),'Данные <заказа> & цены.pdf')
      assert.equal(await msg(3).locator('.mtext strong').textContent(),'Готово.')
      assert.equal(await msg(3).locator('.spk').count(),1)
      assert.equal(await msg(3).locator('.bound-file').count(),2)
      const unavailable=p.locator('.file-unavailable')
      assert.deepEqual(await unavailable.locator('.file-meta').allTextContents(),['Файл недоступен','Файл недоступен'])
      assert.equal(await unavailable.locator('button,a,.file-size,[data-index]').count(),0)
      assert(!await p.locator('#log').evaluate(el=>el.innerHTML.includes('/test/')))
      assert.equal(await p.locator('#log .file-meta').evaluateAll(nodes=>nodes.some(n=>n.scrollWidth>n.clientWidth+1)),false)
    }
    const verifyLive=async()=>{
      await msg(4).locator('.document').waitFor()
      for(const id of [2,4]){
        assert.equal(await msg(id).locator('.mtext:visible,.spk').count(),0)
        assert(await msg(id).locator('.mmeta').isVisible())
      }
      await p.evaluate(revision=>{
        summaryStream.dispatchEvent(new MessageEvent('detail-mode',{data:JSON.stringify({enabled:true,revision})}))
        renderLog(true)
      },revision)
      await p.waitForSelector('body.detailed .msg[data-row="4"] .document .file-size:not(:empty)')
      assert.equal(await msg(4).locator('.file-name').textContent(),'Итоги.md')
      assert.equal(await p.locator('.file-unavailable').count(),2)
    }
    await p.goto('https://chat.invalid/')
    await enter()
    assert.equal(recovering,false)
    messages.push(live)
    await p.evaluate(m=>esStream.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(m)})),live)
    await verifyLive()
    assert.deepEqual(originals,[])
    if(shots)await p.screenshot({path:resolve(shots,engine+'-output-'+(gate?'gate':'full')+'.png'),animations:'disabled'})
    await msg(4).locator('.document').tap()
    await p.waitForSelector('#docContent strong')
    await p.tap('#docClose')
    await p.waitForFunction(()=>!isDocumentOpen()&&!goingBack&&selectedPeer==='echo')
    await p.reload()
    await enter()
    await verifyLive()
    const download=p.waitForEvent('download')
    await msg(3).locator('.bound-file[data-index="1"]').tap()
    const saved=await download
    assert.equal(saved.suggestedFilename(),'Данные.XLSX')
    assert.equal(readFileSync(await saved.path(),'utf8'),'**Данные.XLSX**')
    await saved.delete()
    const docs=['docx','xlsx','pptx','csv','tsv','rtf','odt','ods','odp','txt','md','pdf']
    const other=['docm','xlsm','pptm','exe','js','html','svg','pdf.app']
    assert.deepEqual(await p.evaluate(ext=>ext.map(x=>downloadName('Report.'+x)),docs.concat(other)),
      docs.map(x=>'Report.'+x).concat(other.map(x=>'Report.'+x+'.bin')))
    assert(!reads.some(s=>s.startsWith('1/')||s.startsWith('2/')))
    assert.deepEqual(originals,['Итоги.md','Данные.XLSX'])
    assert.deepEqual(errors,[])
    await p.close()
    console.log(engine,gate?'Gate warm':'full','PASS: files-only, unavailable, live, detailed, reload, open and download')
  }
}finally{await browser.close()}
