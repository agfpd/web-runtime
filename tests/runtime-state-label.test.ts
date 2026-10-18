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
  extract('runtimeStateWord'), extract('runtimeWarnings'), extract('glyphFor'),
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

// ── 0.22.2: model of the last turn + session self-check warnings (core 0.4.122) ──
describe('runtime dot — model and warnings (docs/15 runtimes[].model / .warnings)', () => {
  const { glyphFor: g2, peerWarnings, warnMark } = new Function([
    "const esc = s => String(s).replace(/[&<>\"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;' })[c]);",
    "const runtimeColor = () => 'red';",
    constLine('STATUS_WORD'), constLine('ACTIVITY_WORD'),
    extract('runtimeStateWord'), extract('runtimeWarnings'), extract('peerWarnings'), extract('glyphFor'), extract('warnMark'),
    'return { glyphFor, peerWarnings, warnMark }',
  ].join('\n'))() as { glyphFor: (rt: any) => string; peerWarnings: (p: any) => string[]; warnMark: (p: any) => string }
  const t2 = (rt: any) => /title="([^"]*)"/.exec(g2(rt))![1]

  test('implicit provider is visible: model in the dot title', () => {
    expect(t2({ runtime: 'opencode', status: 'live', activity: 'working', model: 'opencode/big-pickle' })).toBe('opencode — working · opencode/big-pickle')
  })
  test('no model / no warnings → title unchanged (additive fields)', () => {
    expect(t2({ runtime: 'claude', status: 'live', activity: 'idle' })).toBe('claude — awake · idle')
  })
  test('warnings: listed in the dot title and as ⚠ at the peer, prefixed by runtime', () => {
    const rt = { runtime: 'opencode', status: 'live', warnings: ['mcp impact-volvo: failed (connection refused)'] }
    expect(t2(rt)).toContain('⚠ mcp impact-volvo: failed (connection refused)')
    const p = { personality: 'x', runtimes: [rt, { runtime: 'claude', status: 'asleep' }] }
    expect(peerWarnings(p)).toEqual(['opencode: mcp impact-volvo: failed (connection refused)'])
    expect(warnMark(p)).toContain('⚠')
    expect(warnMark({ personality: 'y', runtimes: [{ runtime: 'opencode', status: 'live' }] })).toBe('')
  })
  test('warning text is escaped (it comes from MCP/plugin error strings)', () => {
    expect(g2({ runtime: 'opencode', status: 'live', warnings: ['<img src=x onerror=1>'] })).not.toContain('<img')
  })
})

// ── booting (core 0.4.136, docs/15): supervisor up, ready-gate never passed — NOT live ──
describe('runtime dot — booting ◐ is its own state, never live', () => {
  test('booting gets its own half dot and word, not r-live / awake', () => {
    const g = glyphFor({ runtime: 'codex', status: 'booting' })
    expect(g).toContain('r-booting')
    expect(g).not.toContain('r-live')
    expect(title({ runtime: 'codex', status: 'booting' })).toBe('codex — booting')
  })
  test('activity on a booting runtime is not read (no "working" without live)', () => {
    expect(title({ runtime: 'codex', status: 'booting', activity: 'working' })).toBe('codex — booting')
  })
  test('legend shows the booting sample; system indicator distinguishes booting', () => {
    expect(script).toContain("['r-booting', 'booting']")
    const fn = extract('renderSysInd')
    expect(fn).toContain("booting ? 'booting'")
    expect(fn).toContain("booting ? ' boot'")
    expect(fn).toContain("!live && rts.some(r => r.status === 'booting')")
  })
})
