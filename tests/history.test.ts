import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HistoryStore, TurnStore, historyFilePath, isOwnConsoleEnvelope, trimTurnBodies, turnsFilePath, type StoredToolStep, type StoredTurn } from '../src/history.ts'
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

// Круг №5: durable история ХОДОВ — блоки работы переживают перезагрузку страницы.
describe('TurnStore', () => {
  const turn = (id: string, startedAt: number, peer = 'boris', steps = 1): StoredTurn => ({
    id, peer, runtime: 'claude', startedAt, endedAt: startedAt + 1000, durationMs: 1000,
    tokens: 1234, afterId: 7,
    steps: Array.from({ length: steps }, (_, i) => ({ tool: 'Bash', label: 'step' + i, input: 'cmd', output: 'ok' })),
  })

  test('append → load восстанавливает ходы после рестарта', () => {
    const file = join(tmp, 'turns-a.jsonl')
    const a = new TurnStore(file)
    a.append(turn('boris:1', 1000))
    a.append(turn('boris:2', 2000))
    a.append(turn('linus:3', 3000, 'linus'))
    const b = new TurnStore(file)
    expect(b.load()).toBe(3)
    expect(b.query({ peer: 'boris' }).map(t => t.id)).toEqual(['boris:1', 'boris:2'])
    expect((b.query({ peer: 'boris' })[0].steps[0] as StoredToolStep).output).toBe('ok') // тела шагов целы
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('since отсекает ходы старше границы сессии (тот же вид, что у сообщений)', () => {
    const s = new TurnStore(join(tmp, 'turns-b.jsonl'))
    s.append(turn('boris:1', 1000))
    s.append(turn('boris:2', 5000))
    expect(s.query({ peer: 'boris', since: 4000 }).map(t => t.id)).toEqual(['boris:2'])
  })

  test('порванный хвост не роняет загрузку', () => {
    const file = join(tmp, 'turns-c.jsonl')
    const s = new TurnStore(file)
    s.append(turn('boris:1', 1000))
    appendFileSync(file, '{"id":"boris:2","steps":[')
    const again = new TurnStore(file)
    expect(again.load()).toBe(1)
  })

  test('trimTurnBodies: сумма тел ограничена, шаги сохранены, факт подрезки помечен', () => {
    const big: StoredTurn = {
      ...turn('boris:big', 1000),
      steps: Array.from({ length: 4 }, (_, i) => ({ tool: 'Read', label: 'f' + i, input: 'x'.repeat(400), output: 'y'.repeat(400) })),
    }
    const trimmed = trimTurnBodies(big, 1000)
    expect(trimmed.bodiesTrimmed).toBe(true)
    expect(trimmed.steps.length).toBe(4) // шаги на месте — режем только тела
    expect(trimmed.steps.map(s => (s as StoredToolStep).tool)).toEqual(['Read', 'Read', 'Read', 'Read'])
    const total = trimmed.steps.reduce((n, s) => n + ((s as StoredToolStep).input?.length ?? 0) + ((s as StoredToolStep).output?.length ?? 0), 0)
    expect(total).toBeLessThanOrEqual(1000)
    expect((trimmed.steps[3] as StoredToolStep).output).toBe('y'.repeat(400)) // свежие тела сохраняются
    expect((trimmed.steps[0] as StoredToolStep).input).toBeUndefined() // старые — сбрасываются первыми
  })

  test('ход в бюджете не трогается', () => {
    const small = turn('boris:small', 1000)
    expect(trimTurnBodies(small, 1000)).toBe(small)
  })
})

// ── свой конверт не дублирует ленту ───────────────────────────────────────────
// Владелец: «когда я пишу, вижу своё же сообщение — два раза». Ход, порождённый
// его сообщением ЧЕРЕЗ КОНСОЛЬ, показывал конвертом тот же текст, что уже стоит
// сообщением абзацем выше.
describe('isOwnConsoleEnvelope — гасим только НАСТОЯЩИЙ дубль', () => {
  const inb = (from: string, fromRuntime: string) => ({ from, fromRuntime, body: 'текст' })

  test('владелец через ЭТУ консоль (web) — дубль, гасим', () => {
    expect(isOwnConsoleEnvelope(inb('arthur', 'web'), 'arthur')).toBe(true)
  })

  test('владелец из telegram — НЕ дубль: в web-ленте этого сообщения нет', () => {
    // Ключевая тонкость: фильтр по одному `from` погасил бы и эти. На живом хосте
    // у boris'а 57 конвертов arthur/telegram против 29 arthur/web.
    expect(isOwnConsoleEnvelope(inb('arthur', 'telegram'), 'arthur')).toBe(false)
    expect(isOwnConsoleEnvelope(inb('arthur', 'voicetalk'), 'arthur')).toBe(false)
  })

  test('конверты других пиров не трогаем — в них весь смысл фичи', () => {
    expect(isOwnConsoleEnvelope(inb('boris', 'claude'), 'arthur')).toBe(false)
    expect(isOwnConsoleEnvelope(inb('watcher', 'notifier'), 'arthur')).toBe(false)
    expect(isOwnConsoleEnvelope(inb('boris', 'web'), 'arthur')).toBe(false) // web, но не владелец
  })

  test('краевые: нет конверта / нет владельца', () => {
    expect(isOwnConsoleEnvelope(undefined, 'arthur')).toBe(false)
    expect(isOwnConsoleEnvelope(inb('arthur', 'web'), '')).toBe(false)
  })
})
