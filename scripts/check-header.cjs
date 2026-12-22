// Manual browser regression. Run with playwright-core on NODE_PATH and
// Chrome and Playwright WebKit installed. No live console or network.
const { chromium, webkit } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const html = fs.readFileSync(path.join(__dirname,'../src/client.html'),'utf8')
const [dest] = process.argv.slice(2)
async function run(name,browser) {
  try {
    const page=await browser.newPage({viewport:{width:1440,height:860},deviceScaleFactor:2,colorScheme:'dark'})
    page.setDefaultTimeout(5000)
    const errors=[]
    page.on('pageerror',e=>errors.push(e))
    await page.route('**/*',r=>{
      if(r.request().resourceType()==='eventsource')return // fixture: keep streams connecting, not failed
      const uri=new URL(r.request().url()).pathname
      if(uri==='/')return r.fulfill({contentType:'text/html',body:html})
      if(uri==='/api/meta')return r.fulfill({json:{owner:'example',runtime:'web',accessProfile:'console-v1'}})
      if(uri==='/api/fleet/snapshot')return r.fulfill({json:{peers:[]}})
      return r.fulfill({json:{messages:[],turns:[],peers:[]}})
    })
    await page.goto('http://127.0.0.1/')
    await page.waitForSelector('#directoryRow header #settingsOpen')
    for(const width of [1440,721,720,402,1280]){
      await page.setViewportSize({width,height:860})
      const wide=width>720
      await page.waitForSelector((wide?'#directoryRow header':'#searchRow')+' #settingsOpen')
      const [a,b]=await page.evaluate(()=>['statusKey','settingsOpen'].map(id=>{
        const el=document.getElementById(id),r=el.getBoundingClientRect(),g=el.querySelector('svg')?.getBoundingClientRect()
        return {w:r.width,h:r.height,x:r.x,y:r.y,icon:g&&[g.width,g.height,g.x-r.x,g.y-r.y],
          border:getComputedStyle(el).border,radius:getComputedStyle(el).borderRadius}
      }))
      console.log(name,width,a.w,a.h,b.w,b.h,'axis delta',wide?a.y+a.h/2-b.y-b.h/2:'-', 'gap',wide?b.x-a.x-a.w:'-')
      if(dest&&width===1440)await page.locator('#directoryRow').screenshot({path:path.join(dest,name+'.png')})
      if(!wide){
        assert.equal(a.w,0);assert.equal(b.h,b.w);assert.ok(b.w>=44);continue
      }
      assert.deepEqual([a.w,a.h,b.w,b.h,b.x-a.x-a.w],[38,38,38,38,10])
      assert.equal(a.y,b.y);assert.equal(a.border,b.border);assert.equal(a.radius,b.radius)
      for(const c of [a,b])assert.deepEqual(c.icon,[22,22,8,8])
      await page.click('#statusKey')
      assert(await page.isVisible('#legend'))
      await page.click('#settingsOpen')
      assert(await page.isVisible('#settings'))
      await page.click('#settingsClose')
    }
    assert.deepEqual(errors,[])
  } finally {await browser.close()}
}
;(async()=>{
  await run('chrome',await chromium.launch({channel:'chrome'}))
  await run('webkit',await webkit.launch())
})().catch(err=>{console.error(err);process.exitCode=1})
