import {verifyDirectory} from './verify-directory.ts'
// Standalone real macOS install proof shipped IN the package. No dependencies,
// daemon, keychain identities, lifecycle commands or repository checkout required.
// Usage after unpacking: bun package/scripts/verify-install.ts
import { strict as assert } from 'assert'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process'
import { createHash } from 'crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { proveInstallPair } from './verify-install-pair.ts'

assert.equal(process.platform, 'darwin', 'real codesign proof requires macOS')
const pkg = resolve(process.argv[2] ?? join(import.meta.dir, '..'))
const { selfInstall } = await import(join(pkg, 'src/selfInstall.ts')) as typeof import('../src/selfInstall.ts')
const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version as string
const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-artifact-proof-'))
// Do not inherit host credentials, daemon discovery, identity or runtime knobs.
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: join(tmp, 'home'), TMPDIR: tmp,
  IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: join(tmp, 'root'), IAPEER_BIN_DIR: join(tmp, 'bin'),
  WEB_RUNTIME_IAP_BIN: '/usr/bin/false', IAP_BIN: '/usr/bin/false',
}
mkdirSync(env.HOME!, { recursive: true })
const bin = join(env.IAPEER_BIN_DIR!, 'web-runtime')
const manifest = join(env.IAPEER_ROOT!, 'runtimes/web/runtime.json')
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const verify = () => execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bin], { env })
const runningVersion = () => execFileSync(bin, ['--version'], { env, encoding: 'utf8' }).trim()
let server: ChildProcess | undefined
let serverExit: Promise<void> | undefined
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function stopServer(): Promise<void> {
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  server.kill('SIGTERM') // ONLY the proof's own child, never a host runtime
  await Promise.race([serverExit, sleep(3000)])
  if (server.exitCode === null && server.signalCode === null) {
    server.kill('SIGKILL')
    await serverExit
  }
}

async function proveRunningConsole(executable = bin, expectedVersion = version, runEnv = env, check?:(origin:string)=>Promise<void>): Promise<void> {
  const peer = join(tmp, 'proof-owner')
  mkdirSync(join(peer, '.iapeer'), { recursive: true })
  writeFileSync(join(peer, '.iapeer/peer-profile.json'), JSON.stringify({
    personality: 'proof-owner', default_runtime: 'web', runtimes: ['web'], intelligence: 'natural',
  }))
  // Ask the OS for an unused high port; never bind the production console port.
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => resolve())
  })
  const address = probe.address()
  assert.ok(address && typeof address === 'object' && address.port >= 1024)
  const port = address.port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  server = spawn(executable, ['run', '--port', String(port)], { cwd: peer, env: runEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  serverExit = new Promise<void>(resolve => server!.once('close', () => resolve()))
  let stderr = ''
  let spawnError: Error | undefined
  server.once('error', error => { spawnError = error })
  server.stdout!.resume()
  server.stderr!.on('data', chunk => { stderr += String(chunk) })
  try {
    let ready = false
    for (let i = 0; i < 100; i++) {
      assert.ifError(spawnError)
      assert.equal(server.exitCode, null, stderr)
      assert.equal(server.signalCode, null, stderr)
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/meta`, { signal: AbortSignal.timeout(300) })
        const meta = await res.json() as Record<string, unknown>
        if (res.ok && meta.version === expectedVersion && meta.owner === 'proof-owner') {
          if(!check)assert.equal(meta.daemon, null, 'sandbox must not discover the host daemon')
          ready = true
          break
        }
      } catch {}
      await sleep(100)
    }
    assert.ok(ready, `sandbox console did not start: ${stderr}`)
    if(check){await check('http://127.0.0.1:'+port);return}
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) }).then(r => r.json())
    assert.deepEqual(health, { ok: true, fleet: null })
    const page = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }).then(r => r.text())
    assert.ok(page.includes('iapeer console'))
    console.log(`PASS installed console run: version ${expectedVersion}, HTTP page/meta/health, no daemon, loopback port ${port}`)
  } finally {
    await stopServer()
  }
}

// Exercise the installed binary, its real message file, owner environment and
// stdin reader. Both ends are isolated: no daemon or host peer is involved.
async function verifyChannel(stage:string) {
  const sink=join(tmp,'capture-'+stage)
  const stub=join(tmp,'fake-iap-'+stage)
  writeFileSync(stub,`#!/bin/sh
set -eu
if [ "$*" = 'submission --protocol --binary-only --dialog' ]; then echo '{"version":2,"ready":false}'; exit 0; fi
[ "$1:$2:$3" = send:echo:--message-file ] || exit 1
[ "$PEER_PERSONALITY:$PEER_IDENTITY:$PEER_RUNTIME" = proof-owner:web-proof-owner:web ] || exit 2
/bin/cat "$4" > "$CAPTURE"
`,{mode:0o700})
  assert.equal(env.WEB_RUNTIME_FRAME,undefined)
  await proveRunningConsole(bin,version,{...env,WEB_RUNTIME_IAP_BIN:stub,CAPTURE:sink},async origin=>{
    const message='Web · '+stage+'\nLine two'
    const result=await fetch(origin+'/api/send',{method:'POST',body:JSON.stringify({peer:'echo',message}),
      headers:{'content-type':'application/json'},signal:AbortSignal.timeout(4000)})
    assert.equal((await result.json() as {ok:boolean}).ok,true)
    assert.equal(readFileSync(sink,'utf8'),message)
    const reply='Received '+stage
    server!.stdin!.write('<iap from="echo" runtime="codex" intelligence="artificial"><msg>'+reply+'</msg></iap>\n')
    for(let i=0;i<30;i++){
      const res=await fetch(origin+'/api/messages?peer=echo',{signal:AbortSignal.timeout(1000)})
      const rows=(await res.json() as {messages:{dir:string,text:string}[]}).messages
      if(rows.some(m=>m.dir==='in'&&m.text===reply)){
        console.log('PASS '+stage+': unchanged text, web identity and simulated reply in HTTP history')
        return
      }
      await sleep(50)
    }
    assert.fail('stdin reply was not recorded')
  })
}

try {
  // Exercise the actual shipped CLI + default compile/signature runner.
  const compiled = execFileSync(process.execPath, [join(pkg, 'src/cli.ts'), 'self-install'], { env, encoding: 'utf8', timeout: 120_000 })
  assert.match(compiled, /\(compiled\)/)
  verify()
  assert.equal(runningVersion(), version)
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, version)
  console.log(`PASS package CLI compile: strict signature + executable version ${version}`)
  await proveRunningConsole()
  await verifyChannel('fresh')

  await verifyDirectory(env,(testEnv,check)=>proveRunningConsole(bin,version,testEnv,check))
  const validHash = hash(bin)
  const copied = execFileSync(bin, ['self-install'], { env, encoding: 'utf8', timeout: 120_000 })
  assert.match(copied, /\(copied-self\)/)
  verify()
  assert.equal(hash(bin), validHash, 'valid copy-self must retain the exact signature/bytes')
  console.log('PASS package CLI copy-self: strict signature, bytes/signature unchanged')
  await verifyChannel('reinstall')

  // Feed an unsigned native input through the shipped copy-self implementation.
  const unsigned = join(tmp, 'unsigned-web-runtime')
  copyFileSync(bin, unsigned)
  execFileSync('/usr/bin/codesign', ['--remove-signature', unsigned], { env })
  const repaired = selfInstall({ env, sourceEntry: join(tmp, 'missing.ts'), execPath: unsigned })
  assert.equal(repaired.binMode, 'copied-self')
  verify()
  assert.equal(runningVersion(), version)
  console.log('PASS unsigned native copy: ad-hoc repaired, strict verify + executable')

  await proveInstallPair({ pkg, tmp, env, candidateBin: bin, selfInstall, http: proveRunningConsole,
    previousPkg: process.argv[3] ? resolve(process.argv[3]) : undefined,
    recoveryBackup: process.argv[4] ? resolve(process.argv[4]) : undefined,
  })

  // Impossible-to-sign input: real codesign failure must preserve BOTH old surfaces.
  const bad = join(tmp, 'truncated-mach-o')
  writeFileSync(bad, readFileSync(bin).subarray(0, 1024))
  const invalid = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bad], { env, encoding: 'utf8' })
  assert.ifError(invalid.error)
  assert.notEqual(invalid.status, 0, 'negative fixture must really be strict-invalid')
  console.log(`REAL truncated Mach-O strict verify: status=${invalid.status}, SHA256=${hash(bad)}`)
  const before = [hash(bin), hash(manifest)]
  assert.throws(() => selfInstall({ env, sourceEntry: join(tmp, 'missing.ts'), execPath: bad,
    runner: (cmd, args, options) => {
      const result = spawnSync(cmd, args, options)
      console.log(`REAL truncated ${args[0]}: status=${result.status}, stderr=${result.stderr?.trim() ?? ''}`)
      return result
    },
  }), /codesign repair failed/)
  assert.deepEqual([hash(bin), hash(manifest)], before)
  assert.deepEqual(readdirSync(env.IAPEER_BIN_DIR!), ['web-runtime'], 'no stage/.dead artifact left')
  verify()
  assert.equal(runningVersion(), version)
  console.log(`PASS un-signable copy rejected: old bin+manifest SHA256 unchanged ${before.join(' ')}, stage removed`)
  await proveRunningConsole() // previous console still RUNS after the rejection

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
  assert.deepEqual(readdirSync(env.IAPEER_BIN_DIR!), ['web-runtime'])
  console.log(`PASS artifact ${version}: no core/helper dependency; all writes sandboxed`)
} finally {
  await stopServer()
  rmSync(tmp, { recursive: true, force: true })
}
