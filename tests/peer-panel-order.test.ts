// ПОРЯДОК ПАНЕЛИ — заказ владельца (17.07, дословно): «список пиров в консоли
// сортируется по последней активности по умолчанию от недавних к поздним».
// Ключ сортировки = то, что строка панели ПОКАЗЫВАЕТ: занятые («▸ …») — «сейчас»,
// затем last_active_ms из Fleet-снапшота («last active …»), без активности — вниз.
// Критерий приёмки boris: DOM-порядок = убывание по last-active данным панели —
// здесь то же правило проверяется на слое, где порядок ВЫЧИСЛЯЕТСЯ.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')

function extract(name: string): string {
  const start = script.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`${name} not found in client.html`)
  let depth = 0
  for (let i = script.indexOf('{', start); i < script.length; i++) {
    if (script[i] === '{') depth++
    else if (script[i] === '}') {
      depth--
      if (depth === 0) return script.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced ${name}`)
}

const harness = [
  'const state = { activitySummary: Object.create(null) };',
  extract('peerWork'), extract('peerActivityKey'),
  extract('peerCompare'),
  'return { state, peerCompare }',
].join('\n')
const { state, peerCompare } = new Function(harness)() as {
  state: { activitySummary: Record<string, any> }
  peerCompare: (a: any, b: any) => number
}

const NOW = Date.parse('2026-07-17T18:30:00+03:00')
const peer = (personality: string, lastActiveMs?: number) =>
  ({ personality, ...(lastActiveMs !== undefined ? { last_active_ms: lastActiveMs } : {}) })
const order = (peers: any[]) => peers.slice().sort(peerCompare).map(p => p.personality)

describe('панель пиров — по последней активности, недавние сверху', () => {
  test('недавние выше поздних — и это НЕ алфавитный порядок', () => {
    state.activitySummary = Object.create(null)
    const peers = [
      peer('boris', NOW - 3 * 3600_000), // 3h
      peer('doc', NOW - 2 * 86400_000), // 2d
      peer('iapeer', NOW - 60_000), // 1m — свежее всех
    ]
    const got = order(peers)
    expect(got).toEqual(['iapeer', 'boris', 'doc'])
    // дифференциация: алфавит дал бы boris первым — тест различает порядки
    expect(got).not.toEqual(['boris', 'doc', 'iapeer'])
  })

  test('работающий СЕЙЧАС — выше недавно вставшего, даже со старым last_active', () => {
    state.activitySummary = Object.create(null)
    state.activitySummary['mrmechanic'] = { peer: 'mrmechanic', busy: true, since: new Date(NOW).toISOString() }
    const peers = [
      peer('iapeer', NOW - 60_000), // встал минуту назад
      peer('mrmechanic', NOW - 2 * 86400_000), // Fleet-метка старая, но пир работает
    ]
    expect(order(peers)).toEqual(['mrmechanic', 'iapeer'])
  })

  test('busy alone promotes a live unknown; idle, stopped and absent runtimes veto a stale summary',()=>{
    const current=peer('current',NOW)
    const withRuntime=(status:string,activity:string,runtime='codex')=>({
      ...peer('reader',NOW-900000),runtimes:[{runtime,status,activity}],
    })
    state.activitySummary=Object.create(null)
    expect(order([current,withRuntime('live','working')])).toEqual(['current','reader'])
    state.activitySummary.reader={peer:'reader',runtime:'codex',busy:true}
    expect(order([current,withRuntime('live','unknown')])).toEqual(['reader','current'])
    for(const stale of [withRuntime('live','idle'),withRuntime('stopped','unknown'),withRuntime('live','working','claude'),
      {...peer('reader',NOW-900000),runtimes:[]}])
      expect(order([current,stale])).toEqual(['current','reader'])
  })

  test('совсем без активности — вниз, между собой по алфавиту', () => {
    state.activitySummary = Object.create(null)
    const peers = [peer('zapret2-oneclick'), peer('boris', NOW - 3600_000), peer('mentor')]
    expect(order(peers)).toEqual(['boris', 'mentor', 'zapret2-oneclick'])
  })

  test('равные ключи устойчивы: тай-брейк по имени, порядок не дёргается', () => {
    state.activitySummary = Object.create(null)
    state.activitySummary['linus'] = { peer: 'linus', busy: true }
    state.activitySummary['doc'] = { peer: 'doc', busy: true }
    const peers = [peer('linus', NOW - 1000), peer('doc', NOW - 2000)]
    // оба заняты — оба «сейчас»; имя решает, и результат детерминирован
    expect(order(peers)).toEqual(['doc', 'linus'])
    expect(order(peers.reverse())).toEqual(['doc', 'linus'])
  })
})
