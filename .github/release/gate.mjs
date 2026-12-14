// Run from the trusted main checkout, NOT the release tree. No signing on CI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, sign, verify } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const key = readFileSync(new URL('./mac.pub', import.meta.url))
const run = (bin, args, opts = {}) => execFileSync(bin, args, { encoding: 'utf8', ...opts }).trim()
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const repo = 'agfpd/web-runtime'
const [cmd, tag, sha256, output, mode] = process.argv.slice(2)
const local = cmd === 'mac'
assert(local || ['guard', 'quality', 'native', 'publish'].includes(cmd))
assert.match(tag ?? '', /^v[0-9]+\.[0-9]+\.[0-9]+$/)
assert.match(sha256 ?? '', /^[a-f0-9]{64}$/)
const commit = run('git', ['rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}'])
assert.match(commit, /^[a-f0-9]{40}$/)
run('git', ['merge-base', '--is-ancestor', commit, 'HEAD'])
const publish = local ? String(mode === '--publish') : process.env.PUBLISH
assert(['true', 'false'].includes(publish))
const receipt = { tag, commit, sha256, publish }

function message(r) {
  return Buffer.from(JSON.stringify(['mac-install-v1', repo, r.tag, r.commit, r.sha256, r.publish]))
}
function check(r, proof) {
  assert.match(proof ?? '', /^[A-Za-z0-9+/]{86}==$/, 'Missing or invalid Mac proof')
  assert(verify(null, message(r), key, Buffer.from(proof, 'base64')), 'Mac proof mismatch')
}
function exact(file, want) {
  const got = hash(file)
  assert.equal(got, want, 'Archive SHA-256 mismatch')
  console.log('Verified archive SHA-256:', got)
}

if (local) {
  assert.equal(process.platform, 'darwin')
  assert(!process.env.CI && !process.env.GITHUB_ACTIONS)
  assert(output && (!mode || mode === '--publish'))
} else {
  assert.equal(process.env.GITHUB_REPOSITORY, repo)
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
  assert.equal(process.env.COMMIT, commit, 'Tag moved')
  check(receipt, process.env.PROOF)
  if (cmd === 'publish') assert.equal(publish, 'true', 'Rehearsal is not authorization')
}
console.log('Verified tag', tag, commit, 'publish:', publish)
if (cmd === 'guard') {
  const rejects = (r, proof = process.env.PROOF) => assert.throws(() => check(r, proof))
  rejects(receipt, '')
  rejects({ ...receipt, tag: tag + '0' })
  rejects({ ...receipt, commit: '0'.repeat(40) })
  rejects({ ...receipt, sha256: '0'.repeat(64) })
  rejects({ ...receipt, publish: String(publish !== 'true') })
  console.log('Negative checks passed: missing proof, wrong tag, commit, digest or purpose')
  process.exit(0)
}

assert.equal(process.version, 'v26.4.0')
const work = mkdtempSync(join(tmpdir(), 'web-proof-'))
const src = join(work, 'source')
try {
  mkdirSync(src)
  const tree = join(work, 'source.tar')
  run('git', ['archive', '--output=' + tree, commit])
  run('tar', ['-xf', tree, '-C', src])
  const pkg = JSON.parse(readFileSync(join(src, 'package.json')))
  assert.equal(pkg.name, '@agfpd/web-runtime')
  assert.equal('v' + pkg.version, tag)
  assert.match(pkg.devDependencies['@agfpd/iapeer'], /^[0-9]+\.[0-9]+\.[0-9]+$/)
  const filename = run('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', work], { cwd: src })
  assert.equal(filename, 'agfpd-web-runtime-' + pkg.version + '.tgz')
  const archive = join(work, filename)
  exact(archive, sha256)
  if (cmd === 'quality') {
    assert.throws(() => exact(archive, '0'.repeat(64)), /Archive SHA-256 mismatch/)
    console.log('Negative check passed: wrong archive SHA-256')
    for (const args of [['install', '--frozen-lockfile'], ['run', 'vendor:check'], ['test'], ['run', 'typecheck']]) {
      execFileSync('bun', args, { cwd: src, stdio: 'inherit' })
    }
  } else if (cmd === 'publish') {
    // No tag scripts or dependencies run with id-token permission.
    execFileSync('npm', ['publish', archive, '--ignore-scripts', '--access', 'public'], { cwd: work, stdio: 'inherit' })
    exact(archive, sha256)
    const want = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
    let got
    for (let n = 0; n < 60 && !got; n++) {
      try { got = run('npm', ['view', pkg.name + '@' + pkg.version, 'dist.integrity', '--prefer-online'], { cwd: work }) }
      catch {}
      if (!got) await new Promise(resolve => setTimeout(resolve, 10000))
    }
    assert.equal(got, want, 'Registry integrity mismatch')
    console.log('Verified registry', got)
  } else {
    assert.equal(process.platform, 'darwin')
    run('tar', ['-xzf', archive, '-C', work])
    const log = run('bun', ['package/scripts/verify-install.ts'], { cwd: work })
    console.log(log)
    assert(log.includes('PASS package CLI compile: strict signature + executable version ' + pkg.version))
    assert(log.includes('PASS installed console run: version ' + pkg.version + ','))
    assert(log.includes('PASS artifact ' + pkg.version + ':'))
    exact(archive, sha256)
    if (local) {
      const file = join(homedir(), '.local/share/web-runtime-release/mac.der')
      assert.equal(statSync(file).mode & 0o777, 0o600)
      const secret = createPrivateKey({ key: readFileSync(file), type: 'pkcs8', format: 'der' })
      const proof = sign(null, message(receipt), secret).toString('base64')
      check(receipt, proof)
      writeFileSync(output, JSON.stringify({ ...receipt, proof }) + '\n', { flag: 'wx', mode: 0o600 })
      console.log('Verified Mac receipt written:', output)
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
