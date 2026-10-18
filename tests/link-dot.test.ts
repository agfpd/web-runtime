// Channel indicators (chat / fleet): grey «connecting» until the first onopen,
// green when open, red ONLY on a real error. Red before connecting claimed a
// failure without evidence (Boris acceptance 18.10, 0.22.3).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
function extract(name: string): string {
  const start = script.indexOf(`function ${name}(`)
  let depth = 0
  for (let i = script.indexOf('{', start); i < script.length; i++) {
    if (script[i] === '{') depth++
    else if (script[i] === '}' && --depth === 0) return script.slice(start, i + 1)
  }
  throw new Error(name)
}
function el() {
  const set = new Set<string>()
  return { title: '', classList: { toggle: (c: string, on: boolean) => (on ? set.add(c) : set.delete(c)), has: (c: string) => set.has(c) } }
}

describe('channel indicator states', () => {
  test('initial markup is «connecting», not red', () => {
    for (const id of ['dotStream', 'dotFleet']) {
      expect(html).toMatch(new RegExp(`class="dot conn" id="${id}"`))
    }
    expect(html).toMatch(/\.dot\.conn \{[^}]*var\(--asleep\)/)
  })
  test('open → green, error → red (not connecting), titles say so', () => {
    const dot = el(), link = el()
    const setLink = new Function('$', `${extract('setLink')}; return setLink`)((id: string) => (id === 'd' ? dot : link))
    setLink('d', 'l', 'fleet events', 'on')
    expect([dot.classList.has('on'), dot.classList.has('conn'), link.title]).toEqual([true, false, 'fleet events — connected'])
    setLink('d', 'l', 'fleet events', 'off')
    expect([dot.classList.has('on'), dot.classList.has('conn'), link.title]).toEqual([false, false, 'fleet events — disconnected'])
  })
})
