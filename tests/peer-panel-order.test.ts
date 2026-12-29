// ПОРЯДОК ПАНЕЛИ — заказ владельца (17.07, дословно): «список пиров в консоли
// сортируется по последней активности по умолчанию от недавних к поздним».
// Ключ сортировки = то, что строка панели ПОКАЗЫВАЕТ: занятые («▸ …») — «сейчас»,
// затем last_active_ms из Fleet-снапшота («last active …»), без активности — вниз.
// Критерий приёмки boris: DOM-порядок = убывание по last-active данным панели —
// здесь то же правило проверяется на слое, где порядок ВЫЧИСЛЯЕТСЯ.

import { describe, expect, test } from 'bun:test'
import { peerCompare, type Peer, type Summary } from '../client/fleet/order.mjs'

const NOW = Date.parse('2026-07-17T18:30:00+03:00')
const peer = (personality: string, lastActiveMs?: number) =>
  ({ personality, ...(lastActiveMs !== undefined ? { last_active_ms: lastActiveMs } : {}) })
const order = (peers: Peer[], busy: Record<string, Summary> = {}) =>
  peers.slice().sort((a, b) => peerCompare(a, b, name => busy[name])).map(p => p.personality)

describe('панель пиров — по последней активности, недавние сверху', () => {
  test('недавние выше поздних — и это НЕ алфавитный порядок', () => {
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
    const summary = { mrmechanic: { busy: true, since: new Date(NOW).toISOString() } }
    const peers = [
      peer('iapeer', NOW - 60_000), // встал минуту назад
      peer('mrmechanic', NOW - 2 * 86400_000), // Fleet-метка старая, но пир работает
    ]
    expect(order(peers, summary)).toEqual(['mrmechanic', 'iapeer'])
  })

  test('busy alone promotes a live unknown; idle, stopped and absent runtimes veto a stale summary',()=>{
    const current=peer('current',NOW)
    const withRuntime=(status:string,activity:string,runtime='codex')=>({
      ...peer('reader',NOW-900000),runtimes:[{runtime,status,activity}],
    })
    expect(order([current,withRuntime('live','working')])).toEqual(['current','reader'])
    const summary={reader:{runtime:'codex',busy:true}}
    expect(order([current,withRuntime('live','unknown')],summary)).toEqual(['reader','current'])
    for(const stale of [withRuntime('live','idle'),withRuntime('stopped','unknown'),withRuntime('live','working','claude'),
      {...peer('reader',NOW-900000),runtimes:[]}])
      expect(order([current,stale],summary)).toEqual(['current','reader'])
  })

  test('совсем без активности — вниз, между собой по алфавиту', () => {
    const peers = [peer('zapret2-oneclick'), peer('boris', NOW - 3600_000), peer('mentor')]
    expect(order(peers)).toEqual(['boris', 'mentor', 'zapret2-oneclick'])
  })

  test('равные ключи устойчивы: тай-брейк по имени, порядок не дёргается', () => {
    const summary = { linus: { busy: true }, doc: { busy: true } }
    const peers = [peer('linus', NOW - 1000), peer('doc', NOW - 2000)]
    // оба заняты — оба «сейчас»; имя решает, и результат детерминирован
    expect(order(peers, summary)).toEqual(['doc', 'linus'])
    expect(order(peers.reverse(), summary)).toEqual(['doc', 'linus'])
  })
})
