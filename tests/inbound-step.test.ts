// MID-TURN входящий IAP виден в истории — инвариант владельца (17.07, дословно):
// «я вижу что ты написал доку, но не вижу что он тебе написал — должно быть всё
// видно в истории». Пир получил ответ ПОСРЕДИ хода → нового хода это не породило,
// а конверт-шапка (0.15.0) вешается только на ПРИЧИНУ хода — mid-turn входящему
// было физически негде отрисоваться: владелец видел половину переписки.
//
// Носители в транскрипте получателя (вскрыто на живом инциденте boris↔doc 19:10):
//  • claude, пир СВОБОДЕН  — инъекция голой user-строкой с <iap> (граница хода);
//  • claude, пир ЗАНЯТ     — type:queue-operation operation:enqueue (+ дубли того же
//    тела: operation:remove и attachment/queued_command — их НЕ берём);
//  • codex                 — event_msg/user_message (единственный честный носитель).
// Маршрут конверта решает движок: причина → шапка, mid-turn → шаг, дубль/своё → дроп.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ActivityEngine, claudeRichEvents, codexRichEvents } from '../src/activity.ts'
import type { StoredInboundStep, StoredTurn } from '../src/history.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-inbstep-'))
const root = join(tmp, '.iapeer')
const cwd = join(tmp, 'peers', 'tester')
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const home = join(tmp, 'home')
const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
const projectDir = join(home, '.claude', 'projects', slug)
const transcript = join(projectDir, 'session.jsonl')
const paneLog = join(root, 'logs', 'lifecycle', 'claude-tester.log')

function setup() {
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(root, 'logs', 'lifecycle'), { recursive: true })
  mkdirSync(join(root, 'state', 'supervisor'), { recursive: true })
  writeFileSync(
    join(root, 'peers-profiles.json'),
    JSON.stringify({ version: 1, peers: [{ personality: 'tester', cwd, default_runtime: 'claude', runtimes: ['claude'] }] }),
  )
  writeFileSync(transcript, '')
  writeFileSync(paneLog, 'boot\n')
}

const envelope = (from: string, ts: string, body: string, topic?: string) =>
  `<iap from="${from}" runtime="codex" intelligence="artificial" ts="${ts}"${topic ? ` topic="${topic}"` : ''}>\nReply via send_to_peer.\n<msg>${body}</msg>\n</iap>`

const iso = (s: string) => `2026-07-17T${s}Z`
const userLine = (text: string, at: string) =>
  JSON.stringify({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } }) + '\n'
const queueLine = (op: string, content: string, at: string) =>
  JSON.stringify({ type: 'queue-operation', operation: op, timestamp: iso(at), sessionId: 's', content }) + '\n'
const queuedAttachmentLine = (prompt: string, at: string) =>
  JSON.stringify({ type: 'attachment', timestamp: iso(at), attachment: { type: 'queued_command', prompt } }) + '\n'
const toolLine = (id: string, name: string, at: string) =>
  JSON.stringify({ type: 'assistant', timestamp: iso(at), message: { content: [{ type: 'tool_use', id, name, input: { command: 'x' } }] } }) + '\n'

function touch(path: string, agoMs = 0) {
  const t = new Date(Date.now() - agoMs)
  utimesSync(path, t, t)
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ── парсеры: носители конверта ─────────────────────────────────────────────────

describe('парсеры — носители mid-turn конверта', () => {
  const doc = envelope('doc', '19:10:22', 'RG-попап закрыт, наблюдение продолжаю', 'rg-gatekeeper-popup')

  test('claude: queue-operation enqueue → inbound-step (пир занят — очередь)', () => {
    const got = claudeRichEvents(JSON.parse(queueLine('enqueue', doc, '16:10:22.547').trim()))
    expect(got.length).toBe(1)
    const e = got[0] as Extract<ReturnType<typeof claudeRichEvents>[number], { kind: 'inbound-step' }>
    expect(e.kind).toBe('inbound-step')
    expect(e.boundary).toBeUndefined() // из очереди — причиной хода не бывает
    expect(e.from).toBe('doc')
    expect(e.topic).toBe('rg-gatekeeper-popup')
    expect(e.sentAt).toBe('19:10:22') // вербатим, без переформатирования
    expect(e.body).toBe('RG-попап закрыт, наблюдение продолжаю')
    expect(e.at).toBe(Date.parse(iso('16:10:22.547')))
  })

  test('claude: дубли того же тела НЕ берутся (remove, queued_command)', () => {
    expect(claudeRichEvents(JSON.parse(queueLine('remove', doc, '16:10:26.918').trim()))).toEqual([])
    expect(claudeRichEvents(JSON.parse(queuedAttachmentLine(doc, '16:10:22.547').trim()))).toEqual([])
  })

  test('claude: конверт на голой user-строке → inbound-step с boundary', () => {
    const got = claudeRichEvents(JSON.parse(userLine(doc, '16:01:36.742').trim()))
    expect(got.length).toBe(1)
    expect((got[0] as any).kind).toBe('inbound-step')
    expect((got[0] as any).boundary).toBe(true) // граница — может оказаться причиной
  })

  test('claude: user-строка БЕЗ конверта и мета-строки — не носители', () => {
    expect(claudeRichEvents(JSON.parse(userLine('Tool loaded.', '16:00:00').trim()))).toEqual([])
    const meta = JSON.parse(userLine(doc, '16:00:00').trim())
    meta.isMeta = true
    expect(claudeRichEvents(meta)).toEqual([])
    // резюме компакции ЦИТИРУЕТ прошлые конверты — фантомный входящий запрещён
    const compact = JSON.parse(userLine(doc, '16:00:00').trim())
    compact.isCompactSummary = true
    expect(claudeRichEvents(compact)).toEqual([])
  })

  test('codex: event_msg/user_message → inbound-step с boundary', () => {
    const got = codexRichEvents({ timestamp: iso('16:10:22'), type: 'event_msg', payload: { type: 'user_message', message: doc } })
    expect(got.length).toBe(1)
    expect((got[0] as any).kind).toBe('inbound-step')
    expect((got[0] as any).boundary).toBe(true)
    expect((got[0] as any).from).toBe('doc')
  })
})

// ── движок насквозь: сцена boris↔doc ──────────────────────────────────────────

describe('ActivityEngine — mid-turn входящий виден: SSE-событие + durable-шаг', () => {
  test('СЦЕНА ВЛАДЕЛЬЦА 19:10: send_to_peer doc → ответ doc ПОСРЕДИ хода → шаг на месте', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const events: any[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 7,
      ownerPersonality: 'arthur',
      onTurnComplete: t => recorded.push(t),
    })
    try {
      // Причина хода: конверт владельца на границе (за секунду до pane-busy).
      appendFileSync(transcript, userLine(envelope('arthur', '19:08:15', 'проверь RG-попап у дока'), '16:08:15.608'))
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', e => events.push(e))
      await sleep(700) // ход открыт; causeFloor покрывает конверт-причину
      // пир работает: спросил дока и продолжил
      appendFileSync(transcript, toolLine('t1', 'send_to_peer', '16:10:09.100'))
      // ...ответ дока прилетает MID-TURN через очередь занятого пира
      appendFileSync(transcript, queueLine('enqueue', envelope('doc', '19:10:22', 'попап закрыт', 'rg'), '16:10:22.547'))
      appendFileSync(transcript, queuedAttachmentLine(envelope('doc', '19:10:22', 'попап закрыт', 'rg'), '16:10:22.547'))
      appendFileSync(transcript, toolLine('t2', 'Edit', '16:10:40.000'))
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()

      // Живой путь: конверт-причина — шапкой, ответ дока — отдельным событием-шагом.
      expect(events.filter(e => e.kind === 'inbound').map((e: any) => e.from)).toEqual(['arthur'])
      const steps = events.filter(e => e.kind === 'inbound-step')
      expect(steps.length).toBe(1) // queued_command-дубль не задвоил
      expect(steps[0].from).toBe('doc')
      expect(steps[0].at).toBe(Date.parse(iso('16:10:22.547')))

      // Durable: шаг между send_to_peer и Edit — «всё видно в истории» после Cmd+R.
      expect(recorded.length).toBe(1)
      const turn = recorded[0]
      expect(turn.inbound?.from).toBe('arthur') // причина не подменена ответом дока
      const kinds = turn.steps.map(s => (s.kind ?? 'tool') + ':' + ((s as any).tool ?? (s as any).from ?? ''))
      expect(kinds).toEqual(['tool:send_to_peer', 'inbound:doc', 'tool:Edit'])
      const inb = turn.steps[1] as StoredInboundStep
      expect(inb.body).toBe('попап закрыт')
      expect(inb.sentAt).toBe('19:10:22')
      expect(inb.at).toBe(Date.parse(iso('16:10:22.547')))
    } finally {
      engine.stop()
    }
  }, 15000)

  test('конверт-причина НЕ дублируется шагом: скан и ридер видят ОДНУ границу в одном тике', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const events: any[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 7,
      onTurnComplete: t => recorded.push(t),
    })
    try {
      touch(paneLog, 60_000) // пир СВОБОДЕН: наблюдатель встаёт на EOF пустого файла
      const unsub = engine.subscribe('tester', e => events.push(e))
      await sleep(700)
      // Конверт и занятость приходят ОДНИМ тиком: captureInbound (скан) и ридер
      // (poll) видят ОДНУ И ТУ ЖЕ строку-границу. Времена — реальные: floor-фильтр
      // причины (0.19.1) сверяет их с настоящим стартом хода.
      const now = Date.now()
      appendFileSync(transcript, JSON.stringify({
        type: 'user', timestamp: new Date(now - 1000).toISOString(),
        message: { role: 'user', content: envelope('boris', '19:40:00', 'одна граница — одна причина') },
      }) + '\n')
      appendFileSync(transcript, JSON.stringify({
        type: 'assistant', timestamp: new Date(now).toISOString(),
        message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'x' } }] },
      }) + '\n')
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()

      // Шапка — одна; ШАГОМ тот же конверт не встал (мутация «снять sameInbound» —
      // и он задваивается: шапка + карточка внутри хода).
      expect(events.filter(e => e.kind === 'inbound').length).toBe(1)
      expect(events.filter(e => e.kind === 'inbound-step').length).toBe(0)
      expect(recorded.length).toBe(1)
      expect(recorded[0].inbound?.from).toBe('boris')
      expect(recorded[0].steps.map(s => s.kind ?? 'tool')).toEqual(['tool'])
    } finally {
      engine.stop()
    }
  }, 15000)

  test('wake-гонка: причину, дописанную ПОЗЖЕ старта хода, промоутит ридер — не шаг', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const events: any[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 7,
      onTurnComplete: t => recorded.push(t),
    })
    try {
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', e => events.push(e))
      await sleep(700) // ход открыт ДО записи конверта (wake-гонка)
      // конверт-причина дописывается ПОЗЖЕ старта — его увидит ридер, не скан
      appendFileSync(transcript, userLine(envelope('boris', '19:20:00', 'новая задача'), '16:20:00.100'))
      appendFileSync(transcript, toolLine('t1', 'Bash', '16:20:05.000'))
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()

      // Ровно ОДНА шапка-причина и НОЛЬ шагов-конвертов: ридер промоутит границу
      // в причину (правило доверия causeFloor), а не плодит mid-turn шаг.
      expect(events.filter(e => e.kind === 'inbound').map((e: any) => e.from)).toEqual(['boris'])
      expect(events.filter(e => e.kind === 'inbound-step').length).toBe(0)
      expect(recorded.length).toBe(1)
      expect(recorded[0].inbound?.from).toBe('boris')
      expect(recorded[0].steps.map(s => s.kind ?? 'tool')).toEqual(['tool'])
    } finally {
      engine.stop()
    }
  }, 15000)

  test('своё сообщение владельца через ЭТУ консоль mid-turn — не шаг (уже пузырь)', async () => {
    setup()
    const recorded: StoredTurn[] = []
    const engine = new ActivityEngine({
      env: { ...env, HOME: home } as NodeJS.ProcessEnv,
      listPeers: () => ['tester'],
      lastMessageId: () => 7,
      ownerPersonality: 'arthur',
      onTurnComplete: t => recorded.push(t),
    })
    try {
      appendFileSync(transcript, userLine(envelope('boris', '19:30:00', 'задача'), '16:30:00.100'))
      touch(paneLog, 0)
      const unsub = engine.subscribe('tester', () => {})
      await sleep(700)
      // владелец дописал пиру из web-консоли ПОСРЕДИ хода — в ленте это уже пузырь
      const own = `<iap from="arthur" runtime="web" intelligence="natural" ts="19:31:00">\n<msg>и ещё вот это глянь</msg>\n</iap>`
      appendFileSync(transcript, queueLine('enqueue', own, '16:31:00.000'))
      appendFileSync(transcript, toolLine('t1', 'Bash', '16:31:05.000'))
      touch(paneLog, 0)
      await sleep(700)
      touch(paneLog, 6000)
      await sleep(1200)
      unsub()

      expect(recorded.length).toBe(1)
      // конверт владельца не встал шагом: тело уже стоит в ленте его же пузырём
      expect(recorded[0].steps.map(s => s.kind ?? 'tool')).toEqual(['tool'])
    } finally {
      engine.stop()
    }
  }, 15000)
})

// ── клиент: конверт-шаг рендерится ТЕМ ЖЕ видом и не считается «шагом» ─────────

describe('клиент — конверт-шаг: тот же вид, не в счётчике действий', () => {
  const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
  function extract(name: string): string {
    const start = script.indexOf(`function ${name}(`)
    if (start < 0) throw new Error(`${name} not found in client.html`)
    let depth = 0
    for (let i = script.indexOf('{', start); i < script.length; i++) {
      if (script[i] === '{') depth++
      else if (script[i] === '}') {
        depth--
        if (depth === 0) return script.slice(start, i + 1)
      }
    }
    throw new Error(`unbalanced ${name}`)
  }
  const harness = [
    'const RUNTIME_COLOR = {},state={meta:{owner:"demo"}},actionChevron="";',
    "const esc = s => String(s).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
    'let clockFormatter;',extract('fmtTs'),extract('actionCount'),extract('runtimeColor'), extract('fmtDur'), extract('fmtTokens'),
    extract('isOwnerIap'), extract('inboundCardHtml'), extract('renderCommentHtml'), extract('renderStepHtml'), extract('turnInfo'),
    'return { renderStepHtml, turnInfo }',
  ].join('\n')
  const { renderStepHtml, turnInfo } = new Function(harness)() as {
    renderStepHtml: (s: any, i: number, tkey: string) => string
    turnInfo: (t: any, block: any, isLast: boolean) => string
  }

  test('рендер: карточка .inbound (дизайн причины) с адресом шага для свёртки', () => {
    const s = { kind: 'inbound', at: 1, from: 'doc', fromRuntime: 'codex', sentAt: '19:10:22', body: 'попап закрыт', open: false }
    const got = renderStepHtml(s, 3, 'boris:100')
    expect(got).toContain('class="inbound"') // тот же вид, что конверт-шапка
    expect(got).toContain('data-step="3"') // своя свёртка шага, не шапки
    expect(got).toContain('◂')
    expect(got).toContain('doc')
    expect(got).toContain('class="inmeta iap-toggle" aria-expanded="false"')
    expect(got).not.toContain('попап закрыт')
    const opened=renderStepHtml({...s,open:true},3,'boris:100')
    expect(opened).toContain('aria-expanded="true"')
    expect(opened).toContain('попап закрыт')
    const owner=renderStepHtml({...s,from:'demo'},3,'boris:100')
    expect(owner).not.toContain('iap-toggle')
    expect(owner).toContain('попап закрыт')
    expect(got).toContain('Получено ')
    expect(got).not.toContain('>19:10:22<')
    const bare=renderStepHtml({...s,at:undefined},3,'boris:100')
    expect(bare).toContain('19:10:22 · без часового пояса')
    const sentAt='2026-12-26T17:01:00Z'
    expect(renderStepHtml({...s,sentAt},3,'boris:100')).toContain('>'+new Intl.DateTimeFormat([],{hour:'2-digit',minute:'2-digit'}).format(new Date(sentAt))+'<')
  })

  test('счётчик «N steps» — только ДЕЙСТВИЯ: конверт и реплика не считаются', () => {
    const t = { live: false, tokens: null, steps: [{}, {}, {}] }
    const block = { steps: [
      { step: { tool: 'Bash' }, idx: 0 },
      { step: { kind: 'inbound', from: 'doc', body: 'x' }, idx: 1 },
      { step: { kind: 'text', text: 'реплика' }, idx: 2 },
    ] }
    expect(turnInfo(t, block, false)).toBe(' · 1 действие') // Bash — единственное действие
  })
})
