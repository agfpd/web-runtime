// This is a source tool only. Both bun --compile and Gate still take the
// checked-in, byte-for-byte page, not a tree of HTTP resources.
import { readFileSync, writeFileSync, renameSync, rmSync, readdirSync, watch } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

import { parse } from 'acorn'
import { analyze } from 'eslint-scope'

const here = dirname(fileURLToPath(import.meta.url))

// Scope-hoist local ES modules into the existing synchronous script. There
// is no runtime loader. The include order controls effects (e.g. listener
// priority), NOT visibility: only a named import can see another unit.
const ambient = new Set(`
  AbortController Array Audio AudioContext Blob Boolean BroadcastChannel CSS DOMException DataView
  Date Error EventSource File Float64Array FormData Image Infinity Int32Array IntersectionObserver
  Intl JSON Map Math MediaRecorder MessageChannel MutationObserver Notification Number Object Promise
  Request ResizeObserver Set String TextDecoder TextEncoder URL Uint8Array Uint8ClampedArray WeakMap
  WeakSet Worker atob btoa cancelAnimationFrame clearInterval clearTimeout console crypto
  devicePixelRatio document encodeURIComponent fetch getComputedStyle getSelection history innerHeight
  innerWidth isSecureContext localStorage location matchMedia navigator parseFloat parseInt performance
  queueMicrotask requestAnimationFrame sessionStorage setInterval setTimeout top undefined
  visualViewport window
`.trim().split(/\s+/))

function inline(file, source, providers, imports, bindings) {
  const ast = parse(source, {ecmaVersion: 'latest', sourceType:'module', ranges:true, locations:true})
  const scope = analyze(ast, {ecmaVersion:2024, sourceType:'module'}).scopes[1]
  const fail = (id, reason) => { throw Error(file + ':' + id.loc.start.line + ': ' + reason + ' ' + id.name) }
  for (const ref of scope.through) {
    if (ref.isWrite() || !ambient.has(ref.identifier.name)) fail(ref.identifier, 'undeclared')
  }
  for (const variable of scope.variables) {
    const id = variable.identifiers[0]
    if (ambient.has(variable.name)) fail(id, 'shadows browser global')
    if (variable.defs[0].type !== 'ImportBinding') {
      // A classic script silently lets the last function declaration win,
      // even in strict mode. Reject that cross-module collision here.
      if (bindings.has(variable.name)) fail(id, 'also declared in ' + bindings.get(variable.name) + ':')
      bindings.set(variable.name, file)
      continue
    }
    for (const ref of variable.references) if (ref.isWrite()) fail(ref.identifier, 'cannot assign import')
  }

  const api = new Set()
  let offset = 0
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const from = join(dirname(file), node.source.value)
      if (!node.specifiers.length) throw Error(file + ': expected named import')
      for (const spec of node.specifiers) {
        if (spec.local.name !== spec.imported?.name) fail(spec.local, 'expected named import')
        const refs = scope.set.get(spec.local.name).references
        if (!providers.has(from) && refs.some(r => r.from.variableScope === scope)) fail(spec.local, 'eager import')
        imports.push({file, from, name:spec.local.name})
      }
    } else if (node.type === 'ExportNamedDeclaration' && !node.declaration && !node.source) {
      for (const spec of node.specifiers) {
        if (spec.local.name !== spec.exported.name || scope.set.get(spec.local.name).defs[0].type === 'ImportBinding')
          fail(spec.local, 'expected local export')
        api.add(spec.local.name)
      }
    } else break
    offset = node.end
  }
  if (!offset) throw Error(file + ': expected module prologue')
  providers.set(file, api)
  return source.slice(offset).replace(/^\n+/, '')
}

export function assemble(dir = here) {
  const read = file => readFileSync(join(dir, file), 'utf8')
  const pending = new Set(readdirSync(dir, {recursive:true})
    .filter(f => f.includes('/') && /\.(?:html|css|m?js)$/.test(f)))
  const providers = new Map(), imports = [], bindings = new Map()
  let section = 'html'
  const html = read('index.html').split('\n').map(line => {
    if (line === '<style>') section = 'css'
    if (line === '<script>') {
      section = 'js'
      return line + "\n'use strict';"
    }
    if (/^<\/(script|style)>$/.test(line)) section = 'html'
    if (!line.startsWith('@include')) {
      if (section === 'js' && line.trim()) throw Error('Move inline code to a module: ' + line)
      return line
    }
    const file = line.slice('@include '.length)
    if (!pending.delete(file) || line !== '@include ' + file) throw Error('Unknown or duplicate unit: ' + line)
    if (!(file.endsWith('.' + section) || section === 'js' && file.endsWith('.mjs'))) throw Error('Wrong section: ' + file)
    const src = read(file)
    if (!src.endsWith('\n') || src.includes('\r')) throw Error(file + ': expected LF terminated source')
    const body = section === 'js' ? inline(file, src, providers, imports, bindings) : src
    if (section === 'js') {
      if (/<\/script\b/i.test(body)) throw Error(file + ': unexpected script terminator')
      new Script("'use strict';\n" + body, {filename:file, lineOffset:-1})
    }
    return body.slice(0,-1)
  }).join('\n')
  if (pending.size) throw Error('Not included: ' + [...pending].join(', '))
  for (const {file, from, name} of imports) {
    if (!providers.get(from)?.has(name)) throw Error(file + ': missing export ' + name + ' from ' + from)
  }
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
