import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildManifest, readManifest, runtimeManifestPath, writeManifestAtomic } from '../src/manifest.ts'
import { runSelfConfig, parsePort } from '../src/selfConfig.ts'
import { VERSION } from '../src/constants.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-manifest-'))
const env = { ...process.env, IAPEER_ROOT: join(tmp, '.iapeer'), IAPEER_TEST_SANDBOX: '1' }

describe('runtime manifest (operator-add)', () => {
  test('path is <root>/runtimes/web/runtime.json', () => {
    expect(runtimeManifestPath(env)).toBe(join(tmp, '.iapeer', 'runtimes', 'web', 'runtime.json'))
  })

  test('buildManifest pins the bin into a self-config descriptor, declares NO peers', () => {
    const m = buildManifest('/abs/bin/web-runtime')
    expect(m.runtime).toBe('web')
    expect(m.version).toBe(VERSION)
    expect(m.selfConfig).toEqual({ command: '/abs/bin/web-runtime', args: ['self-config'] })
    expect(m.peers).toBeUndefined() // operator-add: foundation reads absence as "operator-add only"
  })

  test('write is atomic + idempotent (byte-identical on a repeat) and round-trips', () => {
    const m = buildManifest('/abs/bin/web-runtime')
    const p1 = writeManifestAtomic(m, env)
    const first = readFileSync(p1, 'utf8')
    const p2 = writeManifestAtomic(m, env)
    expect(readFileSync(p2, 'utf8')).toBe(first)
    expect(readManifest(env)).toEqual(m)
  })
})

describe('self-config hook', () => {
  test('preserves foundation-provisioned identity, merges interfaces.web.port', () => {
    const cwd = join(tmp, 'peer-arthur')
    const profilePath = join(cwd, '.iapeer', 'peer-profile.json')
    // Simulate a foundation-provisioned profile.
    const provisioned = {
      personality: 'arthur',
      default_runtime: 'telegram',
      runtimes: ['telegram', 'web'],
      intelligence: 'natural',
      description: 'owner',
      interfaces: { telegram: { user_id: '1' } },
    }
    const { writeJsonAtomic } = require('../src/fsAtomic.ts') as typeof import('../src/fsAtomic.ts')
    writeJsonAtomic(profilePath, provisioned)

    const outcome = runSelfConfig({
      cwd,
      env: { ...env, IAPEER_PEER_PERSONALITY: 'arthur', WEB_RUNTIME_PORT: '9911' },
    })
    expect(outcome.personality).toBe('arthur')
    expect(outcome.port).toBe(9911)
    const merged = JSON.parse(readFileSync(profilePath, 'utf8'))
    expect(merged.intelligence).toBe('natural') // identity preserved
    expect(merged.interfaces.telegram).toEqual({ user_id: '1' }) // sibling iface preserved
    expect(merged.interfaces.web).toEqual({ port: 9911 })

    // Idempotent re-run without inputs: nothing blanked.
    runSelfConfig({ cwd, env: { ...env, IAPEER_PEER_PERSONALITY: 'arthur' } })
    const again = JSON.parse(readFileSync(profilePath, 'utf8'))
    expect(again.interfaces.web).toEqual({ port: 9911 })
  })

  test('invalid WEB_RUNTIME_PORT fails the hook loudly', () => {
    const cwd = join(tmp, 'peer-bad')
    expect(() =>
      runSelfConfig({ cwd, env: { ...env, IAPEER_PEER_PERSONALITY: 'bad', WEB_RUNTIME_PORT: '80' } }),
    ).toThrow(/WEB_RUNTIME_PORT/)
  })
})

describe('parsePort', () => {
  test('accepts the valid range, rejects garbage', () => {
    expect(parsePort('8787')).toBe(8787)
    expect(() => parsePort('0')).toThrow()
    expect(() => parsePort('99999')).toThrow()
    expect(() => parsePort('abc')).toThrow()
  })
})

afterAll(() => rmSync(tmp, { recursive: true, force: true }))
