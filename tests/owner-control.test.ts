import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageHub, startConsoleServer } from '../src/server.ts'

const root = mkdtempSync(join(tmpdir(), 'web-owner-control-'))
const calls: Array<{ path: string; body: any }> = []
const daemon = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const path = new URL(req.url).pathname
  const body = await req.json() as any
  calls.push({ path, body })
  const refused = path.endsWith('/new') && body.force !== true
  return Response.json({ action: refused ? 'refused-busy' : 'fresh' }, { status: refused ? 409 : 200 })
} })
mkdirSync(join(root, 'state/iapeer'), { recursive: true })
writeFileSync(join(root, 'state/iapeer/router.json'), JSON.stringify({ fleet: 1, tcp: `http://127.0.0.1:${daemon.port}/mcp` }))
const server = startConsoleServer({ port: 0, owner: 'owner', hub: new MessageHub(),
  env: { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' },
  send: async () => ({ ok: true }), peerAliases: () => ({}),
})
afterAll(() => { server.stop(true); daemon.stop(true); rmSync(root, { recursive: true, force: true }) })

for (const surface of ['send', 'command']) {
  for (const verb of ['new', 'stop', 'compact', 'wake', 'refresh', 'start']) {
    test(`owner ${surface}: /${verb} preserves busy override and interrupt semantics`, async () => {
      const res = await fetch(`http://127.0.0.1:${server.port}` + (surface === 'send' ? '/api/send' : '/api/peer/test/command'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(surface === 'send' ? { peer: 'test', message: `/${verb}` } : { command: verb }),
      })
      expect((await res.json() as any).ok).toBe(true)
      expect(calls.at(-1)).toEqual({ path: `/fleet/v1/peers/test/${verb === 'stop' ? 'interrupt' : verb}`, body: verb === 'new' ? { force: true } : {} })
    })
  }
}
