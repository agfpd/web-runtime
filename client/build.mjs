// This is a source tool only. Both bun --compile and Gate still take the
// checked-in, byte-for-byte page, not a tree of HTTP resources.
import { readFileSync, writeFileSync, renameSync, rmSync, readdirSync, watch } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))

// Pure units have a deliberately small, testable interface. Only remove
// explicit named declarations from their prologue. The deployed script
// binds those same names in one scope, without imports, wrappers or eval.
function inline(file, source, providers) {
  const lines = source.split('\n')
  const names = list => list.split(', ')
  for (;;) {
    const dep = /^import \{ (\w+(?:, \w+)*) \} from '([^']+\.mjs)';$/.exec(lines[0])
    if (!dep) break
    const provider = join(dirname(file), dep[2])
    for (const name of names(dep[1])) {
      if (!providers.get(provider)?.has(name)) throw Error(file + ': missing earlier export ' + name + ' from ' + provider)
    }
    lines.shift()
  }
  const decl = /^export \{ (\w+(?:, \w+)*) \};$/.exec(lines.shift())
  if (!decl) throw Error(file + ': expected named export prologue')
  const api = new Set(names(decl[1]))
  const body = lines.join('\n')
  for (const name of api) {
    if (!new RegExp('^(?:const |function )' + name + '\\b', 'm').test(body)) throw Error(file + ': no definition for ' + name)
  }
  providers.set(file, api)
  return body
}

export function assemble(dir = here) {
  const read = file => readFileSync(join(dir, file), 'utf8')
  const pending = new Set(readdirSync(dir, {recursive:true})
    .filter(f => f.includes('/') && /\.(?:html|css|m?js)$/.test(f)))
  const providers = new Map()
  let section = 'html'
  const html = read('index.html').split('\n').map(line => {
    if (line === '<style>') section = 'css'
    if (line === '<script>') section = 'js'
    if (/^<\/(script|style)>$/.test(line)) section = 'html'
    if (!line.startsWith('@include')) return line
    const file = line.slice('@include '.length)
    if (!pending.delete(file) || line !== '@include ' + file) throw Error('Unknown or duplicate unit: ' + line)
    if (!(file.endsWith('.' + section) || section === 'js' && file.endsWith('.mjs'))) throw Error('Wrong section: ' + file)
    const src = read(file)
    if (!src.endsWith('\n') || src.includes('\r')) throw Error(file + ': expected LF terminated source')
    const body = file.endsWith('.mjs') ? inline(file, src, providers) : src
    if (section === 'js') {
      if (/<\/script\b/i.test(body)) throw Error(file + ': unexpected script terminator')
      new Script("'use strict';\n" + body, {filename:file, lineOffset:-1})
    }
    return body.slice(0,-1)
  }).join('\n')
  if (pending.size) throw Error('Not included: ' + [...pending].join(', '))
  // Also detect collisions between units in the actual classic script.
  for (const [,js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Script(js)
  return html
}

export function check(root = dirname(here)) {
  const page = assemble(join(root, 'client'))
  if (readFileSync(join(root,'src/client.html'), 'utf8') !== page)
    throw Error('src/client.html is stale. Edit client/ and run node client/build.mjs')
}

function write() {
  const page = assemble()
  const target = join(here, '../src/client.html')
  const tmp = target + '.' + process.pid
  try {
    writeFileSync(tmp, page)
    renameSync(tmp, target)
  } finally { rmSync(tmp, {force:true}) }
  console.log('Built src/client.html')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2]
  if (mode === '--check') check()
  else if (!mode || mode === '--watch') {
    write()
    if (mode) {
      let timer
      watch(here, {recursive:true}, () => {
        clearTimeout(timer)
        timer = setTimeout(() => { try { write() } catch (e) { console.error(e) } }, 80)
      })
    }
  } else throw Error('Usage: node client/build.mjs [--check|--watch]')
}
