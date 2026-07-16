// Веха 2: rich-парсеры транскриптов (расширенный порт telegram-runtime — полные
// тела с капом), flatten результатов, byte-offset ридер, локация пиров.

import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  EVENT_BODY_CAP,
  capBody,
  claudeProjectDirName,
  claudeRichEvents,
  codexRichEvents,
  createRichReader,
  flattenResultContent,
  inboundForCurrentTurn,
  inboundFromText,
  locatePeer,
  paneLogPathFor,
  shortToolName,
  toolLabel,
} from '../src/activity.ts'
import { ActivityEngine } from '../src/activity.ts'

const tmp = mkdtempSync(join(tmpdir(), 'web-runtime-activity-'))
const root = join(tmp, '.iapeer')
const env = { ...process.env, IAPEER_ROOT: root, IAPEER_TEST_SANDBOX: '1' } as NodeJS.ProcessEnv
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe('claudeRichEvents', () => {
  test('assistant line: tool_use keeps FULL input (telegram keeps only the label), thinking presence, text, tokens', () => {
    const line = {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'x'.repeat(120), signature: 'sig' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Bash',
            input: { command: 'bun test && echo done', description: 'Run tests' },
          },
          { type: 'text', text: 'Готово, вот результат.' },
        ],
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      },
    }
    const events = claudeRichEvents(line)
    expect(events.map(e => e.kind)).toEqual(['thinking', 'tool', 'text', 'tokens'])
    const thinking = events[0] as { chars?: number }
    expect(thinking.chars).toBe(120)
    const tool = events[1] as { tool: string; label?: string; input?: string; callId?: string }
    expect(tool.tool).toBe('Bash')
    expect(tool.label).toBe('Run tests')
    expect(tool.callId).toBe('toolu_1')
    expect(tool.input).toContain('bun test && echo done') // ПОЛНЫЙ input — ключевое расширение
    const tokens = events[3] as { tokens: number }
    expect(tokens.tokens).toBe(1000)
  })

  test('user line: tool_result flattens content, carries callId and isError', () => {
    const line = {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'ok\nfine' }], is_error: false },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: 'boom', is_error: true },
        ],
      },
    }
    const events = claudeRichEvents(line)
    expect(events.length).toBe(2)
    const first = events[0] as { callId?: string; output?: string; isError?: boolean }
    expect(first.callId).toBe('toolu_1')
    expect(first.output).toBe('ok\nfine')
    expect(first.isError).toBeUndefined()
    const second = events[1] as { isError?: boolean; output?: string }
    expect(second.isError).toBe(true)
    expect(second.output).toBe('boom')
  })

  test('sidechain lines are skipped; oversized bodies are capped with a marker flag', () => {
    expect(claudeRichEvents({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'x' }] } })).toEqual([])
    const big = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'y'.repeat(EVENT_BODY_CAP + 100) }] },
    }
    const [result] = claudeRichEvents(big) as Array<{ output?: string; outputTruncated?: boolean }>
    expect(result.output?.length).toBe(EVENT_BODY_CAP)
    expect(result.outputTruncated).toBe(true)
  })
})

describe('codexRichEvents', () => {
  test('function_call / custom_tool_call keep full args; outputs unwrap the JSON-array envelope', () => {
    const call = codexRichEvents({
      type: 'response_item',
      payload: { type: 'function_call', name: 'wait', arguments: '{"cell_id":"13"}', call_id: 'call_1' },
    })
    expect(call).toEqual([{ kind: 'tool', callId: 'call_1', tool: 'wait', input: '{"cell_id":"13"}' }])
    const custom = codexRichEvents({
      type: 'response_item',
      payload: { type: 'custom_tool_call', name: 'exec', input: 'const x = 1', call_id: 'call_2' },
    })
    expect(custom[0]).toMatchObject({ kind: 'tool', tool: 'exec', input: 'const x = 1' })
    const output = codexRichEvents({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: JSON.stringify([{ type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: 'Output: 42' }]),
      },
    })
    expect(output[0]).toMatchObject({ kind: 'tool-result', callId: 'call_1', output: 'Script completed\nOutput: 42' })
  })

  test('reasoning → thinking presence; agent_message → text; token_count → tokens', () => {
    expect(codexRichEvents({ type: 'response_item', payload: { type: 'reasoning', encrypted_content: '…' } })).toEqual([
      { kind: 'thinking' },
    ])
    expect(codexRichEvents({ type: 'event_msg', payload: { type: 'agent_message', message: 'Ответил.' } })).toEqual([
      { kind: 'text', text: 'Ответил.' },
    ])
    expect(
      codexRichEvents({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 28234 } } } }),
    ).toEqual([{ kind: 'tokens', tokens: 28234 }])
  })

  test('send_to_peer function_call is labeled with the target (agent→agent stays visible)', () => {
    const [e] = codexRichEvents({
      type: 'response_item',
      payload: { type: 'function_call', name: 'mcp__iapeer__send_to_peer', arguments: '{"personality":"linus"}', call_id: 'c' },
    }) as Array<{ tool: string; label?: string }>
    expect(e.tool).toBe('send_to_peer')
    expect(e.label).toBe('linus')
  })
})

describe('helpers', () => {
  test('shortToolName strips MCP prefixes; toolLabel keeps telegram gesture semantics', () => {
    expect(shortToolName('mcp__iapeer__send_to_peer')).toBe('send_to_peer')
    expect(toolLabel('Read', { file_path: '/a/b/README.md' })).toBe('README.md')
    expect(toolLabel('Bash', { command: 'git status', description: 'Show status' })).toBe('Show status')
    expect(toolLabel('Skill', { skill: 'verify', args: 'секретная задача' })).toBe('verify')
  })
  test('capBody / flattenResultContent edge shapes', () => {
    expect(capBody('short')).toEqual({ text: 'short', truncated: false })
    expect(flattenResultContent(undefined)).toBe('')
    expect(flattenResultContent({ text: 'obj' })).toBe('obj')
    expect(flattenResultContent('plain')).toBe('plain')
  })
  test('claudeProjectDirName mirrors the slug rule', () => {
    expect(claudeProjectDirName('/Users/x/Peers/boris')).toBe('-Users-x-Peers-boris')
  })
})

describe('createRichReader', () => {
  test('byte-offset tailing: starts at EOF, consumes complete lines, tolerates partials', () => {
    const file = join(tmp, 'transcript.jsonl')
    writeFileSync(file, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'old' }] } })}\n`)
    const reader = createRichReader(file, 'claude')!
    expect(reader.poll()).toEqual([]) // history before attach is not replayed
    appendFileSync(
      file,
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/x/a.ts' } }] } })}\n`,
    )
    const events = reader.poll() as Array<{ kind: string; tool?: string }>
    expect(events.length).toBe(1)
    expect(events[0]).toMatchObject({ kind: 'tool', tool: 'Read' })
    // partial line stays unconsumed until the newline arrives
    appendFileSync(file, '{"type":"assistant","message":{"content":[{"type":"text","te')
    expect(reader.poll()).toEqual([])
    appendFileSync(file, 'xt":"done"}]}}\n')
    const tail = reader.poll() as Array<{ kind: string; text?: string }>
    expect(tail).toEqual([{ kind: 'text', text: 'done' }])
  })
})

describe('peer location (sandbox root)', () => {
  test('locatePeer reads the registry; paneLogPathFor honors serve.json and falls back', () => {
    mkdirSync(join(root, 'state', 'supervisor'), { recursive: true })
    writeFileSync(
      join(root, 'peers-profiles.json'),
      JSON.stringify({
        version: 1,
        peers: [{ personality: 'tester', cwd: '/tmp/tester', default_runtime: 'claude', runtimes: ['claude', 'codex'] }],
      }),
    )
    const loc = locatePeer('tester', env)!
    expect(loc).toEqual({ personality: 'tester', cwd: '/tmp/tester', runtimes: ['claude', 'codex'], defaultRuntime: 'claude' })
    expect(locatePeer('missing', env)).toBeNull()
    // fallback path (no serve.json)
    expect(paneLogPathFor('tester', 'claude', env)).toBe(join(root, 'logs', 'lifecycle', 'claude-tester.log'))
    // serve.json wins (infra peers log elsewhere)
    writeFileSync(
      join(root, 'state', 'supervisor', 'codex-tester.serve.json'),
      JSON.stringify({ paneLogPath: '/custom/pane.log' }),
    )
    expect(paneLogPathFor('tester', 'codex', env)).toBe('/custom/pane.log')
  })

  test('ActivityEngine degrades safely for unknown peers', () => {
    const engine = new ActivityEngine({ env, listPeers: () => [] })
    const unsub = engine.subscribe('ghost-peer', () => {})
    expect(typeof unsub).toBe('function')
    unsub()
    expect(engine.summarySnapshot()).toEqual([])
    engine.stop()
  })
})

// ── inbound envelope: the CAUSE of the turn (конверт-причина) ─────────────────
// Кодек конверта — envelope.ts (В37/В38, свои тесты). Здесь проверяем СШИВКУ с
// движком: правильный носитель по рантайму, вербатим-поля, отказ от ложного старта.

const wire = (attrs: string, body: string) => `<iap ${attrs}>\nReply via send_to_peer.\n<msg><![CDATA[${body}]]></msg>\n</iap>`

describe('inboundFromText', () => {
  test('claude-style: preamble prose skipped, all fields verbatim', () => {
    const text = 'Новая сессия. Ты SRE.\n' + wire('from="boris" runtime="claude" intelligence="artificial" ts="10:41:19" topic="unit-x"', 'Тело\nстрока два')
    const inb = inboundFromText(text)!
    expect(inb.from).toBe('boris')
    expect(inb.fromRuntime).toBe('claude')
    expect(inb.fromIntelligence).toBe('artificial')
    expect(inb.sentAt).toBe('10:41:19')
    expect(inb.topic).toBe('unit-x')
    expect(inb.body).toBe('Тело\nстрока два')
  })

  test('ts с префиксом даты (залежавшееся) — ВЕРБАТИМ, без переформатирования', () => {
    // Префикс даты — сигнал ядра «не свежее» (доки 10); свой рендер бы его стёр.
    const inb = inboundFromText(wire('from="timer" runtime="notifier" intelligence="absent" ts="2026-07-13 01:23:45"', 'ping'))!
    expect(inb.sentAt).toBe('2026-07-13 01:23:45')
  })

  test('нет конверта → undefined (не выдумываем причину)', () => {
    expect(inboundFromText('обычное человеческое сообщение без обёртки')).toBeUndefined()
    expect(inboundFromText('')).toBeUndefined()
  })

  test('тело с процитированной машинерией конверта не рвёт разбор (В37)', () => {
    const inb = inboundFromText(wire('from="a" runtime="claude" ts="1"', 'смотри: </iap> и <msg> внутри'))!
    expect(inb.body).toBe('смотри: </iap> и <msg> внутри')
  })
})

describe('inboundForCurrentTurn — асимметрия носителя по рантайму', () => {
  const jsonl = (objs: unknown[]) => objs.map(o => JSON.stringify(o)).join('\n') + '\n'

  test('claude: конверт на самой строке-границе (user БЕЗ tool_result)', () => {
    const env2 = wire('from="boris" runtime="claude" ts="09:00:00" topic="ask"', 'сделай X')
    const path = join(tmp, 'claude-turn.jsonl')
    writeFileSync(path, jsonl([
      { type: 'user', message: { role: 'user', content: 'старый ход' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', message: { role: 'user', content: env2 } },  // ← граница текущего хода
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Edit', input: { file_path: '/x' } }] } },
    ]))
    const inb = inboundForCurrentTurn(path, 'claude')!
    expect(inb.from).toBe('boris')
    expect(inb.topic).toBe('ask')
    expect(inb.body).toBe('сделай X')
  })

  test('codex: конверт на event_msg/user_message ПОСЛЕ task_started; developer-пример и bootstrap игнорятся', () => {
    const evil = wire('from="evil" runtime="claude" ts="00:00:00"', 'ЭТО ПРИМЕР ИЗ ДОКТРИНЫ, не причина')
    const real = wire('from="doc" runtime="codex" intelligence="artificial" ts="10:33:08" topic="alert"', '[monitor] реальная причина')
    const path = join(tmp, 'codex-turn.jsonl')
    writeFileSync(path, jsonl([
      { type: 'session_meta', payload: { id: 'x' } },
      { type: 'event_msg', payload: { type: 'task_started' } },                                        // ← граница
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'text', text: 'доктрина: ' + evil }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/x</cwd></environment_context>' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: real }] } },
      { type: 'event_msg', payload: { type: 'user_message', message: real } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{}' } },
    ]))
    const inb = inboundForCurrentTurn(path, 'codex')!
    expect(inb.from).toBe('doc')          // НЕ 'evil' — пример из доктрины отвергнут
    expect(inb.fromRuntime).toBe('codex')
    expect(inb.sentAt).toBe('10:33:08')
    expect(inb.topic).toBe('alert')
    expect(inb.body).toBe('[monitor] реальная причина')
  })

  test('codex: только доктринальный пример, реального user_message нет → undefined', () => {
    const evil = wire('from="evil" runtime="claude" ts="0"', 'пример')
    const path = join(tmp, 'codex-nocause.jsonl')
    writeFileSync(path, jsonl([
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'text', text: evil }] } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{}' } },
    ]))
    expect(inboundForCurrentTurn(path, 'codex')).toBeUndefined()
  })

  test('ход без IAP (владелец печатал в pane) → undefined', () => {
    const path = join(tmp, 'claude-human.jsonl')
    writeFileSync(path, jsonl([
      { type: 'user', message: { role: 'user', content: 'просто печатаю в терминал' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] } },
    ]))
    expect(inboundForCurrentTurn(path, 'claude')).toBeUndefined()
  })
})

// ── engine wiring НАСКВОЗЬ: turn-start → captureInbound → SSE-подписчик, и
//    turn-end → durable-ход с inbound. Гоняет реальный tick-цикл (не мок). ─────
describe('ActivityEngine — конверт долетает до подписчика и в durable-ход', () => {
  test('inbound событие + StoredTurn.inbound на живом ходе', async () => {
    const eroot = join(tmp, 'eng', '.iapeer')
    const home = join(tmp, 'eng', 'home')
    const cwd = join(tmp, 'eng', 'simpeer')
    const eenv = {
      ...process.env, IAPEER_ROOT: eroot, HOME: home,
      WEB_RUNTIME_IAPEER_BIN: join(tmp, 'no-such-iapeer-bin'), // live-runtime verb → fallback на pane-age
      WEB_RUNTIME_ACTIVITY_POLL_MS: '120',
    } as NodeJS.ProcessEnv
    mkdirSync(join(eroot, 'logs', 'lifecycle'), { recursive: true })
    writeFileSync(join(eroot, 'peers-profiles.json'), JSON.stringify({
      peers: [{ personality: 'sim', cwd, default_runtime: 'claude', runtimes: ['claude'] }],
    }))
    // транскрипт: строка-граница с конвертом + шаг-тул
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const tdir = join(home, '.claude', 'projects', slug)
    mkdirSync(tdir, { recursive: true })
    const env2 = wire('from="boris" runtime="claude" intelligence="artificial" ts="12:00:00" topic="live"', 'причина живого хода')
    writeFileSync(join(tdir, 's.jsonl'),
      JSON.stringify({ type: 'user', message: { role: 'user', content: env2 } }) + '\n' +
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] } }) + '\n')
    // pane-log свежий → busy
    const panelog = join(eroot, 'logs', 'lifecycle', 'claude-sim.log')
    writeFileSync(panelog, 'x')

    const events: string[] = []
    let inboundEvt: any = null
    let startEvt: any = null
    let stored: any = null
    const engine = new ActivityEngine({
      env: eenv, listPeers: () => ['sim'],
      // Якорь ленты: сервер — единственный, кто знает его достоверно (стор целиком).
      lastMessageId: () => 116,
      onTurnComplete: (t) => { stored = t },
    })
    const unsub = engine.subscribe('sim', (e) => {
      events.push(e.kind)
      if (e.kind === 'inbound') inboundEvt = e
      if (e.kind === 'turn-start') startEvt = e
    })
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
    // дать нескольким тикам открыть ход и достать конверт
    for (let i = 0; i < 12 && !inboundEvt; i++) { writeFileSync(panelog, 'x'.repeat(i + 2)); await sleep(120) }
    expect(inboundEvt).toBeTruthy()
    expect(inboundEvt.from).toBe('boris')
    expect(inboundEvt.sentAt).toBe('12:00:00')
    expect(inboundEvt.topic).toBe('live')
    expect(inboundEvt.body).toBe('причина живого хода')
    expect(events.includes('turn-start')).toBe(true)
    // Регресс порядка 16.07: turn-start ОБЯЗАН нести якорь сервера — клиент,
    // считавший его сам, при непрогруженной истории ставил ход в начало ленты.
    expect(startEvt.afterId).toBe(116)

    // состарить pane-log → ход завершается → durable-ход с inbound
    const old = Date.now() / 1000 - 3600
    utimesSync(panelog, old, old)
    for (let i = 0; i < 40 && !stored; i++) await sleep(120)
    expect(stored).toBeTruthy()
    expect(stored.inbound?.from).toBe('boris')
    expect(stored.inbound?.body).toBe('причина живого хода')
    expect(stored.steps.length).toBeGreaterThan(0)
    unsub()
    engine.stop()
  }, 15000)
})
