// Control verbs and the runtime they address (docs/15): /stop|/interrupt go
// runtime-less (core 0.4.130 interrupts every live endpoint); others pin the dialogue runtime.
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
      engine.projectFleet({peers:[{personality:'duo',runtimes:[
        {runtime:'claude',status:'stopped'}, {runtime:'opencode',status:'live'}]}]})
      engine.noteDelivery('duo','claude') // a receipt from the old endpoint
      expect(engine.controlRuntime('duo')).toBe('opencode')
      expect(engine.controlRuntime('nobody')).toBeUndefined()
    } finally {
      engine.stop()
    }
  })

  const run = async (message: string, reply: unknown) => {
    const calls: Array<{ peer: string; verb: string; runtime?: string }> = []
    const engine = new ActivityEngine({ env })
    state('busy')
    const server = startConsoleServer({
      port: 0, owner: 'arthur', hub: new MessageHub(), env, activity: engine,
      send: async () => ({ ok: true }),
      control: async (peer, verb, runtime) => {
        calls.push({ peer, verb, ...(runtime ? { runtime } : {}) })
        return { status: 200, body: JSON.stringify(reply) }
      },
      peerAliases: () => ({}),
    })
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/api/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ peer: 'duo', message }) })
      return { calls, body: (await r.json()) as any }
    } finally {
      server.stop(true)
      engine.stop()
      state('idle')
    }
  }

  test('/stop goes runtime-less (core interrupts ALL live endpoints) and lists them', async () => {
    const { calls, body } = await run('/stop', {
      controlled: 'duo', command: 'interrupt',
      controlledAll: [{ personality: 'duo', runtime: 'claude' }, { personality: 'duo', runtime: 'opencode' }],
    })
    expect(calls).toEqual([{ peer: 'duo', verb: 'interrupt' }])
    expect(body.message.text).toBe('/stop (interrupt) — ok: claude, opencode')
  })

  test('/stop partial: names the endpoints that refused', async () => {
    const { body } = await run('/stop', {
      controlled: 'duo', command: 'interrupt',
      controlledAll: [{ personality: 'duo', runtime: 'claude' }],
      failed: [{ runtime: 'opencode', error: 'timeout' }],
    })
    expect(body.message.text).toBe('/stop (interrupt) — ok: claude; not stopped: opencode (timeout)')
  })

  test('/new stays pinned to the dialogue runtime', async () => {
    const { calls, body } = await run('/new', { ok: true })
    expect(calls).toEqual([{ peer: 'duo', verb: 'new', runtime: 'opencode' }])
    expect(body.message.text).toStartWith('/new')
    expect(body.message.text).toContain('· opencode — ok')
  })
})
