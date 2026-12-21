// Playwright page on the isolated echo/alpha fixture, no delivery or real peer.
import assert from 'node:assert/strict'
export async function peerPress(page,baseline=false){
  const row=page.locator('#peers .peer[data-peer=echo]')
  await row.waitFor()
  for(const change of ['description','preview','blur','drag','scroll','remove','reorder']){
    await page.evaluate(async()=>{
      state.filter=''
      state.activitySummary=Object.create(null)
      await loadSnapshot()
      $('peers').scrollTop=0
    })
    await row.waitFor()
    if(change==='blur')await page.focus('#filter')
    const box=await row.boundingBox()
    const x=box.x+box.width/2,y=box.y+box.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    const held=await page.evaluate(change=>{
      const el=document.querySelector('.peer[data-peer=echo]'),child=el.lastElementChild
      if(change==='remove')state.filter='alpha'
      if(change==='reorder')state.activitySummary={alpha:{busy:true}}
      if(change==='scroll')$('peers').scrollTop+=14
      if(change==='preview')state.previews.set('echo',{text:'Updated preview',id:42})
      state.peers.find(p=>p.personality==='echo').description='Updated '+change
      renderPeers()
      return [el.isConnected,child.isConnected]
    },change)
    if(change==='drag'){
      await page.mouse.move(x+20,y)
      await page.mouse.move(x,y)
    }
    await page.mouse.up()
    const actual=await page.evaluate(()=>[state.selected,$('input').dataset.recipient])
    console.log(change,held,actual)
    if(baseline){
      assert.deepEqual(held,[true,false])
      assert.equal(actual[0],null)
      return
    }
    if(['description','preview','blur'].includes(change)){
      assert.deepEqual(held,[true,true])
      assert.deepEqual(actual,['echo','echo'])
      await page.click('#back')
      await page.waitForFunction(()=>level===0)
      // Another fleet snapshot may have superseded the update by now.
      assert.ok(await row.evaluate(el=>el.rowMarkup===peerRowHtml(
        state.peers.find(p=>p.personality==='echo'),state.previews.get('echo'))))
    }else assert.equal(actual[0],null)
  }
}
