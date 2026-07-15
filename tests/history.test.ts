import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HistoryStore, historyFilePath } from '../src/history.ts'
import { MessageHub, type ConsoleMessage } from '../src/server.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-history-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function msg(id: number, peer = 'boris', text = `m${id}`): ConsoleMessage {
  return { id, ts: new Date().toISOString(), dir: 'out', peer, text }
}

describe('historyFilePath', () => {
  test('lands under <root>/runtimes/web/history', () => {
    const p = historyFilePath({ IAPEER_ROOT: '/tmp/x' } as NodeJS.ProcessEnv)
    expect(p).toBe('/tmp/x/runtimes/web/history/messages.jsonl')
  })
})

describe('HistoryStore', () => {
  test('append → load round-trips messages and lastId', () => {
    const file = join(tmp, 'a.jsonl')
    const a = new HistoryStore(file)
    a.append(msg(1))
    a.append(msg(2, 'linus'))
    a.append(msg(3))
    const b = new HistoryStore(file)
    expect(b.load()).toBe(3)
    expect(b.lastId).toBe(3)
    expect(b.query({ peer: 'boris' }).map(m => m.id)).toEqual([1, 3])
    expect(b.get(2)?.peer).toBe('linus')
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('query respects limit and before (scroll-up pagination)', () => {
    const file = join(tmp, 'b.jsonl')
    const s = new HistoryStore(file)
    for (let i = 1; i <= 10; i++) s.append(msg(i))
    expect(s.query({ limit: 3 }).map(m => m.id)).toEqual([8, 9, 10])
    expect(s.query({ limit: 3, before: 8 }).map(m => m.id)).toEqual([5, 6, 7])
  })

  test('tolerates a torn tail line and keeps the rest', () => {
    const file = join(tmp, 'c.jsonl')
    const s = new HistoryStore(file)
    s.append(msg(1))
    s.append(msg(2))
    appendFileSync(file, '{"id":3,"truncated')
    const again = new HistoryStore(file)
    expect(again.load()).toBe(2)
    expect(again.lastId).toBe(2)
  })

  test('rotates past the byte cap and load() reads the predecessor too', () => {
    const file = join(tmp, 'd.jsonl')
    const s = new HistoryStore(file, 200 /* tiny rotate threshold */)
    for (let i = 1; i <= 8; i++) s.append(msg(i, 'boris', 'x'.repeat(40)))
    // rotation happened at least once
    expect(readFileSync(`${file}.1`, 'utf8').length).toBeGreaterThan(0)
    const again = new HistoryStore(file, 200)
    const loaded = again.load()
    expect(loaded).toBeGreaterThan(2) // predecessor tail is visible after restart
    expect(again.lastId).toBe(8)
  })

  test('MessageHub.adopt continues ids after the persisted tail', () => {
    const file = join(tmp, 'e.jsonl')
    const s = new HistoryStore(file)
    s.append(msg(41))
    s.append(msg(42))
    const hub = new MessageHub()
    hub.adopt(s.lastId, s.query({ limit: 500 }))
    hub.subscribe(m => s.append(m))
    const recorded = hub.record({ ts: 't', dir: 'out', peer: 'boris', text: 'next' })
    expect(recorded.id).toBe(43)
    expect(s.get(43)?.text).toBe('next')
    expect(hub.find(42)?.text).toBe('m42')
  })
})
