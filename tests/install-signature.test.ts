import { describe, expect, test } from 'bun:test'
import { ensureExecutableSignature, type InstallCommandResult, type InstallCommandRunner } from '../src/installSignature.ts'

const path = '/sandbox/staged binary'
const verify = ['--verify', '--deep', '--strict', path]
const repair = ['--force', '--sign', '-', path]

function mock(results: Array<InstallCommandResult | Error>) {
  const calls: string[][] = []
  const env = { IAPEER_TEST_SANDBOX: '1' }
  const runner: InstallCommandRunner = (cmd, args, opts) => {
    expect(cmd).toBe('/usr/bin/codesign')
    expect(opts).toEqual({ encoding: 'utf8', env, timeout: 30_000 })
    calls.push(args)
    const result = results.shift()
    if (!result) throw new Error('unexpected command')
    if (result instanceof Error) throw result
    return result
  }
  return { calls, opts: { runner, env, platform: 'darwin' as const } }
}

describe('staged executable signature', () => {
  test('valid signature is verified once, NEVER re-signed', () => {
    const m = mock([{ status: 0 }])
    ensureExecutableSignature(path, m.opts)
    expect(m.calls).toEqual([verify])
  })

  test('invalid/absent signature needs repair AND strict reverify', () => {
    const m = mock([{ status: 1 }, { status: 0 }, { status: 0 }])
    ensureExecutableSignature(path, m.opts)
    expect(m.calls).toEqual([verify, repair, verify])
  })

  test('failed repair is fatal; no reverify', () => {
    const m = mock([{ status: 1 }, { status: 1, stderr: 'signing denied' }])
    expect(() => ensureExecutableSignature(path, m.opts)).toThrow(/repair.*signing denied/)
    expect(m.calls).toEqual([verify, repair])
  })

  test('successful repair with failed reverify is still fatal', () => {
    const m = mock([{ status: 1 }, { status: 0 }, { status: 1, stderr: 'still invalid' }])
    expect(() => ensureExecutableSignature(path, m.opts)).toThrow(/reverify.*still invalid/)
    expect(m.calls).toEqual([verify, repair, verify])
  })

  for (const [label, result] of [
    ['spawn error', { status: 0, error: new Error('ENOENT') }],
    ['timeout', { status: null, error: new Error('ETIMEDOUT') }],
    ['null status', { status: null }],
    ['signal', { status: 0, signal: 'SIGKILL' }],
    ['thrown runner', new Error('runner unavailable')],
  ] as const) {
    test(`${label} fails closed at ANY stage`, () => {
      for (const prefix of [[], [{ status: 1 }], [{ status: 1 }, { status: 0 }]]) {
        const m = mock([...prefix, result])
        expect(() => ensureExecutableSignature(path, m.opts)).toThrow(/codesign .* failed/)
        expect(m.calls.length).toBe(prefix.length + 1)
      }
    })
  }

  test('non-macOS platforms never invoke codesign', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const m = mock([])
      ensureExecutableSignature(path, { ...m.opts, platform })
      expect(m.calls).toEqual([])
    }
  })
})
