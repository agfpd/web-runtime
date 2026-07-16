// Круг №5: проводка «движок собрал ход → консоль записала его в durable-стор».
// Гоняем движок на ПОДДЕЛЬНЫХ транскрипте и pane-логе — детерминированно, без
// ожидания живого флота: именно эта проводка обещает владельцу, что блоки работы
// переживут перезагрузку.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ActivityEngine, backfillCurrentTurn } from '../src/activity.ts'
import type { StoredToolStep, StoredTurn } from '../src/history.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-turnrec-'))
const root = join(tmp, '.iapeer')
const cwd = join(tmp, 'peers', 'tester')
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

// slug движка: cwd → ~/.claude/projects/<slug>. HOME подменяем на песочницу.
const home = join(tmp, 'home')
const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
const projectDir = join(home, '.claude', 'projects', slug)
const transcript = join(projectDir, 'session.jsonl')
const paneLog = join(root, 'logs', 'lifecycle', 'claude-tester.log')

function setup() {
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(root, 'logs', 'lifecycle'), { recursive: true })
  mkdirSync(join(root, 'state', 'supervisor'), { recursive: true })
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'peers-profiles.json'),
    JSON.stringify({ version: 1, peers: [{ personality: 'tester', cwd, default_runtime: 'claude', runtimes: ['claude'] }] }),
  )
  writeFileSync(transcript, '')
  writeFileSync(paneLog, 'boot\n')
}

const toolLine = (id: string, name: string, input: unknown) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }) + '\n'
const resultLine = (id: string, out: string) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: out }] } }) + '\n'

function touch(path: string, agoMs = 0) {
  const t = new Date(Date.now() - agoMs)
  utimesSync(path, t, t)
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('ActivityEngine → onTurnComplete (проводка записи ходов)', () => {
  test('ход с тулами записывается: шаги, тела, длительность, якорь afterId', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 42, // якорь: последнее сообщение чата
      onTurnComplete: t => recorded.push(t),
    })
    try {
      // пир «занят»: pane-log только что тронут → движок откроет ход
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700) // тик движка (500мс) откроет ход: pane-log свежий
      // пир работает: два инструмента с телами
      appendFileSync(transcript, toolLine('t1', 'Bash', { command: 'bun test', description: 'Run tests' }))
      appendFileSync(transcript, resultLine('t1', '93 pass 0 fail'))
      appendFileSync(transcript, toolLine('t2', 'Read', { file_path: '/x/client.html' }))
      touch(paneLog, 0)
      await sleep(700) // тик прочитает хвост транскрипта
      // пир затих: pane-log «постарел» за порог занятости (4с) → ход закрывается
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()

      expect(recorded.length).toBe(1)
      const turn = recorded[0]
      expect(turn.peer).toBe('tester')
      expect(turn.afterId).toBe(42) // якорь в хронологии ленты
      expect(turn.id).toBe(`tester:${turn.startedAt}`)
      expect(turn.durationMs).toBeGreaterThan(0)
      expect(turn.steps.map(s => (s as StoredToolStep).tool)).toEqual(['Bash', 'Read'])
      expect((turn.steps[0] as StoredToolStep).label).toBe('Run tests')
      expect((turn.steps[0] as StoredToolStep).input).toContain('bun test') // полные аргументы
      expect((turn.steps[0] as StoredToolStep).output).toBe('93 pass 0 fail') // и результат
      expect((turn.steps[1] as StoredToolStep).label).toBe('client.html')
    } finally {
      engine.stop()
    }
  })

  test('пустой ход (пир дёрнулся без единого тула) НЕ пишется — лента без пустых блоков', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      onTurnComplete: t => recorded.push(t),
    })
    try {
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700)
      touch(paneLog, 6000) // затих, ни одного инструмента не было
      await sleep(1200)
      unsub()
      expect(recorded.length).toBe(0)
    } finally {
      engine.stop()
    }
  })

  test('noteOwnerMessage переякоривает ход на своё сообщение (гонка verdict/turn-start)', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 10, // на момент старта хода наше сообщение ещё не записано
      onTurnComplete: t => recorded.push(t),
    })
    try {
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700)
      appendFileSync(transcript, toolLine('t1', 'Bash', { description: 'work' }))
      touch(paneLog, 0)
      await sleep(700)
      engine.noteOwnerMessage('tester', 11) // вердикт демона пришёл ПОСЛЕ старта хода
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()
      expect(recorded.length).toBe(1)
      expect(recorded[0].afterId).toBe(11) // ход встал за нашим сообщением, не перед
    } finally {
      engine.stop()
    }
  })
})

// Круг №6, п.3: подключение ПОСРЕДИ хода. Баг у codex-пира (Артур, 18:30): блок
// «Working · 8m» не раскрывался — ридер стартует с конца файла, шаги, сделанные до
// подключения, невидимы. Добор берёт их из хвоста, обрезая по границе хода.
describe('backfillCurrentTurn — подключились посреди хода', () => {
  test('codex: берёт шаги ТЕКУЩЕГО хода (после последнего task_started), прошлые не тянет', () => {
    const file = join(tmp, 'rollout-mid.jsonl')
    const call = (id: string, input: string) =>
      JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: id, input } }) + '\n'
    const started = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n'
    writeFileSync(
      file,
      started + call('c0', 'ПРОШЛЫЙ ход') + started + call('c1', 'шаг один') + call('c2', 'шаг два'),
    )
    const events = backfillCurrentTurn(file, 'codex') as Array<{ kind: string; input?: string }>
    const tools = events.filter(e => e.kind === 'tool')
    expect(tools.map(t => t.input)).toEqual(['шаг один', 'шаг два']) // прошлый ход отсечён
  })

  test('claude: граница хода — входящее сообщение, а не tool_result', () => {
    const file = join(tmp, 'claude-mid.jsonl')
    const userMsg = JSON.stringify({ type: 'user', message: { content: 'новая задача' } }) + '\n'
    const toolUse = (id: string, f: string) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: f } }] } }) + '\n'
    const toolRes = (id: string) =>
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }) + '\n'
    writeFileSync(file, userMsg + toolUse('a', '/старый.ts') + userMsg + toolUse('b', '/новый.ts') + toolRes('b'))
    const events = backfillCurrentTurn(file, 'claude') as Array<{ kind: string; label?: string }>
    const tools = events.filter(e => e.kind === 'tool')
    expect(tools.map(t => t.label)).toEqual(['новый.ts']) // tool_result границей не считается
    expect(events.some(e => e.kind === 'tool-result')).toBe(true)
  })

  test('окно добора ограничено байтами — гигантский транскрипт не читаем целиком', () => {
    const file = join(tmp, 'huge.jsonl')
    const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1 } } } }) + '\n'
    const call = JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'x', input: 'свежий шаг' } }) + '\n'
    writeFileSync(file, filler.repeat(5000) + call) // ~1МБ мусора + шаг в хвосте
    const events = backfillCurrentTurn(file, 'codex', 4096) as Array<{ kind: string; input?: string }>
    expect(events.filter(e => e.kind === 'tool').map(t => t.input)).toEqual(['свежий шаг'])
  })

  test('нет транскрипта — добор молчит, не бросает', () => {
    expect(backfillCurrentTurn(join(tmp, 'нет-такого.jsonl'), 'codex')).toEqual([])
  })
})

// ── реплики агента в ходе («комментарии» владельца) ───────────────────────────
// Прежде движок их ронял («только действия», 15.07) — и ход без тулов выглядел
// пустым блоком: работа была, а что сказано — нигде. Владелец 16.07 это отменил.
describe('ActivityEngine → реплики агента', () => {
  const textLine = (text: string) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n'

  test('реплики попадают в ход НА СВОЁ МЕСТО и не считаются шагами', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 7,
      onTurnComplete: t => recorded.push(t),
    })
    try {
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700)
      // порядок: сказал → сделал → сказал
      appendFileSync(transcript, textLine('Сейчас гляну логи.'))
      appendFileSync(transcript, toolLine('t1', 'Bash', { command: 'ls', description: 'list' }))
      appendFileSync(transcript, resultLine('t1', 'ok'))
      appendFileSync(transcript, textLine('Готово.'))
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()

      expect(recorded.length).toBe(1)
      const turn = recorded[0]
      // последовательность СОХРАНЕНА: реплика — часть ленты хода, а не сноска
      expect(turn.steps.map(s => (s.kind === 'text' ? `«${s.text}»` : (s as StoredToolStep).tool)))
        .toEqual(['«Сейчас гляну логи.»', 'Bash', '«Готово.»'])
      // «N steps» — это ДЕЙСТВИЯ: реплики в счётчик не идут
      expect(turn.steps.filter(s => s.kind !== 'text').length).toBe(1)
      expect((turn.steps[1] as StoredToolStep).output).toBe('ok')
    } finally {
      engine.stop()
    }
  }, 15000)

  test('ход ТОЛЬКО из реплики записывается (прежде — пустой блок, ничего не видно)', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 7,
      onTurnComplete: t => recorded.push(t),
    })
    try {
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700)
      appendFileSync(transcript, textLine('Отвечаю без инструментов.'))
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()
      expect(recorded.length).toBe(1) // ход БЕЗ тулов больше не теряется
      expect(recorded[0].steps).toEqual([{ kind: 'text', text: 'Отвечаю без инструментов.' }])
    } finally {
      engine.stop()
    }
  }, 15000)
})

// ── добор хвоста не переписывает уже записанное ───────────────────────────────
// Рестарт консоли создаёт наблюдателя заново; он видит занятого пира и дочитывает
// от последней ГРАНИЦЫ в транскрипте — а она может быть часовой давности. Живой
// замер 16.07: рестарт 09:19:45 → ход 09:19:47 затащил шаг от 08:28:21, уже
// лежавший в записанном ходе 08:27:51→08:28:31. Истинное время шага это доказало
// и оно же чинит: всё, что не новее конца последнего записанного хода, — прошлое.
describe('ActivityEngine → добор хвоста после рестарта', () => {
  const atLine = (name: string, iso: string) =>
    JSON.stringify({
      type: 'assistant', timestamp: iso,
      message: { content: [{ type: 'tool_use', id: name, name, input: { command: 'x' } }] },
    }) + '\n'

  test('шаги старше последнего записанного хода НЕ затаскиваются заново', async () => {
    setup()
    const recorded: StoredTurn[] = []
    // граница хода + СТАРЫЕ шаги (уже записаны ранее) + СВЕЖИЙ шаг
    writeFileSync(transcript,
      JSON.stringify({ type: 'user', timestamp: '2026-07-16T08:00:00Z', message: { role: 'user', content: 'старая граница' } }) + '\n' +
      atLine('OldA', '2026-07-16T08:28:21Z') +
      atLine('OldB', '2026-07-16T08:28:24Z'))
    touch(paneLog, 0) // пир «занят» ДО создания наблюдателя → attachedMidTurn → добор
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 1,
      // последний записанный ход закончился в 08:28:31 — всё до него уже в истории
      lastRecordedTurnEnd: () => Date.parse('2026-07-16T08:28:31Z'),
      onTurnComplete: t => recorded.push(t),
    })
    try {
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700)
      appendFileSync(transcript, atLine('FreshOne', '2026-07-16T09:19:48Z')) // новая работа
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()
      expect(recorded.length).toBe(1)
      // старые шаги не вернулись; записан только свежий
      expect(recorded[0].steps.map(s => (s as StoredToolStep).tool)).toEqual(['FreshOne'])
    } finally {
      engine.stop()
    }
  }, 15000)
})
