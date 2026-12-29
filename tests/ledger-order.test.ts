// ПОРЯДОК ЛЕНТЫ — инвариант владельца: «просто буквально вся история должна быть
// последовательная». Лента есть хронология СОБЫТИЙ по времени: входящие сообщения,
// исходящие сообщения, действия, реплики. Не список случаев — правило.
//
// Регресс возвращался ТРИЖДЫ, и первые две попытки закрывали по одному наблюдённому
// случаю: «блок хода после породившего сообщения», затем «исходящее — тоже якорь».
// Оба раза заказ выполнялся точно и дефект оставался: перечисление всегда неполно.
// Здесь проверяется ПРАВИЛО, а сцены со скринов владельца — лишь его проверки.
//
// Требование boris: тест обязан ловить перестановку. Зелёный тест, проходящий и при
// сломанном порядке, — не защита (см. историю с Topic у Apple тем же утром).

import { describe, expect, test } from 'bun:test'
import { clientSource } from './client-source.ts'
import { turnAnchorFrom, type LedgerMessage, type LedgerStep, type LedgerTurn } from '../client/history/events.mjs'
import { ledgerOrder } from '../client/history/order.mjs'
import { actionState } from '../client/turns/actions.mjs'

const T = (iso: string) => Date.parse(iso)
const msg = (id: number, iso: string) => ({ id, ts: iso })
/** Лента так, как читает её владелец сверху вниз. */
const seq = (msgs: LedgerMessage[], turns: LedgerTurn[]): string[] =>
  ledgerOrder(msgs, turns).map(i =>
    i.kind === 'msg' ? `msg${i.ref}` : `[${i.steps.map(x => x.step.tool ?? '«текст»').join(',')}]`,
  )

describe('лента — хронология событий (инвариант, не список случаев)', () => {
  test('СЦЕНА ВЛАДЕЛЬЦА 12:08: send_to_peer посреди хода РАЗРЫВАЕТ блок', () => {
    // boris: send_to_peer web-runtime, send_to_peer arthur → ПУЗЫРЬ → Edit хендоффа.
    // Правил хендофф ПОСЛЕ отправки ⇒ Edit обязан быть НИЖЕ пузыря.
    const turn = {
      key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:00Z'), afterId: 100, steps: [
        { tool: 'send_to_peer', at: T('2026-07-16T12:00:01Z') },
        { tool: 'send_to_peer', at: T('2026-07-16T12:00:02Z') },
        { tool: 'Edit', at: T('2026-07-16T12:00:09Z') }, // ПОСЛЕ отправки
      ],
    }
    const msgs = [msg(101, '2026-07-16T12:00:03Z')] // пузырь от send_to_peer arthur
    expect(seq(msgs, [turn])).toEqual(['[send_to_peer,send_to_peer]', 'msg101', '[Edit]'])
  })

  test('ЛОВИТ перестановку: Edit после отправки НЕ смеет стоять выше пузыря', () => {
    const steps = [
      { tool: 'send_to_peer', at: T('2026-07-16T12:00:02Z') },
      { tool: 'Edit', at: T('2026-07-16T12:00:09Z') },
    ]
    const msgs = [msg(101, '2026-07-16T12:00:03Z')]
    const healthy = seq(msgs, [{ key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:00Z'), afterId: 100, steps }])
    // сломанная лента (то, что видел владелец): всё выше пузыря
    const broken = ['[send_to_peer,Edit]', 'msg101']
    expect(healthy).toEqual(['[send_to_peer]', 'msg101', '[Edit]'])
    expect(healthy).not.toEqual(broken) // порядок различим — тест не «всегда зелёный»
  })

  test('ход БЕЗ исходящих не разрывается — один блок, как и был', () => {
    const turn = {
      key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:00Z'), afterId: 100, steps: [
        { tool: 'Read', at: T('2026-07-16T12:00:01Z') },
        { tool: 'Edit', at: T('2026-07-16T12:00:02Z') },
      ],
    }
    expect(seq([msg(100, '2026-07-16T11:59:00Z')], [turn])).toEqual(['msg100', '[Read,Edit]'])
  })

  test('ход, порождённый входящим, стоит НИЖЕ него (регресс 11:40)', () => {
    const turn = { key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:05Z'), afterId: 116, steps: [
      { tool: 'Bash', at: T('2026-07-16T12:00:06Z') },
    ] }
    const msgs = [msg(115, '2026-07-16T12:00:00Z'), msg(116, '2026-07-16T12:00:04Z')]
    expect(seq(msgs, [turn])).toEqual(['msg115', 'msg116', '[Bash]'])
  })

  test('многократный разрыв: сказал → ответил → поработал → ответил → поработал', () => {
    const turn = { key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:00Z'), afterId: 1, steps: [
      { tool: 'Read', at: T('2026-07-16T12:00:01Z') },
      { tool: 'send_to_peer', at: T('2026-07-16T12:00:02Z') },
      { tool: 'Bash', at: T('2026-07-16T12:00:05Z') },
      { tool: 'send_to_peer', at: T('2026-07-16T12:00:06Z') },
      { tool: 'Edit', at: T('2026-07-16T12:00:09Z') },
    ] }
    const msgs = [msg(2, '2026-07-16T12:00:03Z'), msg(3, '2026-07-16T12:00:07Z')]
    expect(seq(msgs, [turn])).toEqual(['[Read,send_to_peer]', 'msg2', '[Bash,send_to_peer]', 'msg3', '[Edit]'])
  })

  test('реплики агента — такие же события: встают по времени рядом с действиями', () => {
    const turn = { key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:00Z'), afterId: 1, steps: [
      { kind: 'text', text: 'Сейчас гляну', at: T('2026-07-16T12:00:01Z') },
      { tool: 'send_to_peer', at: T('2026-07-16T12:00:02Z') },
      { kind: 'text', text: 'Готово', at: T('2026-07-16T12:00:08Z') },
    ] }
    expect(seq([msg(2, '2026-07-16T12:00:03Z')], [turn]))
      .toEqual(['[«текст»,send_to_peer]', 'msg2', '[«текст»]'])
  })

  test('легаси-записи без времени: порядок ВНУТРИ хода цел (откат на startedAt)', () => {
    // Записи до 0.17.0 времени шагов не несут — они обязаны читаться, а не рассыпаться.
    const turn = { key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:05Z'), afterId: 1, steps: [
      { tool: 'Read' }, { tool: 'Edit' }, { tool: 'Bash' },
    ] }
    const msgs = [msg(1, '2026-07-16T12:00:00Z'), msg(2, '2026-07-16T12:00:09Z')]
    expect(seq(msgs, [turn])).toEqual(['msg1', '[Read,Edit,Bash]', 'msg2'])
  })

  test('живой ход без шагов не исчезает и стоит по времени старта', () => {
    const turn = { key: 'k', seq: 1, startedAt: T('2026-07-16T12:00:05Z'), afterId: 1, steps: [] }
    expect(seq([msg(1, '2026-07-16T12:00:00Z')], [turn])).toEqual(['msg1', '[]'])
  })

  test('два хода подряд не сливаются в один блок', () => {
    const a = { key: 'a', seq: 1, startedAt: T('2026-07-16T12:00:00Z'), afterId: 1, steps: [{ tool: 'Read', at: T('2026-07-16T12:00:01Z') }] }
    const b = { key: 'b', seq: 2, startedAt: T('2026-07-16T12:00:02Z'), afterId: 1, steps: [{ tool: 'Bash', at: T('2026-07-16T12:00:03Z') }] }
    expect(seq([], [a, b])).toEqual(['[Read]', '[Bash]'])
  })
})

describe('turnAnchorFrom — якорь старта берётся у сервера (регресс 16.07)', () => {
  test('серверный якорь бьёт локальный расчёт', () => {
    expect(turnAnchorFrom({ afterId: 116 }, 0)).toBe(116)
  })
  test('afterId=0 от сервера — валидный якорь, а не «нет значения»', () => {
    expect(turnAnchorFrom({ afterId: 0 }, 42)).toBe(0)
  })
  test('без якоря в событии — запасной локальный расчёт', () => {
    expect(turnAnchorFrom({}, 42)).toBe(42)
  })
})

// ── ЖИВОЙ путь: порядок обязан быть верным В МОМЕНТ вставки события ────────────
// Регресс 16.07, найден владельцем: «история сверху опять» + «а после отправки
// второго сообщения выше встала на место история». Вторая фраза — готовый диагноз:
// СЛЕДУЮЩЕЕ СОБЫТИЕ ЧИНИЛО ПОРЯДОК, потому что звало полную отрисовку.
//
// Причина: точечный патч живого хода звал ledgerOrder с ПУСТЫМ списком сообщений
// (`ledgerOrder([], [t])`). Без сообщений разрыв не вычисляется ПО ПОСТРОЕНИЮ →
// живой ход слипался в один блок, и шаги, сделанные после сообщения, дописывались
// ВЫШЕ пузыря. Сама ledgerOrder при этом была верна и зелена — дефект жил в
// call-site, а не в правиле.
//
// Почему прошлые проверки этого не видели: durable-стор и hard-refresh смотрят на
// ленту ПОСЛЕ оседания, когда полная отрисовка уже прошла. Замер, систематически
// смотрящий постфактум, зелёный по построению (формулировка boris).
//
// Поэтому тест бьёт по ТОМУ ЖЕ источнику событий, которым пользуется живой патч.
describe('живой рендер — блоки считаются по ТЕМ ЖЕ событиям, что и лента', () => {
  const source = clientSource('history/projection.js', 'turns/replies.js', 'turns/work-blocks.js')
  const project = new Function('state', 'ledgerOrder', 'actionState', `
    const meta = state.meta, messagesFor = peer => state.messages.filter(m => m.peer === peer)
    const historyCutoff = peer => state.cutoff[peer], showingOlder = peer => state.showAll[peer]
    ${source}
    return { state, blocksForTurn, ledgerMessages }
  `)
  type Message = LedgerMessage & { peer: string; dir: string; text: string }
  type Block = { ref: string; outside: boolean; steps: { step: LedgerStep }[] }
  const projection = () => project({ messages: [], showAll: {}, cutoff: {} }, ledgerOrder, actionState) as {
    state: { messages: Message[]; showAll: Record<string, boolean>; cutoff: Record<string, number> }
    blocksForTurn: (turn: LedgerTurn & { peer: string }) => Block[]
    ledgerMessages: (peer: string) => Message[]
  }

  const turn = () => ({
    key: 'k', peer: 'boris', seq: 1, startedAt: T('2026-07-16T12:48:00Z'), afterId: 1, steps: [
      { tool: 'send_to_peer', at: T('2026-07-16T12:48:02Z') }, // ДО сообщения владельца
      { kind: 'text', text: 'Артур прислал финальный вид', at: T('2026-07-16T12:48:06Z') }, // ПОСЛЕ
      { tool: 'Bash', at: T('2026-07-16T12:48:07Z') }, // ПОСЛЕ
    ],
  })

  test('cause, Web and inter-peer events are not swallowed by subsequent work',()=>{
    const t={...turn(),inbound:{from:'doc',at:10},steps:[
      {at:40,tool:'Read'}, {at:20,kind:'inbound'}, {at:30,outbound:true,tool:'IAP'}, {at:60,tool:'Read'}
    ]}
    const live=projection()
    const ref=msg(42,new Date(15).toISOString())
    live.state.messages=[{...ref,peer:'boris',dir:'out',text:'next'}]
    for(const running of [true,false]){
      const row={...t,live:running}
      expect(ledgerOrder([ref],[row]).map(i=>i.kind==='msg'?i.ref:i.first)).toEqual([-1,42,1])
      expect(live.blocksForTurn(row).map(b=>b.ref)).toEqual([
        'k#in:message','k#1:message','k#2:message','k#0'
      ])
    }
    const late={...t,inbound:{...t.inbound,at:50}}
    expect(live.blocksForTurn(late).map(b=>b.ref)).toEqual([
      'k#1:message','k#2:message','k#0','k#in:message','k#3'
    ])
    const legacy={...t,inbound:{...t.inbound,legacyIap:true},steps:[{tool:'Read'}]}
    expect(live.blocksForTurn(legacy).map(b=>b.outside)).toEqual([false])
  })

  test('late peer cause and permission result preserve only the merged block disclosure',()=>{
    const live = projection()
    const openBlocks=new Set<string>()
    const empty={...turn(),live:true,openBlocks,steps:[]}
    openBlocks.add(live.blocksForTurn(empty)[0].ref)
    const inbound={...empty,inbound:{from:'doc',body:'Question'}}
    const [cause,first]=live.blocksForTurn(inbound)
    expect(cause.outside).toBe(true)
    expect(openBlocks.has(first.ref)).toBe(true)
    openBlocks.clear()
    const permission={tool:'permission',completed:false}
    const t={...inbound,steps:[{tool:'Read'},permission,{tool:'Read'},{kind:'text',text:'Answer'},{tool:'Read'}]}
    const before=live.blocksForTurn(t)
    expect(before.map(b=>b.outside)).toEqual([true,false,true,false,true,false])
    openBlocks.add(before[3].ref)
    permission.completed=true
    const merged=live.blocksForTurn(t)
    expect(merged.map(b=>b.outside)).toEqual([true,false,true,false])
    expect([...openBlocks]).toEqual([merged[1].ref])
    openBlocks.delete(merged[1].ref)
    expect(live.blocksForTurn(t).some(b=>openBlocks.has(b.ref))).toBe(false)
  })

  test('СЦЕНА ВЛАДЕЛЬЦА 12:48: шаги после его сообщения — в ОТДЕЛЬНОМ блоке', () => {
    const live = projection()
    live.state.messages = [{ id: 140, peer: 'boris', ts: '2026-07-16T12:48:04Z', dir: 'in', text: 'вот теперь объективно хорошо' }]
    const blocks = live.blocksForTurn(turn())
    // До пузыря, после него — обычная реплика и отдельная работа.
    expect(blocks.length).toBe(3)
    expect(blocks[0].steps.map(x => x.step.tool)).toEqual(['send_to_peer'])
    expect(blocks.map(b=>b.outside)).toEqual([false,true,false])
    expect(blocks.slice(1).flatMap(b=>b.steps.map(x => x.step.tool ?? '«текст»'))).toEqual(['«текст»', 'Bash'])
  })

  test('ЛОВИТ регресс: без сообщений разрыв не вычисляется — один блок', () => {
    // Ровно то, что делал живой патч: считать куски, не видя сообщений.
    const live = projection()
    const tools=turn()
    tools.steps.splice(1,1) // без видимой реплики два инструмента образуют один блок
    expect(live.blocksForTurn(tools).length).toBe(1)
    // и с сообщением — распался: значит тест различает состояния, а не всегда зелен
    live.state.messages = [{ id: 140, peer: 'boris', ts: '2026-07-16T12:48:04Z', dir: 'in', text: 'x' }]
    expect(live.blocksForTurn(tools).length).toBe(2)
  })

  test('источник событий видит сообщения ПИРА и уважает границу вида', () => {
    const live = projection()
    live.state.messages = [
      { id: 1, peer: 'boris', ts: '2026-07-16T12:48:04Z', dir: 'in', text: 'a' },
      { id: 2, peer: 'doc', ts: '2026-07-16T12:48:05Z', dir: 'in', text: 'чужой чат' },
    ]
    expect(live.ledgerMessages('boris').map(m => m.id)).toEqual([1]) // чужие не лезут
    // граница вида (сессионный вид) — те же правила, что у полной отрисовки
    live.state.cutoff = { boris: T('2026-07-16T12:49:00Z') }
    expect(live.ledgerMessages('boris')).toEqual([])
  })
})

test('mixed timestamps: first displayed block starts the turn even when index zero is later',()=>{
  const t={key:'demo:10',startedAt:10,steps:[{at:90},{kind:'inbound'}]}
  const items=ledgerOrder([{id:1,ts:new Date(50).toISOString()}],[t])
  expect(items[0]).toMatchObject({first:1,startsTurn:true,endsTurn:false})
  expect(items[2]).toMatchObject({first:0,startsTurn:false,endsTurn:true})
})
