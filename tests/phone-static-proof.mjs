// Local intercepted HTTPS, never contact a server.
import {readFileSync} from 'node:fs'
import {resolve,join} from 'node:path'
import assert from 'node:assert/strict'
const [,,pw,dir,out,engine='webkit']=process.argv
const browser=await (await import(resolve(pw,'index.mjs')))[engine].launch(engine==='chromium'?{executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'}:{})
const policy="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; worker-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const files={'index.html':'text/html;charset=utf-8','app.js':'text/javascript;charset=utf-8','style.css':'text/css','manifest.webmanifest':'application/manifest+json','icon.png':'image/png','apple-touch-icon.png':'image/png'}
const page=await browser.newPage({viewport:{width:402,height:874},isMobile:true,hasTouch:true})
page.setDefaultTimeout(3200)
const errors=[],seen=new Set()
page.on('pageerror',e=>errors.push(e.message))
page.on('console',m=>errors.push(m.text()))
await page.route('**/*',async r=>{
  const req=r.request(),u=new URL(req.url()),name=u.pathname.slice(1)||'index.html'
  if(u.origin!=='https://preview.invalid'||req.method()!=='GET'||!Object.hasOwn(files,name)){
    errors.push(req.url());return r.abort()
  }
  seen.add(name)
  return r.fulfill({body:readFileSync(join(dir,name)),contentType:files[name],headers:{'content-security-policy':policy}})
})
try{
  await page.goto('https://preview.invalid/')
  await page.locator('[data-peer="example-0"]').click()
  await page.locator('.outbound').waitFor()
  await page.locator('#input').fill('Synthetic')
  await page.locator('#attachBtn').click()
  await page.locator('#sendBtn').click()
  await page.locator('#micBtn').click()
  await page.locator('#pushBtn').click()
  await page.locator('#input').focus()
  await page.evaluate(()=>{
    for(const [key,value] of Object.entries({height:488,offsetTop:120}))Object.defineProperty(visualViewport,key,{value})
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await page.waitForTimeout(300)
  assert.equal(await page.locator('.chip').count(),8)
  assert.equal(await page.locator('#input').inputValue(),'Synthetic')
  assert.equal(await page.locator('#sendError').innerText(),'Preview only. Nothing sent.')
  await page.locator('header .title').tap()
  await page.waitForTimeout(320)
  assert.match(await page.locator('output').innerText(),/scale /)
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length,document.cookie]),[0,0,''])
  assert.deepEqual(errors,[])
}finally{console.log(engine,seen,errors.slice(0,4));await browser.close()}
