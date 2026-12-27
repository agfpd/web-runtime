// node tests/history-reading.mjs <package> <playwright-core> wk|chrome <out>
// Same disposable Fleet / Web / IAP as history-lab. Exercise the actual
// disclosure endpoint; do not fabricate a response or mutate the ledger.
import assert from 'node:assert/strict'
import {runLab} from './history-lab.mjs'
const [pkg,pw,engine,out]=process.argv.slice(2)
await runLab({pkg,pw,engine,out,mode:'detailed'},async({page,next,shot,act,reload})=>{
  const field=page.locator('#input')
  const note='Следующий вопрос ещё редактируется.'
  await field.fill(note)
  const advance=async expected=>assert.equal(await next(),expected)
  await advance('live')
  const closed=page.locator('.turn.collapsed > .thead')
  while(await closed.count())await act(closed.last())
  const group=page.locator('.action-group').first()
  const toggle=group.locator('.group-toggle')
  const shell=group.locator('.tcard').nth(1)
  const header=shell.locator('.thdr')
  const output=shell.locator('[data-field=output]')
  await toggle.focus()
  await page.keyboard.press('Space')
  assert.equal(await toggle.getAttribute('aria-expanded'),'true')
  await header.focus()
  await page.keyboard.press('Enter')
  await output.filter({hasText:'240  mobile'}).waitFor()
  assert.match(await shell.locator('[data-field=input]').innerText(),/cat current\.csv/)
  const initial=await shell.evaluate(card=>{
    const output=card.querySelector('[data-field=output]')
    const log=document.querySelector('#log')
    log.scrollTop+=Math.round(card.getBoundingClientRect().top-160)
    output.scrollTop=165
    const line=output.lastChild,range=document.createRange()
    range.setStart(line,108);range.setEnd(line,124)
    const sel=getSelection()
    sel.removeAllRanges();sel.addRange(range)
    return {y:card.getBoundingClientRect().top,selected:String(sel),scroll:output.scrollTop}
  })
  assert(initial.selected&&initial.scroll>100)
  const check=async()=>{
    const current=await output.evaluate(el=>({
      y:el.closest('.tcard').getBoundingClientRect().top,
      selected:String(getSelection()),scroll:el.scrollTop,
      focused:document.activeElement===el.closest('.tcard').querySelector('.thdr')
    }))
    console.log(current)
    assert(Math.abs(current.y-initial.y)<=1,'Reading position moved')
    assert.equal(current.selected,initial.selected)
    assert.equal(current.scroll,initial.scroll)
    assert(current.focused)
    assert.equal(await field.inputValue(),note)
  }
  await check()
  for(const stage of ['running','compared','checked','final']){
    await advance(stage)
    await check()
  }
  await shot('reading')
  // Same history and detail objects survive an older page inserted above.
  await page.evaluate(()=>loadOlder())
  await check()
  await advance('next')
  await check()
  // A user collapse discards private DOM; reopening still uses the original
  // group and requires a fresh explicit request for the command output.
  const row=page.locator('.turn').filter({has:group}).first()
  const head=row.locator('.thead')
  const ref=await row.getAttribute('data-block')
  const block=page.locator('.turn[data-block="'+ref+'"]')
  const toggleHead=block.locator('.thead')
  await head.focus()
  await page.keyboard.press('Enter')
  assert.equal(await toggleHead.getAttribute('aria-expanded'),'false')
  assert.equal(await block.locator('[data-field=output]').count(),0)
  assert(await page.locator('.turn-answer').first().isVisible())
  await page.keyboard.press('Enter')
  assert.equal(await head.getAttribute('aria-expanded'),'true')
  assert.equal(await toggle.getAttribute('aria-expanded'),'true')
  await act(header)
  await output.waitFor()
  await act(toggle)
  assert.equal(await output.count(),0)
  await act(toggle)
  assert.equal(await field.inputValue(),note)
  await reload()
  const done=page.locator('.turn').filter({has:page.locator('.turn-answer')}).first()
  await done.waitFor()
  assert.equal(await toggleHead.getAttribute('aria-expanded'),'false')
  assert(await done.locator('.turn-answer').isVisible())
  assert.equal(await page.locator('#log [data-field=output]').count(),0)
})
