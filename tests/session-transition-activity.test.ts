import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backfillCurrentTurn, createRichReader, newOpencodeReducer } from '../src/activity.ts'
import { isSessionTransitionCommand } from '../src/sessionTransitionGesture.ts'

// The grammar vectors are shared with the Web Activity implementation.
const hidden = [
  'iapeer self-fresh',
  ' /iapeer self-fresh --on-next-input\n',
  '"/opt/core path/iapeer" self-fresh --message "a literal note; not another command"',
  `'/tmp/bin/iapeer' 'self-fresh' '--message' 'First line
<iap>This is a quotation</iap>
It'\\''s still one argument'`,
  'iapeer self-fresh --message=--literal',
  'iapeer self-fresh --message="a note with \\$ and \\"quotes\\""',
  '$IAP_BIN self-fresh --message note',
  '"${IAP_BIN}" self-fresh --on-next-input',
]
const visible = [
  'printf "%s" "iapeer self-fresh --on-next-input"',
  'grep self-fresh ./docs.md',
  'bun wrapper.ts iapeer self-fresh --on-next-input',
  'other-iapeer self-fresh',
  'command iapeer self-fresh',
  "'$IAP_BIN' self-fresh",
  '${OTHER_BIN} self-fresh',
  'iapeer self-fresh --message "$(cat note.txt)"',
  'iapeer self-fresh --message note; printf work',
  'iapeer self-fresh --on-next-input && git status',
  'iapeer self-fresh | cat',
  'iapeer self-fresh\nprintf other\n',
  'iapeer self-fresh >result.txt',
  'iapeer self-fresh --message --literal',
  'iapeer self-fresh --message ""',
  'iapeer self-fresh --on-next-input extra',
  'iapeer self-fresh --message "unclosed',
  'iapeer self-fresh --message "bad\rnote"',
  'iapeer\u00a0self-fresh',
]
describe('Activity classifies only a complete direct invocation', () => {
  for (const command of hidden) test(`hide ${JSON.stringify(command)}`, () => expect(isSessionTransitionCommand(command)).toBe(true))
  for (const command of visible) test(`keep ${JSON.stringify(command)}`, () => expect(isSessionTransitionCommand(command)).toBe(false))
})

for (const runtime of ['claude', 'codex'] as const) {
  test(`${runtime}: hide direct tool + paired result in live and backfill, keep other calls and text`, () => {
    const calls = [
      ['hide', runtime === 'claude' ? 'Bash' : 'exec_command', hidden[4]!],
      ['work', runtime === 'claude' ? 'Bash' : 'exec_command', visible[0]!],
      ['mcp', runtime === 'claude' ? 'mcp__test__Bash' : 'mcp__test__exec_command', hidden[0]!],
    ] as const
    const codexResponse = (type: string, fields: object) => ({ type: 'response_item', payload: { type, ...fields } })
    const request = runtime === 'claude' ? [{ type: 'assistant', message: { content: [
      ...calls.map(([id, name, command]) => ({ type: 'tool_use', id, name, input: { command, description: 'quote self-fresh' } })),
      { type: 'text', text: 'Assistant quote: iapeer self-fresh' },
    ] } }] : [
      ...calls.map(([call_id, name, cmd]) => codexResponse('function_call', { call_id, name, arguments: JSON.stringify({ cmd }) })),
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Assistant quote: iapeer self-fresh' } },
    ]
    // Both results share text: match IDs, not body/success/failure wording.
    const response = runtime === 'claude' ? [{ type: 'user', message: { content: calls.map(([tool_use_id]) =>
      ({ type: 'tool_result', tool_use_id, content: 'self-fresh result', is_error: true })) } }]
      : calls.map(([call_id]) => codexResponse('function_call_output', { call_id, output: 'self-fresh result' }))
    const prefix = runtime === 'claude' ? { type: 'user', message: { content: 'Turn input' } }
      : { type: 'event_msg', payload: { type: 'task_started' } }
    const rows = (items: object[]) => items.map(x => JSON.stringify(x) + '\n').join('')
    const dir = mkdtempSync(join(tmpdir(), 'web-runtime-transition-gesture-'))
    const file = join(dir, 'session.jsonl')
    try {
      writeFileSync(file, rows([prefix]))
      const reader = createRichReader(file, runtime)!
      appendFileSync(file, rows(request))
      const gestures = reader.poll()
      appendFileSync(file, rows(response))
      const live = [...gestures, ...reader.poll()]
      for (const events of [live, backfillCurrentTurn(file, runtime)]) {
        expect(events.filter(e => e.kind === 'tool').map(e => e.callId)).toEqual(['work', 'mcp'])
        expect(events.filter(e => e.kind === 'tool-result').map(e => e.callId)).toEqual(['work', 'mcp'])
        expect(events.filter(e => e.kind === 'text')).toMatchObject([{ text: 'Assistant quote: iapeer self-fresh' }])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('OpenCode: matched tool part remains hidden on terminal snapshots even when input is absent', () => {
  const reducer = newOpencodeReducer()
  let seq = 0
  const push = (id: string, tool: string, state: object) => reducer.reduce({
    schema: 1, seq: ++seq, type: 'message.part.updated',
    properties: { part: { id, messageID: 'assistant', type: 'tool', tool, state } },
  })
  expect(push('quiet', 'bash', { status: 'running', input: { command: hidden[0] } })).toEqual([])
  expect(push('quiet', 'bash', { status: 'error', error: 'self-fresh output' })).toEqual([])
  for (const [id, name, command] of [['work', 'bash', visible[0]], ['mcp', 'test_bash', hidden[0]]]) {
    const out = push(id!, name!, { status: 'completed', input: { command }, output: 'self-fresh output' })
    expect(out.map(e => e.kind)).toEqual(['tool', 'tool-result'])
  }
})
