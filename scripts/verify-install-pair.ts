// Real filesystem regression, imported by the shipped standalone proof.
import { strict as assert } from 'assert'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs'
import { dirname, join, relative } from 'path'
import type { selfInstall as Install } from '../src/selfInstall.ts'

type Tree = Record<string, { mode: number; kind: string; sha256?: string }>
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
function tree(path: string): Tree {
  const result: Tree = {}
  const walk = (p: string) => {
    const s = lstatSync(p)
    assert.ok(s.isDirectory() || s.isFile(), `proof fixture must not contain symlinks: ${p}`)
    result[relative(path, p) || '.'] = { mode: s.mode & 0o7777, kind: s.isDirectory() ? 'dir' : 'file',
      ...(s.isFile() ? { sha256: hash(p) } : {}) }
    if (s.isDirectory()) for (const name of readdirSync(p).sort()) walk(join(p, name))
  }
  walk(path)
  return result
}
function copyExact(source: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true })
  if (lstatSync(source).isDirectory()) cpSync(source, dest, { recursive: true })
  else copyFileSync(source, dest)
  for (const [name, node] of Object.entries(tree(source))) chmodSync(name === '.' ? dest : join(dest, name), node.mode)
  assert.deepEqual(tree(dest), tree(source))
}

export async function proveInstallPair(options: {
  pkg: string; tmp: string; env: NodeJS.ProcessEnv; candidateBin: string; selfInstall: typeof Install
  http: (bin: string, version: string, env: NodeJS.ProcessEnv) => Promise<void>
  previousPkg?: string; recoveryBackup?: string
}): Promise<void> {
  const { pkg, tmp, candidateBin, selfInstall, http } = options
  const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version as string
  const env = { ...options.env, IAPEER_ROOT: join(tmp, 'pair-root'), IAPEER_BIN_DIR: join(tmp, 'pair-bin') }
  const bin = join(env.IAPEER_BIN_DIR, 'web-runtime')
  const manifest = join(env.IAPEER_ROOT, 'runtimes/web/runtime.json')
  const docs = join(env.IAPEER_ROOT, 'docs/web-runtime')
  const strict = (path: string) => execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', path], { env })
  const runningVersion = () => execFileSync(bin, ['--version'], { env, encoding: 'utf8' }).trim()
  const targets = { bin, manifest, docs }
  const saved = join(tmp, 'pair-backup')
  if (options.recoveryBackup) {
    // Optional readonly accepted host backup. It is NEVER a destination.
    const baseline = JSON.parse(readFileSync(join(options.recoveryBackup, 'baseline.json'), 'utf8'))
    for (const [key, dest] of Object.entries(targets)) {
      const entry = baseline.paths[key === 'bin' ? 'binary' : key]
      const source = join(options.recoveryBackup, entry.backup)
      const inventory = tree(source)
      for (const [name, node] of Object.entries(inventory)) {
        assert.equal(node.mode, entry.tree[name].mode)
        assert.equal(node.kind, entry.tree[name].kind)
        if (node.kind === 'file') assert.equal(node.sha256, entry.tree[name].sha256)
      }
      assert.equal(Object.keys(inventory).length, Object.keys(entry.tree).length)
      copyExact(source, dest)
    }
  } else {
    // Self-contained old native fixture: same working application, deliberately
    // distinct valid ad-hoc signature. No host binary/backup is required.
    mkdirSync(dirname(bin), { recursive: true })
    copyFileSync(candidateBin, bin)
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'web-runtime.proof.previous', bin], { env })
    mkdirSync(dirname(manifest), { recursive: true })
    writeFileSync(manifest, `${JSON.stringify({ runtime: 'web', version, selfConfig: { command: bin, args: ['self-config'] } }, null, 4)}\n\n`)
    mkdirSync(docs, { recursive: true })
    for (const name of readdirSync(join(pkg, 'docs')).filter(n => n.endsWith('.md'))) copyExact(join(pkg, 'docs', name), join(docs, name))
  }
  strict(bin)
  const oldVersion = runningVersion()
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, oldVersion)
  assert.notEqual(hash(bin), hash(candidateBin), 'old native must differ, otherwise replacement is invisible')
  for (const [key, path] of Object.entries(targets)) copyExact(path, join(saved, key))
  const before = () => Object.fromEntries(Object.entries(targets).map(([key, path]) => [key, tree(path)]))
  const original = before()
  await http(bin, oldVersion, env)
  const manifestDirEntries = readdirSync(dirname(manifest)).sort() // console may create its sandbox VAPID key
  const blocked = join(tmp, 'not-a-root')
  writeFileSync(blocked, 'ordinary file occupying IAPEER_ROOT')
  const copyOptions = { env, sourceEntry: join(tmp, 'missing-pair-entry.ts'), execPath: candidateBin, docsSource: join(pkg, 'docs') }

  if (options.previousPkg) {
    const { selfInstall: previousInstall } = await import(join(options.previousPkg, 'src/selfInstall.ts')) as { selfInstall: typeof Install }
    assert.throws(() => previousInstall({ ...copyOptions, env: { ...env, IAPEER_ROOT: blocked } }), /ENOTDIR/)
    assert.equal(hash(bin), hash(candidateBin), 'previous installer must reproduce the binary replacement defect')
    assert.deepEqual(tree(manifest), original.manifest)
    console.log('BEFORE reproduced: published previous installer ENOTDIR leaves NEW binary + OLD manifest')
    copyExact(join(saved, 'bin'), bin + '.restore.tmp')
    strict(bin + '.restore.tmp'); renameSync(bin + '.restore.tmp', bin)
    assert.deepEqual(before(), original)
  }

  assert.throws(() => selfInstall({ ...copyOptions, env: { ...env, IAPEER_ROOT: blocked } }), /ENOTDIR/)
  assert.deepEqual(before(), original)
  assert.equal(readFileSync(blocked, 'utf8'), 'ordinary file occupying IAPEER_ROOT')
  assert.deepEqual(readdirSync(env.IAPEER_BIN_DIR), ['web-runtime'])
  console.log(`AFTER real ENOTDIR: old pair unchanged, bin=${hash(bin)} manifest=${hash(manifest)}`)

  const inode = lstatSync(bin).ino
  let attempts = 0
  let failure: unknown
  try {
    selfInstall({ ...copyOptions, publishRename: (from, to) => {
      attempts++
      if (to !== manifest) return renameSync(from, to)
      assert.equal(hash(bin), hash(candidateBin), 'late failure must happen AFTER binary publication')
      assert.deepEqual(tree(manifest), original.manifest)
      const mode = lstatSync(dirname(manifest)).mode & 0o7777
      chmodSync(dirname(manifest), 0o555)
      try { renameSync(from, to) } // real OS error, not a mocked rename result
      finally { chmodSync(dirname(manifest), mode) }
    } })
  } catch (e) { failure = e }
  assert.equal((failure as NodeJS.ErrnoException)?.code, 'EACCES', `expected real unprivileged EACCES, got ${failure}`)
  assert.equal(attempts, 3, 'binary rename, failed manifest rename, old inode rollback')
  assert.equal(lstatSync(bin).ino, inode)
  assert.deepEqual(before(), original)
  strict(bin)
  assert.deepEqual(readdirSync(env.IAPEER_BIN_DIR), ['web-runtime'])
  assert.deepEqual(readdirSync(dirname(manifest)).sort(), manifestDirEntries)
  console.log(`AFTER real late EACCES: binary inode/signature/mode restored, manifest unchanged; version=${oldVersion}`)
  await http(bin, oldVersion, env)

  // Successful native install, then verify-only recovery of all three surfaces.
  selfInstall(copyOptions)
  strict(bin); assert.equal(runningVersion(), version)
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, version)
  await http(bin, version, env)
  const installed = before()
  for (const [key, path] of Object.entries(targets)) copyExact(join(saved, key), path + '.restore.tmp')
  strict(bin + '.restore.tmp')
  assert.deepEqual(before(), installed, 'stage ALL recovery surfaces before replacing ANY')
  renameSync(bin + '.restore.tmp', bin)
  renameSync(manifest + '.restore.tmp', manifest)
  renameSync(docs, docs + '.candidate.saved')
  try { renameSync(docs + '.restore.tmp', docs) }
  catch (e) { renameSync(docs + '.candidate.saved', docs); throw e }
  assert.deepEqual(before(), original)
  strict(bin); assert.equal(runningVersion(), oldVersion)
  await http(bin, oldVersion, env)
  console.log(`PASS native recovery ${oldVersion} -> ${version} -> ${oldVersion}: exact binary/manifest/docs bytes+modes, original signature`)
}
