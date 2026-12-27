// Playwright: isolated Gate, touch, a dense group of synthetic incoming
// messages in view. Intercept TTS before running; never send real content.
import assert from 'node:assert/strict'

export async function checkStamps(page, ids, wav) {
  const calls = []
  const route = request => {
    calls.push(request.request().postDataJSON().id)
    return request.fulfill({status:200, contentType:'audio/wav', body:wav})
  }
  await page.route('**/api/voice/tts-message', route)
  try {
    for (const width of [320,402]) {
      await page.setViewportSize({width,height:812})
      for (const id of ids) {
        const row = page.locator('.msg[data-row="'+id+'"]')
        const time = row.locator('.sourceToggle'), speaker = row.locator('.spk')
        await row.evaluate(el=>el.scrollIntoView({block:'center'}))
        await page.waitForTimeout(250)
        const original = await row.locator('.mtext').textContent()
        const a = await time.boundingBox(), b = await speaker.boundingBox()
        assert.ok(a.x+a.width<=b.x)
        assert.ok(b.width>=44&&b.height>=44)
        const icon=await speaker.locator('svg').boundingBox()
        assert.deepEqual([icon.width,icon.height],[14,14])
        const n = calls.length
        // Approach the gap from both sides, rather than using only centres.
        await page.touchscreen.tap(a.x+a.width-2,a.y+a.height/2)
        await row.locator('.sourceText').waitFor()
        assert.equal(await page.locator('.msg.details').count(),1)
        assert.equal(await row.locator('.mtext').textContent(),original)
        await time.tap()
        await row.locator('.sourceText').waitFor({state:'hidden'})
        assert.equal(calls.length,n)
        const r = await speaker.boundingBox()
        const request = page.waitForRequest('**/api/voice/tts-message')
        await page.touchscreen.tap(r.x+2,r.y+r.height/2)
        await request
        await page.waitForTimeout(200)
        assert.deepEqual(calls.slice(n),[id])
        assert.equal(await page.locator('.msg.details').count(),0)
        await page.evaluate(()=>stopSpeech())
      }
    }
  } finally {
    await page.unroute('**/api/voice/tts-message',route)
  }
}
