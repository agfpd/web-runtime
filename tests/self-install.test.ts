import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { dirname, join } from 'path'
import { selfInstall, type SelfInstallBinMode } from '../src/selfInstall.ts'
import { runtimeManifestPath } from '../src/manifest.ts'
import { VERSION } from '../src/constants.ts'
import type { InstallCommandResult, InstallCommandRunner } from '../src/installSignature.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-install-tests-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function fixture(mode: SelfInstallBinMode, previous = true) {
  const dir = mkdtempSync(join(tmp, `${mode}-`))
  const env = { ...process.env, IAPEER_TEST_SANDBOX: '1', IAPEER_ROOT: join(dir, 'root'), IAPEER_BIN_DIR: join(dir, 'bin') }
  const bin = join(env.IAPEER_BIN_DIR, 'web-runtime')
  const manifest = runtimeManifestPath(env)
  const sourceEntry = join(dir, 'cli.ts')
  const execPath = join(dir, mode === 'compiled' ? 'bun' : 'running-web-runtime')
  writeFileSync(sourceEntry, '// mock source')
  writeFileSync(execPath, 'new binary', { mode: 0o600 })
  mkdirSync(env.IAPEER_BIN_DIR)
  if (previous) {
    writeFileSync(bin, 'old binary', { mode: 0o755 })
    mkdirSync(dirname(manifest), { recursive: true })
    writeFileSync(manifest, 'old manifest\n')
  }
  const oldBin = previous ? readFileSync(bin) : undefined
  const oldManifest = previous ? readFileSync(manifest) : undefined
  const unchanged = () => {
    if (previous) {
      expect(readFileSync(bin)).toEqual(oldBin!)
      expect(readFileSync(manifest)).toEqual(oldManifest!)
    } else {
      expect(existsSync(bin)).toBe(false)
      expect(existsSync(manifest)).toBe(false)
    }
  }
  const clean = () => expect(readdirSync(env.IAPEER_BIN_DIR)).toEqual(previous ? ['web-runtime'] : [])
  return { env, bin, manifest, execPath, sourceEntry, unchanged, clean, opts: { env, execPath, sourceEntry, docsSource: join(dir, 'no-docs'), platform: 'darwin' as const } }
}

describe('self-install pre-activation signature gate', () => {
  for (const mode of ['compiled', 'copied-self'] as const) {
    for (const repaired of [false, true]) {
      test(`${mode}: ${repaired ? 'repair + reverify' : 'valid signature'} before rename/manifest`, () => {
        const f = fixture(mode)
        const calls: string[] = []
        const runner: InstallCommandRunner = (cmd, args, opts) => {
          f.unchanged() // neither surface is published at ANY process call
          expect(opts.env).toBe(f.env)
          if (cmd === f.execPath) {
            expect(mode).toBe('compiled')
            const stage = args[args.indexOf('--outfile') + 1]!
            expect(args).toEqual(['build', '--compile', '--outfile', stage, f.sourceEntry])
            writeFileSync(stage, 'new binary', { mode: 0o600 })
            calls.push('compile')
          } else {
            expect(cmd).toBe('/usr/bin/codesign')
            const stage = args.at(-1)!
            expect(dirname(stage)).toBe(f.env.IAPEER_BIN_DIR)
            expect(stage).not.toBe(f.bin)
            expect(readFileSync(stage, 'utf8')).toBe('new binary')
            expect(statSync(stage).mode & 0o777).toBe(0o755) // chmod BEFORE verify
            expect(statSync(stage).ino).not.toBe(statSync(f.execPath).ino)
            const action = args[0] === '--verify' ? 'verify' : 'repair'
            expect(args.slice(0, -1)).toEqual(action === 'verify' ? ['--verify', '--deep', '--strict'] : ['--force', '--sign', '-'])
            calls.push(action)
            if (repaired && calls.filter(c => c === 'verify').length === 1 && action === 'verify') return { status: 1 }
          }
          return { status: 0 }
        }
        const result = selfInstall({ ...f.opts, runner })
        expect(result.binMode).toBe(mode)
        expect(calls).toEqual([...(mode === 'compiled' ? ['compile'] : []), ...(repaired ? ['verify', 'repair', 'verify'] : ['verify'])])
        expect(readFileSync(f.bin, 'utf8')).toBe('new binary')
        expect(JSON.parse(readFileSync(f.manifest, 'utf8'))).toEqual({ runtime: 'web', version: VERSION, selfConfig: { command: f.bin, args: ['self-config'] } })
        f.clean()
        expect(readFileSync(f.execPath, 'utf8')).toBe('new binary')
      })
    }

    for (const [label, results] of [
      ['repair fails', [{ status: 1 }, { status: 1, stderr: 'repair denied' }]],
      ['reverify fails', [{ status: 1 }, { status: 0 }, { status: 1, stderr: 'invalid' }]],
      ['verify process unavailable', [{ status: null, error: new Error('ENOENT') }]],
      ['verify killed', [{ status: null, signal: 'SIGKILL' }]],
      ['runner throws', [new Error('runner failed')]],
    ] as Array<[string, Array<InstallCommandResult | Error>]>) {
      for (const previous of [true, false]) {
        test(`${mode}: ${label}, ${previous ? 'old surfaces intact' : 'fresh install unpublished'}, stage removed`, () => {
          const f = fixture(mode, previous)
          let index = 0
          const runner: InstallCommandRunner = (cmd, args) => {
            f.unchanged()
            if (cmd === f.execPath) {
              writeFileSync(args[args.indexOf('--outfile') + 1]!, 'new binary')
              return { status: 0 }
            }
            const r = results[index++]!
            if (r instanceof Error) throw r
            return r
          }
          expect(() => selfInstall({ ...f.opts, runner })).toThrow(/codesign/)
          expect(index).toBe(results.length)
          f.unchanged()
          f.clean()
        })
      }
    }
  }

  for (const thrown of [false, true]) {
    test(`partial compile ${thrown ? 'throws' : 'exits nonzero'}: no signing/publication and no .dead artifact`, () => {
      const f = fixture('compiled')
      const runner: InstallCommandRunner = (cmd, args) => {
        expect(cmd).toBe(f.execPath)
        writeFileSync(args[args.indexOf('--outfile') + 1]!, 'partial')
        if (thrown) throw new Error('compiler exception')
        return { status: 1, stderr: 'compiler failed' }
      }
      expect(() => selfInstall({ ...f.opts, runner })).toThrow(/compiler/)
      f.unchanged()
      f.clean()
    })
  }

  test('copy failure and missing compile output are fail-closed and cleaned', () => {
    for (const mode of ['compiled', 'copied-self'] as const) {
      const f = fixture(mode)
      if (mode === 'copied-self') rmSync(f.execPath)
      const runner: InstallCommandRunner = cmd => {
        expect(cmd).toBe(f.execPath) // codesign must never run without a stage
        return { status: 0 }
      }
      expect(() => selfInstall({ ...f.opts, runner })).toThrow()
      f.unchanged()
      f.clean()
    }
  })

  test('copy-self can copy onto its own installed path without mutating source before verification', () => {
    const f = fixture('copied-self')
    const runner: InstallCommandRunner = (_cmd, args) => {
      f.unchanged()
      expect(readFileSync(args.at(-1)!, 'utf8')).toBe('old binary')
      return { status: 0 }
    }
    selfInstall({ ...f.opts, execPath: f.bin, runner })
    expect(readFileSync(f.bin, 'utf8')).toBe('old binary')
    f.clean()
  })

  test('publication rename failure also removes the verified stage', () => {
    const f = fixture('copied-self')
    rmSync(f.bin)
    mkdirSync(f.bin) // a directory cannot be replaced with the staged file
    writeFileSync(join(f.bin, 'keep'), 'old data')
    expect(() => selfInstall({ ...f.opts, runner: () => ({ status: 0 }) })).toThrow()
    expect(readFileSync(join(f.bin, 'keep'), 'utf8')).toBe('old data')
    expect(readFileSync(f.manifest, 'utf8')).toBe('old manifest\n')
    f.clean()
  })

  test('valid staged binary replaces a legacy symlink, not its target', () => {
    const f = fixture('copied-self')
    rmSync(f.bin)
    symlinkSync(f.execPath, f.bin)
    selfInstall({ ...f.opts, runner: () => ({ status: 0 }) })
    expect(statSync(f.bin).ino).not.toBe(statSync(f.execPath).ino)
    expect(statSync(f.execPath).mode & 0o777).toBe(0o600)
    f.clean()
  })

  test('non-macOS copy-self needs no process/signature check', () => {
    const f = fixture('copied-self')
    selfInstall({ ...f.opts, platform: 'linux', runner: () => { throw new Error('unexpected process') } })
    expect(readFileSync(f.bin, 'utf8')).toBe('new binary')
    f.clean()
  })

  test('sandbox guards BOTH real host surfaces before mkdir/process', () => {
    for (const key of ['IAPEER_ROOT', 'IAPEER_BIN_DIR'] as const) {
      const f = fixture('compiled', false)
      const env: NodeJS.ProcessEnv = { ...f.env, HOME: homedir() }
      delete env[key]
      expect(() => selfInstall({ ...f.opts, env, runner: () => { throw new Error('unexpected process') } })).toThrow(/refusing real host/)
      f.clean()
    }
  })
})

describe('self-install synchronous pair publication', () => {
  for (const mode of ['compiled', 'copied-self'] as const) {
    const runner: InstallCommandRunner = (cmd, args) => {
      if (args[0] === 'build') writeFileSync(args[args.indexOf('--outfile') + 1]!, 'new binary')
      return { status: 0 }
    }
    test(`${mode}: real ENOTDIR manifest parent never publishes the binary`, () => {
      const f = fixture(mode)
      const blocked = join(dirname(f.env.IAPEER_ROOT), 'not-a-root')
      writeFileSync(blocked, 'not a directory')
      expect(() => selfInstall({ ...f.opts, env: { ...f.env, IAPEER_ROOT: blocked }, runner })).toThrow(/ENOTDIR/)
      f.unchanged(); f.clean()
      expect(readFileSync(blocked, 'utf8')).toBe('not a directory')
    })
    for (const previous of [true, false]) {
      for (const failAt of [1, 2]) {
        test(`${mode}: rename ${failAt} fails (${previous ? 'upgrade' : 'fresh'}): pair restored`, () => {
          const f = fixture(mode, previous)
          const oldInode = previous ? statSync(f.bin).ino : undefined
          if (previous) chmodSync(f.bin, 0o751)
          let calls = 0
          expect(() => selfInstall({ ...f.opts, runner, publishRename: (from, to) => {
            if (++calls === failAt) throw new Error('injected synchronous rename failure')
            if (calls === 2) expect(readFileSync(f.bin, 'utf8')).toBe('new binary')
            renameSync(from, to)
          } })).toThrow(/synchronous rename failure/)
          f.unchanged(); f.clean()
          expect(readdirSync(dirname(f.manifest))).toEqual(previous ? ['runtime.json'] : [])
          if (previous) {
            expect(statSync(f.bin).ino).toBe(oldInode!)
            expect(statSync(f.bin).mode & 0o777).toBe(0o751)
          }
        })
      }
    }
    test(`${mode}: real EISDIR on second rename restores old binary`, () => {
      const f = fixture(mode)
      rmSync(f.manifest); mkdirSync(f.manifest)
      writeFileSync(join(f.manifest, 'keep'), 'old data')
      expect(() => selfInstall({ ...f.opts, runner })).toThrow()
      expect(readFileSync(f.bin, 'utf8')).toBe('old binary')
      expect(readFileSync(join(f.manifest, 'keep'), 'utf8')).toBe('old data')
      expect(readdirSync(dirname(f.manifest))).toEqual(['runtime.json'])
      f.clean()
    })
  }

  for (const target of ['running-web-runtime', 'missing-relative-target']) {
    test(`late error restores exact legacy symlink ${target}`, () => {
      const f = fixture('copied-self')
      rmSync(f.bin)
      symlinkSync(target, f.bin)
      let calls = 0
      expect(() => selfInstall({ ...f.opts, runner: () => ({ status: 0 }), publishRename: (from, to) => {
        if (++calls === 2) throw new Error('manifest rename failure')
        renameSync(from, to)
      } })).toThrow(/manifest rename failure/)
      expect(lstatSync(f.bin).isSymbolicLink()).toBe(true)
      expect(readlinkSync(f.bin)).toBe(target)
      expect(readFileSync(f.execPath, 'utf8')).toBe('new binary')
      expect(statSync(f.execPath).mode & 0o777).toBe(0o600)
      expect(readFileSync(f.manifest, 'utf8')).toBe('old manifest\n')
      f.clean()
    })
  }

  test('double I/O failure is explicit; old inode retained for recovery, never deleted', () => {
    const f = fixture('copied-self')
    let calls = 0
    let error: unknown
    try {
      selfInstall({ ...f.opts, runner: () => ({ status: 0 }), publishRename: (from, to) => {
        if (++calls >= 2) throw new Error('filesystem no longer writable')
        renameSync(from, to)
      } })
    } catch (e) { error = e }
    expect(error).toBeInstanceOf(AggregateError)
    expect(String(error)).toMatch(/publication AND rollback failed/)
    const backups = readdirSync(f.env.IAPEER_BIN_DIR).filter(n => n.endsWith('.rollback'))
    expect(backups).toHaveLength(1)
    expect(String(error)).toContain(join(f.env.IAPEER_BIN_DIR, backups[0]!))
    expect(readFileSync(join(f.env.IAPEER_BIN_DIR, backups[0]!), 'utf8')).toBe('old binary')
    expect(readFileSync(f.manifest, 'utf8')).toBe('old manifest\n')
    expect(readdirSync(dirname(f.manifest))).toEqual(['runtime.json'])
  })
})
