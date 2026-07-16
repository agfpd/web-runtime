// ПОРЯДОК ЛЕНТЫ — регресс, вернувшийся дважды (15.07 и 16.07), поэтому запинен.
// Требование boris: тест обязан ловить ИМЕННО перестановку — зелёный тест, который
// проходит и при сломанном порядке, защитой не является.
//
// Правило: лента строго хронологична — блок хода стоит НИЖЕ породившего его
// сообщения и ВЫШЕ следующего. Якорь хода (afterId) — id того сообщения.
//
// Корень регресса 16.07: якорь считал КЛИЕНТ (maxMsgIdFor по загруженным
// сообщениям), а сервер знал верный (лог: turn.recorded afterId=116). Когда
// SSE-replay обгонял загрузку истории, клиент получал 0 и ставил живой ход в
// НАЧАЛО ленты — выше сообщений 115 и 116. Источник истины должен быть ОДИН:
// сервер шлёт afterId в turn-start, клиент его берёт.
//
// Функции живут в client.html; тест вытаскивает их из бандла и гоняет как чистый
// JS (DOM не нужен — это чистые данные).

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

const harness = `${extract('ledgerOrder')}\n${extract('turnAnchorFrom')}\nreturn { ledgerOrder, turnAnchorFrom }`
// eslint-disable-next-line no-new-func
const { ledgerOrder, turnAnchorFrom } = new Function(harness)() as {
  ledgerOrder: (msgs: Array<{ id: number }>, turns: Array<{ key: string; afterId: number; seq?: number; startedAt: number }>) => Array<{ kind: string; ref: unknown }>
  turnAnchorFrom: (e: { afterId?: number }, fallback: number) => number
}

/** Лента как читает её владелец: сверху вниз. */
const seq = (msgs: any[], turns: any[]): string[] =>
  ledgerOrder(msgs, turns).map(i => (i.kind === 'msg' ? `msg${i.ref}` : `turn:${i.ref}`))

describe('ledgerOrder — ход стоит НИЖЕ своего сообщения и ВЫШЕ следующего', () => {
  test('сцена со скрина владельца 11:40: ход по сообщению 116 не всплывает наверх', () => {
    // 115 — сообщение boris'а, 116 — сообщение владельца, породившее ход, 117 — ответ.
    const msgs = [{ id: 115 }, { id: 116 }, { id: 117 }]
    const live = [{ key: 'live', afterId: 116, seq: 1, startedAt: 5000 }]
    expect(seq(msgs, live)).toEqual(['msg115', 'msg116', 'turn:live', 'msg117'])
  })

  test('ЛОВИТ перестановку: ход с потерянным якорем (0) уезжает в начало', () => {
    // Ровно то, что видел владелец: клиент не знал якоря → 0 → ход выше всего.
    // Тест обязан отличать это от здорового порядка, иначе он бесполезен.
    const msgs = [{ id: 115 }, { id: 116 }]
    const broken = seq(msgs, [{ key: 'live', afterId: 0, seq: 1, startedAt: 5000 }])
    const healthy = seq(msgs, [{ key: 'live', afterId: 116, seq: 1, startedAt: 5000 }])
    expect(broken).toEqual(['turn:live', 'msg115', 'msg116']) // сломанная лента
    expect(healthy).toEqual(['msg115', 'msg116', 'turn:live']) // здоровая
    expect(broken).not.toEqual(healthy) // порядок различим — тест не «всегда зелёный»
  })

  test('несколько ходов и сообщений вперемешку — каждый под своим сообщением', () => {
    const msgs = [{ id: 10 }, { id: 20 }, { id: 30 }]
    const turns = [
      { key: 'b', afterId: 20, seq: 2, startedAt: 200 },
      { key: 'a', afterId: 10, seq: 1, startedAt: 100 },
      { key: 'c', afterId: 30, seq: 3, startedAt: 300 },
    ]
    expect(seq(msgs, turns)).toEqual(['msg10', 'turn:a', 'msg20', 'turn:b', 'msg30', 'turn:c'])
  })

  test('при равном якоре: сообщение раньше хода, ходы — стабильно между собой', () => {
    const msgs = [{ id: 10 }]
    // Восстановленные с сервера имеют seq=0 → упорядочиваются по startedAt,
    // чтобы после рефреша порядок был тот же, что был живьём.
    const turns = [
      { key: 'late', afterId: 10, seq: 0, startedAt: 900 },
      { key: 'early', afterId: 10, seq: 0, startedAt: 100 },
    ]
    expect(seq(msgs, turns)).toEqual(['msg10', 'turn:early', 'turn:late'])
  })

  test('ход у пира без сообщений (afterId=0) — законный верх пустой ленты', () => {
    expect(seq([], [{ key: 't', afterId: 0, seq: 1, startedAt: 1 }])).toEqual(['turn:t'])
  })
})

describe('turnAnchorFrom — якорь берётся у СЕРВЕРА, а не у гонки загрузки', () => {
  test('серверный якорь бьёт локальный расчёт — корень регресса 16.07', () => {
    // История ещё не загружена → локально 0; сервер знает 116. Побеждает сервер.
    expect(turnAnchorFrom({ afterId: 116 }, 0)).toBe(116)
  })

  test('afterId=0 от сервера — валидный якорь, а не «нет значения»', () => {
    // Пир без сообщений: 0 осмыслен. Подмена его локальным fallback вернула бы баг.
    expect(turnAnchorFrom({ afterId: 0 }, 42)).toBe(0)
  })

  test('без якоря в событии — запасной локальный расчёт', () => {
    expect(turnAnchorFrom({}, 42)).toBe(42)
  })
})
