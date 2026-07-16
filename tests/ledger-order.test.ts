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

const harness = [extract('stepTime'), extract('ledgerEvents'), extract('ledgerOrder'), extract('turnAnchorFrom')].join('\n') +
  '\nreturn { ledgerOrder, turnAnchorFrom }'
const { ledgerOrder, turnAnchorFrom } = new Function(harness)() as {
  ledgerOrder: (msgs: any[], turns: any[]) => any[]
  turnAnchorFrom: (e: { afterId?: number }, fallback: number) => number
}

const T = (iso: string) => Date.parse(iso)
const msg = (id: number, iso: string) => ({ id, ts: iso })
/** Лента так, как читает её владелец сверху вниз. */
const seq = (msgs: any[], turns: any[]): string[] =>
  ledgerOrder(msgs, turns).map(i =>
    i.kind === 'msg' ? `msg${i.ref}` : `[${i.steps.map((x: any) => x.step.tool ?? '«текст»').join(',')}]`,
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
