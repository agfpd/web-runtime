// Real macOS codesign proof against an unpacked npm artifact (no mocks/live writes).
// Usage: bun tests/install-artifact-proof.ts /absolute/path/to/unpacked/package
import { strict as assert } from 'assert'
import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

assert.equal(process.platform, 'darwin', 'real codesign proof requires macOS')
assert.ok(process.argv[2], 'pass the unpacked package directory')
const pkg = resolve(process.argv[2]!)
const { selfInstall } = await import(join(pkg, 'src/selfInstall.ts')) as typeof import('../src/selfInstall.ts')
const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version as string
const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-artifact-proof-'))
const env = { ...process.env, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: join(tmp, 'root'), IAPEER_BIN_DIR: join(tmp, 'bin') }
const bin = join(env.IAPEER_BIN_DIR, 'web-runtime')
const manifest = join(env.IAPEER_ROOT, 'runtimes/web/runtime.json')
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const verify = () => execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bin], { env })
const runningVersion = () => execFileSync(bin, ['--version'], { env, encoding: 'utf8' }).trim()

try {
  // Exercise the actual shipped CLI + default compile/signature runner.
  const compiled = execFileSync(process.execPath, [join(pkg, 'src/cli.ts'), 'self-install'], { env, encoding: 'utf8', timeout: 120_000 })
  assert.match(compiled, /\(compiled\)/)
  verify()
  assert.equal(runningVersion(), version)
  console.log(`PASS package CLI compile: strict signature + executable version ${version}`)

  const validHash = hash(bin)
  const copied = execFileSync(bin, ['self-install'], { env, encoding: 'utf8', timeout: 120_000 })
  assert.match(copied, /\(copied-self\)/)
  verify()
  assert.equal(hash(bin), validHash, 'valid copy-self must retain the exact signature/bytes')
  console.log('PASS package CLI copy-self: strict signature, bytes/signature unchanged')

  // Feed an unsigned native input through the shipped copy-self implementation.
  const unsigned = join(tmp, 'unsigned-web-runtime')
  copyFileSync(bin, unsigned)
  execFileSync('/usr/bin/codesign', ['--remove-signature', unsigned], { env })
  const repaired = selfInstall({ env, sourceEntry: join(tmp, 'missing.ts'), execPath: unsigned })
  assert.equal(repaired.binMode, 'copied-self')
  verify()
  assert.equal(runningVersion(), version)
  console.log('PASS unsigned native copy: ad-hoc repaired, strict verify + executable')

  // Impossible-to-sign input: real codesign failure must preserve BOTH old surfaces.
  const bad = join(tmp, 'truncated-mach-o')
  writeFileSync(bad, readFileSync(bin).subarray(0, 1024))
  const before = [hash(bin), hash(manifest)]
  assert.throws(() => selfInstall({ env, sourceEntry: join(tmp, 'missing.ts'), execPath: bad }), /codesign repair failed/)
  assert.deepEqual([hash(bin), hash(manifest)], before)
  assert.deepEqual(readdirSync(env.IAPEER_BIN_DIR), ['web-runtime'], 'no stage/.dead artifact left')
  verify()
  assert.equal(runningVersion(), version)
  console.log('PASS un-signable copy rejected: old bin+manifest SHA256 unchanged, stage removed')

  // The incident's minimal fresh-compile input: accept ONLY if strict-valid and
  // executable, otherwise prove the real failing compiler/signing path is closed.
  const minimal = join(tmp, 'minimal.ts')
  const marker = 'minimal fresh compile signature proof'
  writeFileSync(minimal, `console.log(${JSON.stringify(marker)})\n`)
  const previous = [hash(bin), hash(manifest)]
  let failure: unknown
  try {
    selfInstall({ env, sourceEntry: minimal, execPath: process.execPath, runner: (cmd, args, options) => {
      const r = spawnSync(cmd, args, options)
      console.log(`REAL minimal ${args[0]}: status=${r.status}, error=${r.error?.message ?? '-'}, stderr=${r.stderr?.trim() ?? ''}`)
      return r
    } })
  } catch (e) {
    failure = e
  }
  if (failure) {
    assert.match(String(failure), /codesign .* failed/)
    assert.deepEqual([hash(bin), hash(manifest)], previous)
    verify()
    assert.equal(runningVersion(), version)
    console.log('PASS strict-invalid minimal compile rejected: old bin+manifest SHA256 unchanged')
  } else {
    verify()
    assert.equal(execFileSync(bin, [], { env, encoding: 'utf8' }).trim(), marker)
    console.log('PASS minimal compile accepted ONLY after strict verify + execution')
  }
  assert.deepEqual(readdirSync(env.IAPEER_BIN_DIR), ['web-runtime'])
  console.log(`PASS artifact ${version}: no core/helper dependency; all writes sandboxed`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
