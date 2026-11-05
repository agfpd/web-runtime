// Peer-profile writes go through the core's cooperative patch API
// (@agfpd/iapeer/peer-profile): locked read-modify-write on the latest bytes,
// only our own field, fail-closed. These run the real writers on real files.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { patchWebInterface, runSelfConfig } from '../src/selfConfig.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-profile-patch-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let n = 0
function peer(profile?: string): { cwd: string; path: string } {
  const cwd = join(tmp, `p${++n}`)
  mkdirSync(join(cwd, '.iapeer'), { recursive: true })
  const path = join(cwd, '.iapeer', 'peer-profile.json')
  if (profile !== undefined) writeFileSync(path, profile)
  return { cwd, path }
}
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

describe('peer-profile writers use patchPeerProfile', () => {
  test('only interfaces.web.port is touched: every foreign field and interface survives', () => {
    const { cwd, path } = peer(JSON.stringify({ personality: 'arthur', interfaces: { telegram: { bot: 'x' } } }))
    // Another writer's fields land on disk first; our patch must keep all of them.
    const stale = read(path)
    writeFileSync(path, JSON.stringify({ ...stale, interfaces: { ...stale.interfaces, voicetalk: { on: true } }, extra: 1 }))
    patchWebInterface(cwd, 8787)
    expect(read(path)).toEqual({
      personality: 'arthur', extra: 1,
      interfaces: { telegram: { bot: 'x' }, voicetalk: { on: true }, web: { port: 8787 } },
    })
  })

  test('malformed profile fails closed: throws, bytes untouched (was: silently restarted from {})', () => {
    const { cwd, path } = peer('{ not json')
    expect(() => runSelfConfig({ cwd, env: { IAPEER_PEER_PERSONALITY: 'arthur', WEB_RUNTIME_PORT: '8787' } })).toThrow()
    expect(readFileSync(path, 'utf8')).toBe('{ not json')
  })

  test('held lock: times out with an error and writes nothing', () => {
    const { cwd, path } = peer(JSON.stringify({ personality: 'arthur' }))
    const lock = join(cwd, '.iapeer', '.peer-profile.lock')
    mkdirSync(lock)
    try {
      expect(() => patchWebInterface(cwd, 9000)).toThrow(/lock timeout/)
      expect(read(path)).toEqual({ personality: 'arthur' })
    } finally { rmdirSync(lock) }
  })

  test('unchanged profile is not rewritten; lock released after each write', () => {
    const { cwd, path } = peer(JSON.stringify({ personality: 'arthur', interfaces: { web: { port: 8787 } } }))
    const before = statSync(path).ino
    patchWebInterface(cwd, 8787)
    expect(statSync(path).ino).toBe(before) // atomic rename would change the inode
    patchWebInterface(cwd, 8788)
    expect(read(path).interfaces.web.port).toBe(8788)
    expect(() => statSync(join(cwd, '.iapeer', '.peer-profile.lock'))).toThrow()
  })
})

describe('shared protocol marker', () => {
  test('foreign protocol in .peer-profile.protocol → fail closed, no write', () => {
    const { cwd, path } = peer(JSON.stringify({ personality: 'arthur' }))
    writeFileSync(join(cwd, '.iapeer', '.peer-profile.protocol'), '999\n')
    expect(() => patchWebInterface(cwd, 9001)).toThrow(/protocol mismatch/)
    expect(read(path)).toEqual({ personality: 'arthur' })
  })
})
