// Подпись точки рантайма в панели. Fleet API (docs/15): `status: live` — сессия
// ПОДНЯТА, «в ходе ли» — отдельное `runtimes[].activity`, отсутствие которого —
// «нет заявления». Приёмка Бориса 17.10: простаивающий пир не подписан «working»,
// занятый — подписан.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
function extract(name: string): string {
  const start = script.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`${name} not found`)
  let depth = 0
  for (let i = script.indexOf('{', start); i < script.length; i++) {
    if (script[i] === '{') depth++
    else if (script[i] === '}' && --depth === 0) return script.slice(start, i + 1)
  }
  throw new Error(`unbalanced ${name}`)
}
const constLine = (name: string) => {
  const m = new RegExp(`const ${name} = [^\\n]*;`).exec(script)
  if (!m) throw new Error(`${name} not found`)
  return m[0]
}
const { glyphFor } = new Function([
  "const esc = s => String(s).replace(/[&<>\"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;' })[c]);",
  "const runtimeColor = () => 'red';",
  constLine('STATUS_WORD'), constLine('ACTIVITY_WORD'),
  extract('runtimeStateWord'), extract('glyphFor'),
  'return { glyphFor }',
].join('\n'))() as { glyphFor: (rt: any) => string }
const title = (rt: any) => /title="([^"]*)"/.exec(glyphFor(rt))![1]

describe('runtime dot label — liveness ≠ activity', () => {
  test('live + working → "working"', () => {
    expect(title({ runtime: 'claude', status: 'live', activity: 'working' })).toBe('claude — working')
  })
  test('live + idle is NOT "working"', () => {
    expect(title({ runtime: 'claude', status: 'live', activity: 'idle' })).toBe('claude — awake · idle')
  })
  test('live without activity is no claim: "awake", never working/idle', () => {
    expect(title({ runtime: 'telegram', status: 'live' })).toBe('telegram — awake')
  })
  test('stale evidence is said as such', () => {
    expect(title({ runtime: 'codex', status: 'live', activity: 'unknown' })).toBe('codex — awake · activity unknown')
  })
  test('asleep / stopped unchanged; filled dot still means live', () => {
    expect(title({ runtime: 'claude', status: 'asleep' })).toBe('claude — asleep')
    expect(glyphFor({ runtime: 'claude', status: 'live', activity: 'idle' })).toContain('r-live')
    expect(glyphFor({ runtime: 'claude', status: 'stopped' })).toContain('r-stopped')
  })
  test('legend no longer labels the filled dot "working"', () => {
    expect(script).toContain("['r-live', 'awake']")
    expect(script).not.toContain("['r-live', 'working']")
  })
})

test('system-peer indicator: live alone is "awake", not "working"', () => {
  const fn = extract('renderSysInd')
  expect(fn).toContain("working ? 'working' : live ? 'awake'")
  expect(fn).not.toContain("live ? 'working'")
})
