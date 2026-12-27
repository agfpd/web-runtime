// node tests/slow-snapshot.mjs <package> <playwright-core directory> wk|chrome
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {readFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const [pkg,pw,engine]=process.argv.slice(2)
const {webkit,chromium}=await import(resolve(pw,'index.mjs'))
const client=readFileSync(resolve(pkg,'src/client.html'))
const mobile=engine==='wk'
const browser=await (mobile?webkit:chromium).launch(mobile?{}:{channel:'chrome',args:['--disable-background-networking']})
try{
  for(const storm of [true,false]){
    const errors=[],requested=[]
    let stream,timer,events=0,active=0,peak=0,latest='echo'
    const pulse=()=>{
      latest='echo-'+(++events)
      stream.write('event: '+(events%2?'turn-started':'turn-ended')+'\ndata: {}\n\n')
    }
    const server=createServer(async(req,res)=>{
      const path=new URL(req.url,'http://127.0.0.1').pathname
      res.setHeader('cache-control','no-store')
      if(req.method!=='GET'){errors.push(req.method);res.writeHead(405).end();return}
      if(path==='/'){
        res.setHeader('content-security-policy',"connect-src 'self'; img-src 'self' blob: data:; font-src 'self' data:; media-src 'self' blob: data:")
        res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(client)
        return
      }
      if(['/api/fleet/events','/api/activity/summary','/api/stream','/api/activity'].includes(path)){
        res.writeHead(200,{'content-type':'text/event-stream'}).write(': open\n\n')
        if(path==='/api/fleet/events'){
          if(stream)errors.push('unexpected fleet reconnect')
          stream=res
          if(storm&&!timer)timer=setInterval(()=>{if(requested.length)pulse()},150)
          res.on('close',()=>clearInterval(timer))
        }
        return
      }
      res.setHeader('content-type','application/json')
      const json=data=>res.end(JSON.stringify(data))
      if(path==='/api/meta')return json({owner:'demo',sessionFamily:'d'.repeat(32),accessProfile:'gate-v1',turnPage:12,messagePage:40})
      if(path==='/api/messages')return json({messages:[],sessionStarts:[],hasOlder:false})
      if(path==='/api/turns')return json({turns:[],hasOlder:false})
      if(path==='/api/fleet/snapshot'){
        // Capture at request time, not at delivery: updates during either
        // slow read must be coalesced, not dropped or fetched in parallel.
        const personality=latest,n=requested.push(personality)
        peak=Math.max(peak,++active)
        if(n===1)await sleep(1350)
        if(storm&&n===2){
          await sleep(950)
          clearInterval(timer)
          if(stream&&!stream.destroyed)pulse()
          await sleep(400)
        }
        active--
        return json({peers:[{personality,intelligence:'artificial',default_runtime:'codex',
          runtimes:[{runtime:'codex',status:'live',agent:true}]}]})
      }
      json({})
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const origin='http://127.0.0.1:'+server.address().port
    const page=await browser.newPage({viewport:{width:375,height:812},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'})
    try{
      page.on('pageerror',e=>errors.push(e.message))
      page.on('request',r=>{if(!r.url().startsWith(origin+'/')&&!/^(data|blob):/.test(r.url()))errors.push('unexpected destination')})
      await page.addInitScript(()=>{
        window.gateReady=true
        window.gateKeepPreviews=()=>true
        const observer=new MutationObserver(()=>{
          if(!document.querySelector('.peer[data-peer="echo"]'))return
          window.firstRow=performance.now()
          observer.disconnect()
        })
        observer.observe(document,{childList:true,subtree:true})
      })
      await page.goto(origin+'/',{waitUntil:'domcontentloaded'})
      await page.locator('.peer[data-peer="echo"]').waitFor({timeout:4000})
      assert(stream&&!stream.destroyed)
      if(storm){
        assert(events>0)
        await page.locator('.peer:not([data-peer="echo"])').first().waitFor({timeout:5000})
        assert(events>1)
        await page.locator('.peer[data-peer="'+latest+'"]').waitFor({timeout:4000})
      }
      await sleep(1000) // Even a trailing 700 ms debounce has now fired.
      // Chromium can serialize concurrent same-URL fetches on the wire.
      // Check the browser's start times as well as server-side concurrency.
      const {times,lag}=await page.evaluate(()=>{
        const times=performance.getEntriesByName(location.origin+'/api/fleet/snapshot')
          .map(({startTime,responseEnd})=>[startTime,responseEnd])
        return {times,lag:firstRow-times[0][1]}
      })
      console.log(engine,{storm,events,requested,peak,lag})
      assert(lag>=0&&lag<=300,'First usable fleet response took '+lag+' ms to render')
      assert.equal(times.length,requested.length)
      assert(times.every(([start],i)=>!i||start+1>=times[i-1][1]),'Concurrent browser reads: '+JSON.stringify(times))
      assert.equal(peak,1)
      assert.equal(active,0)
      assert(storm?requested.length===3:requested.length<=2)
      assert.deepEqual(await page.locator('.peer').evaluateAll(rows=>rows.map(r=>r.dataset.peer)),[latest])
      assert(await page.locator('#refreshSpinner').evaluate(el=>el.hidden))
      assert.deepEqual(errors,[])
    }finally{
      clearInterval(timer)
      await page.close()
      server.close()
      server.closeAllConnections()
    }
  }
}finally{await browser.close()}
