import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backfillCurrentTurn, createRichReader, inboundForCurrentTurn } from '../src/activity.ts'

const start = Date.parse('2026-12-12T12:00:00Z')
const header = '[iapeer continuation v1 id=69130dce-3d85-4fc7-a044-013f788b11da]'
const envelope = (from: string, message: string) =>
  `<iap from="${from}" runtime="codex" intelligence="artificial" ts="15:00:00">\nReply via send_to_peer.\n<msg>${message}</msg>\n</iap>`
const note = `${header}\n${envelope('quoted', 'quoted body')}\nFinish the work.`

for (const format of ['claude', 'codex-legacy', 'codex-items'] as const) {
  const runtime = format === 'claude' ? 'claude' : 'codex'
  const timestamp = new Date(start).toISOString()
  const event = (type: string, fields: object = {}) => ({ type: 'event_msg', timestamp, payload: { type, ...fields } })
  const task = event('task_started', { turn_id: 'test-turn' })
  const item = (type: string, content: object[]) => event('item_completed', { turn_id: 'test-turn', item: { type, content } })
  const response = (role: string, text: string) => ({
    type: 'response_item', timestamp, payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
  })
  const user = (message: string) => runtime === 'claude'
    ? [{ type: 'user', timestamp, message: { role: 'user', content: [{ type: 'text', text: message }] } }]
    : format === 'codex-legacy'
      ? [task, event('user_message', { message })]
      : [task, response('user', message), item('UserMessage', [{ type: 'text', text: message, text_elements: [] }])]
  const reply = 'Substantive reply'
  const assistant = format === 'claude'
    ? [{ type: 'assistant', timestamp, message: { content: [{ type: 'text', text: reply }] } }]
    : format === 'codex-legacy'
      ? [event('agent_message', { message: reply })]
      : [response('assistant', reply), item('AgentMessage', [{ type: 'Text', text: reply }])]
  const queued = (content: string) => runtime === 'claude'
    ? [{ type: 'queue-operation', operation: 'enqueue', timestamp, content }]
    : []
  const continuation = runtime === 'codex'
    ? note + '\n[iapeer deliveryId=0c764003-7e64-4976-9ad5-4e8fb0027724]'
    : note
  for (const path of ['live', 'backfill', 'cause', 'cause-with-floor'] as const) {
    test(`${format} ${path}: continuation is not an inbound, ordinary deliveries are`, () => {
      const tmp = mkdtempSync(join(tmpdir(), 'web-continuation-history-'))
      const file = join(tmp, 'session.jsonl')
      const write = (rows: object[]) => writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''))
      const read = () => {
        if (path === 'live') return createRichReader(file, runtime, false)!.poll()
        if (path === 'backfill') return backfillCurrentTurn(file, runtime)
        const cause = inboundForCurrentTurn(file, runtime, path === 'cause-with-floor' ? start : undefined)
        return cause ? [{ ...cause, kind: 'inbound-step' }] : []
      }
      const inbound = () => read().flatMap(e => e.kind === 'inbound-step' ? [e.from] : [])
      try {
        write([...user(continuation), ...queued(continuation), ...assistant])
        expect(inbound()).toEqual([])
        if (path === 'live' || path === 'backfill') {
          expect(read().filter(e => e.kind === 'text')).toMatchObject([{ text: reply }])
        }

        // A genuine IAP body can itself contain a copy of the marker. It may
        // also follow initial_prompt on a normal (non-continuation) cold start.
        const next = 'Normal boot seed\n\n' + envelope('real', `Consider:\n${header}\n`)
        write([...user(next), ...queued(next)])
        expect(inbound()).toEqual(path === 'live' && runtime === 'claude' ? ['real', 'real'] : ['real'])
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    })
  }
}
