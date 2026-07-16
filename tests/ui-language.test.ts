// ЯЗЫК UI — запинен тестом, а не разовой вычиткой.
//
// Владелец: «русского языка ещё не должно быть, что значит "шагов пока нет"».
// Русские строки просачивались в КРАЕВЫЕ состояния (пустой блок, ошибка, пустая
// доска) — их видно редко, поэтому глазами они и не находятся.
//
// ПОЧЕМУ ТЕСТ, А НЕ АУДИТ: мой аудит 16.07 перечислял строковые ЛИТЕРАЛЫ и дал
// «62 → 0». Число было правдой — и всё равно неполной: `<button id="ntc-clear">
// скрыть все</button>` живёт ТЕКСТОМ РАЗМЕТКИ, литералом не является, и скрипт
// его структурно не видел. Нашёл mrbrowser обходом живого DOM. Урок: проверка,
// покрывающая один способ задать строку, — не проверка языка, а проверка литералов.
// Здесь закрыты ОБА способа: литералы в <script> и текст/атрибуты разметки.
//
// Контент (тела сообщений, конверты, имена пиров) — не наш язык, он какой есть;
// в UI-строки не попадает и здесь не проверяется. Комментарии кода — не интерфейс.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const CYRILLIC = /[а-яА-ЯёЁ]/

function clientHtml(): string {
  return readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
}

/** Строковые литералы внутри <script> — без строк комментариев. */
function scriptLiterals(html: string): string[] {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
  const out: string[] = []
  for (const line of script.split('\n')) {
    const t = line.trim()
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue
    for (const m of line.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)) {
      out.push(m[1] ?? m[2] ?? m[3] ?? '')
    }
  }
  return out
}

/** Текстовые узлы и атрибуты РАЗМЕТКИ (вне script/style) — слепое пятно аудита. */
function markupStrings(html: string): string[] {
  const body = html.replace(/<script>[\s\S]*?<\/script>/g, '').replace(/<style>[\s\S]*?<\/style>/g, '')
  const out: string[] = []
  for (const m of body.matchAll(/>([^<>]*)</g)) {
    const t = (m[1] ?? '').trim()
    if (t) out.push(t)
  }
  for (const m of body.matchAll(/\w[\w-]*="([^"]*)"/g)) out.push(m[1] ?? '')
  return out
}

describe('UI консоли англоязычен — оба способа задать строку', () => {
  test('строковые литералы в <script> — без кириллицы', () => {
    const bad = scriptLiterals(clientHtml()).filter(s => CYRILLIC.test(s))
    expect(bad).toEqual([])
  })

  test('текст и атрибуты РАЗМЕТКИ — без кириллицы (тут и жила «скрыть все»)', () => {
    const bad = markupStrings(clientHtml()).filter(s => CYRILLIC.test(s))
    expect(bad).toEqual([])
  })

  test('тексты пуш-баннеров — тоже наш текст на экране владельца', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'src', 'pushService.ts'), 'utf8')
    const bad: string[] = []
    for (const line of src.split('\n')) {
      const t = line.trim()
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue
      for (const m of line.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)) {
        const v = m[1] ?? m[2] ?? m[3] ?? ''
        if (CYRILLIC.test(v)) bad.push(v)
      }
    }
    expect(bad).toEqual([])
  })

  test('сам детектор рабочий — ловит кириллицу (иначе «зелено» ничего не значит)', () => {
    // Без этой проверки тест выше зеленел бы и при сломанном извлечении строк.
    expect(scriptLiterals('<script>const a = "шагов пока нет"</script>').filter(s => CYRILLIC.test(s)))
      .toEqual(['шагов пока нет'])
    expect(markupStrings('<button id="x">скрыть все</button>').filter(s => CYRILLIC.test(s)))
      .toEqual(['скрыть все'])
    expect(markupStrings('<div title="подсказка"></div>').filter(s => CYRILLIC.test(s)))
      .toEqual(['подсказка'])
  })
})
