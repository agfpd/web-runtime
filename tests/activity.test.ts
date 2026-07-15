// Веха 2: rich-парсеры транскриптов (расширенный порт telegram-runtime — полные
// тела с капом), flatten результатов, byte-offset ридер, локация пиров.

import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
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
