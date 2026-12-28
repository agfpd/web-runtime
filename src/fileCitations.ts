/** UTF-16 offsets into the unchanged final answer. The end excludes the EOL. */
export type FileCitation = { path: string; start: number; end: number }

// Syntax only. The caller must establish final-answer provenance, file policy
// and authority independently. Never unescape a path or interpret a URL.
function outputPath(line: string): string | undefined {
  const body = /^:codex-file-citation\{([^{}]*)\}[ \t]*$/.exec(line)?.[1]
  if (!body) return
  const attrs = new Map<string, string>()
  const field = /(path|purpose|artifact_kind)="([^"\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+)"(?:[ \t]+|$)/uy
  while (field.lastIndex < body.length) {
    const match = field.exec(body)
    if (!match || attrs.has(match[1])) return
    attrs.set(match[1], match[2])
  }
  if (attrs.get('purpose') !== 'output') return
  // The spreadsheet skill emits this qualifier; live artifacts, source
  // locators and additional attributes are not local file outputs.
  if (attrs.has('artifact_kind') && attrs.get('artifact_kind') !== 'workbook') return
  const path = attrs.get('path')
  if (!path?.startsWith('/') || /\/(?:\.{1,2})?(?:\/|$)/.test(path)) return
  return path
}

/** Accept a single, unindented directive in its own top-level paragraph. */
export function outputCitations(text: string): FileCitation[] {
  if (!text.includes(':codex-file-citation{')) return []
  const found: FileCitation[] = []
  let fence = '', fenceQuote = '', rawEnd = '', previousBlank = true
  const nextBlank = /[ \t]*(?:\r\n?|\n|$)/y
  for (const row of text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    const line = row[1]
    const boundary = previousBlank
    previousBlank = /^[ \t]*$/.test(line)
    if (previousBlank) continue
    // Blank lines inside a fenced example or a literal log are not
    // paragraph boundaries. An unclosed block consumes the remainder.
    if (fence) {
      const end = /^([ \t>]*)(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (end && end[1].replace(/[ \t]/g, '') === fenceQuote && end[2].startsWith(fence)) fence = ''
      continue
    }
    if (rawEnd) {
      if (line.toLowerCase().includes(rawEnd)) rawEnd = ''
      continue
    }
    // A same-line triple-backtick code span must not invert the state of
    // the real fenced block after it. Match the chat's Markdown rule.
    const open = /^([ \t>]*)(?:(?:[-*+•]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/.exec(line)
    if (open && (open[2][0] === '~' || !line.includes('`', open[0].length))) {
      fence = open[2]
      fenceQuote = open[1].replace(/[ \t]/g, '')
      continue
    }
    const raw = /^[ \t]*(?:<!--|<(pre|code|log|output|blockquote|details|script|style|textarea)\b)/i.exec(line)
    if (raw) {
      const end = raw[1] ? '</' + raw[1].toLowerCase() + '>' : '-->'
      if (!line.toLowerCase().includes(end)) rawEnd = end
      continue
    }
    if (!boundary) continue
    nextBlank.lastIndex = row.index + row[0].length
    if (!nextBlank.test(text)) continue
    const path = outputPath(line)
    if (path) found.push({ path, start: row.index, end: row.index + line.length })
  }
  return found
}

/** Only remove successfully handled occurrences. Preserve other paragraphs,
 * including any code indentation, and leave one blank line across each cut. */
export function removeCitations(text: string, spans: readonly Pick<FileCitation, 'start' | 'end'>[]): string {
  if (!spans.length) return text
  const requested = new Set(spans.map(s => s.start + ':' + s.end))
  const kept: string[] = []
  const gap = /(?:[ \t]*(?:\r\n?|\n))+/y
  let cursor = 0
  for (const {start, end} of outputCitations(text)) {
    if (!requested.has(start + ':' + end)) continue
    let stop = start
    while (stop > cursor && /[\r\n \t]/.test(text[stop - 1])) stop--
    if (stop > cursor) {
      while (/[ \t]/.test(text[stop])) stop++
      kept.push(text.slice(cursor, stop))
    }
    gap.lastIndex = end
    cursor = gap.test(text) ? gap.lastIndex : end
  }
  if (!cursor) return text
  const tail = text.slice(cursor)
  if (tail.trim()) kept.push(tail)
  const eol = /\r\n?|\n/.exec(text)?.[0] ?? '\n'
  return kept.join(eol + eol)
}
