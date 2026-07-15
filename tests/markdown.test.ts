// Круг №3, п.6: rich-рендер тел сообщений + ИНВАРИАНТ БЕЗОПАСНОСТИ (требование
// boris): тела приходят от агентов и могут нести чужой контент — ничего из тела
// не должно исполняться. Рендерер живёт в client.html; тест вытаскивает его
// функции из бандла и гоняет как обычный JS (DOM не нужен — это чистые строки).

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')

// Вырезаем только нужные чистые функции (esc + markdown-цепочку), без DOM-обвязки.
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

const escLine = /const esc = [^\n]+/.exec(script)?.[0] ?? ''
const mdUrl = /const MD_URL = [^\n]+/.exec(script)?.[0] ?? ''
const mdNul = /const MD_NUL = [^\n]+/.exec(script)?.[0] ?? ''
const renderMarkdown = new Function(
  `${escLine};${mdUrl};${mdNul};${extract('mdInline')};${extract('renderMarkdown')};return renderMarkdown;`,
)() as (s: string) => string

describe('renderMarkdown — sanitization (инвариант безопасности)', () => {
  test('<script> в теле сообщения рендерится ТЕКСТОМ, не исполняется', () => {
    const out = renderMarkdown('<script>alert(1)</script>')
    expect(out).not.toContain('<script>')
    expect(out).toContain('&lt;script&gt;')
  })

  test('onerror-инъекция остаётся текстом: живого тега не появляется', () => {
    const out = renderMarkdown('<img src=x onerror="alert(1)">')
    // Важна не подстрока «onerror» (в экранированном ТЕКСТЕ она безвредна), а то,
    // что живого элемента не возникает: угловые скобки тела превращены в сущности.
    expect(out).not.toMatch(/<(img|script|iframe|object|embed|svg|link|meta|style)\b/i)
    expect(out).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
  })

  test('ни один тег из тела не переживает рендер живым (сводный)', () => {
    const payloads = [
      '<script>alert(1)</script>',
      '<iframe src="evil"></iframe>',
      '<svg onload=alert(1)>',
      '<a href="javascript:alert(1)">клик</a>',
      '"><script>alert(1)</script>',
      '<style>body{display:none}</style>',
    ]
    for (const p of payloads) {
      const out = renderMarkdown(p)
      expect(out).not.toMatch(/<(script|iframe|object|embed|svg|link|meta|style)\b/i)
      expect(out.toLowerCase()).not.toContain('href="javascript:')
    }
  })

  test('javascript:-ссылка не становится href (только http/https/mailto)', () => {
    const out = renderMarkdown('[клик](javascript:alert(1))')
    expect(out.toLowerCase()).not.toContain('href="javascript:')
    expect(out).not.toContain('<a ')
  })

  test('html внутри код-блока и инлайн-кода тоже экранирован', () => {
    const fenced = renderMarkdown('```\n<script>bad()</script>\n```')
    expect(fenced).toContain('<pre class="cb"><code>')
    expect(fenced).toContain('&lt;script&gt;bad()&lt;/script&gt;')
    expect(fenced).not.toContain('<script>')
    const inline = renderMarkdown('вот `<b>жирный</b>` код')
    expect(inline).toContain('<code>&lt;b&gt;жирный&lt;/b&gt;</code>')
  })

  test('текст, похожий на сентинел плейсхолдера, не ломает рендер', () => {
    const out = renderMarkdown('обычный текст B0 и I0 без кода')
    expect(out).toContain('B0')
    expect(out).toContain('I0')
  })
})

describe('renderMarkdown — форматирование (критерий владельца)', () => {
  test('код-блок, жирный и ссылка форматируются', () => {
    const out = renderMarkdown('**жирный** и [ссылка](https://example.com)\n\n```js\nconst x = 1;\n```')
    expect(out).toContain('<strong>жирный</strong>')
    expect(out).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">ссылка</a>')
    expect(out).toContain('<pre class="cb"><code>const x = 1;</code></pre>')
  })

  test('курсив, зачёркнутое, инлайн-код', () => {
    const out = renderMarkdown('*курсив* _тоже_ ~~зачёркнуто~~ `code`')
    expect(out).toContain('<em>курсив</em>')
    expect(out).toContain('<em>тоже</em>')
    expect(out).toContain('<del>зачёркнуто</del>')
    expect(out).toContain('<code>code</code>')
  })

  test('списки, цитата, заголовок', () => {
    expect(renderMarkdown('- раз\n- два')).toContain('<ul><li>раз</li><li>два</li></ul>')
    expect(renderMarkdown('1. первый\n2. второй')).toContain('<ol><li>первый</li><li>второй</li></ol>')
    expect(renderMarkdown('> цитата')).toContain('<blockquote>цитата</blockquote>')
    expect(renderMarkdown('## Заголовок')).toContain('<div class="mdh">Заголовок</div>')
  })

  test('голая ссылка автолинкуется, snake_case не превращается в курсив', () => {
    expect(renderMarkdown('см. https://example.com/a?b=1')).toContain('<a href="https://example.com/a?b=1"')
    expect(renderMarkdown('файл some_long_name.ts')).not.toContain('<em>')
  })

  test('переводы строк сохраняются как <br> внутри абзаца', () => {
    expect(renderMarkdown('строка один\nстрока два')).toContain('строка один<br>строка два')
  })
})
