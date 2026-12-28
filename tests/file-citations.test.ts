import { expect, test } from 'bun:test'
import { outputCitations, removeCitations } from '../src/fileCitations.ts'

const citation = (attrs: string) => ':codex-file-citation{' + attrs + '}'
const path = '/project/Итоги (май).pdf'
const file = citation('path="' + path + '" purpose="output"')
const book = citation('artifact_kind="workbook" purpose="output" path="/work/a.xlsx"')

test('Codex file outputs: standalone local files and workbook, in any field order', () => {
  expect(outputCitations(file)).toEqual([{ path, start: 0, end: file.length }])
  const a = 'path="/work/a.xlsx"', b = 'purpose="output"', c = 'artifact_kind="workbook"'
  for (const fields of [[a,b],[b,a],[a,b,c],[a,c,b],[b,a,c],[b,c,a],[c,a,b],[c,b,a]]) {
    const line = citation(fields.join('  '))
    expect(outputCitations(line)).toEqual([{ path:'/work/a.xlsx', start:0, end:line.length }])
  }
  const intro = '📄 Готово.\r\n \t\r\n'
  const text = intro + file + '\r\n\r\n' + book + '\r\n'
  const bStart = intro.length + file.length + 4
  expect(outputCitations(text)).toEqual([
    { path, start:intro.length, end:intro.length + file.length },
    { path:'/work/a.xlsx', start:bStart, end:bStart + book.length },
  ])
})

test('examples, quoted instructions, lists, logs and adjacent prose are not file outputs', () => {
  for (const example of [
    'Read ' + file, file + '.', file + ' ' + book, 'before\n' + file, file + '\nafter', file + '\n' + book,
    '«' + file + '»', '`' + file + '`', '[' + file + '](https://example.test)', '> ' + file, '- ' + file,
    '1. ' + file, '    ' + file, '\t' + file, '* Item\n\n  ' + file, 'INFO: ' + file,
    '```text\n\n' + file + '\n\n```', '~~~log\n\n' + file + '\n\n~~~',
    '```inline```\n\n```\n\n' + file + '\n\n```',
    '   ````\n```\n\n' + file + '\n\n~~~~', '~~~\n~~~not a close\n\n' + file,
    '- ```\n\n' + file, '<pre class="log">\n\n' + file + '\n\n</pre>',
    '<!--\n\n' + file + '\n\n-->', '<LOG>\n\n' + file + '\n\n</LOG>',
  ]) expect(outputCitations(example)).toEqual([])
  const text = ['~~~log', file, '~~~~', book, '```', file, '```'].join('\n\n')
  expect(outputCitations(text).map(x => x.path)).toEqual(['/work/a.xlsx'])
  expect(outputCitations('> ```\n> '+file+'\n> ```\n\n'+book).map(x => x.path)).toEqual(['/work/a.xlsx'])
})

test('source, live, malformed and ambiguous citations remain text, not grants', () => {
  const p = 'path="/work/a.xlsx"', o = 'purpose="output"'
  for (const attrs of [
    '', p, o, p+' purpose="source"', p+' purpose="OUTPUT"', p+' purpose=output', p+o,
    p+' '+o+' '+o, p+' '+o+' '+p, p+' purpose="source" '+o, p+' '+o+' mode="live"',
    p+' '+o+' sheet="Sales"', p+' '+o+' page_number="2"', p+' '+o+' artifact_kind="unknown"',
    p+' '+o+' artifact_kind="workbook" artifact_kind="workbook"', p+' '+o+' extra', p+' '+o+'\n',
    ...['','a.pdf','~/a.pdf','https://example.test/a.pdf','file:///work/a.pdf','//host/a','/','/a/','/a//b',
      '/a/../b','/./a','/a/..','/a\\b','/a\0b','/a\nb','/a\u202eb','/a\ud800b','/a"b'].map(x => 'path="'+x+'" '+o),
  ]) {
    const text = citation(attrs)
    expect(outputCitations(text)).toEqual([])
    expect(removeCitations(text,[{start:0,end:text.length}])).toBe(text)
  }
})

test('remove selected occurrences only; keep other paragraphs, indentation, examples and line endings', () => {
  for (const nl of ['\n','\r\n','\r']) {
    const gap = nl + nl
    const prose = 'Intro  ' + gap + '    code' + nl + '    more'
    const text = [file,prose,book,file,'Tail',file].join(gap)
    const hits = outputCitations(text)
    expect(hits).toHaveLength(4)
    for (const h of hits) expect(text.slice(h.start,h.end)).toBe(h.path===path ? file : book)
    expect(removeCitations(text,[])).toBe(text)
    expect(removeCitations(text,[{start:0,end:1}])).toBe(text)
    expect(removeCitations(text,[hits[2],hits[0],hits[2]])).toBe([prose,book,'Tail',file].join(gap))
    expect(removeCitations(text,hits)).toBe(prose + gap + 'Tail')
    const only = file + gap + book + nl
    expect(removeCitations(only,outputCitations(only))).toBe('')
  }
  const example = '```\n\n' + file + '\n\n```'
  const text = example + '\n\n\n' + file + '  \n \n\n    tail'
  expect(removeCitations(text,outputCitations(text))).toBe(example + '\n\n    tail')
})
