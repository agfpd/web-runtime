// node tests/history-delivery.mjs <extracted-package> <playwright-core> wk|chrome <out>
// H26_SIGNED=1 adds real Web owner grants, with a disposable test-only key.
import assert from 'node:assert/strict'
import {createHash,createHmac,randomBytes} from 'node:crypto'
import {text} from './history-fixture.mjs'
import {runLab} from './history-lab.mjs'

const [pkg,pw,engine,out]=process.argv.slice(2)
const fixtureKey=process.env.H26_SIGNED==='1'?randomBytes(32):null
await runLab({pkg,pw,engine,out,fixtureKey,mode:'detailed'},async({page,next,act,reload,shot,delivery,origin})=>{
  const requested=[]
  if(fixtureKey){
    // The browser never receives a key. Sign only this fixture's synthetic
    // peer, verify the response from its real loopback Web, never fabricate IO.
    const url=origin+'/api/tool-detail'
    const hash=s=>createHash('sha256').update(s).digest('hex')
    const mac=parts=>createHmac('sha256',fixtureKey).update(parts.join('\n')).digest('hex')
    await page.route(url,async route=>{
      const req=route.request(),body=req.postData()
      assert.equal(req.method(),'POST')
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
  assert.equal(await head.getAttribute('aria-expanded'),'false')
  await act(head)
  if(fixtureKey){
    const ids=await page.evaluate(()=>peerTurns('alpha').at(-1).steps
      .filter(s=>s.outbound||s.kind==='inbound').map(s=>s.messageId))
    assert.equal(ids.length,2)
    assert(ids.every(id=>/^[a-f0-9]{32}$/.test(id)))
    const reads=()=>requested.filter(id=>ids.includes(id))
    assert.deepEqual(reads(),[],'Opening the block must not request a peer message')
    const cards=log.locator('.outbound,.inbound')
    for(const [i,value] of [text.ask,text.reply].entries()){
      const card=cards.nth(i)
      await act(card.locator('.iap-toggle'))
      await card.locator('.iap-full').waitFor()
      assert.equal(await card.locator('.iap-full').textContent(),value)
      assert.deepEqual(reads(),ids.slice(0,i+1))
    }
  }
  await act(head)
  assert.equal(await log.locator('.iap-full').count(),0)
  await reload()
  assert.equal(await head.getAttribute('aria-expanded'),'false')
  assert.equal(await answer.count(),1)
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
    await receipt.locator('.iap-full').waitFor()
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
})
