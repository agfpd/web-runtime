// Control verbs name the runtime of the dialogue (docs/15): with two endpoints
// awake the core refuses a runtime-less /stop — the console must say which.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer } from '../src/server.ts'
import { ActivityEngine } from '../src/activity.ts'
import { noteFleetSnapshot } from '../src/opencode.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-control-rt-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const root = join(tmp, '.iapeer')
const ocDir = join(root, 'state', 'opencode', 'duo')
const env = { ...process.env, IAPEER_ROOT: root, HOME: join(tmp, 'home'), IAPEER_TEST_SANDBOX: '1', WEB_RUNTIME_IAPEER_BIN: '/usr/bin/false' } as NodeJS.ProcessEnv
mkdirSync(ocDir, { recursive: true })
mkdirSync(join(tmp, 'home'), { recursive: true })
writeFileSync(join(root, 'peers-profiles.json'), JSON.stringify({ version: 1, peers: [
  { personality: 'duo', cwd: join(tmp, 'work'), default_runtime: 'claude', runtimes: ['claude', 'opencode'] },
] }))
writeFileSync(join(ocDir, 'events.jsonl'), '')
const state = (status: string) => writeFileSync(join(ocDir, 'state.json'), JSON.stringify({ schema: 1, sessionID: 's', lastEventSeq: 0, lastActivityMs: Date.now(), status }))
noteFleetSnapshot({ peers: [{ personality: 'duo', runtimes: [{ runtime: 'opencode', private_dir: ocDir }, { runtime: 'claude' }] }] })

describe('controlRuntime — which endpoint a control verb addresses', () => {
  test('working endpoint wins over the default; idle → last console delivery', () => {
    const engine = new ActivityEngine({ env })
    try {
      state('busy')
      expect(engine.controlRuntime('duo')).toBe('opencode') // default is claude, but opencode works
      state('idle')
      engine.noteDelivery('duo', 'opencode')
      expect(engine.controlRuntime('duo')).toBe('opencode')
      engine.noteDelivery('duo', 'claude')
      expect(engine.controlRuntime('duo')).toBe('claude')
      expect(engine.controlRuntime('nobody')).toBeUndefined()
    } finally {
      engine.stop()
    }
  })

  test('/stop reaches the Fleet API WITH the runtime, and the note says which', async () => {
    const calls: Array<{ peer: string; verb: string; runtime?: string }> = []
    const engine = new ActivityEngine({ env })
    state('busy')
    const server = startConsoleServer({
      port: 0, owner: 'arthur', hub: new MessageHub(), env, activity: engine,
      send: async () => ({ ok: true }),
      control: async (peer, verb, runtime) => {
        calls.push({ peer, verb, ...(runtime ? { runtime } : {}) })
        return { status: 200, body: JSON.stringify({ ok: true }) }
      },
      peerAliases: () => ({}),
    })
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/api/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ peer: 'duo', message: '/stop' }) })
      const body = (await r.json()) as any
      expect(calls).toEqual([{ peer: 'duo', verb: 'interrupt', runtime: 'opencode' }])
      expect(body.message.text).toBe('/stop (interrupt) · opencode — ok')
    } finally {
      server.stop(true)
      engine.stop()
      state('idle')
    }
  })
})
