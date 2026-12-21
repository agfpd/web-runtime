// Playwright fixture: call on an isolated, empty synthetic chat, 402×812,
// iPhone UA, touch, simulated safe-bottom 34. No actual iOS keyboard here.
import assert from 'node:assert/strict'

export async function checkPicker(page) {
  const input = page.locator('#input')
  assert.equal(await input.inputValue(), '')
  async function viewport(height, pan, bottom) {
    const actual = await page.evaluate(async ([height, offsetTop]) => {
      for (const [key, value] of Object.entries({height, offsetTop}))
        Object.defineProperty(visualViewport, key, {value, configurable:true})
      visualViewport.dispatchEvent(new Event('resize'))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return ['input','attachBtn','sendBtn'].map(id => {
        const el = document.getElementById(id)
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2)
        return [Math.round(r.bottom), el.contains(hit)]
      })
    }, [height,pan])
    assert.deepEqual(actual, Array(3).fill([bottom,true]))
  }
  await input.fill('Draft')
  await viewport(450,42,486)
  const picker = page.waitForEvent('filechooser', {timeout:4000})
  await page.tap('#attachBtn')
  const chooser = await picker
  await viewport(754,0,744)
  await chooser.element().dispatchEvent('cancel')
  await viewport(812,0,744)
  assert.equal(await input.evaluate(el => el === document.activeElement), true)
  assert.equal(await input.inputValue(), 'Draft')
  await input.blur()
  // With no focus or reported occlusion the normal inset must come back.
  await viewport(812,0,778)
  await input.fill('')
  await input.blur()
}
