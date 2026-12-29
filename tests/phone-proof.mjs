// node tests/phone-proof.mjs /path/to/playwright-core http://127.0.0.1:PORT/phone-check/ /tmp/prefix [webkit|chromium] [baseline]
import { resolve } from 'node:path'
const [,,pw,url,out,engine='webkit']=process.argv
if(new URL(url).hostname!=='127.0.0.1') throw Error('Loopback preview only')
const browser=await (await import(resolve(pw,'index.mjs')))[engine].launch(engine==='chromium'?{executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'}:{})
console.log(engine,browser.version())
const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844}})
page.setDefaultTimeout(4000)
page.on('pageerror',e=>console.log('error',e.message))
const pause=()=>page.waitForTimeout(180)
const clearFiles=()=>page.evaluate(()=>{
  if(typeof replaceDraftFiles==='function')replaceDraftFiles([])
  else state.pendingFiles=[] // pre-module baseline
  renderChips()
})
const shot=name=>page.screenshot({path:out+'-'+name+'.png'})
const measure=async name=>{
  console.log(name,await page.evaluate(()=>{
    const q=s=>document.querySelector(s), rect=s=>q(s).getBoundingClientRect()
    const bottom=visualViewport.height+visualViewport.offsetTop, log=q('#log')
    return {overflow:document.documentElement.scrollWidth-innerWidth,field:q('#input').offsetWidth,
      header:q('header').scrollWidth-innerWidth,peers:q('#peers').clientHeight,
      hidden:Math.max(0,Math.round(rect('#composerWrap').bottom-bottom)),inputFont:getComputedStyle(q('#input')).fontSize,
      focus:document.activeElement.id||document.activeElement.className,
      space:Math.round(rect('#composerWrap').top-rect('#chatHeader').bottom),
      tail:Math.round(log.scrollHeight-log.scrollTop-log.clientHeight),
      files:q('#chips').scrollWidth-q('#chips').clientWidth, side:q('#sidebar').offsetWidth}
  }))
  await shot(name)
}
const go=async(query='')=>{await page.goto(url+query);await pause()}
const select=async()=>{await page.locator('[data-peer="example-0"]').click();await page.waitForSelector('#log .msg');await pause()}
const keyboard=async(height,top=0,scale=1)=>{
  await page.evaluate(([height,top,scale])=>{
    for(const [key,value] of Object.entries({height,offsetTop:top,scale})) Object.defineProperty(visualViewport,key,{value,configurable:true})
    visualViewport.dispatchEvent(new Event('resize')); visualViewport.dispatchEvent(new Event('scroll'))
  },[height,top,scale])
  await pause()
}
try{
  await go('?busy')
  await measure('busy')
  await page.evaluate(()=>document.querySelector('.apv-reason').focus())
  await page.keyboard.type('keep')
  await page.waitForTimeout(1250)
  console.log('approval focus',await page.evaluate(()=>document.activeElement.className))
  await go()
  await measure('list')
  await select()
  await measure('chat')
  await page.locator('#input').fill('sample draft')
  await keyboard(436)
  await measure('key')
  await page.locator('#input').fill('multi line text '.repeat(35))
  await page.evaluate(()=>addFiles(Array.from({length:20},(_,i)=>new File(['abc'],'long-file-name'.repeat(8)+i+'.txt'))))
  await pause()
  await measure('files')
  await clearFiles()
  await page.setViewportSize({width:844,height:390})
  await keyboard(192)
  await measure('land')
  await keyboard(192,65)
  console.log('offset',await page.evaluate(()=>[document.querySelector('header').getBoundingClientRect().top,document.querySelector('#composerWrap').getBoundingClientRect().bottom]))
  await page.setViewportSize({width:667,height:375})
  await keyboard(157)
  await page.evaluate(async()=>{
    const style=document.querySelector('style')
    style.textContent=style.textContent.replace(/env\(safe-area-inset-(left|right)[^)]*\)/g,'var(--test-side,0px)')
    document.documentElement.style.setProperty('--test-side','47px')
    await addFiles(Array.from({length:8},(_,i)=>new File(['abc'],'attachment'.repeat(16)+i+'.txt')))
    showSendError('Example error '.repeat(45))
  })
  await pause()
  await measure('short')
  if(process.argv[6]!=='baseline' && !await page.evaluate(()=>{
    const q=s=>document.querySelector(s)
    const targets=['#back','#peerWarn','#chatPeer','#limits','#peerAvatar'].map(id=>q(id).getBoundingClientRect())
    return targets.every((r,i)=>r.width&&r.height&&(!i||r.left>=targets[i-1].right)) &&
      targets[0].left>=47 && targets.at(-1).right<=innerWidth-47 &&
      q('#sendError').clientHeight && q('#log').clientHeight>=44 && q('#input').clientWidth>=120 &&
      document.activeElement===q('#input') && q('#composerWrap').getBoundingClientRect().bottom<=158 &&
      document.documentElement.scrollWidth<=innerWidth
  })) throw Error('Low landscape viewport lost log, focus or composer')
  if(process.argv[6]!=='baseline' && !await page.evaluate(()=>{
    const limits=document.querySelector('#limits')
    const agent=fleetPeer(selectedPeer)
    agent.runtimes.push({runtime:'claude',status:'asleep',agent:true},{runtime:'opencode',status:'stopped',agent:true})
    loadLimits(false)
    limits.click()
    const list=document.querySelector('#limitDetails')
    list.scrollTop=list.scrollHeight
    return list.querySelectorAll('tbody tr').length===3 && list.scrollTop+list.clientHeight>=list.scrollHeight-1 &&
      list.getBoundingClientRect().bottom<=visualViewport.height+visualViewport.offsetTop &&
      limits.scrollWidth<=limits.clientWidth && getComputedStyle(limits).pointerEvents==='auto' &&
      document.querySelector('#log').clientHeight>=44
  })) throw Error('Landscape limits unavailable or obscuring history')
  await page.evaluate(()=>{document.documentElement.style.removeProperty('--test-side');clearLimits()})
  await clearFiles()
  await page.evaluate(()=>showSendError(''))
  await page.setViewportSize({width:320,height:568})
  await keyboard(305)
  await measure('narrow')
  await page.evaluate(()=>{document.querySelector('#back').click();selectPeer('example-2')})
  console.log('other peer draft length',await page.locator('#input').evaluate(e=>e.value.length))
  await go('?error')
  await measure('offline')
} finally {await browser.close()}
