// node tests/pdf-scroll.mjs <package root> <playwright-core directory> wk|chrome [screenshot directory]
// A fresh browser context, intercepted synthetic Gate and real packaged PDF.js.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

// ASCII only: the xref offsets and stream lengths below are byte counts.
// Page 9 changes orientation; apply the inverse rotation to its contents.
function report(){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>']
  const pages=[]
  for(let n=1;n<=30;n++){
    const rotated=n===9,w=rotated?842:595,h=rotated?595:842
    const ink='0.09 0.16 0.25',teal='0.03 0.43 0.43'
    let body=rotated?'0 1 -1 0 595 0 cm\n':''
    const box=(x,y,a,b,color)=>body+=color+' rg '+x+' '+y+' '+a+' '+b+' re f\n'
    const line=(x,y,size,text,font=1,color=ink)=>body+=color+' rg BT /F'+font+' '+size+' Tf '+x+' '+y+' Td ('+text+') Tj ET\n'
    line(42,h-53,15,'FIELD NOTES     /     WATER QUALITY',2,teal)
    line(42,h-112,34,'Station '+n+' readings',2)
    line(42,h-154,19,'Daily samples from the upstream sensor.',1)
    line(42,h-181,19,'Values are reported as a percentage of baseline.',1)
    const values=Array.from({length:6},(_,i)=>48+(n*9+i*13)%51)
    for(const [i,value] of values.entries()){
      const y=h-235-i*39
      line(42,y,17,'Day '+(i+1))
      box(127,y,w-275,14,'0.93 0.95 0.96')
      box(127,y,(w-275)*value/100,14,teal)
      line(w-115,y,17,value+'%',2)
    }
    if(!rotated){
      box(42,208,w-84,130,'0.93 0.96 0.96')
      line(64,300,14,'SIX-DAY MEAN',2,teal)
      line(64,241,38,(values.reduce((a,b)=>a+b)/values.length).toFixed(1)+'%',2)
      line(292,300,14,'OBSERVED RANGE',2,teal)
      line(292,241,38,Math.min(...values)+' - '+Math.max(...values)+'%',2)
      line(42,157,17,'Method',2)
      line(42,127,17,'One sample at noon each day. All six readings were valid.')
    }
    box(42,72,w-84,1,'0.7 0.76 0.81')
    line(42,43,15,'RIVER SURVEY     /     SAMPLE DATA',2)
    line(w-108,43,15,n+' / 30')
    const stream=objects.push('<< /Length '+body.length+' >>\nstream\n'+body+'endstream')
    const page=objects.push('<< /Type /Page /Parent 2 0 R /Contents '+stream+' 0 R'+(rotated?' /Rotate 90':'')+' >>')
    pages.push(page+' 0 R')
  }
  objects[1]='<< /Type /Pages /Count 30 /Kids ['+pages.join(' ')+'] /MediaBox [0 0 595 842] '+
    '/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>'
  let pdf='%PDF-1.4\n'
  const offsets=objects.map((object,i)=>{
    const at=pdf.length
    pdf+=(i+1)+' 0 obj\n'+object+'\nendobj\n'
    return String(at).padStart(10,'0')+' 00000 n \n'
  })
  const xref=pdf.length,size=objects.length+1
  pdf+='xref\n0 '+size+'\n0000000000 65535 f \n'+offsets.join('')
  return Buffer.from(pdf+'trailer\n<< /Size '+size+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n')
}

const [root,pw,engine,shots]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const html=readFileSync(resolve(root,'src/client.html'),'utf8')
const family='b'.repeat(32),pdf=report()
const file={name:'River survey.pdf',token:'a'.repeat(64),index:0}
const message={id:1,peer:'echo',dir:'in',text:'',ts:new Date().toISOString(),files:[file]}
const browser=await (engine==='wk'?webkit:chromium).launch(engine==='wk'?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  const portrait={width:402,height:874}
  const p=await browser.newPage({viewport:portrait,hasTouch:true,isMobile:true,serviceWorkers:'block'})
  p.setDefaultTimeout(8000)
  const errors=[],modules=[]
  let originals=0,roots=0
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  p.on('download',()=>errors.push('unexpected download'))
  p.on('popup',()=>errors.push('unexpected popup'))
  await p.addInitScript(family=>{
    window.gateReady=window.gateContinuity=true
    window.gateVerifiedFamily=family
    window.EventSource=class extends EventTarget{close(){}}
    Object.defineProperty(navigator,'standalone',{value:true})
  },family)
  await p.context().route(/^https?:/,route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname,h=req.headers()
    const json=body=>route.fulfill({json:body})
    const unexpected=()=>{errors.push(path+url.search);return route.abort()}
    if(req.method()!=='GET'||url.origin!=='https://chat.invalid')return unexpected()
    if(path==='/'){roots++;return route.fulfill({contentType:'text/html',body:html})}
    if(path==='/pdf-display.js'||path==='/pdf-worker.mjs'){
      if(url.search||h.range)return unexpected()
      modules.push(path)
      return route.fulfill({contentType:'text/javascript',body:readFileSync(resolve(root,'vendor/pdfjs',path.slice(1)))})
    }
    if(path==='/api/meta')return json({owner:'demo',accessProfile:'gate-v1',sessionFamily:family,ownerFeatures:{files:1}})
    if(path==='/api/fleet/snapshot')return json({peers:[{personality:'echo',intelligence:'artificial',runtimes:[]}]})
    if(path==='/api/turns')return json({turns:[],hasOlder:false})
    if(path==='/api/messages')return json({messages:url.searchParams.get('peer')==='echo'?[message]:[],sessionStarts:[],hasOlder:false})
    if(path.startsWith('/api/owner-file/')){
      if(path!=='/api/owner-file/echo/1/0/'+file.token||h['x-owner']!=='1'||h['x-session-family']!==family||
        req.isNavigationRequest()||h.range)return unexpected()
      if(url.search==='?size=1')return route.fulfill({body:'',headers:{'Content-Length':'0','X-File-Size':String(pdf.length)}})
      if(url.search)return unexpected()
      originals++
      return route.fulfill({body:pdf,headers:{'Content-Length':String(pdf.length),'Content-Type':'application/octet-stream',
        'Content-Disposition':'attachment; filename="attachment.bin"'}})
    }
    if(path.startsWith('/api/file/'))return unexpected()
    return json({})
  })
  await p.goto('https://chat.invalid/')
  await p.tap('.peer[data-peer=echo]')
  await p.fill('#input','Unsent draft')
  await p.evaluate(()=>{
    window.peakSheets=0
    const root=document.getElementById('docContent')
    new MutationObserver(()=>{peakSheets=Math.max(peakSheets,root.querySelectorAll('canvas').length)})
      .observe(root,{childList:true,subtree:true})
  })
  assert.deepEqual([originals,modules],[0,[]])
  await p.tap('.bound-file.document')
  const sheet=n=>'#docContent.pdf > .pdf-sheet[data-page="'+n+'"]'
  const painted=async n=>{
    await p.waitForFunction(({selector,n})=>{
      const page=document.querySelector(selector)
      return page?.querySelector('canvas')?.width>100&&page.querySelector('.pdf-text')?.textContent.includes('Station '+n+' readings')
    },{selector:sheet(n),n})
  }
  const reading=n=>p.waitForFunction(n=>document.getElementById('docPage').textContent===n+' / 30',n)
  const go=async n=>{
    // Jump by estimated height first: distant sheets need not exist in the DOM.
    await p.evaluate(n=>{
      const el=document.getElementById('docScroll')
      el.scrollTop=n===30?el.scrollHeight:el.scrollHeight*(n-1)/30
    },n)
    await painted(n)
    if(n!==1&&n!==30)await p.locator(sheet(n)).evaluate(page=>{
      const el=document.getElementById('docScroll')
      const rect=page.getBoundingClientRect(),offset=rect.top-el.getBoundingClientRect().top
      // Keep the top of a normal sheet on the reading edge across a resize.
      // A short landscape sheet must be centred to own the page indicator.
      el.scrollTop+=offset+(rect.height<el.clientHeight*.45?rect.height/2-el.clientHeight*.45:0)
    })
    await reading(n)
  }
  await painted(1)
  await reading(1)
  await painted(2)
  assert.deepEqual(modules,['/pdf-display.js','/pdf-worker.mjs'])
  assert.equal(originals,1)
  // Drag over the real text layer, rather than manufacturing a DOM Range.
  const line=text=>p.locator(sheet(1)+' .pdf-text span').filter({hasText:text}).boundingBox()
  const first=await line('Daily samples'),last=await line('Values are')
  await p.mouse.move(first.x+2,first.y+first.height/2)
  await p.mouse.down()
  await p.mouse.move(last.x+last.width-2,last.y+last.height/2,{steps:10})
  await p.mouse.up()
  assert.match(await p.evaluate(()=>getSelection().toString()),/upstream sensor\.\s*Values are reported as a percentage of baseline/)
  await p.evaluate(()=>{
    getSelection().removeAllRanges()
    const el=document.getElementById('docScroll')
    el.scrollTop=el.clientHeight*.23
  })
  await reading(1)
  if(shots){
    await p.waitForFunction(()=>getComputedStyle(document.getElementById('docPage')).opacity==='0')
    await p.screenshot({path:resolve(shots,engine+'-pdf-seam-402.png'),scale:'css'})
  }
  await go(9)
  assert(await p.locator(sheet(9)+' canvas').evaluate(c=>c.width>c.height),'Rotated page')
  assert(await p.locator(sheet(9)+' .pdf-text span').filter({hasText:'Station 9'}).evaluate(title=>{
    const page=title.closest('.pdf-sheet').getBoundingClientRect(),s=title.getBoundingClientRect()
    const scale=page.width/842,baseline=page.top+112*scale
    return Math.abs(s.left-page.left-42*scale)<2&&s.top<=baseline&&s.bottom>=baseline
  }),'Text aligned to the rotated page')
  await go(15)
  for(const viewport of [{width:874,height:402},portrait]){
    await p.setViewportSize(viewport)
    await p.waitForFunction(({selector,width})=>{
      const el=document.getElementById('docScroll'),page=document.querySelector(selector)
      const canvas=page?.querySelector('canvas')
      return el.clientWidth===width&&canvas&&Math.abs(el.scrollTop-page.offsetTop)<=3&&
        Math.abs(canvas.height/canvas.width-842/595)<.01
    },{selector:sheet(15),width:viewport.width})
    await painted(15)
    await reading(15)
  }
  // Change the active window faster than every background page can paint.
  await p.evaluate(async()=>{
    const el=document.getElementById('docScroll')
    for(const fraction of [.8,.1,.7,.3,.9]){
      el.scrollTop=el.scrollHeight*fraction
      await new Promise(requestAnimationFrame)
    }
  })
  await go(30)
  assert.equal(await p.locator(sheet(1)).count(),0)
  await go(1)
  assert.equal(await p.locator(sheet(30)).count(),0)
  const peak=await p.evaluate(()=>peakSheets)
  assert(peak>=2&&peak<=10,'Unbounded canvas count: '+peak)
  const width=()=>p.locator('#docScroll').evaluate(el=>el.scrollWidth)
  const before=await width(),box=await p.locator(sheet(1)).boundingBox()
  await p.mouse.dblclick(box.x+box.width*.3,box.y+box.height*.58)
  assert(await width()>before*1.5,'Double-click the white margin to zoom')
  assert(await p.evaluate(()=>window.getSelection().isCollapsed),'Zoom must not also select the paper')
  const wheel=deltaY=>p.locator('#docScroll').evaluate((el,deltaY)=>{
    return !el.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,ctrlKey:true,deltaY,clientX:201,clientY:300}))
  },deltaY)
  assert(await wheel(150))
  assert.equal(await width(),before)
  assert(await wheel(-50))
  assert(await width()>before*1.4)
  await p.tap('#docClose')
  await p.waitForFunction(()=>!isDocumentOpen()&&!goingBack&&selectedPeer==='echo'&&history.state.level===1)
  assert(await p.locator('#docContent').evaluate(root=>!root.childElementCount&&!root.style.height&&!root.style.transform))
  assert.equal(await p.inputValue('#input'),'Unsent draft')
  assert.deepEqual([originals,roots,errors],[1,1,[]])
  console.log(engine,'PASS: 30 pages, rotation, selection, resize, zoom, single PDF GET; peak canvases',peak)
}finally{await browser.close()}
