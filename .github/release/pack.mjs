// Same byte producer for candidate review, Mac proof and hosted publication.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, chmodSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
const run = (bin, args, opts = {}) => execFileSync(bin, args, { encoding: 'utf8', ...opts }).trim()

// Both the unsigned preflight and the final gate exercise the shipped scripts,
// never scripts from the checkout. Callers check archive identity separately.
export function nativeProof(work, archive, version) {
  assert.equal(process.platform, 'darwin')
  run('tar', ['-xzf', archive, '-C', work])
  const log = run('bun', ['package/scripts/verify-install.ts'], { cwd: work })
  console.log(log)
  assert(log.includes('PASS package CLI compile: strict signature + executable version ' + version))
  assert(log.includes('PASS installed console run: version ' + version + ','))
  assert(log.includes('PASS artifact ' + version + ':'))
  return log
}

export function pack(work, commit, tag) {
  assert.match(commit, /^[a-f0-9]{40}$/)
  assert.match(tag, /^v[0-9]+\.[0-9]+\.[0-9]+$/)
  assert.equal(process.version, 'v26.4.0')
  assert.equal(process.versions.zlib, '1.3.2.1-motley-3246f1b', 'Use official node@26.4.0, not system zlib')
  const src = join(work, 'source')
  mkdirSync(src, { mode: 0o700 })
  const tree = join(work, 'source.tar')
  run('git', ['archive', '--output=' + tree, commit])
  run('tar', ['-xf', tree, '-C', src])
  // Normalize only regular files inside private staging. Never change
  // process umask or permissions on the archive, receipts or checkout.
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    chmodSync(path, statSync(path).mode & 0o100 ? 0o755 : 0o644)
  }
  const pkg = JSON.parse(readFileSync(join(src, 'package.json')))
  assert.equal(pkg.name, '@agfpd/web-runtime')
  assert.equal('v' + pkg.version, tag)
  assert.match(pkg.devDependencies['@agfpd/iapeer'], /^[0-9]+\.[0-9]+\.[0-9]+$/)
  const filename = run('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', work], {
    cwd: src, env: { ...process.env, PATH: dirname(process.execPath) + ':' + process.env.PATH },
  })
  assert.equal(filename, 'agfpd-web-runtime-' + pkg.version + '.tgz')
  const archive = join(work, filename)
  return { src, pkg, archive, filename }
}
