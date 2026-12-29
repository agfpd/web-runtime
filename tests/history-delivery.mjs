// node tests/history-delivery.mjs <extracted-package> <playwright-core> wk|chrome <out>
// H26_SIGNED=1 adds real Web owner grants, with a disposable test-only key.
import assert from 'node:assert/strict'
import {createHash,createHmac,randomBytes} from 'node:crypto'
import {text} from './history-fixture.mjs'
import {runLab} from './history-lab.mjs'

const [pkg,pw,engine,out]=process.argv.slice(2)
const fixtureKey=process.env.H26_SIGNED==='1'?randomBytes(32):null
await runLab({pkg,pw,engine,out,fixtureKey,mode:'detailed'},async({browser,page,next,act,reload,shot,delivery,origin})=>{
  const requested=[]
  if(fixtureKey){
    // The browser never receives a key. Sign only this fixture's synthetic
    // peer, verify the response from its real loopback Web, never fabricate IO.
    const url=origin+'/api/tool-detail'
    const family=randomBytes(16).toString('hex')
    await page.addInitScript(family=>{window.gateReady=true;window.gateVerifiedFamily=family},family)
    await page.route(origin+'/api/meta',async route=>{
      const profile=await (await route.fetch()).json()
      assert.equal(profile.ownerActions,1)
      await route.fulfill({json:{...profile,accessProfile:'gate-v1',sessionFamily:family}})
    })
    const hash=s=>createHash('sha256').update(s).digest('hex')
    const mac=parts=>createHmac('sha256',fixtureKey).update(parts.join('\n')).digest('hex')
    await page.route(url,async route=>{
      const req=route.request(),body=req.postData()
      assert.equal(req.method(),'POST')
      assert.equal(req.headers()['x-session-family'],family)
      assert.equal(req.headers()['x-action-view'],'1')
      assert.equal(JSON.parse(body).peer,'alpha')
      requested.push(JSON.parse(body).detailId)
      const nonce=randomBytes(16).toString('hex'),ts=Math.floor(Date.now()/1000)
      const signature=['v1',ts,nonce,mac(['v1',ts,nonce,hash(body)])].join('.')
      const res=await fetch(url,{method:'POST',body,redirect:'error',headers:{
        origin,'x-owner':'1','x-iapeer-peer':'alpha','sec-fetch-site':'same-origin',
        'content-type':'application/json','x-owner-action':signature}})
      const data=await res.text()
      if(res.ok){
        const party=res.headers.get('x-owner-recipient')||''
        assert(['','reviewer','demo'].includes(party))
        assert.equal(res.headers.get('x-owner-action'),'v1.'+nonce+'.'+mac(['response-v1',nonce,party,hash(data)]))
      }
      await route.fulfill({status:res.status,body:data,contentType:'application/json',headers:{'cache-control':'no-store'}})
    })
    await reload()
  }
  const log=page.locator('#log')
  const answer=log.locator('.turn-answer')
  const head=log.locator('.turn .thead').last()
  const receipt=log.locator('.tcard.outbound').filter({hasText:'demo · web'})
  const unrelated='График подготовлю отдельно.'
  const messages=value=>log.locator('.msg.in').filter({hasText:value})
  const one=async value=>{
    assert.equal(await messages(value).count(),1)
    assert.equal((await log.innerText()).split(value).length-1,1,'Duplicate: '+value)
  }
  const deliver=async value=>{
    delivery.inbound(value)
    // The very first render containing the real message must be clean.
    // No reload, turn expansion, second SSE event or waiting for a poll.
    await messages(value).waitFor()
  }
  for(const stage of ['live','running','compared','checked','final'])assert.equal(await next(),stage)
  const legacy=log.locator('.inbound')
  assert.equal(await legacy.count(),0,'Unverified incoming must stay in work')
  assert.equal(await log.locator('.outbound .inbody').textContent(),text.ask)
  assert.equal(await head.getAttribute('aria-expanded'),'false')
  await act(head)
  await legacy.waitFor()
  assert.match(await legacy.innerText(),/Источник не подтверждён/)
  assert.equal(await legacy.locator('.inbody,.iap-slot,.iap-files').count(),0)
  const pair=await page.evaluate(()=>peerTurns('alpha').at(-1).steps
    .filter(s=>s.outbound||s.kind==='inbound').map(s=>({id:s.messageId,receipt:s.detailId,legacy:s.legacyIap})))
  assert.equal(pair.length,2)
  assert.equal(pair[1].legacy,true)
  const reads=()=>requested.filter(id=>pair.some(s=>s.id===id||s.receipt===id))
  assert.deepEqual(reads(),[],'Neither opening work nor a short public reply may trigger a signed read')
  await act(legacy.locator('.iap-toggle'))
  if(fixtureKey){
    assert(pair.every(s=>/^[a-f0-9]{32}$/.test(s.id)))
    await legacy.locator('.iap-full').waitFor()
    assert.deepEqual(reads(),[pair[1].id],'Only the explicitly opened peer message may be requested')
  }
  assert.equal(await legacy.locator('.inbody').textContent(),text.reply)
  await act(head)
  assert.equal(await legacy.count(),0)
  assert.equal(await log.locator('.iap-full').count(),0)
  await reload()
  assert.equal(await head.getAttribute('aria-expanded'),'false')
  assert.equal(await answer.count(),1)
  assert.equal(await legacy.count(),0)
  assert.equal((await log.innerText()).split(text.request).length,2,'Ordinary Web request was duplicated')
  await deliver(unrelated)
  await one(unrelated)
  assert(await answer.filter({hasText:text.final}).isVisible(),'Unrelated message hid the final')
  await deliver(text.final)
  assert.equal(await answer.count(),0,'Stale final after late delivery')
  await one(text.final)
  await shot('delivery-final')
  await reload()
  assert.equal(await answer.count(),0)
  await one(text.final)
  await one(unrelated)

  assert.equal(await next(),'next')
  delivery.receipt(text.summary)
  await page.waitForFunction(()=>!liveTurn('alpha')&&peerTurns('alpha').at(-1).steps.some(s=>s.outbound))
  await reload()
  await receipt.waitFor()
  assert(await receipt.evaluate(el=>!el.closest('.turn').querySelector('.thead')),'Owner receipt was folded as work')
  assert.match(await receipt.innerText(),/Отправил/)
  const header=receipt.locator('.thdr')
  const details=receipt.locator('.tbody')
  const toggleDetail=async()=>{
    await header.focus()
    await page.keyboard.press('Enter')
    await details.locator('[data-field=input]').waitFor()
    assert.match(await details.innerText(),/demo/)
    assert(!(await details.innerText()).includes(text.summary),'Duplicate in private receipt details')
  }
  if(fixtureKey){
    assert.equal(await receipt.locator('.inbody').textContent(),text.summary)
    assert.equal(await receipt.locator('.iap-slot').count(),0)
    await toggleDetail()
  }else assert.equal(await details.count(),0)
  assert((await receipt.innerText()).includes(text.summary),'Receipt lost its undelivered preview')
  const opened=fixtureKey&&await details.elementHandle()
  await deliver(text.summary)
  await one(text.summary)
  assert(await receipt.isVisible())
  assert(!(await receipt.innerText()).includes(text.summary),'Stale preview in receipt')
  if(opened){
    assert(await opened.evaluate(node=>node.isConnected&&node.querySelector('[data-field=input]')!==null))
    assert(await header.evaluate(node=>document.activeElement===node),'Receipt lost focus')
    assert.equal(await header.getAttribute('aria-expanded'),'true')
    await page.keyboard.press('Enter')
    await toggleDetail()
    await one(text.summary)
  }
  await shot('delivery-receipt')
  await reload()
  await receipt.waitFor()
  assert.match(await receipt.innerText(),/Отправил/)
  if(fixtureKey)await toggleDetail()
  assert.equal(await answer.count(),0)
  for(const value of [text.final,text.summary,unrelated])await one(value)

  // Two independent answers, intentionally identical. The second receipt
  // arrives between its commentary and terminal (in another ledger block).
  const ok='Ок.'
  for(const n of [1,2]){
    const note='Сверяю строку №'+n+'.'
    await delivery.begin('Проверь строку №'+n+'.',note)
    await page.waitForFunction(note=>liveTurn('alpha')?.steps.some(s=>s.text===note),note)
    if(n===2)await deliver(ok)
    delivery.end(ok)
    await page.waitForFunction(ok=>!liveTurn('alpha')&&peerTurns('alpha').at(-1).steps.some(s=>s.text===ok),ok)
  }
  const separate=async()=>{
    assert.equal(await answer.count(),1)
    assert(await answer.filter({hasText:ok}).isVisible())
    assert.equal(await messages(ok).count(),1)
    const parts=(await log.innerText()).split(ok)
    assert.equal(parts.length,3,'Repeating an answer in another turn lost or doubled it')
    assert(parts[1].includes('Проверь строку №2.'),'Answer moved into the next turn')
  }
  await separate()
  await shot('delivery-before-terminal')
  await reload()
  await separate()

  if(fixtureKey){
    // Same Web, different transport: a direct tab has no signing route.
    const preview='Public <img> '+('short sentence. '.repeat(30))
    await delivery.begin('Check preview.','Checking preview.')
    delivery.preview(preview)
    await page.waitForFunction(preview=>!liveTurn('alpha')&&peerTurns('alpha').at(-1).steps
      .some(s=>s.outbound&&s.input===preview),preview)
    const direct=await browser.newPage({viewport:page.viewportSize(),serviceWorkers:'block'})
    await direct.route(/^https?:/,r=>new URL(r.request().url()).origin===origin?r.continue():r.abort())
    direct.setDefaultTimeout(8000)
    const posts=[]
    direct.on('request',r=>{if(r.url()===origin+'/api/tool-detail')posts.push(r.method())})
    for(let i=0;i<2;i++){
      if(i)await direct.reload()
      else await direct.goto(origin)
      if(await direct.evaluate(()=>selectedPeer!=='alpha'))await direct.locator('.peer[data-peer=alpha]').click()
      await direct.waitForFunction(()=>hasHistory('alpha')&&!isHistoryLoading('alpha')&&usableDetail())
      const {key,opaque}=await direct.evaluate(()=>{
        const t=peerTurns('alpha').at(-1)
        return {key:t.key,opaque:full&&meta.ownerActions===1&&t.steps.filter(s=>s.messageId).length===3}
      })
      assert(opaque,'The direct browser must receive the same opaque server handles')
      const turn=direct.locator('.turn[data-turn="'+key+'"]')
      await turn.locator('.thead').click()
      for(const button of await turn.locator('.iap-toggle').all())await button.click()
      assert.deepEqual(await turn.locator('.inbody').allTextContents(),[preview,preview])
      assert.equal(await turn.locator('img,.iap-slot,.iap-read,.iap-details,.outbound.private').count(),0)
      assert.match((await turn.allTextContents()).join(''),/Нет доступа к сообщению/)
      assert.doesNotMatch((await turn.allTextContents()).join(''),/Обновите историю|NO_DISCLOSURE/)
      assert.deepEqual(posts,[])
    }
    await direct.close()
  }
})
