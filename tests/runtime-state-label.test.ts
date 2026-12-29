// Подпись точки рантайма в панели. Fleet API (docs/15): `status: live` — сессия
// ПОДНЯТА, «в ходе ли» — отдельное `runtimes[].activity`, отсутствие которого —
// «нет заявления». Приёмка Бориса 17.10: простаивающий пир не подписан «working»,
// занятый — подписан.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { glyphFor, peerWarnings, runtimeColor, runtimeInk } from '../client/fleet/runtime.mjs'

// Legend, system indicators and the warning mark are wired by the assembled page.
const html = readFileSync(new URL('../src/client.html', import.meta.url), 'utf8')
const title = (rt: Parameters<typeof glyphFor>[0]) => /title="([^"]*)"/.exec(glyphFor(rt))![1]

test('work palette: no inferred runtime and no lookup through the prototype', () => {
  const known = ['codex', 'claude', 'opencode'].map(runtimeInk)
  expect(new Set(known).size).toBe(known.length)
  expect(known).not.toContain(runtimeInk())
  for (const rt of ['unknown', '', 'constructor', '__proto__', 'toString']) {
    expect(runtimeInk(rt)).toBe(runtimeInk())
    expect(runtimeColor(rt)).toBe(runtimeColor('notifier'))
  }
})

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
    expect(html).toContain("['r-live', 'awake']")
    expect(html).not.toContain("['r-live', 'working']")
  })
})

test('system-peer indicator: live alone is "awake", not "working"', () => {
  expect(html).toContain("working ? 'working' : live ? 'awake'")
  expect(html).not.toContain("live ? 'working'")
})

// ── 0.22.2: model of the last turn + session self-check warnings (core 0.4.122) ──
describe('runtime dot — model and warnings (docs/15 runtimes[].model / .warnings)', () => {
  test('implicit provider is visible: model in the dot title', () => {
    expect(title({ runtime: 'opencode', status: 'live', activity: 'working', model: 'opencode/big-pickle' })).toBe('opencode — working · opencode/big-pickle')
  })
  test('no model / no warnings → title unchanged (additive fields)', () => {
    expect(title({ runtime: 'claude', status: 'live', activity: 'idle' })).toBe('claude — awake · idle')
  })
  test('warnings: listed in the dot title and as ⚠ at the peer, prefixed by runtime', () => {
    const rt = { runtime: 'opencode', status: 'live', warnings: ['mcp impact-volvo: failed (connection refused)'] }
    expect(title(rt)).toContain('⚠ mcp impact-volvo: failed (connection refused)')
    const p = { personality: 'x', runtimes: [rt, { runtime: 'claude', status: 'asleep' }] }
    expect(peerWarnings(p)).toEqual(['opencode: mcp impact-volvo: failed (connection refused)'])
    expect(peerWarnings({ personality: 'y', runtimes: [{ runtime: 'opencode', status: 'live' }] })).toEqual([])
    expect(html).toContain('+warnMark(p)+')
    expect(html).toContain('const w = peerWarnings(p);')
    expect(html).toContain(`return w.length ? '<span class="pwarn" title="' + esc(w.join('\\n')) + '">⚠</span>' : '';`)
  })
  test('warning text is escaped (it comes from MCP/plugin error strings)', () => {
    expect(glyphFor({ runtime: 'opencode', status: 'live', warnings: ['<img src=x onerror=1>'] })).not.toContain('<img')
  })
})

// ── booting (core 0.4.136, docs/15): supervisor up, ready-gate never passed — NOT live ──
describe('runtime dot — booting is pending, never live', () => {
  test('booting gets the asleep ring, not r-live / awake', () => {
    const g = glyphFor({ runtime: 'codex', status: 'booting' })
    expect(g).toContain('r-asleep')
    expect(g).not.toContain('r-live')
    expect(title({ runtime: 'codex', status: 'booting' })).toBe('codex — asleep')
  })
  test('activity on a booting runtime is not read (no "working" without live)', () => {
    expect(title({ runtime: 'codex', status: 'booting', activity: 'working' })).toBe('codex — asleep')
  })
  test('three states only in legend and system indicators', () => {
    expect(html).not.toContain("['r-booting', 'booting']")
    expect(html).not.toContain("booting ? 'booting'")
    expect(html).not.toContain("booting ? ' boot'")
    expect(html).not.toContain("!live && rts.some(r => r.status === 'booting')")
  })
})
