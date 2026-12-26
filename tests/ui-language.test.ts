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

describe('UI — русский список, настройки, вложения и озвучка; остальное на английском', () => {
  test('локализация времени и превью', () => {
    const bad = scriptLiterals(clientHtml()).filter(s => CYRILLIC.test(s))
    expect([...new Set(bad)]).toEqual([' с',' мин',' ч','сейчас',' назад','вчера','Работает','Вложение','Вы: ',
      'черновик изменён','нет данных','Не отправлено. Нажмите отправить ещё раз',
      'Не отправлено: ','чат закрыт','связь прервана','загрузка прервана','отменено',
      'Не отправлено: нет сети','истёк срок ожидания','Пауза','Проверка','Повтор ','Ждём · ','Видео',
      'Переименуйте видео: простое имя до 80 символов','Не удалось очистить фото. Нужен JPEG или PNG до 16 Мп. Уберите неподдерживаемый файл.',
      'Увеличить','Целиком','Подпись','Открыть видео ','Открыть фото ','Без превью','Повторить','Загрузка ','Проверка ','видео','фото',
      'Загрузка','Не удалось воспроизвести видео','Не удалось загрузить видео. Закройте и попробуйте ещё раз.',
      'Озвучка заняла слишком много времени','Ответ изменился. Обновите чат.',
      'Нет доступа к озвучке','Не удалось озвучить ответ. Повторите позже.',
      'Неизвестный формат звука','Получена пустая запись','Не удалось прочитать запись',
      'Запись готова','Не удалось воспроизвести запись','Не удалось загрузить звук. Повторите позже.'])
  })

  test('список и настройки: согласованные подписи', () => {
    const bad = markupStrings(clientHtml()).filter(s => CYRILLIC.test(s))
    expect([...new Set(bad)]).toEqual(['Поиск','‹ Назад','Настройки','Выйти','Состояние флота','Проверить верх экрана','Ничего не найдено','Слушать',
      'Отправим после загрузки','Отменить','Закрыть','Видео не воспроизводится в этом браузере. Можно отправить оригинал.',
      'Увеличить','Скачать оригинал','Обновление','Обозначения статусов','Тема','Уведомления','Режим истории','Просмотр вложения','Фото'])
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

// ── ОДИН размер: кружки и мелкий шрифт панели ─────────────────────────────────
// Владелец (12:26): «надписи сделать одного размера как снизу. Круги и маленький
// шрифт должен быть одного размера». Замер mrbrowser показал ФАКТИЧЕСКИЙ
// рассинхрон, которого в коде не видно (каждое место по отдельности осмысленно):
// кружки 7px (шапка) / 8px (легенда) / 9px (строка пира); мелкий шрифт 10.5px
// (легенда) против 12px (статус пира). Строки легенды при этом СОВПАДАЛИ — то
// есть исходное чтение задачи было неверным, а глаз владельца — верным.
// Пинним, потому что дрейф размеров возвращается молча и ловится только глазом.
describe('панель — один масштаб', () => {
  const css = (): string => {
    const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
    return [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n')
  }
  /** Размеры круглых индикаторов: правило → width. */
  const circleSizes = (): string[] => {
    const out: string[] = []
    for (const m of css().matchAll(/(^|\s)\.(dot|rdot)\s*\{([^}]*)\}/g)) {
      const w = /width:\s*([\d.]+px)/.exec(m[3])
      if (w) out.push(w[1])
    }
    return out
  }

  test('кружок ровно одного размера во всём интерфейсе', () => {
    const sizes = circleSizes()
    expect(sizes.length).toBeGreaterThan(0)
    expect([...new Set(sizes)]).toEqual(['10px']) // было ['7px','8px','9px']
  })

  test('нет переопределений размера кружка под конкретное место', () => {
    // `#legend .rdot { width: … }` — ровно так и разъезжается «один размер».
    expect(/#legend\s+\.rdot\s*\{[^}]*width:/.test(css())).toBe(false)
    expect(/\.rdot\.r-\w+\s*\{[^}]*(?<![-\w])(?:width|height):/.test(css())).toBe(false)
  })

  test('история не проходит через фильтр всей поверхности скролла', () => {
    for (const rule of css().matchAll(/#log\s*\{([^}]*)\}/g)) {
      for (const prop of rule[1].matchAll(/\bfilter:\s*([^;}]+)/g)) expect(prop[1].trim()).toBe('none')
    }
  })

  test('мелкий шрифт панели — один: статус пира = легенда', () => {
    const grab = (sel: string): string | undefined => {
      const m = new RegExp(`${sel}\\s*\\{([^}]*)\\}`).exec(css())
      return m ? /font-size:\s*([\d.]+px)/.exec(m[1])?.[1] : undefined
    }
    const legend = grab('#legend')
    const last = grab('\\.peer \\.last')
    const act = grab('\\.peer \\.act')
    expect(legend).toBeDefined()
    expect(last).toBe(legend!) // «как снизу» — по легенде
    expect(act).toBe(legend!)
  })
})
