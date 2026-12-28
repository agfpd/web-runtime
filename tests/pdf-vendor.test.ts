import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Local bytes only. Archive provenance and the manual update procedure live
// in vendor/pdfjs/README.md. Never import or execute either browser script here.
const version = '6.5.438'
const pins = {
  'pdf-display.js': 'sha256-UirSyDvIoAEOfwzGDQiSt3yNK/LJcC3BIogxHZQnD0I=',
  'pdf-worker.mjs': 'sha256-tMg1Pe0NiNLiAJV0op604MP/fpQuzfUe9fcVZqlmfzE=',
  LICENSE: 'sha256-DVQuDIgE45qn836wDaWnYhSdxoLXgpRRKH4RuTjpRZQ=',
}

test('PDF.js display, worker and license match the reviewed release', () => {
  for (const [name, pin] of Object.entries(pins)) {
    const bytes = readFileSync(new URL('../vendor/pdfjs/' + name, import.meta.url))
    expect('sha256-' + createHash('sha256').update(bytes).digest('base64')).toBe(pin)
    if (name !== 'LICENSE') expect(bytes.subarray(0, 1024).toString()).toContain('pdfjsVersion = ' + version)
  }
})

test('the PDF module loader uses the pinned display integrity', () => {
  const loader = readFileSync(new URL('../client/attachments/pdf.js', import.meta.url), 'utf8')
  expect(loader.match(/\bscript\.integrity\s*=\s*['"]([^'"]+)['"]/)?.[1]).toBe(pins['pdf-display.js'])
})
